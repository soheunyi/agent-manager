"""Outstanding server_merges rows block writer handover until settled. Synthetic ledger only."""
from contextlib import ExitStack, closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

TOOLS = Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"
sys.path.insert(0, str(TOOLS))
import pr_review as r
import pr_trial

HEAD = "a" * 40


class SettledMergesHandoverTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(r, "ROOT", self.root))
        self.instance = str(uuid.uuid4())
        self.workstream = str(uuid.uuid4())
        with r.ledger():
            pass

    def _set_server_merge(self, pr, state):
        with r.ledger() as db:
            db.execute("create table if not exists server_merges(pr integer primary key, head text, state text)")
            db.execute("insert or replace into server_merges(pr, head, state) values(?,?,?)", (pr, HEAD, state))

    def _set_authority(self, phase, epoch=1):
        path = self.root / "writer" / "authority.db"
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db:
            db.execute(f"pragma user_version={int(epoch)}")
            db.execute(
                "create table if not exists local_dispatch_mode("
                "instance text not null, workstream text not null, generation integer not null, phase text not null)"
            )
            db.execute("delete from local_dispatch_mode")
            db.execute(
                "insert into local_dispatch_mode values(?,?,?,?)",
                (self.instance, self.workstream, epoch, phase),
            )
            db.commit()

    def test_missing_server_merges_table_allows_handover(self):
        with r.ledger() as db:
            r.require_settled_merges(db)
        self.assertEqual(r._transfer_review_writer(self.instance, self.workstream, 0, "server"), 1)

    def test_unsettled_merge_blocks_check_and_transfer_until_settled(self):
        for state in ("sending", "unknown"):
            with self.subTest(state=state):
                self._set_server_merge(1, state)
                with r.ledger() as db:
                    with self.assertRaisesRegex(ValueError, "outstanding server merge"):
                        r.require_settled_merges(db)
                    with self.assertRaisesRegex(ValueError, "outstanding server merge"):
                        r.require_settled_merges(db, 1)
                    # Unrelated PR number is not blocked by PR #1's row.
                    r.require_settled_merges(db, 2)
                with self.assertRaisesRegex(ValueError, "outstanding server merge"):
                    r._transfer_review_writer(self.instance, self.workstream, 0, "server")
                with r.ledger() as db:
                    self.assertEqual(r._review_writer(db), ("coordinator", None, None, 0))

        for settled in ("merged", "denied", "failed", "waiting"):
            with self.subTest(settled=settled):
                self._set_server_merge(1, settled)
                with r.ledger() as db:
                    r.require_settled_merges(db)
                    r.require_settled_merges(db, 1)

        self.assertEqual(r._transfer_review_writer(self.instance, self.workstream, 0, "server"), 1)

    def test_pr_trial_handover_blocks_unsettled_merges_and_unblocks_after_settlement(self):
        # Activate: blocked while unknown, succeeds once merged.
        self._set_authority("staged", epoch=1)
        self._set_server_merge(1, "unknown")
        with self.assertRaisesRegex(ValueError, "outstanding server merge"):
            pr_trial.change(self.instance, self.workstream, 1, "activate")
        with r.ledger() as db:
            self.assertEqual(r._review_writer(db), ("coordinator", None, None, 0))

        self._set_server_merge(1, "merged")
        receipt = pr_trial.change(self.instance, self.workstream, 1, "activate")
        self.assertEqual(receipt, {"instance": self.instance, "workstream": self.workstream, "generation": 1})

        # Drain & rollback: blocked while sending, succeeds once merged.
        self._set_authority("active", epoch=1)
        self._set_server_merge(1, "sending")
        with self.assertRaisesRegex(ValueError, "outstanding server merge"):
            pr_trial.change(self.instance, self.workstream, 1, "drain")

        self._set_authority("draining", epoch=1)
        with self.assertRaisesRegex(ValueError, "outstanding server merge"):
            pr_trial.change(self.instance, self.workstream, 1, "rollback")
        with r.ledger() as db:
            self.assertEqual(r._review_writer(db)[0], "server")

        self._set_server_merge(1, "merged")
        rolled_back = pr_trial.change(self.instance, self.workstream, 1, "rollback")
        self.assertEqual(rolled_back, {"instance": self.instance, "workstream": self.workstream, "generation": 2})
        with r.ledger() as db:
            self.assertEqual(r._review_writer(db), ("coordinator", self.instance, self.workstream, 2))

    def test_batch_refuses_unsettled_merge_before_reading_pr_and_unblocks_once_settled(self):
        class ReachedPullRead(Exception):
            pass

        def fake_api(path, pages=False):
            if path == "user":
                return {"login": r.OWNER}
            raise ReachedPullRead(path)

        with patch.object(r, "api", side_effect=fake_api):
            for state in ("unknown", "sending"):
                with self.subTest(state=state):
                    self._set_server_merge(1, state)
                    with r.ledger() as db:
                        with self.assertRaisesRegex(ValueError, "outstanding server merge"):
                            r.batch(db, "coordinator", [1], [], "")
                        # An unsettled row on PR #1 does not block an unrelated PR #2 at the settlement gate.
                        with self.assertRaises(ReachedPullRead) as reached:
                            r.batch(db, "coordinator", [2], [], "")
                        self.assertEqual(str(reached.exception), f"repos/{r.REPO}/pulls/2")

            self._set_server_merge(1, "merged")
            with r.ledger() as db:
                with self.assertRaises(ReachedPullRead) as reached:
                    r.batch(db, "coordinator", [1], [], "")
                self.assertEqual(str(reached.exception), f"repos/{r.REPO}/pulls/1")


if __name__ == "__main__":
    unittest.main()
