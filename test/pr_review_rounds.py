"""When a review round ends: P3s alone, two first reviewers for large changes, and the user's stop."""
import time
import unittest
from unittest.mock import patch

import pr_review_policy_132 as f

review = f.review
MAIN = {"isMain": True, "workstream": {"name": "Agent Manager"}}


class Rounds(f.WorkflowTests):
    def big(self, sha):
        lines = "\n".join(f"+line {i}" for i in range(801))
        with review.ledger() as db:
            self.enroll(db, 1, sha, [dict(filename="web/src/big.ts", status="added", additions=801, deletions=0,
                                          changes=801, patch=f"@@ -0,0 +1,801 @@\n{lines}")])

    def small(self, sha):
        with review.ledger() as db:
            self.enroll(db, 1, sha, [f.edit("web/src/a.ts")])

    def push(self, sha):
        self.diffs[sha] = self.diffs[self.pulls[1]["head"]["sha"]]
        self.pulls[1]["head"]["sha"] = sha
        self.wake()

    def result(self, sha):
        with review.ledger() as db:
            row = db.execute("select result from reviews where pr=1 and sha=?", (sha,)).fetchone()
            return row and row[0]

    def pair(self, sha, body=None):
        with review.ledger() as db:
            ticket = db.execute("select ticket from paired_reviews where pr=1 and sha=?", (sha,)).fetchone()[0]
        if body:
            self.cli("begin", ticket)
            path = self.root / "second"
            path.write_text(body)
            self.cli("finish", ticket, "--body-file", str(path))
        return ticket

    def test_p3_alone_ends_the_round_and_sends_no_fix(self):
        self.small(f.A)
        self.wake()
        self.save(1, f.A, "Follow-ups only\n\n[P3] a.ts:1 wording")
        self.wake()
        self.assertEqual(self.result(f.A), "clean")
        self.assertFalse([k for k in self.deliveries if k.startswith("fix-")])
        self.assertIn("do not block", str(self.deliveries))
        with review.ledger() as db:
            review.verify_review(db, 1, f.A, f.BASE, "full")

    def test_a_higher_grade_never_passes_as_a_follow_up(self):
        for body in ("Follow-ups only\n[P2] lost note", "Follow-ups only\n[P3] a\nBlocker: b", "Follow-ups only\nnothing graded"):
            self.assertEqual(review.verdict(body, f.A)[1], "actionable")
        self.small(f.A)
        self.wake()
        for body in ("Follow-ups only\n[P2] lost note", "No findings\n[P3] wording"):
            with self.subTest(body=body), self.assertRaises(ValueError):
                with review.ledger() as db:
                    review.require_rechecks(db, dict(pr=1, sha=f.A, ticket="x"), body)
        with patch.dict(f.os.environ, AM_REVIEW_FOLLOWUPS="1"), review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "Follow-ups only"):
                review.require_rechecks(db, dict(pr=1, sha=f.A, ticket="x"), "Actionable findings\n[P3] wording")

    def test_an_open_p3_from_an_earlier_round_can_be_carried(self):
        self.small(f.A)
        self.wake()
        self.save(1, f.A, "Actionable findings\n[P2] lost note\n[P3] wording")
        self.wake()
        self.push(f.B)
        with review.ledger() as db:
            keys = review.previous_findings(db, 1, f.B)
        with self.assertRaisesRegex(ValueError, "each prior finding"):
            self.save(1, f.B, "Follow-ups only\n[P3] wording")
        path = self.root / "body"
        path.write_text("Follow-ups only\n[P3] wording\n" + "\n".join(f"Rechecked {k}: checked at a.ts:1" for k in keys))
        self.cli("finish", self.ticket(1, f.B), "--body-file", str(path))
        self.wake()
        self.assertEqual(self.result(f.B), "clean")

    def test_every_round_keeps_the_whole_diff(self):
        self.small(f.A)
        self.wake()
        self.save(1, f.A, "Actionable findings\n[P2] lost note")
        self.wake()
        self.push(f.B)
        for job in self.dispatches:
            self.assertIn("inspect the entire three-dot diff", job["brief"])
            self.assertIn("Every round reviews the whole diff", job["brief"])
        self.assertIn(" recheck ", self.dispatches[1]["brief"])

    def test_large_first_review_waits_for_a_second_reader_and_keeps_its_blocker(self):
        self.big(f.A)
        self.wake()
        self.assertEqual(len(self.dispatches), 1)
        self.wake()
        self.wake()
        self.assertEqual(len(self.dispatches), 2)
        first, second = self.dispatches
        self.assertNotEqual(first["label"], second["label"])
        self.assertIn(self.pair(f.A), second["brief"])
        self.save(1, f.A, "No findings\n\nfirst checks")
        self.wake()
        self.assertFalse(self.comments.get(1))
        self.pair(f.A, "Actionable findings\n\n[P2] big.ts:4 lost words")
        self.wake()
        self.assertEqual(self.result(f.A), "actionable")
        self.assertIn("first checks", self.comments[1][0]["body"])
        self.assertIn("lost words", self.comments[1][0]["body"])
        self.push(f.B)
        self.wake()
        self.assertEqual(len(self.dispatches), 3)

    def test_two_clean_first_reviews_pass_together(self):
        self.big(f.A)
        self.wake()
        self.wake()
        self.save(1, f.A, "No findings")
        self.pair(f.A, "Follow-ups only\n[P3] wording")
        self.wake()
        self.assertEqual(self.result(f.A), "clean")
        self.assertTrue(self.comments[1][0]["body"].split("\n\n")[1] == "Follow-ups only")

    def test_missing_second_reader_is_reported_and_does_not_block_forever(self):
        self.big(f.A)
        self.wake()
        self.wake()
        self.save(1, f.A, "No findings")
        now = time.time()
        with patch.object(review.time, "time", return_value=now + review.PAIR_WAIT_MS / 1000 + 1):
            self.wake()
        self.assertEqual(self.result(f.A), "clean")
        self.assertIn("The second did not finish in time", self.comments[1][0]["body"])

    def test_a_long_pair_keeps_every_finding_within_the_comment_limit(self):
        self.big(f.A)
        self.wake()
        self.wake()
        self.save(1, f.A, "Actionable findings\n[P2] one\n" + "x " * 20000)
        self.pair(f.A, "Actionable findings\n[P1] two\n" + "y " * 20000)
        self.wake()
        body = self.comments[1][0]["body"]
        self.assertLess(len(body), 65536)
        self.assertEqual([level for level, _ in review.findings(body).values()], [2, 1])

    def test_third_review_with_a_blocker_waits_for_the_users_words(self):
        self.small(f.A)
        self.wake()
        self.save(1, f.A, "Actionable findings\n[P2] same")
        self.wake()
        self.push(f.B)
        self.save(1, f.B, "Actionable findings\n[P2] same")
        self.wake()
        self.push(f.C)
        self.save(1, f.C, "Actionable findings\n[P2] same")
        self.wake()
        self.assertIn("Ask the user", str(self.deliveries))
        self.assertNotIn(f"fix-pr-1-{f.C}", self.deliveries)
        count = len(self.dispatches)
        self.push(f.D)
        self.assertEqual(len(self.dispatches), count)
        with patch.object(review, "current_identity", return_value=MAIN):
            with self.assertRaisesRegex(ValueError, "waits for the user"):
                self.cli("continue-round", "1", f.C, "--note", "narrow: one more")
            with self.assertRaisesRegex(ValueError, "narrow:.*split:"):
                self.cli("continue-round", "1", f.C, "--note", "ok", "--user-decision", "one more round")
            self.cli("continue-round", "1", f.C, "--note", "narrow: one more", "--user-decision", "one more round")
        self.wake()
        self.assertEqual(len(self.dispatches), count + 1)

    def test_third_review_with_only_p3s_does_not_stop(self):
        with review.ledger() as db:
            for sha, report, result in ((f.A, "[P2] a", "actionable"), (f.B, "[P2] a", "actionable"), (f.C, "[P3] b", "clean")):
                db.execute("insert into reviews(pr,sha,url,report,result) values(1,?,'u',?,?)", (sha, report, result))
            self.assertIsNone(review.stop_round(db, 1))


def load_tests(loader, _tests, _pattern):
    names = [n for n in vars(Rounds) if n.startswith("test_")]
    return unittest.TestSuite(Rounds(n) for n in names)


if __name__ == "__main__":
    unittest.main()
