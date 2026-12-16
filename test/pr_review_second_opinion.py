import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_opinion as op
import pr_review as review

HEAD, BASE = "a" * 40, "b" * 40


class OpinionTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(review, "ROOT", self.root))
        self.actor = review._ReviewRuntime("fixture", "ws", 1, None)
        self.permits = Mock(side_effect=lambda node, agent, gen: (node, agent, gen) == ("idea", "owner", 2))
        self.launch = Mock(return_value={"decision": "fresh-session", "agent": "fresh"})
        self.live = dict(number=5, user=dict(login=review.OWNER), state="open", draft=False,
                         head=dict(sha=HEAD), base=dict(sha=BASE))
        self.comment = dict(body="Actionable findings\n[P2] original\n" + review.marker(HEAD), html_url="fixture")
        self.identity = dict(agent=dict(id="fresh", place="worker"), workstream=dict(id="ws"), idea=dict(id="idea"))
        stack.enter_context(patch.object(review, "current_identity", return_value=self.identity))
        stack.enter_context(patch.object(review, "api", return_value=self.live))
        stack.enter_context(patch.object(review, "posted", return_value=self.comment))
        stack.enter_context(patch.object(review, "gh", side_effect=AssertionError("unexpected GitHub call")))
        stack.enter_context(patch.object(review, "manager", side_effect=AssertionError("live request")))
        review._transfer_review_writer("fixture", "ws", 0, "server")
        db = self.db = stack.enter_context(review.ledger())
        db.execute("insert into heads(pr,sha,base,author,idea,state) values(5,?,?,'codex','idea','done')", (HEAD, BASE))
        db.execute("insert into origins values(5,'idea','developer','codex')")
        db.execute("insert into reviewers values(5,'first')")
        db.execute("insert into reviews(pr,sha,url,report,result) values(5,?,'fixture',?,'actionable')",
                   (HEAD, "Actionable findings\n[P2] original"))
        db.execute("insert into review_checks values(5,?,?,'full',?)", (HEAD, BASE, review.comment_digest(self.comment["body"])))

    def request(self):
        return op.request(self.db, self.actor, 5, HEAD, "idea", "owner", 2, self.permits)

    def send(self):
        return op.dispatch(self.db, self.actor, 5, HEAD, self.permits, self.launch)

    def ticket(self):
        return op._row(self.db, 5, HEAD)["ticket"]

    def test_independent_claim_and_separate_evidence(self):
        self.assertEqual(self.request(), "pending")
        self.assertEqual(self.request(), "pending")
        self.assertEqual(self.send(), "reserved")
        self.assertEqual(self.send(), "reserved")
        self.launch.assert_called_once()
        args, excluded, guard = self.launch.call_args.args
        self.assertEqual(set(excluded), {"owner", "first", "developer"})
        self.assertTrue(guard())
        self.assertIn(f"PR #5, head {HEAD}, base {BASE}. Review depth full.", args["brief"])
        self.assertNotIn("original", args["brief"])
        self.assertIn("pr_opinion.py begin " + self.ticket(), args["brief"])
        op.submit(self.db, self.ticket())
        with self.assertRaises(ValueError):
            op.submit(self.db, self.ticket())
        op.submit(self.db, self.ticket(), "No findings\nChecks passed")
        self.assertEqual(op.report(self.db, self.actor, 5, HEAD)["verdict"], "clean")
        self.assertEqual(self.db.execute("select result from reviews").fetchone()[0], "actionable")
        with self.assertRaises(ValueError):
            review.verify_review(self.db, 5, HEAD, BASE, "full")
        with self.assertRaises(ValueError):
            op.record_waiver(self.db, self.actor, 5, HEAD, "reason", lambda *_: "idea")
        op.record_waiver(self.db, self.actor, 5, HEAD, "reason", lambda *_: "main")
        self.assertEqual(op.report(self.db, self.actor, 5, HEAD)["waiver"], "main")
        with self.assertRaises(ValueError):
            op.record_waiver(self.db, self.actor, 5, HEAD, "other", lambda *_: "user")
        with self.assertRaises(ValueError):
            review.verify_review(self.db, 5, HEAD, BASE, "full")

    def test_holds_pauses_and_changed_authority(self):
        self.request()
        self.db.execute("insert into round_holds values(5,?,'held',null)", (HEAD,))
        with self.assertRaises(ValueError):
            self.send()
        self.db.execute("update round_holds set decision='split: fixture'")
        self.permits.side_effect = lambda *_: False
        with self.assertRaises(ValueError):
            self.send()
        self.permits.side_effect = lambda *_: True
        with patch.object(review, "paused_pr", return_value=True), self.assertRaises(ValueError):
            self.send()
        self.live["head"]["sha"] = "c"*40
        with self.assertRaises(ValueError):
            self.send()
        self.live["head"]["sha"] = HEAD
        self.comment["body"] += " edited"
        with self.assertRaises(ValueError):
            self.send()
        self.launch.assert_not_called()

    def test_rejects_wrong_writer_and_foreign_owner(self):
        for actor in ("legacy", review._ReviewRuntime("fixture", "ws", 2, None)):
            with self.assertRaises(ValueError):
                op.request(self.db, actor, 5, HEAD, "idea", "owner", 2, self.permits)
        for node, agent, gen in [("other","owner",2),("idea","owner",3),("idea","other",2)]:
            with self.assertRaises(ValueError):
                op.request(self.db, self.actor, 5, HEAD, node, agent, gen, self.permits)

    def test_only_definite_refusal_can_retry(self):
        self.request()
        self.launch.return_value = None
        self.assertEqual(self.send(), "pending")
        self.launch.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.send()
        self.assertEqual(self.send(), "reserved")
        self.assertEqual(self.launch.call_count, 2)
        with self.assertRaises(ValueError):
            op.submit(self.db, self.ticket())

    def test_refuses_a_prior_reviewer_and_replay(self):
        self.request()
        self.launch.return_value = dict(agent="first", decision="new-slot")
        with self.assertRaises(ValueError):
            self.send()
        with self.assertRaises(ValueError):
            op.submit(self.db, self.ticket())
        self.assertEqual(self.send(), "reserved")
        self.launch.assert_called_once()

    def test_claim_identity_and_late_report(self):
        self.request()
        self.send()
        self.identity["agent"]["id"] = "first"
        with self.assertRaises(ValueError):
            op.submit(self.db, self.ticket())
        self.identity["agent"]["id"] = "fresh"
        op.submit(self.db, self.ticket())
        for body in ("", "not a verdict", "No findings\n" + review.marker(HEAD)):
            with self.assertRaises(ValueError):
                op.submit(self.db, self.ticket(), body)
        with patch.object(review, "paused_pr", return_value=True):
            op.submit(self.db, self.ticket(), "Actionable findings\n[P2] issue")
            with self.assertRaises(ValueError):
                op.report(self.db, self.actor, 5, HEAD)
        with self.assertRaises(ValueError):
            op.submit(self.db, self.ticket(), "No findings")
        self.live["head"]["sha"] = "d"*40
        with self.assertRaises(ValueError):
            op.report(self.db, self.actor, 5, HEAD)


if __name__ == "__main__":
    unittest.main()
