"""Exercise the installed helper's ledger transitions without network or worker processes."""
from contextlib import ExitStack
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

OLD, NEW, BASE = (c * 40 for c in "abc")


class WakeTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(review, "ROOT", Path(stack.enter_context(tempfile.TemporaryDirectory()))))
        self.db = stack.enter_context(review.ledger())
        self.pr = dict(number=1, user=dict(login=review.OWNER), state="open", head=dict(sha=OLD),
                       base=dict(sha=BASE), draft=False)
        self.comments = [{"user": None, "body": review.marker(OLD)}, {"user": {"login": review.OWNER}, "body": None}]
        self.paths = []
        self.agents = []
        self.delivery = []
        self.dispatched = []
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        self.gh = stack.enter_context(patch.object(review, "gh", return_value="[]"))
        review.record(self.db, 1, "codex", "source", "original")

    def api(self, path, pages=False):
        self.paths.append(path)
        if path == "user":
            return {"login": review.OWNER}
        if "/pulls?" in path:
            return [self.pr] if self.pr["state"] == "open" else []
        if "/issues/1/comments?" in path:
            return self.comments
        if path.endswith("/pulls/1"):
            return self.pr
        self.fail(path)

    def idea(self, actor, op, **fields):
        if op == "health":
            return dict(workstream={"name": "Agent Manager"}, workers=[], prReviewWake=True)
        if op == "list":
            return {"agents": self.agents, "ideas": [{"id": "source"}], "workstream": {"name": "Agent Manager"}}
        if op == "dispatch":
            self.dispatched.append(fields)
            return {"decision": "fresh-session"}
        if op == "review-delivery":
            self.delivery.append(fields)
            return {"status": "delivered"}
        self.fail(op)

    def head(self, state):
        self.db.execute("insert into heads values(?,?,?,?,?,?,?,?)",
                        (1, OLD, BASE, "codex", "source", state, "ticket", "No findings."))

    def state(self, sha=OLD):
        return self.db.execute("select state from heads where sha=?", (sha,)).fetchone()[0]

    def wake(self):
        review.wake(self.db, "coordinator")

    def test_force_push_skips_unreachable_pending_head_and_restores_if_it_returns(self):
        self.head("pending")
        self.pr["head"]["sha"] = NEW
        self.wake()
        self.assertEqual(self.state(), "superseded")
        self.assertEqual(self.state(NEW), "reserved")
        self.assertEqual(len(self.dispatched), 1)
        self.assertFalse(any(OLD in arg for call in self.gh.call_args_list for arg in call.args))
        self.pr["head"]["sha"] = OLD
        self.wake()
        self.assertEqual(self.state(), "reserved")

    def test_resolved_manual_draft_uses_current_owner_at_dispatch(self):
        self.pr["draft"] = True
        self.db.execute("delete from openers")
        self.db.execute("delete from origins")
        self.db.execute("insert into manual values(1)")
        with patch.object(review, "dispatch"):  # no review has started yet
            self.wake()
        self.assertEqual(self.state(), "pending")
        self.agents = [dict(id="replacement", idea="source", place="worker", reach={"via": "herdr"}, kind="agy-cli")]
        review.resolve(self.db, "coordinator", 1, "source", "replacement")
        self.wake()
        task, = self.dispatched
        self.assertEqual((task["idea"], task["reviewAuthor"], task["reviewImplementer"]),
                         ("source", "agy", "replacement"))

    def test_restored_head_uses_later_opener_attestation(self):
        self.head("superseded")
        self.db.execute("delete from openers")
        self.db.execute("delete from origins")
        review.record(self.db, 1, "claude", "attested-idea")
        self.wake()
        task, = self.dispatched
        self.assertEqual((task["idea"], task["reviewAuthor"]), ("attested-idea", "claude"))

    def test_settled_deliveries_finish_routing_after_recipients_leave(self):
        self.head("done")
        self.db.execute("insert into reviews values(?,?,?,?,?,0)", (1, OLD, "url", "x" * 8001, "actionable"))
        for part in (1, 2):
            self.db.execute("insert into deliveries values(?,?,'done')", (f"notice-pr-1-{OLD}-{part}", "owner"))
        # Notices have reached their owner. Only the still-unsettled fix requires a live worker.
        self.wake()
        self.assertEqual(self.db.execute("select routed from reviews").fetchone()[0], 0)
        self.db.execute("insert into deliveries values(?,?,'done')", (f"fix-pr-1-{OLD}", "original"))
        with patch.object(review, "idea", side_effect=AssertionError("settled receipts need no live lookup")):
            review.route(self.db, "coordinator", self.db.execute("select * from reviews").fetchone())
        self.assertEqual(self.db.execute("select routed from reviews").fetchone()[0], 1)
        self.wake()
        self.assertFalse(self.delivery)

    def test_completed_notices_allow_live_fix_without_a_linked_thread(self):
        self.head("done")
        self.db.execute("insert into reviews values(?,?,?,?,?,0)", (1, OLD, "url", "bug", "actionable"))
        self.db.execute("insert into deliveries values(?,?,'done')", (f"notice-pr-1-{OLD}-1", "owner"))
        self.agents = [dict(id="original", idea="source", place="worker", reach={"via": "herdr"})]
        self.wake()
        self.assertEqual([d["reviewKey"] for d in self.delivery], [f"fix-pr-1-{OLD}"])
        self.assertEqual(self.db.execute("select routed from reviews").fetchone()[0], 1)

    def test_failed_marker_checks_leave_other_dispatches_and_legacy_handoffs_running(self):
        for pr, state in [(2, "running"), (3, "done"), (4, "done"), (5, "done")]:
            self.db.execute("insert into heads(pr,sha,base,author,state,ticket) values(?,?,?,?,?,?)",
                            (pr, OLD, BASE, "claude", state, f"ticket-{pr}"))
            review.record(self.db, pr, "claude", "source")
        self.agents = [dict(id="owner", idea="source", place="idea", reach={"via": "queue"})]

        def marker_check(pr, sha, *, history=None):
            if pr == 2:
                raise ValueError("duplicate public markers")
            if pr == 3:
                raise subprocess.CalledProcessError(1, "gh api")
            if pr in (4, 5):
                return {"html_url": f"https://example.test/{pr}", "body": "No findings."}
            return None

        with patch.object(review, "posted", side_effect=marker_check):
            with self.assertRaises(RuntimeError) as failed:
                self.wake()
        self.assertIn(f"PR #2 {OLD}: duplicate public markers", str(failed.exception))
        self.assertIn(f"PR #3 {OLD}:", str(failed.exception))
        self.assertEqual(len(self.dispatched), 1)
        self.assertEqual(sorted(d["reviewKey"] for d in self.delivery),
                         [f"notice-pr-{pr}-{OLD}-1" for pr in (4, 5)])
        self.assertEqual(self.db.execute("select count(*) from reviews where routed=1").fetchone()[0], 2)

    def test_invalid_enrollment_head_does_not_block_another_pr(self):
        review.record(self.db, 2, "claude", "source")
        invalid = {**self.pr, "number": 2, "head": None}
        with patch.object(review, "api", side_effect=lambda path, **kw:
                          [invalid, self.pr] if "/pulls?" in path else self.api(path, **kw)):
            with self.assertRaisesRegex(RuntimeError, "PR #2: GitHub did not return full commit SHAs"):
                self.wake()
        self.assertEqual(len(self.dispatched), 1)
        self.assertEqual(self.state(), "reserved")

    def test_ineligible_saved_reviews_wait_without_per_pr_calls(self):
        self.head("ready")
        for self.pr["state"], self.pr["draft"] in (("closed", False), ("open", True)):
            self.paths.clear()
            self.wake()
            self.assertFalse(any("/1" in path for path in self.paths))
            self.assertEqual(self.state(), "ready")
        self.pr.update(state="closed", merged=True)
        review.publish(self.db, self.db.execute("select * from heads").fetchone(), finishing=True)
        self.assertEqual(self.state(), "retired")
        self.wake()
        self.assertEqual(self.gh.call_count, 0)

    def test_uncertain_fix_probes_logged_delivery_and_fences_a_different_worker(self):
        key = f"fix-pr-1-{OLD}"
        with patch.object(review, "idea", side_effect=OSError("lost response")):
            with self.assertRaises(OSError):
                review.deliver(self.db, "coordinator", "source", "original", key, "fix")
        with patch.object(review, "idea", return_value={"status": "held", "reason": "unavailable"}) as probe:
            self.assertFalse(review.deliver(self.db, "coordinator", "source", "original", key, "fix"))
            self.assertTrue(probe.call_args.kwargs["probe"])
        self.assertFalse(review.deliver(self.db, "coordinator", "source", "replacement", key, "fix"))
        self.assertTrue(review.deliver(self.db, "coordinator", "source", "original", key, "fix"))
        self.assertTrue(self.delivery[0]["probe"])
        self.assertTrue(review.deliver(self.db, "coordinator", "source", "original", key, "fix"))
        self.assertEqual(len(self.delivery), 1)

    def test_already_posted_review_restored_from_old_ledger_while_closed(self):
        self.head("done")
        self.pr["state"] = "closed"
        self.comments.append(dict(user={"login": review.OWNER}, html_url="https://example.test/review",
                                  body=review.marker(OLD) + "\nNo findings."))
        self.agents = [dict(id="reviewer", idea="elsewhere", place="idea", reach={"via": "queue"})]
        self.wake()
        self.assertFalse(self.delivery)
        owner = dict(id="owner", idea="source", place="idea", reach={"via": "queue"})
        self.agents.extend([owner, {**owner, "id": "duplicate"}])
        self.wake()
        self.assertFalse(self.delivery)
        self.agents.pop()
        self.wake()
        self.wake()
        self.assertEqual([d["agent"] for d in self.delivery], ["owner"])
        self.assertIn(OLD, self.delivery[0]["text"])
        self.assertIn("https://example.test/review", self.delivery[0]["text"])
        self.assertIn("No findings", self.delivery[0]["text"])


if __name__ == "__main__":
    unittest.main()
