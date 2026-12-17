"""The server merges only what it tested: the PR on the current tip of main."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

import server_merge
from server_merge import BASE, HEAD, TREE, Merges, fixture, merge, r
import pr_integration

MOVED = fixture.C


class CurrentMain(Merges):
    def setUp(self):
        self.tip = BASE
        super().setUp()

    def api(self, path, pages=False):
        if path.endswith("/git/ref/heads/main"):
            return {"object": {"sha": self.tip}}
        if "/git/commits/" in path:
            return {"parents": [{"sha": self.tip}, {"sha": HEAD}], "tree": {"sha": TREE}}
        return self.h.api(path, pages)

    def test_integrates_on_current_main_not_the_pr_base(self):
        self.tip = MOVED
        merge.run(self.actor)
        self.assertEqual(self.checked, [(1, MOVED, HEAD)])
        self.assertEqual(self.calls, [dict(sha=HEAD, merge_method="merge")])
        self.assertEqual(self.row()["state"], "merged")

    def test_main_moved_after_tests_defers_without_a_notice(self):
        self.during = lambda: setattr(self, "tip", MOVED)
        merge.run(self.actor)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.row()["state"], "checking")
        self.assertEqual(self.notices, [])
        self.during = lambda: None
        merge.run(self.actor)
        self.assertEqual(self.checked[-1], (1, MOVED, HEAD))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.row()["state"], "merged")

    def test_main_moved_during_fetch_is_not_a_failure(self):
        def moved():
            raise pr_integration.MainMoved("main moved")
        self.during = moved
        merge.run(self.actor)
        self.assertEqual(self.calls, [])
        self.assertNotEqual(self.row()["state"], "failed")
        self.assertEqual(self.notices, [])
        self.during = lambda: None
        merge.run(self.actor)
        self.assertEqual(self.row()["state"], "merged")

    def fail_once(self):
        self.during = lambda: (_ for _ in ()).throw(RuntimeError("test failed"))
        merge.run(self.actor)
        self.during = lambda: None
        self.assertEqual(self.row()["state"], "failed")
        self.assertEqual(len(self.notices), 1)

    def test_failure_is_kept_when_the_pr_base_catches_up(self):
        self.tip = MOVED
        self.fail_once()
        self.pull["base"]["sha"] = MOVED
        merge.run(self.actor)
        self.assertEqual(len(self.checked), 1)
        self.assertEqual(len(self.notices), 1)
        self.assertEqual(self.calls, [])

    def test_failure_is_retested_once_main_moves(self):
        self.fail_once()
        merge.run(self.actor)
        self.assertEqual(len(self.checked), 1)
        self.tip = MOVED
        merge.run(self.actor)
        self.assertEqual(self.checked[-1], (1, MOVED, HEAD))
        self.assertEqual(self.row()["state"], "merged")

    def test_merge_onto_an_untested_main_is_still_flagged(self):
        real = self.api
        def landed_elsewhere(path, pages=False):
            if "/git/commits/" in path:
                return {"parents": [{"sha": MOVED}, {"sha": HEAD}], "tree": {"sha": TREE}}
            return real(path, pages)
        r.api.side_effect = landed_elsewhere
        merge.run(self.actor)
        self.assertEqual(self.row()["state"], "unknown")
        self.assertEqual(len(self.calls), 1)


class Candidate(unittest.TestCase):
    """Local git only: a bare remote with main and refs/pull/1/head."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="am-candidate-"))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.dir)])
        self.remote = self.dir/"remote.git"
        work = self.dir/"work"
        self.git(self.dir, "init", "-q", "--bare", str(self.remote))
        self.git(self.dir, "init", "-q", "-b", "main", str(work))
        self.work = work
        self.commit("a.txt", "one\n")
        self.old = self.rev("HEAD")
        self.git(work, "checkout", "-q", "-b", "feature")
        self.commit("b.txt", "feature\n")
        self.head = self.rev("HEAD")
        self.git(work, "checkout", "-q", "main")
        self.commit("c.txt", "later main\n")
        self.tip = self.rev("HEAD")
        self.git(work, "push", "-q", str(self.remote), "main", f"{self.head}:refs/pull/1/head")

    def git(self, cwd, *args):
        return subprocess.check_output(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
                                        "-c", "core.hooksPath=/dev/null", *args], cwd=cwd, text=True).strip()

    def rev(self, ref):
        return self.git(self.work, "rev-parse", ref)

    def commit(self, name, text):
        (self.work/name).write_text(text)
        self.git(self.work, "add", name)
        self.git(self.work, "commit", "-q", "-m", name)

    def build(self, base, head=None):
        repo = self.dir/("repo-"+base[:7])
        repo.mkdir()
        return pr_integration.candidate(repo, str(self.remote), 1, base, head or self.head), repo

    def test_merges_the_head_onto_the_tip_of_main(self):
        tree, repo = self.build(self.tip)
        parents = subprocess.check_output(["git", "show", "-s", "--format=%P", "HEAD"], cwd=repo, text=True).split()
        self.assertEqual(parents, [self.tip, self.head])
        files = subprocess.check_output(["git", "ls-tree", "--name-only", tree], cwd=repo, text=True).split()
        self.assertEqual(files, ["a.txt", "b.txt", "c.txt"])

    def test_an_older_main_is_main_moved(self):
        with self.assertRaises(pr_integration.MainMoved):
            self.build(self.old)

    def test_a_changed_head_is_refused(self):
        with self.assertRaisesRegex(ValueError, "head changed"):
            self.build(self.tip, self.old)

    def test_a_conflict_is_refused(self):
        self.git(self.work, "checkout", "-q", "main")
        self.commit("b.txt", "main edit\n")
        tip = self.rev("HEAD")
        self.git(self.work, "push", "-q", str(self.remote), "main")
        with self.assertRaisesRegex(ValueError, "merge conflict"):
            self.build(tip)


def load_tests(loader, tests, pattern):
    # Run only the new cases; the inherited ones already run in server_merge.py.
    suite = unittest.TestSuite()
    for case in (CurrentMain, Candidate):
        for name in loader.getTestCaseNames(case):
            if name in case.__dict__:
                suite.addTest(case(name))
    return suite


if __name__ == "__main__":
    unittest.main()
