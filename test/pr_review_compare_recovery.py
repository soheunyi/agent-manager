"""Independent evidence and per-member publication recovery for #132."""
import subprocess
import unittest
from unittest.mock import patch
import pr_review_policy_132 as fixture

review, A, B = fixture.review, fixture.A, fixture.B
GUIDE = "plugin/skills/agent-manager/coordinator.md"


class CompareTests(unittest.TestCase):
    def setUp(self):
        self.h = fixture.WorkflowTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)

    def test_failed_comparison_keeps_pending_then_uses_heavy_worker(self):
        h = self.h
        with review.ledger() as db:
            h.enroll(db, 1, A, [fixture.edit("server/dispatch/core.ts")])
        with patch.object(review, "gh", side_effect=subprocess.CalledProcessError(1, "gh")):
            with self.assertRaisesRegex(RuntimeError, "PR #1"):
                h.wake()
        self.assertFalse(h.dispatches)
        self.assertIsNone(h.ticket(1, A))
        h.wake()
        self.assertEqual(h.dispatches[0]["tier"], "heavy")
        self.assertIn("Review depth full", h.dispatches[0]["brief"])

    def test_documentation_and_device_contracts(self):
        doc = fixture.edit(GUIDE, "See /api/act/send", "Migration and API notes")
        info = review.classify_files([doc])
        self.assertEqual((info["depth"], info["protected"]), ("light", []))
        self.assertIn("api-uncertain", review.classify_files([dict(doc, patch=None)])["protected"])
        for name in ("server/hubStore.ts", "server/hubSync.ts"):
            self.assertIn("api-surface", review.classify_files([fixture.edit(name)])["protected"])

    def test_lost_second_response_does_not_repeat_first_publication(self):
        h = self.h
        with review.ledger() as db:
            h.enroll(db, 1, A, [fixture.edit(GUIDE)])
            h.enroll(db, 2, B, [fixture.edit("docs/guide.md")])
        h.wake(groups=[(1, 2)])
        h.save(1, A, "No findings")
        h.save(2, B, "Actionable findings\n\n[P3] Fix typo")

        def lose_second(*args, body=None):
            result = h.gh(*args, body=body)
            if "POST" in args and f"repos/{review.REPO}/issues/2/comments" in args:
                raise OSError("second response lost")
            return result

        with patch.object(review, "gh", side_effect=lose_second):
            with self.assertRaisesRegex(RuntimeError, "second response lost"):
                h.cli("publish-ready", h.dispatches[0]["label"])
        h.actor = "rotated"
        h.wake()
        h.wake()
        self.assertEqual([len(h.comments[n]) for n in (1, 2)], [1, 1])
        self.assertIn(f"fix-pr-2-{B}", h.deliveries)
        self.assertNotIn(f"fix-pr-1-{A}", h.deliveries)
        h.batch([1])


if __name__ == "__main__":
    unittest.main()
