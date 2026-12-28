"""Test the exact two-parent candidate outside the review lock and live profile."""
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


def isolated(root, repo, home, args, log, timeout=300, smoke=False):
    # PR code gets no parent credentials, live HOME, Herdr socket or writable
    # shared checkout. Keep local HTTP fixtures usable. No unsandboxed fallback.
    if sys.platform != "darwin":
        raise RuntimeError("macOS integration runner required")
    # The fake scheduler uses /usr/bin/mktemp with a fixed PATH. Darwin
    # chooses its user temp directory even with TMPDIR set.
    tmp = Path(subprocess.check_output(["/usr/bin/getconf","DARWIN_USER_TEMP_DIR"],text=True).strip()).resolve()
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
                raise RuntimeError("isolated server startup failed")
            if child.wait(timeout):
                raise RuntimeError("failed: "+" ".join(args))
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()


def checks(root, repo):
    home = root/"h"
    home.mkdir(mode=0o700)
    # Only reuse the installed dependency graph when its manifest and lock match.
    for name in ("package.json", "package-lock.json"):
        if (repo/name).read_bytes() != (ROOT/name).read_bytes():
            raise RuntimeError("dependency graph changed; separate integration required")
    modules = (ROOT/"node_modules").resolve(strict=True)
    shutil.copytree(modules, repo/"node_modules", symlinks=True,
                    ignore=lambda src, names: {".vitest-cache", ".vite", ".vite-temp", "node_modules"}
                    if Path(src) == modules else set())
    # The root recovery CLI fixture is driven by Vitest with three required arguments.
    for args in (["npm","run","typecheck"], ["npm","run","build"], ["npm","test","--","--testTimeout=30000"],
                 *(["python3","-B",str(test)] for test in sorted((repo/"test").glob("*.py"))
                   if test.name!="pr_review_root_recovery.py")):
        isolated(root,repo,home,args,root/"check.log",timeout=600)
    smoke = root/"smoke"
    smoke.mkdir(mode=0o700)
    isolated(root,repo,smoke,["node","server/main.ts"],root/"start.log",smoke=True)


class MainMoved(ValueError):
    """main is no longer the tip that was read. Retry on a later pass; not a failure."""


def candidate(repo, remote, number, base, head):
    # Build the merge locally on the current tip of main. GitHub's prepared
    # refs/pull/N/merge and the PR's base.sha can lag main by several merges,
    # and the merge API always merges onto the current main.
    def git(*args):
        return subprocess.check_output(["git","-c","core.hooksPath=/dev/null","-c","user.name=agent-manager",
                                        "-c","user.email=agent-manager@localhost","-c","commit.gpgsign=false",*args],
                                       cwd=repo, text=True, timeout=120, stdin=subprocess.DEVNULL).strip()

    git("init","-q")
    git("fetch","-q","--no-tags",remote,"+refs/heads/main:refs/remotes/c/main",
        f"+refs/pull/{number}/head:refs/remotes/c/head")
    if git("rev-parse","refs/remotes/c/main") != base:
        raise MainMoved("main moved")
    if git("rev-parse","refs/remotes/c/head") != head:
        raise ValueError("head changed")
    git("checkout","-q","--detach",base)
    try:
        git("merge","-q","--no-ff","--no-edit",head)
    except subprocess.CalledProcessError:
        raise ValueError("merge conflict") from None
    if git("show","-s","--format=%P","HEAD").split() != [base,head]:
        raise ValueError("integration parents changed")
    tree = git("rev-parse","HEAD^{tree}")
    if not review.SHA.fullmatch(tree):
        raise ValueError("invalid integration tree")
    return tree


def integrate(number, base, head):
    with tempfile.TemporaryDirectory(prefix="m",dir="/private/tmp") as name:
        root = Path(name)
        repo = root/"repo"
        repo.mkdir()
        # GitHub redirects git after a rename. The exact base and head stop a different repository.
        tree = candidate(repo,f"git@github.com:{review.REPO}.git",number,base,head)
        checks(root,repo)
        return tree
