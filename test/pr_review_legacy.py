"""Legacy full reviews require Main's evidence even on a clean public verdict."""
import unittest
from unittest.mock import patch

import pr_review_policy_132 as fixture
from pr_review_policy_132 import A, B, review


class LegacyChecks(unittest.TestCase):
    def setUp(self):
        self.h = fixture.WorkflowTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)
        with review.ledger() as db:
            self.h.enroll(db, 1, A, [fixture.edit("web/src/a.ts", "let n = 1;", "let n = 2;")])
        self.h.wake()
        self.h.save(1, A, "No findings")
        self.h.wake()

    def legacy(self):
        with review.ledger() as db:
            self.assertEqual(db.execute("delete from review_checks where pr=1 and depth='full'").rowcount, 1)

    def confirm(self, main=True, note="verified all three checks on the current head", flags=("--typecheck-build-tests-passed",)):
        identity = {"isMain": main, "workstream": {"name": "Agent Manager"}}
        with patch.object(review, "current_identity", return_value=identity):
            self.h.cli("confirm-legacy", "1", A, "--note", note, *flags)

    def test_legacy_hold_and_confirmation_survive_rotation(self):
        self.legacy()
        h = self.h
        for h.actor in ("coordinator", "new-coordinator"):
            with self.assertRaisesRegex(ValueError, "held for Main"):
                h.batch([1], [f"1@{A}"], "user approval alone")
        notices = [d for d in h.deliveries.values() if "confirm-legacy" in d["text"]]
        self.assertEqual(len(notices), 1)
        self.assertEqual(notices[0]["agent"], "main")
        self.assertIn(A, notices[0]["text"])
        self.assertIn("typecheck, build and tests", notices[0]["text"])
        with self.assertRaisesRegex(ValueError, "only Agent Manager Main"):
            self.confirm(main=False)
        with self.assertRaises(SystemExit):
            self.confirm(flags=())
        with self.assertRaisesRegex(ValueError, "evidence"):
            self.confirm(note=" ")
        with review.ledger() as db:
            self.assertFalse(db.execute("select * from batches").fetchall())
        self.confirm()
        h.batch([1])
        with review.ledger() as db:
            self.assertTrue(db.execute("select note from legacy_confirmations where sha=?", (A,)).fetchone())
            self.assertFalse(db.execute("select * from review_checks").fetchall())
        self.assertEqual(len(h.dispatches), 1)
        self.assertEqual(sum("Merge batch for Main" in d["text"] for d in h.deliveries.values()), 1)

    def test_confirmation_cannot_replace_normal_checks_or_follow_edits(self):
        with self.assertRaisesRegex(ValueError, "only a legacy"):
            self.confirm()
        self.legacy()
        self.h.pulls[1]["head"]["sha"] = B
        with self.assertRaisesRegex(ValueError, "current head"):
            self.confirm()
        self.h.pulls[1]["head"]["sha"] = A
        self.h.comments[1][0]["body"] = self.h.comments[1][0]["body"].replace("No findings", "No findings\n\nEdit")
        with self.assertRaisesRegex(ValueError, "changed"):
            self.confirm()

    def test_protected_approval_remains_separate(self):
        self.legacy()
        self.h.diffs[A] = None
        self.confirm()
        with self.assertRaisesRegex(ValueError, "explicit user approval"):
            self.h.batch([1])
        self.h.batch([1], [f"1@{A}"], "User approved protected change")

    def test_unstable_held_both_times_and_behind_allowed(self):
        h = self.h
        h.pulls[1]["mergeable_state"] = "unstable"
        with self.assertRaisesRegex(ValueError, "mergeability unconfirmed"):
            h.batch([1])
        h.pulls[1]["mergeable_state"] = "behind"

        def changed(path, pages=False):
            if "/issues/" in path:
                h.pulls[1]["mergeable_state"] = "unstable"
            return h.api(path, pages)

        with patch.object(review, "api", side_effect=changed):
            with self.assertRaisesRegex(ValueError, "batch changed"):
                h.batch([1])
        h.pulls[1]["mergeable_state"] = "behind"
        h.batch([1])


if __name__ == "__main__":
    unittest.main()
