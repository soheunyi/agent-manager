"""Exercise the installed helper's ledger transitions without network or worker processes."""
from contextlib import ExitStack
from pathlib import Path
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
        self.gh = stack.enter_context(patch.object(review, "gh", return_value=""))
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
            return {"agents": self.agents}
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
