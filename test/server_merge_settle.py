"""A later pass settles an interrupted merge from GitHub evidence, without a second write."""
import fcntl
import unittest
from unittest.mock import patch

from server_merge import BASE, COMMIT, HEAD, TREE, Merges, fixture, merge, r

MOVED = fixture.C
LATER, NEXT, SIDE, LATER_TREE = "9" * 40, "7" * 40, "6" * 40, "5" * 40


def listed(sha, parents, tree="4" * 40):
    return {"sha": sha, "parents": [{"sha": p} for p in parents], "commit": {"tree": {"sha": tree}}}


class Settle(Merges):
    def setUp(self):
        self.parents, self.tree, self.status, self.commits = [BASE, HEAD], TREE, "ahead", []
        self.reading = lambda: None
        super().setUp()
        self.failure = True
        merge.run(self.actor)
        self.assertEqual(self.row()["state"], "unknown")
        self.notices.clear()

    def api(self, path, pages=False):
        if path.endswith("/git/commits/" + COMMIT):
            self.unlocked()
            self.reading()
            return {"parents": [{"sha": p} for p in self.parents], "tree": {"sha": self.tree}}
        if "/compare/" + COMMIT in path:
            self.unlocked()
            self.assertTrue(path.endswith("...main"))
            return {"status": self.status, "commits": self.commits}
        return super().api(path, pages)

    def land(self, **changes):
        self.pull.update(dict(merged=True, merge_commit_sha=COMMIT, state="closed"), **changes)

    def unlocked(self):
        # Other review work must be able to run while GitHub is slow.
        with (r.ROOT / "reviews" / "pr-review.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def later_merge(self, pr=2, base=COMMIT, commit=LATER):
        """A server merge that was tested on base and landed there as commit."""
        with r.ledger() as db:
            db.execute("insert into server_merges(pr,head,owner,nonce,issued,protection,state,base,tree,detail) values(?,?,'[]','n',0,'','merged',?,?,?)",
                       (pr, MOVED, base, LATER_TREE, commit))
        return listed(commit, [base, MOVED], LATER_TREE)

    def untested(self):
        self.land()
        self.parents = [MOVED, HEAD]

    def settled(self, state):
        merge.run(self.actor)
        self.assertEqual(self.row()["state"], state)
        self.assertEqual(len(self.calls), 1)  # Only the original write.
        self.assertEqual(len(self.checked), 1)

    def test_lost_reply_is_recorded_once(self):
        self.land()
        self.settled("merged")
        self.assertEqual(self.row()["detail"], COMMIT)
        self.settled("merged")
        self.assertEqual([n["text"] for n in self.notices], ["main 병합 완료 " + COMMIT])

    def test_write_interrupted_by_a_crash(self):
        with r.ledger() as db:
            db.execute("update server_merges set state='sending'")
        self.settled("sending")
        self.land()
        self.settled("merged")

    def test_unmerged_or_different_pr_stays(self):
        self.settled("unknown")
        for change in (dict(merged=False), dict(merge_commit_sha=None),
                       dict(head=dict(self.pull["head"], sha=MOVED)), dict(base=dict(self.pull["base"], ref="other"))):
            with self.subTest(change=change):
                saved = dict(self.pull)
                self.land(**change)
                self.settled("unknown")
                self.pull.clear()
                self.pull.update(saved)
        self.assertEqual(self.notices, [])

    def test_squash_or_foreign_commit_stays(self):
        self.land()
        self.commits = [self.later_merge()]
        for parents in ([BASE], [BASE, MOVED], [BASE, HEAD, MOVED]):
            with self.subTest(parents=parents):
                self.parents = parents
                self.settled("unknown")

    def test_untested_result_waits_for_a_later_tested_merge(self):
        self.land()
        for parents, tree in (([MOVED, HEAD], TREE), ([BASE, HEAD], "8" * 40)):
            with self.subTest(parents=parents):
                self.parents, self.tree = parents, tree
                self.settled("unknown")
        self.commits = [self.later_merge()]
        for status in ("diverged", "behind", "identical"):
            self.status = status
            self.settled("unknown")
        self.status = "ahead"
        self.settled("merged")

    def test_other_commits_between_the_merges(self):
        self.untested()
        self.commits = [listed(NEXT, [COMMIT]), self.later_merge(base=NEXT)]
        self.settled("merged")

    def test_many_newer_records_do_not_hide_the_evidence(self):
        self.untested()
        found = self.later_merge(pr=99)
        for pr in range(2, 30):
            self.later_merge(pr=pr, commit=f"{pr:040x}")
        self.commits = [found]
        self.settled("merged")

    def test_a_parallel_branch_in_the_list_is_not_proof(self):
        # LATER was tested on SIDE, which never contained COMMIT. A later commit joined both lines.
        self.untested()
        self.commits = [listed(SIDE, [BASE]), self.later_merge(base=SIDE), listed(NEXT, [COMMIT, LATER])]
        self.settled("unknown")
        # COMMIT reaching SIDE as a second parent is not the line that main followed.
        self.commits[0] = listed(SIDE, [BASE, COMMIT])
        self.settled("unknown")

    def test_incomplete_or_different_evidence_is_not_proof(self):
        self.untested()
        found = self.later_merge(base=NEXT)
        link = listed(NEXT, [COMMIT])
        for name, commits in dict(
                empty=[], missing_link=[found], missing_merge=[link], root=[listed(NEXT, []), found],
                loop=[listed(NEXT, [NEXT]), found],
                other_base=[link, listed(LATER, [COMMIT, MOVED], LATER_TREE)],
                other_head=[link, listed(LATER, [NEXT, SIDE], LATER_TREE)],
                other_tree=[link, listed(LATER, [NEXT, MOVED])],
                no_tree=[link, {"sha": LATER, "parents": found["parents"], "commit": {}}]).items():
            with self.subTest(name):
                self.commits = commits
                self.settled("unknown")
        self.commits = [link, found]
        self.settled("merged")

    def test_a_row_changed_during_the_reads_is_left_alone(self):
        self.land()
        for column, value in (("nonce", "other"), ("state", "sending"), ("head", MOVED), ("tree", MOVED)):
            with self.subTest(column):
                before = self.row()[column]
                def change(to):
                    with r.ledger() as db:
                        db.execute(f"update server_merges set {column}=? where pr=1", (to,))
                self.reading = lambda: change(value)
                merge.run(self.actor)
                self.assertIsNone(self.row()["detail"])
                self.assertEqual(self.row()[column], value)
                self.reading = lambda: None
                change(before)
        self.assertEqual(self.notices, [])

    def test_a_writer_replaced_during_the_reads_changes_nothing(self):
        self.land()
        require, replaced = r._require_writer, []
        def check(db, actor):
            if replaced:
                raise ValueError("inactive review writer")
            require(db, actor)
        self.reading = lambda: replaced.append(True)
        with patch.object(r, "_require_writer", side_effect=check):
            merge.run(self.actor)
        self.assertEqual(self.row()["state"], "unknown")
        self.assertEqual(self.notices, [])

    def test_failed_read_keeps_the_row(self):
        self.land()
        real = r.api.side_effect
        def broken(path, pages=False):
            if failing in path:
                raise r.subprocess.TimeoutExpired("gh", 1)
            return real(path, pages)
        self.parents = [MOVED, HEAD]
        self.commits = [self.later_merge()]
        r.api.side_effect = broken
        for failing in ("/pulls/1", "/git/commits/", "/compare/"):
            with self.subTest(failing):
                merge.run(self.actor)
                self.assertEqual(self.row()["state"], "unknown")
        r.api.side_effect = real
        self.settled("merged")

    def test_settled_merge_unblocks_handover(self):
        with r.ledger() as db, self.assertRaisesRegex(ValueError, "outstanding server merge"):
            r.require_settled_merges(db)
        self.land()
        self.settled("merged")
        with r.ledger() as db:
            r.require_settled_merges(db)


def load_tests(loader, tests, pattern):
    # The inherited cases already run in server_merge.py.
    return unittest.TestSuite(Settle(name) for name in loader.getTestCaseNames(Settle) if name in Settle.__dict__)


if __name__ == "__main__":
    unittest.main()
