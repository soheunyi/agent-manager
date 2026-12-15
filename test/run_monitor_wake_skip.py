"""Tests for pr_review.py idle coordinator wake skip (Item 8)."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

BASE, A, B = (ch * 40 for ch in "fab")


def edit(path, before="old", after="new"):
    return dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                patch=f"@@ -1 +1 @@\n-{before}\n+{after}")


class RunMonitorWakeSkipTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.pulls = {}
        self.diffs = {}
        self.comments = {}
        self.dispatches = []
        self.deliveries = []
        self.workers = []
        self.user_login = review.OWNER
        self.defer_dispatch = False
        self.activity_seq = "0:0:0:0:0:0"
        self.api_calls = []
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        self.output = io.StringIO()
        stack.enter_context(contextlib.redirect_stdout(self.output))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))

    def api(self, path, pages=False):
        self.api_calls.append(path)
        if path == "user":
            return {"login": self.user_login}
        if "/pulls?" in path:
            return list(self.pulls.values())
        if "/issues/" in path:
            return self.comments.get(int(path.split("/")[-2]), [])
        if "/pulls/" in path:
            return self.pulls[int(path.rsplit("/", 1)[1])]
        self.fail(path)

    def gh(self, *args, body=None):
        if args[:2] == ("pr", "create"):
            return f"https://github.com/{review.REPO}/pull/1"
        path = next(arg for arg in args if arg.startswith("repos/"))
        if "/compare/" in path:
            files = self.diffs[path.rsplit("...", 1)[1]]
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            return BASE
        number = int(path.split("/")[-2])
        comments = self.comments.setdefault(number, [])
        result = dict(user={"login": self.user_login}, body=json.loads(body)["body"],
                      html_url=f"https://example.test/{number}/{len(comments)}")
        comments.append(result)
        return json.dumps(result)

    def idea(self, actor, op, **fields):
        ws = dict(id="ws-1", name="Agent Manager")
        if op == "health":
            return dict(workstream=ws, workers=self.workers, problems=[], prReviewWake=True, activitySeq=self.activity_seq)
        if op == "list":
            return dict(workstream=ws, agents=[
                dict(id="main", place="main", idea=None, reach={"via": "queue"}),
                dict(id="owner", place="idea", idea="src", reach={"via": "queue"}),
                dict(id="impl", place="worker", idea="src", reach={"via": "herdr"}),
            ])
        if op == "dispatch":
            if self.defer_dispatch:
                raise urllib.error.HTTPError(
                    "http://localhost/api/act/idea/dispatch", 409, "Conflict", {},
                    io.BytesIO(b"review deferred: waiting for worker capacity"),
                )
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent="reviewer")
        if op == "review-delivery":
            self.deliveries.append(fields)
            return {"status": "delivered"}
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def setup_pr1(self):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=False,
                             head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[A] = [edit("server/worker.ts", "const a = 1;", "const a = 2;")]
        with patch.object(review, "current_identity", return_value={
            "agent": {"id": "impl", "place": "worker"}, "workstream": {"id": "ws-1", "name": "Agent Manager"}, "idea": {"id": "src"},
        }):
            self.cli("open", "codex", "--idea", "src", "--", "--title", "test")

    def test_skips_unchanged_idle_wake_and_wakes_on_activity_or_head_change(self):
        self.setup_pr1()

        # Dispatch, review, publish, and route head A so no unresolved local work remains
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 1)
        with review.ledger() as db:
            ticket_a = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket_a)
        body_path = self.root / "rev.txt"
        body_path.write_text("No findings\n\nAll checks passed.")
        self.cli("finish", ticket_a, "--body-file", str(body_path))
        self.cli("wake", "--actor", "coord")
        self.api_calls.clear()

        # Immediate second wake when idle with identical state skips per-PR checks and account check
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertIn('"wakeSkipped": true', out)
        self.assertEqual(self.api_calls, ["repos/soheunyi/agent-manager/pulls?state=open&per_page=100"])
        self.assertEqual(len(self.dispatches), 1)

        # Updating activitySeq resumes wake processing
        self.activity_seq = "1:0:0:0:0:0"
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertIn("user", self.api_calls)

        # New PR head resumes wake processing even when worker list is empty
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "old", "new")]
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertEqual(len(self.dispatches), 2)

    def test_retries_deferred_pending_review_after_provider_capacity_recovers(self):
        self.setup_pr1()
        self.defer_dispatch = True

        # Wake 1 defers dispatch due to provider capacity and leaves head A pending
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 0)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "pending")

        # Provider recovers without changing health workers, PR head, or ledger rows
        self.defer_dispatch = False
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertEqual(len(self.dispatches), 1)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "reserved")

    def test_keeps_checking_public_markers_while_claim_reserved_and_running(self):
        self.setup_pr1()

        # Wake 1 reserves head A
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "reserved")

        # A late public marker appears with zero changes to health, PRs, or local ledger
        self.comments[1] = [{
            "user": {"login": review.OWNER},
            "body": f"No findings\n\nAll checks passed.\n\n{review.marker(A)}",
            "html_url": "https://example.test/1/late",
        }]
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "done")
            rev = db.execute("select result, routed from reviews where pr=1 and sha=?", (A,)).fetchone()
            self.assertEqual((rev["result"], rev["routed"]), ("clean", 1))

        # Running claims also keep checking GitHub markers and must not skip
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "old", "new")]
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket_b = db.execute("select ticket from heads where pr=1 and sha=?", (B,)).fetchone()["ticket"]
        self.cli("begin", ticket_b)
        self.comments[1].append({
            "user": {"login": review.OWNER},
            "body": f"Actionable findings\n\n[P1] Regression.\n\n{review.marker(B)}",
            "html_url": "https://example.test/1/late-b",
        })
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        with review.ledger() as db:
            rev_b = db.execute("select result, routed from reviews where pr=1 and sha=?", (B,)).fetchone()
            self.assertEqual((rev_b["result"], rev_b["routed"]), ("actionable", 1))

        # Once done and routed, an unchanged subsequent wake skips
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])

    def test_rejects_wrong_github_account_before_persisting_manual_enrollment(self):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=True,
                             head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[A] = [edit("docs/notes.md", "old", "new")]
        self.user_login = "wrong-account"

        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "gh must be signed in as soheunyi"):
                review.wake(db, "coord", requested=1)
            self.assertIsNone(db.execute("select 1 from manual where pr=1").fetchone())

        # An ordinary wake under the valid account must not find or dispatch the rejected PR
        self.user_login = review.OWNER
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 0)
        with review.ledger() as db:
            self.assertIsNone(db.execute("select 1 from manual where pr=1").fetchone())


if __name__ == "__main__":
    unittest.main()
