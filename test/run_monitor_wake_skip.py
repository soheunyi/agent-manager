"""Tests for pr_review.py idle coordinator wake skip (Item 8)."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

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
        self.workers = []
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
            return {"login": review.OWNER}
        if "/pulls?" in path:
            return list(self.pulls.values())
        if "/issues/" in path:
            return self.comments.get(int(path.split("/")[-2]), [])
        if "/pulls/" in path:
            return self.pulls[int(path.rsplit("/", 1)[1])]
        self.fail(path)

    def gh(self, *args, body=None):
        path = next(arg for arg in args if arg.startswith("repos/"))
        if "/compare/" in path:
            files = self.diffs[path.rsplit("...", 1)[1]]
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            return BASE
        self.fail(args)

    def idea(self, actor, op, **fields):
        ws = dict(id="ws-1", name="Agent Manager")
        if op == "health":
            return dict(workstream=ws, workers=self.workers, problems=[], prReviewWake=True, activitySeq=self.activity_seq)
        if op == "dispatch":
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent="reviewer")
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def test_skips_unchanged_wake_and_wakes_on_state_or_activity_change(self):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=False,
                             head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[A] = [edit("server/worker.ts", "const a = 1;", "const a = 2;")]

        with patch.object(review, "current_identity", return_value={
            "agent": {"id": "impl", "place": "worker"}, "workstream": {"id": "ws-1", "name": "Agent Manager"}, "idea": {"id": "src"},
        }):
            self.cli("attest", "codex", "1", "--idea", "src")

        # First wake processes PR #1 and records wake_state digest
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 1)
        self.api_calls.clear()

        # Immediate second wake with identical state skips per-PR checks and account check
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


if __name__ == "__main__":
    unittest.main()
