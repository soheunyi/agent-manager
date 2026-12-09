"""Check that the helper's status command reports waiting heads and never writes or locks the ledger."""
from contextlib import ExitStack, redirect_stdout
import fcntl
import io
from pathlib import Path
import signal
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

A, B, C, D, E, BASE = (c * 40 for c in "abcdef")


def pull(number, sha, *, draft=False, login=review.OWNER):
    return dict(number=number, user=dict(login=login), state="open", draft=draft, head=dict(sha=sha), base=dict(sha=BASE))


class StatusTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(review, "ROOT", self.root))
        self.pulls = []
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        # Status must not reach the manager or write to GitHub.
        stack.enter_context(patch.object(review, "manager", side_effect=AssertionError("manager called")))
        stack.enter_context(patch.object(review, "gh", side_effect=AssertionError("gh called")))

    def api(self, path, pages=False):
        self.assertTrue(path.startswith(f"repos/{review.REPO}/pulls?state=open"), path)
        return self.pulls

    def status(self):
        out = io.StringIO()
        with redirect_stdout(out):
            review.status()
        return out.getvalue()

    def test_without_a_ledger_lists_nothing_and_creates_no_file(self):
        self.pulls = [pull(1, A)]
        self.assertIn("No eligible PR heads", self.status())
        self.assertFalse((self.root / "reviews").exists())

    def test_lists_only_eligible_heads_without_a_review(self):
        with review.ledger() as db:
            for number in (1, 2, 3, 4, 5):
                review.record(db, number, "codex", None)
            db.execute("insert into heads(pr,sha,base,author,state) values(2,?,?, 'codex','pending')", (B, BASE))
            db.execute("insert into heads(pr,sha,base,author,state) values(3,?,?, 'codex','done')", (C, BASE))
            db.execute("insert into reviews(pr,sha,url,report,result) values(3,?,'u','No findings.','clean')", (C,))
            db.execute("insert into manual values(6)")
        self.pulls = [pull(1, A), pull(2, B), pull(3, C), pull(4, D, draft=True), pull(5, E, login="someone"),
                      pull(6, A, draft=True), pull(7, B)]
        before = (self.root / "reviews/pr-review.db").read_bytes()
        text = self.status()
        self.assertIn(f"PR #1 {A}: not enrolled", text)
        self.assertIn(f"PR #2 {B}: pending", text)
        self.assertIn(f"PR #6 {A}: not enrolled", text)  # A manual request keeps a draft eligible.
        for absent in ("PR #3", "PR #4", "PR #5", "PR #7"):
            self.assertNotIn(absent, text)
        self.assertEqual(before, (self.root / "reviews/pr-review.db").read_bytes())

    def test_reads_an_older_ledger_without_the_manual_table(self):
        with review.ledger() as db:
            review.record(db, 1, "claude", None)
            db.execute("drop table manual")
        self.pulls = [pull(1, A)]
        self.assertIn(f"PR #1 {A}: not enrolled", self.status())

    def test_legacy_manual_request_applies_to_the_new_draft_head_without_backfilling(self):
        with review.ledger() as db:
            db.execute("drop table manual")
            db.execute("insert into heads(pr,sha,base,author) values(1,?,?,'human')", (A, BASE))
            db.execute("insert into heads(pr,sha,base,author) values(2,?,?,'codex')", (A, BASE))
        self.pulls = [pull(1, B, draft=True), pull(2, C, draft=True)]
        path = self.root / "reviews/pr-review.db"
        before = path.read_bytes()
        text = self.status()
        self.assertIn(f"PR #1 {B}: not enrolled", text)
        self.assertNotIn("PR #2", text)
        self.assertEqual(before, path.read_bytes())

    def test_does_not_wait_for_a_wake_that_holds_the_ledger_lock(self):
        with review.ledger() as db:
            review.record(db, 1, "codex", None)
        self.pulls = [pull(1, A)]
        with (self.root / "reviews/pr-review.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            signal.signal(signal.SIGALRM, lambda *_: self.fail("status waited for the ledger lock"))
            signal.alarm(5)
            try:
                self.assertIn("PR #1", self.status())
            finally:
                signal.alarm(0)


if __name__ == "__main__":
    unittest.main()
