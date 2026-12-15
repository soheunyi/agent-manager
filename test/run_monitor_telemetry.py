"""Tests for pr_review.py event ledger and status --timing (Split A)."""
import contextlib
import http.server
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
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
        self.closed_pulls = {}
        self.diffs = {}
        self.comments = {}
        self.dispatches = []
        self.deliveries = {}
        self.ws_id = "ws-1"
        self.worker_runs_res = ([], True, False)
        self._real_fetch = review.fetch_worker_runs
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        stack.enter_context(patch.object(review, "resolve_workstream_id", side_effect=lambda: self.ws_id))
        stack.enter_context(patch.object(review, "fetch_worker_runs", side_effect=lambda ws=None: self.worker_runs_res))
        self.output = io.StringIO()
        stack.enter_context(contextlib.redirect_stdout(self.output))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))

    def api(self, path, pages=False):
        if path == "user":
            return {"login": review.OWNER}
        if "/pulls?" in path:
            if "state=closed" in path:
                return [p for p in self.closed_pulls.values() if p.get("state") == "closed"]
            return list(self.pulls.values())
        if "/issues/" in path:
            return self.comments.get(int(path.split("/")[-2]), [])
        if "/pulls/" in path:
            num = int(path.rsplit("/", 1)[1])
            return self.pulls.get(num) or self.closed_pulls[num]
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
        ws = dict(id=self.ws_id, name="Agent Manager")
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

    def test_events_lifecycle_post_publish_merge_and_created_at_attest(self):
        # Delayed attestation records GitHub PR's created_at timestamp
        self.closed_pulls[42] = dict(
            number=42, user={"login": review.OWNER}, state="open", draft=False,
            created_at="2026-12-01T00:00:00Z", merged_at="2026-12-02T12:00:00Z",
            head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean",
        )
        self.pulls[42] = dict(self.closed_pulls[42])
        self.diffs[A] = [edit("server/worker.ts", "const a = 1;", "const a = 2;")]

        with patch.object(review, "current_identity", return_value={
            "agent": {"id": "impl", "place": "worker"}, "workstream": {"id": self.ws_id, "name": "Agent Manager"}, "idea": {"id": "src"},
        }):
            self.cli("attest", "codex", "42", "--idea", "src")

        expected_created_ms = review.parse_iso_ms("2026-12-01T00:00:00Z")
        with review.ledger() as db:
            opened_ev = db.execute("select at_ms from events where pr=42 and event='opened'").fetchone()
            self.assertEqual(opened_ev["at_ms"], expected_created_ms)

        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket_a = db.execute("select ticket from heads where pr=42 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket_a)
        body_path = self.root / "rev.txt"
        body_path.write_text("No findings\n\nAll checks passed.")
        self.cli("finish", ticket_a, "--body-file", str(body_path))
        self.cli("wake", "--actor", "coord")

        # After review is published ('done'), PR merges on GitHub and vanishes from open pulls list
        del self.pulls[42]
        self.closed_pulls[42]["state"] = "closed"
        self.closed_pulls[42]["merged"] = True
        self.cli("wake", "--actor", "coord")

        expected_merged_ms = review.parse_iso_ms("2026-12-02T12:00:00Z")
        with review.ledger() as db:
            evs = db.execute("select event, at_ms from events where pr=42 order by rowid").fetchall()
        self.assertEqual([e["event"] for e in evs], [
            "opened", "head_seen", "review_dispatched", "review_begin", "review_finish", "published", "merged",
        ])
        self.assertEqual(evs[-1]["at_ms"], expected_merged_ms)

        # Scope workstream and exact PR number boundary (exclude PR #420 and other workstreams)
        self.worker_runs_res = ([
            {"id": 1, "workstreamId": self.ws_id, "label": f"review-pr-42-{ticket_a}", "task": "Review PR #42", "durationMs": 4000},
            {"id": 2, "workstreamId": self.ws_id, "label": f"fix-pr-42-{A}", "task": "Fix PR #42", "durationMs": 3000},
            {"id": 3, "workstreamId": self.ws_id, "label": "review-pr-420-other", "task": "Review PR #420", "durationMs": 9000},
            {"id": 4, "workstreamId": "ws-other", "label": "impl-other", "task": "Review PR #42", "durationMs": 5000},
        ], True, False)
        before = self.output.tell()
        self.cli("status", "--timing")
        timing_out = self.output.getvalue()[before:]
        self.assertIn("PR #42:", timing_out)
        self.assertIn("worker_runs=2 runs (7.0s)", timing_out)
        self.assertNotIn("total_to_merge=-", timing_out)

    def test_grouped_review_labels_and_unavailable_worker_telemetry(self):
        # Two-PR grouped review: run label is review-pr-group-<token>, task text mentions only first PR
        with review.ledger() as db:
            db.execute("insert into heads(pr,sha,base,author,idea,state,ticket) values(10,?,?, 'codex','src','done','tok1.10')", (A, BASE))
            db.execute("insert into heads(pr,sha,base,author,idea,state,ticket) values(11,?,?, 'codex','src','done','tok1.11')", (B, BASE))
            review.record_event(db, 10, A, "opened", 1000)
            review.record_event(db, 11, B, "opened", 1000)

        self.worker_runs_res = ([
            {"id": 1, "workstreamId": self.ws_id, "label": "review-pr-group-tok1", "task": "Review each ticket independently... PR #10...", "durationMs": 6000},
        ], True, False)
        before = self.output.tell()
        self.cli("status", "--timing")
        out = self.output.getvalue()[before:]
        self.assertIn("PR #10:", out)
        self.assertIn("PR #11:", out)
        lines = {line.split(":")[0]: line for line in out.strip().splitlines()}
        self.assertIn("worker_runs=1 runs (6.0s)", lines["PR #10"])
        self.assertIn("worker_runs=1 runs (6.0s)", lines["PR #11"])

        # Unavailable server marks worker_runs=unavailable while preserving ledger timings
        self.worker_runs_res = ([], False, False)
        before = self.output.tell()
        self.cli("status", "--timing")
        out_unavail = self.output.getvalue()[before:]
        self.assertIn("worker_runs=unavailable", out_unavail)
        self.assertNotIn("worker_runs=0 runs", out_unavail)

    def test_fetch_worker_runs_paginates_across_pages(self):
        (self.root / "token").write_text("tok")
        seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self_h):
                seen.append(self_h.path)
                self_h.send_response(200)
                self_h.send_header("Content-Type", "application/json")
                self_h.end_headers()
                if "beforeId=10" in self_h.path:
                    self_h.wfile.write(json.dumps({"runs": [{"id": 5}], "nextBeforeId": None}).encode())
                else:
                    self_h.wfile.write(json.dumps({"runs": [{"id": 20}, {"id": 10}], "nextBeforeId": 10}).encode())

            def log_message(self_h, *args):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with patch.dict("os.environ", {"AM_PORT": str(srv.server_address[1])}):
                runs, avail, partial = self._real_fetch(self.ws_id)
                self.assertTrue(avail)
                self.assertFalse(partial)
                self.assertEqual([r["id"] for r in runs], [20, 10, 5])
                self.assertTrue(any("workstreamId=ws-1" in p and "beforeId=10" in p for p in seen))
        finally:
            srv.shutdown()
            srv.server_close()

        # Unavailable server after shutdown returns available=False
        with patch.dict("os.environ", {"AM_PORT": str(srv.server_address[1])}):
            runs, avail, partial = self._real_fetch(self.ws_id)
            self.assertFalse(avail)
            self.assertEqual(runs, [])


if __name__ == "__main__":
    unittest.main()
