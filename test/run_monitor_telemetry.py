"""Tests for pr_review.py event ledger and status --timing (Split A)."""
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


def edit(path, before="old", after="new", **fields):
    return dict(dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                     patch=f"@@ -1 +1 @@\n-{before}\n+{after}"), **fields)


class RunMonitorTelemetryTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.pulls = {}
        self.diffs = {}
        self.comments = {}
        self.dispatches = []
        self.deliveries = {}
        self.worker_runs = []
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        stack.enter_context(patch.object(review, "fetch_worker_runs", side_effect=lambda: list(self.worker_runs)))
        self.output = io.StringIO()
        stack.enter_context(contextlib.redirect_stdout(self.output))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))

    def api(self, path, pages=False):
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
        result = dict(user={"login": review.OWNER}, body=json.loads(body)["body"],
                      html_url=f"https://example.test/{number}/{len(comments)}")
        comments.append(result)
        return json.dumps(result)

    def idea(self, actor, op, **fields):
        ws = dict(id="ws-1", name="Agent Manager")
        if op == "health":
            return dict(workstream=ws, workers=[], problems=[], prReviewWake=True)
        if op == "list":
            return dict(workstream=ws, agents=[
                dict(id="main", place="main", idea=None, reach={"via": "queue"}),
                dict(id="owner", place="idea", idea="src", reach={"via": "queue"}),
                dict(id="impl", place="worker", idea="src", reach={"via": "herdr"}),
            ])
        if op == "dispatch":
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent="reviewer")
        if op == "review-delivery":
            self.deliveries[fields["reviewKey"]] = fields
            return {"status": "delivered"}
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def test_events_lifecycle_and_status_timing(self):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=False,
                             head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[A] = [edit("server/worker.ts", "const a = 1;", "const a = 2;")]

        with patch.object(review, "current_identity", return_value={
            "agent": {"id": "impl", "place": "worker"}, "workstream": {"id": "ws-1", "name": "Agent Manager"}, "idea": {"id": "src"},
        }):
            self.cli("open", "codex", "--idea", "src", "--", "--title", "test")

        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket_a = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket_a)
        body_path = self.root / "rev.txt"
        body_path.write_text("No findings\n\nAll checks passed.")
        self.cli("finish", ticket_a, "--body-file", str(body_path))
        self.cli("wake", "--actor", "coord")

        # Merging a subsequent head records merged event once
        self.pulls[1]["head"]["sha"] = B
        self.pulls[1]["state"] = "closed"
        self.pulls[1]["merged"] = True
        with review.ledger() as db:
            db.execute("insert into heads(pr,sha,base,author,idea,state,ticket,body) values(1,?,?, 'codex','src','ready','tkt-b','No findings')",
                       (B, BASE))
            job_b = db.execute("select * from heads where pr=1 and sha=?", (B,)).fetchone()
            review.publish(db, job_b)
            review.publish(db, job_b)
            evs = [r["event"] for r in db.execute("select event from events where pr=1 order by rowid").fetchall()]
        self.assertEqual(evs, [
            "opened", "head_seen", "review_dispatched", "review_begin", "review_finish", "published", "merged",
        ])

        self.worker_runs = [
            {"id": 1, "label": f"review-pr-1-{ticket_a}", "task": "Review PR #1", "dispatchedAt": 1000, "endedAt": 5000, "durationMs": 4000},
            {"id": 2, "label": f"fix-pr-1-{A}", "task": "Fix PR #1", "dispatchedAt": 6000, "endedAt": 9000, "durationMs": 3000},
        ]
        before = self.output.tell()
        self.cli("status", "--timing")
        timing_out = self.output.getvalue()[before:]
        self.assertIn("PR #1:", timing_out)
        self.assertIn("worker_runs=2 runs (7.0s)", timing_out)


if __name__ == "__main__":
    unittest.main()
