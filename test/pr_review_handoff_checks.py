"""A delayed coordinator wake must not revive stale evidence or assignments."""
import unittest
import pr_review_policy_132 as fixture


class HandbackTests(unittest.TestCase):
    def setUp(self):
        self.h = fixture.WorkflowTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)
        with fixture.review.ledger() as db:
            self.h.enroll(db, 1, fixture.A, [fixture.edit("docs/change.md")])

    def test_edited_light_verdict_is_not_a_legacy_receipt(self):
        self.h.wake()
        self.h.save(1, fixture.A, "No findings")
        self.h.wake()
        self.h.comments[1][0]["body"] = self.h.comments[1][0]["body"].replace(
            "No findings", "No findings\n\nChanged since publication")
        with self.assertRaisesRegex(ValueError, "independent review"):
            self.h.batch([1])

    def test_released_hold_does_not_send_superseded_fix(self):
        h = self.h
        for head in [fixture.A, fixture.B]:
            h.pulls[1]["head"]["sha"] = head
            h.diffs[head] = h.diffs[fixture.A]
            h.wake()
            h.save(1, head, "Actionable findings\n\n[P2] issue " + head)
            h.wake()
        h.pulls[1]["head"]["sha"] = fixture.C
        h.diffs[fixture.C] = h.diffs[fixture.A]
        with fixture.review.ledger() as db:
            db.execute("update round_holds set decision='scope decided' where pr=1")
        h.wake()
        self.assertNotIn(f"fix-pr-1-{fixture.B}", h.deliveries)
        self.assertTrue(h.ticket(1, fixture.C))


if __name__ == "__main__":
    unittest.main()
