"""The repository was renamed on GitHub. Reviews, approvals and merges continue, and no other repository gets them."""
import copy
import json
import unittest
from unittest.mock import patch

import server_merge as base
from server_merge import HEAD, fixture, merge, r

import pr_opinion

NEW = "soheunyi/project-atlas"
LINK = "https://github.com/{}/pull/1#issuecomment-7"


class Renamed(unittest.TestCase):
    """GitHub answers reads at the old address with the current name and the same number."""

    def setUp(self):
        m = self.m = base.Merges()
        m.setUp()
        self.addCleanup(m.doCleanups)
        self.repo = {"full_name": r.REPO, "id": r.REPO_ID}
        self.fork = None
        self.puts = []
        self.posts = []
        m.h.comments[1][0]["html_url"] = LINK.format(r.REPO)
        with r.ledger() as db:
            db.execute("update reviews set url=?", (LINK.format(r.REPO),))
        read, write = m.api, m.gh

        def answer(value):
            value = copy.deepcopy(value)
            for item in value if isinstance(value, list) else [value]:
                if isinstance(item.get("base"), dict):
                    item["base"]["repo"] = dict(self.repo)
                    item["head"]["repo"] = dict(self.fork or self.repo)
                if "html_url" in item:
                    item["html_url"] = item["html_url"].replace(r.REPO, self.repo["full_name"])
            return value

        def gh(*args, body=None):
            path = args[-1] if args[-1].startswith("repos/") else next((a for a in args if a.startswith("repos/")), "")
            if "PUT" in args:
                self.puts.append(path)
                return write(*[f"repos/{r.REPO}/pulls/1/merge" if a == path else a for a in args], body=body)
            if "POST" in args:
                self.posts.append(path)
                return write(*args, body=body)
            if "--jq" in args:
                return write(*args, body=body)
            if path == f"repos/{r.REPO}":
                return json.dumps(self.repo)
            value = answer(read(args[-1], "--slurp" in args))
            return json.dumps([value] if "--slurp" in args else value)

        for change in (patch.object(r, "api", REAL_API), patch.object(r, "gh", side_effect=gh)):
            change.start()
            self.addCleanup(change.stop)

    def rename(self):
        self.repo["full_name"] = NEW

    def replace(self, name=r.REPO):
        """Another repository took a known name."""
        self.repo = {"full_name": name, "id": r.REPO_ID + 1}

    def run_pass(self):
        merge.run(self.m.actor)
        return (self.m.row() or {"state": None})["state"]

    def refused(self):
        self.run_pass()
        self.assertEqual(self.puts, [])
        self.assertNotEqual((self.m.row() or {"state": None})["state"], "merged")

    def approve(self):
        self.m.response = dict(decision="approved", at=self.m.row()["issued"], id="one")

    def ledger(self):
        with r.ledger() as db:
            return {t: [tuple(x) for x in db.execute(f"select * from {t}")] for t in
                    ("heads", "openers", "origins", "reviews", "review_checks", "review_writer", "server_merges", "merge_mains")}

    def test_merges_under_either_name(self):
        for renamed in (False, True):
            with self.subTest(renamed=renamed):
                self.setUp()
                if renamed:
                    self.rename()
                    self.m.observe()
                self.assertEqual(self.run_pass(), "merged")
                self.assertEqual(self.puts, [f"repos/{NEW if renamed else r.REPO}/pulls/1/merge"])

    def test_a_waiting_approval_and_every_record_survive_the_rename_and_a_rename_back(self):
        self.m.protect()
        before = self.ledger()
        self.rename()
        self.m.observe()
        self.assertEqual(self.run_pass(), "waiting")
        self.assertEqual(self.ledger(), before)
        self.repo["full_name"] = r.REPO
        self.m.observe()
        self.assertEqual(self.run_pass(), "waiting")
        self.assertEqual(self.ledger(), before)
        self.rename()
        self.approve()
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(len(self.m.notices), 2)  # One question and one result.

    def test_a_rename_during_the_integration_check_writes_to_the_current_name(self):
        self.m.during = self.rename
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(self.puts, [f"repos/{NEW}/pulls/1/merge"])

    def test_holds_pauses_and_declines_still_stop_a_merge(self):
        self.rename()
        with r.ledger() as db:
            db.execute("insert into pr_pauses(repo,pr,paused,actor,reason,revision,updated_at_ms) values(?,1,1,'main','wait',1,1)", (r.REPO,))
        self.refused()
        with r.ledger() as db:
            db.execute("delete from pr_pauses")
            db.execute("insert into round_holds(pr,sha,reason) values(1,?,'scope')", (HEAD,))
        self.refused()
        with r.ledger() as db:
            db.execute("delete from round_holds")
        self.m.protect()
        self.m.response = dict(decision="denied", at=self.m.row()["issued"], id="one")
        self.assertEqual(self.run_pass(), "denied")
        self.approve()
        self.refused()

    def test_another_repository_never_gets_a_merge(self):
        for name, number in ((r.REPO, r.REPO_ID + 1), (NEW, r.REPO_ID + 1), (NEW, None), (r.REPO, None),
                             ("someone/project-atlas", r.REPO_ID), ("someone/agent-manager", r.REPO_ID + 1)):
            with self.subTest(name=name, number=number):
                self.setUp()
                self.repo = {"full_name": name, "id": number}
                self.refused()
        self.setUp()
        self.repo = {"full_name": NEW}  # Only the original name may lack the number.
        self.refused()

    def test_a_fork_with_the_same_name_never_gets_a_merge(self):
        for fork in ({"full_name": "someone/project-atlas", "id": 5}, {"full_name": NEW, "id": 5}, {"full_name": r.REPO, "id": 5}):
            with self.subTest(fork=fork):
                self.setUp()
                self.rename()
                self.fork = fork
                self.refused()

    def test_a_replacement_during_the_check_stops_the_write(self):
        self.m.during = self.replace
        self.refused()

    def test_another_repository_at_the_old_name_cannot_change_the_records(self):
        self.m.protect()
        before = self.ledger()
        self.replace()
        for pulls in (self.m.h.pulls, {}):  # Its own pull requests, or none at all.
            with self.subTest(pulls=len(pulls)):
                with patch.object(self.m.h, "pulls", dict(pulls)), self.assertRaisesRegex(ValueError, "another repository"):
                    self.m.observe()
                self.assertEqual(self.ledger(), before)
        with patch.object(self.m.h, "pulls", {}):
            self.repo = {"full_name": NEW, "id": r.REPO_ID}
            self.m.observe()  # The real repository without open pull requests.
        self.assertIsNone(self.m.row())

    def new_review(self):
        self.m.pull["head"]["sha"] = fixture.B
        self.m.h.diffs[fixture.B] = [fixture.edit("docs/change.md")]
        with r.ledger() as db:
            self.m.h.enroll(db, 1, fixture.B, [fixture.edit("docs/change.md")])
        self.m.observe()
        self.m.h.save(1, fixture.B, "No findings")

    def test_a_review_is_published_under_the_current_name(self):
        self.new_review()
        self.rename()
        self.m.observe()
        self.assertEqual(self.posts, [f"repos/{NEW}/issues/1/comments"])

    def test_a_review_is_not_published_to_another_repository(self):
        self.new_review()
        self.replace()
        with self.assertRaisesRegex(ValueError, "another repository"):
            self.m.observe()
        with r.ledger() as db, self.assertRaisesRegex(ValueError, "another repository"):
            r.publish(db, db.execute("select * from heads where sha=?", (fixture.B,)).fetchone(), actor=self.m.actor)
        self.assertEqual(self.posts, [])

    def create(self, link):
        """`pr_review.py open` with a GitHub that prints this link for the new pull request."""
        write = r.gh.side_effect
        self.m.h.pulls[7] = copy.deepcopy(self.m.pull)
        r.gh.side_effect = lambda *args, **kw: link if args[:2] == ("pr", "create") else write(*args, **kw)
        me = {"agent": {"id": "owner", "place": "idea"}, "workstream": {"id": "ws", "name": "Agent Manager"}, "idea": {"id": "source"}}
        with patch.object(r, "current_identity", return_value=me), \
                patch("sys.argv", ["pr_review.py", "open", "--idea", "source", "claude", "--", "--draft"]):
            r.main()

    def test_a_new_pull_request_is_recorded_under_either_name(self):
        for name in (r.REPO, NEW):
            with self.subTest(name=name):
                self.setUp()
                self.repo["full_name"] = name
                self.create(f"https://github.com/{name}/pull/7")
                with r.ledger() as db:
                    self.assertEqual(tuple(db.execute("select kind,idea from openers where pr=7").fetchone()), ("claude", "source"))

    def test_a_new_pull_request_in_another_repository_is_not_recorded(self):
        for link in ("https://github.com/someone/project-atlas/pull/7", f"https://github.com/{NEW}/pull/7"):
            with self.subTest(link=link):
                self.setUp()
                self.replace(NEW)
                with self.assertRaises(ValueError):
                    self.create(link)
                with r.ledger() as db:
                    self.assertIsNone(db.execute("select 1 from openers where pr=7").fetchone())

    def test_a_link_matches_only_the_same_page_of_this_repository(self):
        self.assertTrue(r.same_link(LINK.format(r.REPO), LINK.format(NEW)))
        self.assertTrue(r.same_link("https://example.test/1", "https://example.test/1"))
        for other in (LINK.format("someone/project-atlas"), LINK.format(NEW).replace("pull/1", "pull/2"),
                      LINK.format(NEW + "-2"), LINK.format(NEW).replace("https", "http"), None):
            self.assertFalse(r.same_link(LINK.format(r.REPO), other), other)

    def test_a_second_opinion_finds_a_review_from_before_the_rename(self):
        body = f"{r.marker(HEAD)}\nActionable findings\n\n[P2] parser.ts:8 breaks."
        self.m.h.comments[1][0]["body"] = body
        with r.ledger() as db:
            db.execute("update reviews set result='actionable', report=?", (r.verdict(body, HEAD)[0],))
            db.execute("update review_checks set digest=?", (r.comment_digest(body),))
            self.rename()
            self.assertEqual(pr_opinion._evidence(db, 1, HEAD)["url"], LINK.format(r.REPO))


REAL_API = r.api


if __name__ == "__main__":
    unittest.main()
