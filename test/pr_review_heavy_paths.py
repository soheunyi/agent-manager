"""Regression tests for heavy-tier PR review classification of server/dispatch/ modules."""
from contextlib import ExitStack
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "plugin/skills/agent-manager"))
import pr_review as review

HEAD_SHA = "a" * 40
BASE_SHA = "b" * 40


class HeavyPathClassificationTests(unittest.TestCase):
    def dispatch_for_compare(self, file_records):
        """Run pr_review.dispatch() against a GitHub-shaped compare payload using its real --jq filter."""
        compare_payload = {"files": file_records}
        with ExitStack() as stack:
            stack.enter_context(patch.object(review, "ROOT", Path(stack.enter_context(tempfile.TemporaryDirectory()))))
            db = stack.enter_context(review.ledger())
            review.record(db, 122, "codex", "idea-1", "worker-1")
            db.execute(
                "insert into heads(pr, sha, base, author, idea, state) values(?,?,?,?,?,'pending')",
                (122, HEAD_SHA, BASE_SHA, "codex", "idea-1"),
            )
            job = db.execute("select * from heads where pr=122 and sha=?", (HEAD_SHA,)).fetchone()
            dispatched = []

            def fake_gh(*args, body=None):
                self.assertEqual(args[:3], ("api", "--hostname", "github.com"))
                self.assertEqual(args[3], f"repos/{review.REPO}/compare/{BASE_SHA}...{HEAD_SHA}")
                self.assertEqual(args[4], "--jq")
                return subprocess.check_output(
                    ["jq", "-r", args[5]],
                    input=json.dumps(compare_payload),
                    text=True,
                ).strip()

            def fake_idea(actor, op, **fields):
                self.assertEqual(op, "dispatch")
                dispatched.append(fields)
                return {"decision": "fresh-session", "agent": "reviewer-1"}

            stack.enter_context(patch.object(review, "gh", side_effect=fake_gh))
            stack.enter_context(patch.object(review, "idea", side_effect=fake_idea))
            review.dispatch(db, job, "coordinator")
            self.assertEqual(len(dispatched), 1)
            return dispatched[0]

    def test_every_split_dispatch_module_triggers_heavy_review(self):
        split_modules = sorted(
            p.relative_to(REPO_ROOT).as_posix()
            for p in (REPO_ROOT / "server/dispatch").glob("*.ts")
        )
        self.assertGreaterEqual(len(split_modules), 6)
        for module in split_modules:
            with self.subTest(module=module):
                payload = self.dispatch_for_compare([
                    {"filename": "README.md", "status": "modified"},
                    {"filename": module, "status": "modified"},
                ])
                self.assertEqual(payload["tier"], "heavy")
                self.assertEqual(payload["tierReason"], f"Review changes to {module}")

    def test_barrel_and_nested_dispatch_paths_trigger_heavy_review(self):
        for path in ("server/dispatch.ts", "server/dispatch/future.ts", "server/dispatch/nested/helper.ts"):
            with self.subTest(path=path):
                payload = self.dispatch_for_compare([{"filename": path, "status": "modified"}])
                self.assertEqual(payload["tier"], "heavy")
                self.assertEqual(payload["tierReason"], f"Review changes to {path}")

    def test_renames_out_of_or_into_heavy_paths_trigger_heavy_review(self):
        cases = [
            (
                "rename out of server/dispatch/",
                {"filename": "server/workQueue.ts", "previous_filename": "server/dispatch/queue.ts", "status": "renamed"},
                "server/dispatch/queue.ts",
            ),
            (
                "rename into server/dispatch/",
                {"filename": "server/dispatch/workQueue.ts", "previous_filename": "server/workQueue.ts", "status": "renamed"},
                "server/dispatch/workQueue.ts",
            ),
            (
                "rename out of exact heavy path",
                {"filename": "server/store.ts", "previous_filename": "server/registry.ts", "status": "renamed"},
                "server/registry.ts",
            ),
        ]
        for label, record, expected_path in cases:
            with self.subTest(case=label):
                payload = self.dispatch_for_compare([
                    {"filename": "README.md", "status": "modified"},
                    record,
                ])
                self.assertEqual(payload["tier"], "heavy")
                self.assertEqual(payload["tierReason"], f"Review changes to {expected_path}")

    def test_non_heavy_and_prefix_lookalike_paths_stay_light(self):
        for records in (
            [{"filename": "README.md", "status": "modified", "previous_filename": None}, {"filename": "web/App.tsx", "status": "modified"}],
            [{"filename": "server/dispatchNotes.md", "previous_filename": "server/dispatcher.ts", "status": "renamed"}],
            [],
        ):
            with self.subTest(records=records):
                payload = self.dispatch_for_compare(records)
                self.assertEqual(payload["tier"], "light")
                self.assertNotIn("tierReason", payload)


if __name__ == "__main__":
    unittest.main()
