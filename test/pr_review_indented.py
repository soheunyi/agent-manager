"""Exercise review evidence with a private temporary ledger and no external calls."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

A, B, C = (c * 40 for c in "abc")
REAL = "[P3] Clarify the label"
EXAMPLE = REAL + "\n\n    [P2] Example failure\n    [P3] Example nit"


def levels(report):
    return sorted(level for level, _ in review.findings(report).values())


class IndentedReviewTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = patch.object(review, "ROOT", Path(temp.name))
        root.start()
        self.addCleanup(root.stop)

    def test_examples_are_neither_findings_nor_checklist_items(self):
        for report in (EXAMPLE, EXAMPLE.replace("    ", "\t"),
                       REAL + "\n\n    Blocker: sample\n\n    ### 1. [High] sample"):
            with self.subTest(report=report):
                self.assertEqual(levels(report), [3])
                self.assertEqual(review.finding_index(report), [REAL])

    def test_indented_fence_does_not_hide_later_blocker(self):
        for marker in ("```", "~~~"):
            for indent in ("    ", "\t", "  \t"):
                report = f"{REAL}\n\n{indent}{marker}\n{indent}[P2] example\n[P1] Real blocker"
                with self.subTest(marker=marker, indent=indent):
                    self.assertEqual(levels(report), [1, 3])
                    self.assertEqual(review.finding_index(report), [REAL, "[P1] Real blocker"])

    def test_real_mixed_findings_and_fenced_evidence(self):
        mixed = EXAMPLE + "\n\n   [P2] Real failure"
        self.assertEqual(levels(mixed), [2, 3])
        self.assertEqual(review.finding_index(mixed), [REAL, "[P2] Real failure"])
        fenced = REAL + "\n\n  ~~~\n    ~~~\n[P1] sample\n  ~~~\n[P2] Real failure"
        self.assertEqual(levels(fenced), [2, 3])
        self.assertEqual(review.finding_index(fenced), [fenced])

    def test_shared_evidence_and_existing_holds_in_both_orders(self):
        with review.ledger() as db:
            for pr, (report, held) in enumerate([
                (EXAMPLE, False), (EXAMPLE + "\n[P1] New blocker", True),
                ("Actionable findings\n\n    [P3] Example only", True),
            ], 1):
                for sha, body in [(A, "[P3] Prior"), (B, report)]:
                    db.execute("insert into reviews(pr,sha,url,report,result) values(?,?,?,?,'actionable')",
                               (pr, sha, "fixture", body))
                if pr == 3:
                    self.assertEqual(review.finding_index(report), [report])
                for before in (True, False):
                    if before:
                        with self.assertRaises(TypeError):
                            review.check_rounds(db, pr, max_rounds=3)
                    self.assertEqual(review.check_rounds(db, pr) is not None, held)
                    if not before:
                        with self.assertRaises(TypeError):
                            review.check_rounds(db, pr, 3)
                    self.assertEqual(review.check_rounds(db, pr) is not None, held)
            self.assertIn("manual severity", review.check_rounds(db, 3)["reason"])
            db.execute("insert into round_holds values(1,?,'existing',null)", (B,))
            db.execute("update round_holds set decision='approved' where pr=2")
            self.assertEqual(review.check_rounds(db, 1)["reason"], "existing")
            self.assertIsNone(review.check_rounds(db, 2))
            self.assertEqual(db.execute("select decision from round_holds where pr=2").fetchone()[0], "approved")
            self.assertEqual(db.execute("select count(*) from round_holds").fetchone()[0], 3)

    def test_full_prior_evidence_still_binds_the_checklist(self):
        with review.ledger() as db:
            for body in (EXAMPLE, EXAMPLE + " changed"):
                db.execute("insert into review_history values(?,?,?,?,?)",
                           (1, B, review.comment_digest(body), "fixture", body))
                checks = review.previous_findings(db, 1, C)
                self.assertEqual([item["finding"] for item in checks.values()], [REAL])
                if body == EXAMPLE:
                    first = checks
            self.assertNotEqual(first, checks)
            self.assertEqual({r["report"] for r in review.historical_reports(db, 1, C)},
                             {EXAMPLE, EXAMPLE + " changed"})


if __name__ == "__main__":
    unittest.main()
