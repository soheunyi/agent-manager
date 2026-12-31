"""Small synthetic checks for the hosted job. Never run the repository suite here."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

src = Path(__file__).resolve().parents[1]/".github/scripts/check_candidate.py"
spec = importlib.util.spec_from_file_location("candidate", src)
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)


class Candidate(unittest.TestCase):
    def test_inventory_follows_tracked_files(self):
        files = b"test/z.py\0test/nested/helper.py\0test/a.py\0test/feature/a.test.ts\0"
        with patch.object(ci.subprocess, "check_output", return_value=files):
            self.assertEqual(ci.inventory(), ({Path("test/feature/a.test.ts").absolute()},
                                              [Path("test/a.py"), Path("test/z.py")]))
        files += b"test/pr_review_root_recovery.py\0"
        with patch.object(ci.subprocess, "check_output", return_value=files), self.assertRaises(SystemExit):
            ci.inventory()
        with patch.object(ci.subprocess, "check_output", return_value=files+b"test/pr-review-root-recovery.test.ts\0"):
            self.assertEqual(len(ci.inventory()[1]), 2)

    def test_vitest_requires_process_and_complete_report(self):
        file = Path("test/example.test.ts").absolute()
        row = dict(name=str(file), status="passed", message="private")
        report = dict(testResults=[row], numPassedTests=2, numPendingTests=1, numTodoTests=0,
                      numFailedTests=0, success=True)
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(output):
            path = Path(tmp)/"result"
            with self.assertRaises(SystemExit):
                ci.verify_vitest({file}, path, 0)
            for rc, change in [(1, {}), (0, dict(success=False)), (0, dict(testResults=[])),
                               (0, dict(testResults=[row, row])), (0, dict(numFailedTests=1)),
                               (0, dict(testResults=[dict(row, name="private", status="failed")]))]:
                path.write_text(json.dumps(dict(report, **change)))
                with self.assertRaises(SystemExit):
                    ci.verify_vitest({file}, path, rc)
            path.write_text(json.dumps(report))
            ci.verify_vitest({file}, path, 0)
        self.assertNotIn("private", output.getvalue())

    def test_failed_stage_stops_later_checks(self):
        with patch.object(ci, "inventory", return_value=({Path("a")}, [Path("b.py")])), \
             patch.object(ci, "verify_vitest"), patch.object(ci, "startup") as probe:
            for i in (0, 1, 2, 4):
                with patch.object(ci, "run", side_effect=[0]*i+[1]) as run, self.assertRaises(SystemExit):
                    ci.main(Path("."))
                self.assertEqual(run.call_count, i+1)
                probe.assert_not_called()

    def test_temporary_auth_and_probe_cleanup(self):
        child = Mock(pid=1234)
        child.poll.return_value = None

        def launch(*args, **kw):
            kw["stdout"].write(b"agent-manager on http://127.0.0.1:4123/")
            kw["stdout"].flush()
            return child

        with tempfile.TemporaryDirectory() as tmp, patch.object(ci.subprocess, "Popen", launch), \
             patch.object(ci.urllib.request, "build_opener") as opener, patch.object(ci.os, "killpg") as kill:
            token = Path(tmp)/".config/agent-manager/token"
            token.parent.mkdir(parents=True)
            token.write_text("fixture")
            reply = opener.return_value.open.return_value.__enter__.return_value
            reply.status = 200
            reply.read.return_value = b"{}"
            with self.assertRaises(SystemExit):
                ci.startup(Path(tmp))
            reply.read.return_value = b'{"agents":[]}'
            ci.startup(Path(tmp))
            req = opener.return_value.open.call_args.args[0]
            self.assertEqual(req.full_url, "http://127.0.0.1:4123/api/snapshot")
            self.assertEqual(req.get_header("Authorization"), "Bearer fixture")
            self.assertEqual(kill.call_count, 2)
            self.assertEqual(child.wait.call_count, 2)


if __name__ == "__main__":
    unittest.main()
