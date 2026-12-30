"""Synthetic merge ledger and child statuses. No server, credentials, GitHub or real builds."""
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch, Mock

import server_merge as base
import pr_integration as runner


class Diagnostics(unittest.TestCase):
    def setUp(self):
        self.m = base.Merges()
        self.m.setUp()
        self.addCleanup(self.m.doCleanups)
        self.root = self.m.h.root
        self.logs = []
        self.calls = []
        (self.root/"node_modules").mkdir()
        for name in ("package.json", "package-lock.json"):
            (self.root/name).write_text("{}")

    def prepare(self, repo, *args):
        for name in ("package.json", "package-lock.json"):
            (repo/name).write_text("{}")
        (repo/"test").mkdir()
        for name in ("a.py", "pr_review_root_recovery.py", "z-private.py"):
            (repo/"test"/name).touch()
        return base.TREE

    def run_checks(self, fail=0, error=None):
        # Keep even the integration tempdir inside the fixture's writable root.
        make_dir = tempfile.TemporaryDirectory
        def fake_process(args, **kw):
            self.calls.append(args[3:])
            self.logs.append(Path(kw["cwd"]).parent)
            kw["stdout"].write(b"FAIL test/private.test.ts TOKEN=private /Users/private\n")
            child = Mock(pid=123, returncode=0)
            if len(self.calls) == fail and error:
                child.wait.side_effect = [error, 0]
            else:
                child.wait.return_value = 2 if len(self.calls) == fail else 0
            child.poll.return_value = 0
            return child

        with patch.object(base.merge, "integrate", runner.integrate), \
             patch.object(runner, "ROOT", self.root), \
             patch.object(runner, "candidate", side_effect=self.prepare), \
             patch.object(base.r, "current_name", return_value="example/test"), \
             patch.object(tempfile, "TemporaryDirectory", side_effect=lambda **kw: make_dir(dir=self.root)), \
             patch.object(runner.sys, "platform", "darwin"), \
             patch.object(subprocess, "check_output", return_value="/private/var/folders/ab/cd/T"), \
             patch.object(subprocess, "Popen", side_effect=fake_process), \
             patch.object(runner.os, "killpg"):
            base.merge.run(self.m.actor)
        self.assertTrue(self.logs)
        self.assertFalse(any(root.exists() for root in self.logs))
        self.assertNotIn("private", str(self.m.notices))

    def failed(self, expected):
        row = self.m.row()  # reopens the on-disk fixture after cleanup
        self.assertEqual((row["pr"], row["head"], row["base"]), (1, base.HEAD, base.BASE))
        self.assertEqual((row["state"], row["detail"]), ("failed", expected))
        self.assertFalse(self.m.calls)
        self.assertEqual(len(self.m.notices), 1)

    def test_vitest_failure_persists_only_status(self):
        self.run_checks(3)
        self.failed("vitest exit=2")
        self.assertEqual(self.calls[-1], ["npm","test","--","--testTimeout=30000"])
        base.merge.run(self.m.actor)
        self.failed("vitest exit=2")

    def test_python_index_excludes_cli_fixture_and_does_not_emit_names(self):
        self.run_checks(5)
        self.failed("python#2 exit=2")
        self.assertEqual(Path(self.calls[-1][-1]).name, "z-private.py")

    def test_timeout_discards_command_and_output(self):
        self.run_checks(2, subprocess.TimeoutExpired("private", 600, output=b"private"))
        self.failed("build timeout")

    def test_startup_exited_without_becoming_ready(self):
        self.run_checks()
        self.failed("startup early-stop")

    def test_diagnostic_error_still_blocks(self):
        with patch.object(base.merge, "failure_detail", side_effect=OSError("private")):
            self.run_checks(1)
        self.failed("integration error")

    def test_untrusted_messages_never_become_detail(self):
        for err in (RuntimeError("vitest exit=2"), runner.CheckFailure("build exit=1\nprivate"),
                    runner.CheckFailure("private timeout"), runner.CheckFailure("startup exit=1 /private")):
            self.assertEqual(runner.failure_detail(err), "integration error")
        for err, reason in ((OSError("private"), "io-error"),
                            (subprocess.CalledProcessError(-9, "private"), "signal=9")):
            with self.assertRaises(runner.CheckFailure) as raised:
                with runner.stage("typecheck"):
                    raise err
            self.assertEqual(runner.failure_detail(raised.exception), "typecheck " + reason)

    def test_manifest_mismatch_never_launches(self):
        with tempfile.TemporaryDirectory() as name, patch.object(runner, "ROOT", self.root):
            root = Path(name)
            (root/"package.json").write_text("private")
            with patch.object(runner, "isolated") as launch, self.assertRaises(runner.CheckFailure) as caught:
                runner.checks(root, root)
            launch.assert_not_called()
            self.assertEqual(runner.failure_detail(caught.exception), "dependencies manifest-changed")

    def test_main_move_is_not_reclassified(self):
        with self.assertRaises(runner.MainMoved):
            with runner.stage("workspace"), runner.stage("candidate"):
                raise runner.MainMoved("test")

    def test_success_preserves_check_order_and_merge_receipt(self):
        with patch.object(runner, "isolated") as check:
            # Here the fixture supplies success even for the startup probe.
            def passed(root, repo, home, args, log, **kw):
                self.logs.append(root)
                self.calls.append(args)
            check.side_effect = passed
            self.run_checks()
        self.assertEqual([args[:2] for args in self.calls], [
            ["npm","run"], ["npm","run"], ["npm","test"], ["python3","-B"],
            ["python3","-B"], ["node","server/main.ts"]])
        self.assertEqual([args[-1] for args in self.calls[:2]], ["typecheck", "build"])
        self.assertEqual(self.m.row()["detail"], base.COMMIT)
        self.assertEqual(self.m.row()["state"], "merged")
        self.assertEqual(len(self.m.calls), 1)


if __name__ == "__main__":
    unittest.main()
