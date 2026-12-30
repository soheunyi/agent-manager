"""Test the exact two-parent candidate outside the review lock and live profile."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request

import pr_review as review

ROOT = Path(__file__).resolve().parents[3]


class MainMoved(ValueError):
    """main is no longer the tip that was read. Retry on a later pass; not a failure."""


class CandidateFailure(ValueError):
    """A refused head or unsuccessful local merge."""


class CheckFailure(RuntimeError):
    """Only runner-owned labels and process status may cross the temp directory boundary."""


@contextmanager
def stage(name):
    try:
        yield
    except (MainMoved, CheckFailure):
        raise
    except CandidateFailure as err:
        reason = "head-changed" if err.args == ("head changed",) else "merge-failed"
        raise CheckFailure(f"candidate {reason}") from None
    except Exception as err:
        if isinstance(err, (subprocess.TimeoutExpired, TimeoutError)):
            reason = "timeout"
        elif isinstance(err, subprocess.CalledProcessError):
            rc = err.returncode
            reason = f"signal={-rc}" if rc < 0 else f"exit={rc}"
        elif isinstance(err, OSError):
            reason = "io-error"
        elif isinstance(err, ValueError):
            reason = "invalid"
        else:
            reason = "error"
        raise CheckFailure(f"{name} {reason}") from None


def failure_detail(err):
    # No exception messages, command lines, test paths, or purported diagnostics
    # from candidate output. Validate even our own labels at the storage boundary.
    if type(err) is CheckFailure and len(err.args) == 1 and type(err.args[0]) is str:
        detail = err.args[0]
        if re.fullmatch(
            r"(?:workspace|candidate|dependencies|typecheck|build|vitest|python(?:#[1-9][0-9]{0,5})?|startup) "
            r"(?:exit=[1-9][0-9]{0,2}|signal=[1-9][0-9]?|timeout|io-error|invalid|error|"
            r"manifest-changed|early-stop|probe-failed|merge-failed|head-changed)", detail
        ):
            return detail
    return "integration error"


def isolated(root, repo, home, args, log, timeout=300, smoke=False):
    # PR code gets no parent credentials, live HOME, Herdr socket or writable
    # shared checkout. Keep local HTTP fixtures usable. No unsandboxed fallback.
    if sys.platform != "darwin":
        raise RuntimeError("macOS integration runner required")
    # The fake scheduler uses /usr/bin/mktemp with a fixed PATH. Darwin
    # chooses its user temp directory even with TMPDIR set.
    tmp = Path(subprocess.check_output(["/usr/bin/getconf","DARWIN_USER_TEMP_DIR"],text=True, stderr=subprocess.DEVNULL).strip()).resolve()
    if not re.fullmatch(r"/private/var/folders/[a-zA-Z0-9_/.-]+/T",str(tmp)):
        raise RuntimeError("unexpected Darwin temp directory")
    profile = f"""(version 1)
    (allow default)
    (deny file-write*)
    (allow file-write* (subpath {json.dumps(str(root))}) (literal "/dev/null") (literal "/dev/tty"))
    (allow file-write* (regex #"^/private/tmp/(am-relay-index-|am-jobs-|am-auth-path-|huba-)[^/][^/][^/][^/][^/][^/](/|$)"))
    (allow file-write* (regex #"^{tmp}/tmp[.]{"[a-zA-Z0-9]"*10}$"))
    (deny file-read-data (subpath "/Users") (subpath "/Volumes"))
    (deny network*)
    (allow network* (regex #"^/private/tmp/am-auth-path-[^/][^/][^/][^/][^/][^/]/herdr.sock$"))
    (allow network* (local ip "localhost:*") (remote ip "localhost:*") (subpath {json.dumps(str(root))}))
    (deny process-exec (literal "/usr/bin/osascript"))
    (deny mach-lookup (global-name "com.apple.securityd"))"""
    env = dict(PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin",
               HOME=str(home), TMPDIR=str(root)+"/", CI="1", LANG="en_US.UTF-8",
               GIT_CONFIG_NOSYSTEM="1", AM_HERDR_SOCKET=str(home/"absent.sock"))
    if smoke:
        env["AM_PORT"] = "0"
    with os.fdopen(os.open(log, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), "wb") as stream:
        child = subprocess.Popen(["/usr/bin/sandbox-exec", "-p", profile, *args],
                                 cwd=repo, env=env, start_new_session=True,
                                 stdout=stream, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        try:
            if smoke:
                deadline = time.monotonic()+25
                while time.monotonic() < deadline and child.poll() is None:
                    match = re.search(rb"agent-manager on http://127\.0\.0\.1:(\d+)/", log.read_bytes())
                    if match:
                        port = int(match[1])
                        token = (home/".config/agent-manager/token").read_text().strip()
                        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/snapshot",
                                                     headers={"Authorization": "Bearer "+token})
                        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=10) as r:
                            if r.status == 200 and isinstance(json.load(r)["agents"], list):
                                return
                        break
                    time.sleep(.2)
                if child.returncode is None:
                    raise CheckFailure("startup timeout" if time.monotonic() >= deadline else "startup probe-failed")
                if child.returncode == 0:
                    raise CheckFailure("startup early-stop")
                raise subprocess.CalledProcessError(child.returncode, args)
            rc = child.wait(timeout)
            if rc:
                raise subprocess.CalledProcessError(rc, args)
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()


def checks(root, repo):
    with stage("dependencies"):
        home = root/"h"
        home.mkdir(mode=0o700)
        # Only reuse the installed dependency graph when its manifest and lock match.
        for name in ("package.json", "package-lock.json"):
            if (repo/name).read_bytes() != (ROOT/name).read_bytes():
                raise CheckFailure("dependencies manifest-changed")
        modules = (ROOT/"node_modules").resolve(strict=True)
        shutil.copytree(modules, repo/"node_modules", symlinks=True,
                        ignore=lambda src, names: {".vitest-cache", ".vite", ".vite-temp", "node_modules"}
                        if Path(src) == modules else set())
    # The index identifies the selected command without trusting a PR-controlled filename.
    # The root recovery CLI fixture is driven by Vitest with three required arguments.
    with stage("python"):
        tests = [p for p in sorted((repo/"test").glob("*.py")) if p.name != "pr_review_root_recovery.py"]
    for name, args in (("typecheck", ["npm","run","typecheck"]), ("build", ["npm","run","build"]),
                       ("vitest", ["npm","test","--","--testTimeout=30000"]),
                       *((f"python#{i}", ["python3","-B",str(test)]) for i,test in enumerate(tests, 1))):
        with stage(name):
            isolated(root,repo,home,args,root/"check.log",timeout=600)
    with stage("startup"):
        smoke = root/"smoke"
        smoke.mkdir(mode=0o700)
        isolated(root,repo,smoke,["node","server/main.ts"],root/"start.log",smoke=True)


def candidate(repo, remote, number, base, head):
    # Build the merge locally on the current tip of main. GitHub's prepared
    # refs/pull/N/merge and the PR's base.sha can lag main by several merges,
    # and the merge API always merges onto the current main.
    def git(*args):
        return subprocess.check_output(["git","-c","core.hooksPath=/dev/null","-c","user.name=agent-manager",
                                        "-c","user.email=agent-manager@localhost","-c","commit.gpgsign=false",*args],
                                       cwd=repo, text=True, timeout=120, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL).strip()

    git("init","-q")
    git("fetch","-q","--no-tags",remote,"+refs/heads/main:refs/remotes/c/main",
        f"+refs/pull/{number}/head:refs/remotes/c/head")
    if git("rev-parse","refs/remotes/c/main") != base:
        raise MainMoved("main moved")
    if git("rev-parse","refs/remotes/c/head") != head:
        raise CandidateFailure("head changed")
    git("checkout","-q","--detach",base)
    try:
        git("merge","-q","--no-ff","--no-edit",head)
    except subprocess.CalledProcessError:
        raise CandidateFailure("merge conflict") from None
    if git("show","-s","--format=%P","HEAD").split() != [base,head]:
        raise ValueError("integration parents changed")
    tree = git("rev-parse","HEAD^{tree}")
    if not review.SHA.fullmatch(tree):
        raise ValueError("invalid integration tree")
    return tree


def integrate(number, base, head):
    with stage("workspace"), tempfile.TemporaryDirectory(prefix="m",dir="/private/tmp") as name:
        root = Path(name)
        repo = root/"repo"
        repo.mkdir()
        with stage("candidate"):
            tree = candidate(repo,f"git@github.com:{review.current_name()}.git",number,base,head)
        checks(root,repo)
        return tree
