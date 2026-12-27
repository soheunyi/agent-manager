"""A decline counts until the server sends the merge. No network or real refs."""
import unittest

import server_merge as base


class LateDecline(unittest.TestCase):
    def setUp(self):
        self.m = base.Merges()
        self.m.setUp()
        self.addCleanup(self.m.doCleanups)
        self.m.protect()
        self.issued = self.m.row()["issued"]
        self.answer("approved")

    def answer(self, decision, **patch):
        self.m.response = dict(dict(decision=decision, at=self.issued, id="one"), **patch)

    def run_pass(self):
        base.merge.run(self.m.actor)
        return self.m.row()["state"]

    def test_decline_during_the_integration_check_stops_the_merge(self):
        self.m.during = lambda: self.answer("denied")
        self.assertEqual(self.run_pass(), "denied")
        self.answer("approved")
        self.assertEqual(self.run_pass(), "denied")
        self.assertEqual(self.m.calls, [])
        self.assertEqual(len(self.m.notices), 1)

    def test_decline_after_a_failed_check_stops_the_retry(self):
        def fail():
            raise RuntimeError("test failed")
        self.m.during = fail
        self.assertEqual(self.run_pass(), "failed")
        self.answer("denied")
        self.assertEqual(self.run_pass(), "denied")
        self.assertEqual(len(self.m.checked), 1)
        self.assertEqual(self.m.calls, [])

    def test_a_recorded_approval_stays_when_its_chat_can_no_longer_be_read(self):
        self.m.during = lambda: setattr(self.m, "response", {})
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(len(self.m.calls), 1)

    def test_a_malformed_late_answer_defers_the_merge(self):
        self.m.during = lambda: self.answer("denied", at=self.issued - 1)
        self.assertEqual(self.run_pass(), "checking")
        self.assertEqual(self.m.calls, [])


if __name__ == "__main__":
    unittest.main()
