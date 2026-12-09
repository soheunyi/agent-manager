"""Regression cases for the review helper and the dispatcher's shared pool."""
import io
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import pr_review_ledger as fixture

review = fixture.review


class CapacityTests(unittest.TestCase):
    def setUp(self):
        self.h = fixture.WakeTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)

    def test_wake_defers_only_heads_that_exceed_capacity(self):
        pulls = [dict(self.h.pr, number=n) for n in range(1, 9)]
        for pr in pulls[1:]:
            review.record(self.h.db, pr["number"], "codex", "source", "original")
        def api(path, pages=False):
            if "/pulls?" in path:
                return pulls
            if "/comments?" in path:
                return []
            return self.h.api(path, pages)
        free_slots = 6
        def idea(actor, op, **fields):
            nonlocal free_slots
            if op != "dispatch":
                return self.h.idea(actor, op, **fields)
            if free_slots == 0:
                raise HTTPError("http://localhost", 409, "Conflict", {}, io.BytesIO(b"review deferred: waiting for worker capacity"))
            free_slots -= 1
            return {"decision": "new-slot" if free_slots % 2 else "fresh-session"}
        def states():
            return self.h.db.execute("select pr,state,ticket from heads order by pr").fetchall()
        with patch.object(review, "api", side_effect=api), patch.object(review, "idea", side_effect=idea):
            self.h.wake()
            first = states()
            self.assertEqual([r["state"] for r in first], ["reserved"] * 6 + ["pending"] * 2)
            self.assertEqual([r["ticket"] for r in first[6:]], [None, None])
            self.h.db.execute("update heads set state='done' where pr=1")
            free_slots = 1
            self.h.wake()
            later = states()
            self.assertEqual([r["state"] for r in later], ["done"] + ["reserved"] * 6 + ["pending"])
            self.assertEqual([r["ticket"] for r in first[1:6]], [r["ticket"] for r in later[1:6]])
            self.assertIsNotNone(later[6]["ticket"])
            self.assertIsNone(later[7]["ticket"])

    def test_unexpected_dispatch_decisions_are_rejected(self):
        self.h.head("pending")
        job = self.h.db.execute("select * from heads where pr=1").fetchone()
        for result in ({"decision": "reuse-chat"}, {"queued": True}):
            with self.subTest(result=result), patch.object(review, "idea", return_value=result):
                with self.assertRaisesRegex(ValueError, "unexpected review dispatch result"):
                    review.dispatch(self.h.db, job, "coordinator")


if __name__ == "__main__":
    unittest.main()
