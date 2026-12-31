"""Run in the disposable macOS job. Do not publish candidate output or credentials."""
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request


def inventory():
    # Match vitest.config.ts and the server's top-level Python discovery.
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "test"])
    paths = [Path(os.fsdecode(p)) for p in tracked.split(b"\0") if p]
    vitest = {p.absolute() for p in paths if p.name.endswith(".test.ts")}
    python = sorted(p for p in paths if p.parent == Path("test") and p.suffix == ".py")
    fixture = Path("test/pr_review_root_recovery.py")
    if fixture in python:
        if Path("test/pr-review-root-recovery.test.ts").absolute() not in vitest:
            sys.exit("Missing Vitest driver for the root recovery CLI fixture")
        python.remove(fixture)
    if not vitest or not python:
        sys.exit("Missing test inventory")
    return vitest, python


def run(stage, args):
    start = time.monotonic()
    try:
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.STDOUT, timeout=600)
    except subprocess.TimeoutExpired:
        sys.exit(f"{stage} timeout")
    print(f"{stage} exit={result.returncode} seconds={time.monotonic()-start:.2f}", flush=True)
    return result.returncode


def verify_vitest(expected, report, rc):
    try:
        with report.open() as stream:
            data = json.load(stream)
        files = data["testResults"]
        actual = {Path(f["name"]) for f in files}
        counts = [data[k] for k in ("numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests")]
        if not all(type(n) is int and n >= 0 for n in counts):
            sys.exit("Invalid Vitest counts")
        print("Vitest files, passed, failed, skipped, todo:", len(files), *counts, flush=True)
        for f in files:
            path = Path(f["name"])
            if f["status"] == "failed" and path in expected:
                name = str(path.relative_to(Path.cwd()))
                if re.fullmatch(r"test/[A-Za-z0-9_./-]+\.test\.ts", name):
                    print("Failed file:", name)
        if rc or data["success"] is not True or counts[1] or not counts[0]:
            sys.exit("Vitest failed")
        if actual != expected or len(files) != len(expected) or any(f["status"] != "passed" for f in files):
            sys.exit("Incomplete Vitest file coverage")
    except (OSError, ValueError, TypeError, KeyError):
        sys.exit("Missing or invalid Vitest report")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def startup(home):
    with tempfile.TemporaryFile() as log:
        child = subprocess.Popen(["node", "server/main.ts"], start_new_session=True,
                                 env=dict(os.environ, HOME=str(home), AM_PORT="0"),
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic()+25
            while child.poll() is None and time.monotonic() < deadline:
                match = re.search(rb"agent-manager on http://127\.0\.0\.1:(\d{1,5})/", os.pread(log.fileno(), 65536, 0))
                if match:
                    token = (home/".config/agent-manager/token").read_text().strip()
                    if not token:
                        sys.exit("Missing temporary startup credential")
                    url = f"http://127.0.0.1:{int(match[1])}/api/snapshot"
                    req = urllib.request.Request(url, headers={"Authorization": "Bearer "+token})
                    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
                    with opener.open(req, timeout=10) as reply:
                        if reply.status == 200 and isinstance(json.load(reply)["agents"], list):
                            print("Authenticated startup passed")
                            return
                    sys.exit("Invalid startup response")
                time.sleep(.2)
            sys.exit("Startup timeout" if child.poll() is None else "Server stopped early")
        except Exception:
            sys.exit("Startup probe failed")
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()


def main(home):
    vitest, python = inventory()
    for name, args in [
        ("dependencies", ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"]),
        ("typecheck", ["npm", "run", "typecheck"]),
        ("build", ["npm", "run", "build"]),
    ]:
        if run(name, args):
            sys.exit(1)
    with tempfile.TemporaryDirectory() as tmp:
        report = Path(tmp)/"vitest.json"
        rc = run("vitest", ["npm", "test", "--", "--testTimeout=30000", "--reporter=json", f"--outputFile={report}"])
        verify_vitest(vitest, report, rc)
    for i, test in enumerate(python, 1):
        if run(f"python {i}/{len(python)}", ["python3", "-B", str(test.absolute())]):
            sys.exit(1)
    startup(home)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
