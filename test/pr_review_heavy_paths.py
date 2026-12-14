"""Regression tests for heavy-tier PR review classification of server/dispatch/ modules."""
from contextlib import ExitStack
from pathlib import Path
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
    def dispatch_for_files(self, changed_files):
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

            def fake_idea(actor, op, **fields):
                self.assertEqual(op, "dispatch")
                dispatched.append(fields)
                return {"decision": "fresh-session", "agent": "reviewer-1"}

            stack.enter_context(patch.object(review, "gh", return_value="\n".join(changed_files)))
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
                payload = self.dispatch_for_files(["README.md", module])
                self.assertEqual(payload["tier"], "heavy")
                self.assertEqual(payload["tierReason"], f"Review changes to {module}")

    def test_barrel_and_nested_dispatch_paths_trigger_heavy_review(self):
        for path in ("server/dispatch.ts", "server/dispatch/future.ts", "server/dispatch/nested/helper.ts"):
            with self.subTest(path=path):
                payload = self.dispatch_for_files([path])
                self.assertEqual(payload["tier"], "heavy")
                self.assertEqual(payload["tierReason"], f"Review changes to {path}")

    def test_non_heavy_and_prefix_lookalike_paths_stay_light(self):
        for changed in (
            ["README.md", "web/App.tsx"],
            ["server/dispatcher.ts", "server/dispatchNotes.md"],
        ):
            with self.subTest(changed=changed):
                payload = self.dispatch_for_files(changed)
                self.assertEqual(payload["tier"], "light")
                self.assertNotIn("tierReason", payload)


if __name__ == "__main__":
    unittest.main()
