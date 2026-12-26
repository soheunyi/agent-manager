"""A later pass settles an interrupted merge from GitHub evidence, without a second write."""
import unittest

from server_merge import BASE, COMMIT, HEAD, TREE, Merges, fixture, merge, r

MOVED = fixture.C
LATER = "9" * 40
OLDER = "7" * 40


class Settle(Merges):
    def setUp(self):
        self.parents, self.tree, self.compare = [BASE, HEAD], TREE, "diverged"
        super().setUp()
        self.failure = True
        merge.run(self.actor)
        self.assertEqual(self.row()["state"], "unknown")
        self.notices.clear()

    def api(self, path, pages=False):
        if path.endswith("/git/commits/" + COMMIT):
            return {"parents": [{"sha": p} for p in self.parents], "tree": {"sha": self.tree}}
        if "/compare/" + COMMIT in path:
            if path.endswith("..." + OLDER):
                return {"status": "behind"}
            self.assertTrue(path.endswith("..." + LATER))
            return {"status": self.compare}
        return super().api(path, pages)

    def land(self, **changes):
        self.pull.update(dict(merged=True, merge_commit_sha=COMMIT, state="closed"), **changes)

    def later_merge(self, pr=2, base=LATER, after=1):
        issued = self.row()["issued"] + after
        with r.ledger() as db:
            db.execute("insert into server_merges(pr,head,owner,nonce,issued,protection,state,base) values(?,?,'[]','n',?,'','merged',?)",
                       (pr, MOVED, issued, base))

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
        self.later_merge()
        self.compare = "ahead"
        for parents in ([BASE], [BASE, MOVED], [BASE, HEAD, MOVED]):
            with self.subTest(parents=parents):
                self.parents = parents
                self.settled("unknown")

    def test_untested_result_waits_for_a_later_tested_base(self):
        self.land()
        for parents, tree in (([MOVED, HEAD], TREE), ([BASE, HEAD], "8" * 40)):
            with self.subTest(parents=parents):
                self.parents, self.tree = parents, tree
                self.settled("unknown")
        self.later_merge()
        for status in ("diverged", "behind"):
            self.compare = status
            self.settled("unknown")
        self.compare = "ahead"
        self.settled("merged")

    def test_the_tested_base_itself_counts(self):
        self.land()
        self.parents = [MOVED, HEAD]
        self.later_merge()
        self.compare = "identical"
        self.settled("merged")

    def test_a_newer_record_with_an_older_base_does_not_hide_the_evidence(self):
        # PR 2 waited for approval and merged last, although its record is the oldest.
        self.land()
        self.parents = [MOVED, HEAD]
        self.later_merge(pr=3, base=OLDER, after=5)
        self.later_merge(pr=4, base=OLDER, after=4)
        self.settled("unknown")
        self.later_merge(after=-5)
        self.compare = "ahead"
        self.settled("merged")

    def test_failed_read_keeps_the_row(self):
        self.land()
        real = r.api.side_effect
        def broken(path, pages=False):
            if "/git/commits/" in path:
                raise r.subprocess.TimeoutExpired("gh", 1)
            return real(path, pages)
        r.api.side_effect = broken
        self.settled("unknown")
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
