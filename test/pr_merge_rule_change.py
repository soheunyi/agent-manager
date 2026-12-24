"""A PR that waits under retired approval reasons is judged again. No network or real refs."""
import unittest

import server_merge as base


class RuleChange(unittest.TestCase):
    def setUp(self):
        self.m = base.Merges()
        self.m.setUp()
        self.addCleanup(self.m.doCleanups)
        self.m.protect()
        with base.r.ledger() as db:
            db.execute("update server_merges set protection='api-surface'")

    def test_merges_when_no_reason_is_left(self):
        self.m.h.diffs[base.HEAD] = [base.fixture.edit("docs/change.md")]
        base.merge.run(self.m.actor)
        self.assertEqual(self.m.row()["state"], "merged")

    def test_asks_again_with_a_new_code_when_a_reason_remains(self):
        code = self.m.row()["nonce"]
        base.merge.run(self.m.actor)
        row = self.m.row()
        self.assertEqual((row["state"], row["protection"]), ("waiting", "approval-rules"))
        self.assertNotEqual(row["nonce"], code)
        self.assertFalse(self.m.calls)


if __name__ == "__main__":
    unittest.main()
