"""The repository was renamed on GitHub and its old address is gone or belongs to another repository. Reviews, approvals
and merges continue, and nothing is read from or written to the old address."""
import copy
import json
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import pr_review_policy_132 as fixture

REAL = {name: getattr(fixture.review, name) for name in ("api", "gh")}

import server_merge as base
from server_merge import HEAD, merge, r

import pr_integration
import pr_opinion

NEW = "soheunyi/project-atlas"
NUMBER = f"repositories/{r.REPO_ID}"
LINK = "https://github.com/{}/pull/1#issuecomment-7"


class GitHub(unittest.TestCase):
    """Stands in for the gh program. Only the permanent number reaches this repository."""

    def setUp(self):
        m = self.m = base.Merges()
        m.setUp()
        self.addCleanup(m.doCleanups)
        self.name = r.REPO
        self.fork = None
        self.calls = []
        self.created = None
        m.h.comments[1][0]["html_url"] = LINK.format(r.REPO)
        with r.ledger() as db:
            db.execute("update reviews set url=?", (LINK.format(r.REPO),))
        self.read, self.write = m.api, m.gh
        for change in (patch.object(r, "api", REAL["api"]), patch.object(r, "gh", REAL["gh"]),
                       patch.object(subprocess, "run", side_effect=self.run_gh)):
            change.start()
            self.addCleanup(change.stop)

    def answer(self, value):
        value = copy.deepcopy(value)
        for item in value if isinstance(value, list) else [value]:
            if isinstance(item.get("base"), dict):
                item["base"]["repo"] = {"full_name": self.name, "id": r.REPO_ID}
                item["head"]["repo"] = dict(self.fork or item["base"]["repo"])
            if "html_url" in item:
                item["html_url"] = item["html_url"].replace(r.REPO, self.name)
        return value

    def run_gh(self, command, input=None, **options):
        self.assertEqual(command[0], "gh")
        args = command[1:]
        self.calls.append(args)
        if args[:2] == ["pr", "create"]:
            repo = args[args.index("--repo") + 1]
            self.assertEqual(repo, f"github.com/{self.name}")
            return subprocess.CompletedProcess(command, 0, self.created or f"https://{repo}/pull/7\n")
        self.assertEqual(args[:3], ["api", "--hostname", "github.com"])
        if args[-1] == "user":
            return subprocess.CompletedProcess(command, 0, json.dumps({"login": r.OWNER}))
        at = next(i for i, arg in enumerate(args) if arg.startswith(("repos/", "repositories/")))
        path = args[at]
        self.assertTrue(path == NUMBER or path.startswith(NUMBER + "/"), "not addressed by number: " + path)
        if path == NUMBER:
            out = json.dumps({"full_name": self.name, "id": r.REPO_ID})
        else:
            local = [*args[:at], f"repos/{r.REPO}" + path[len(NUMBER):], *args[at + 1:]]
            if "PUT" in args or "POST" in args or "--jq" in args:
                out = self.write(*local, body=input)
            else:
                value = self.answer(self.read(local[at], "--slurp" in args))
                out = json.dumps([value] if "--slurp" in args else value)
        return subprocess.CompletedProcess(command, 0, out)

    def rename(self, name=NEW):
        self.name = name

    def run_pass(self):
        merge.run(self.m.actor)
        return (self.m.row() or {"state": None})["state"]

    def wrote(self, method):
        return [next(a for a in args if a.startswith("repositories/")) for args in self.calls if method in args]

    def refused(self):
        self.assertNotEqual(self.run_pass(), "merged")
        self.assertEqual(self.wrote("PUT"), [])

    def approve(self):
        self.m.response = dict(decision="approved", at=self.m.row()["issued"], id="one")

    def ledger(self):
        with r.ledger() as db:
            return {t: [tuple(x) for x in db.execute(f"select * from {t}")] for t in
                    ("heads", "openers", "origins", "reviews", "review_checks", "review_writer", "server_merges", "merge_mains")}


class Renamed(GitHub):
    def test_merges_under_either_name_without_the_old_address(self):
        for name in (r.REPO, NEW):
            with self.subTest(name=name):
                self.setUp()
                self.rename(name)
                self.m.observe()
                self.assertEqual(self.run_pass(), "merged")
                self.assertEqual(self.wrote("PUT"), [f"{NUMBER}/pulls/1/merge"])

    def test_a_waiting_approval_and_every_record_survive_the_rename_and_a_rename_back(self):
        self.m.protect()
        before = self.ledger()
        for name in (NEW, r.REPO, NEW):
            self.rename(name)
            self.m.observe()
            self.assertEqual(self.run_pass(), "waiting")
            self.assertEqual(self.ledger(), before)
        self.approve()
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(len(self.m.notices), 2)  # One question and one result.

    def test_a_rename_during_the_integration_check_does_not_stop_the_merge(self):
        self.m.during = self.rename
        self.assertEqual(self.run_pass(), "merged")

    def test_an_interrupted_merge_is_settled_after_the_rename(self):
        self.m.failure = True
        self.assertEqual(self.run_pass(), "unknown")
        self.rename()
        self.m.pull.update(merged=True, merge_commit_sha=base.COMMIT, state="closed")
        self.assertEqual(self.run_pass(), "merged")
        self.assertEqual(len(self.wrote("PUT")), 1)

    def test_pauses_holds_and_declines_still_stop_a_merge(self):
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

    def test_a_pull_request_from_a_fork_never_merges(self):
        for fork in ({"full_name": NEW, "id": 5}, {"full_name": r.REPO, "id": 5}, {"full_name": NEW}, {"id": 5}, {}):
            with self.subTest(fork=fork):
                self.setUp()
                self.rename()
                self.fork = fork or {"full_name": None}
                self.refused()

    def test_a_missing_repository_changes_no_record(self):
        self.m.protect()
        before = self.ledger()
        gone = subprocess.CalledProcessError(1, "gh", "HTTP 404")
        with patch.object(subprocess, "run", side_effect=gone), self.assertRaises(subprocess.CalledProcessError):
            self.m.observe()
        self.assertEqual(self.ledger(), before)

    def test_a_review_is_published_after_the_rename(self):
        self.m.pull["head"]["sha"] = fixture.B
        self.m.h.diffs[fixture.B] = [fixture.edit("docs/change.md")]
        with r.ledger() as db:
            self.m.h.enroll(db, 1, fixture.B, [fixture.edit("docs/change.md")])
        self.m.observe()
        self.m.h.save(1, fixture.B, "No findings")
        self.rename()
        self.m.observe()
        self.assertEqual(self.wrote("POST"), [f"{NUMBER}/issues/1/comments"])

    def names_only(self, brief, name):
        """The reviewer gets the current name and the number, and no other address."""
        self.assertIn(f"Independent review of {name} (GitHub repository number {r.REPO_ID}).", brief)
        self.assertIn(f"gh api {NUMBER} --jq .full_name", brief)
        for other in {r.REPO, NEW} - {name}:
            self.assertNotIn(other, brief)

    def add(self, number, sha, files):
        with r.ledger() as db:
            self.m.h.enroll(db, number, sha, files)

    def test_a_single_and_a_grouped_review_name_the_current_repository(self):
        for name in (r.REPO, NEW):
            with self.subTest(name=name):
                self.setUp()
                self.rename(name)
                h = self.m.h
                h.dispatches.clear()
                self.add(2, fixture.B, [fixture.edit("docs/a.md")])
                self.add(3, fixture.C, [fixture.edit("docs/b.md")])
                self.add(4, fixture.D, [fixture.edit("docs/c.md")])
                h.wake(groups=[(2, 3)])
                group, single = (d["brief"] for d in h.dispatches)
                self.assertIn(f"PR #2, head {fixture.B}", group)
                self.assertIn(f"PR #3, head {fixture.C}", group)
                self.assertIn(f"PR #4, head {fixture.D}", single)
                self.names_only(group, name)
                self.names_only(single, name)

    def test_both_readers_of_a_large_first_review_get_the_current_name(self):
        self.rename()
        h = self.m.h
        h.dispatches.clear()
        lines = "\n".join(f"+line {i}" for i in range(801))
        self.add(2, fixture.B, [dict(filename="web/src/big.ts", status="added", additions=801, deletions=0,
                                     changes=801, patch=f"@@ -0,0 +1,801 @@\n{lines}")])
        h.wake()
        h.wake()
        self.assertEqual(len(h.dispatches), 2)
        for sent in h.dispatches:
            self.names_only(sent["brief"], NEW)

    def test_a_second_opinion_is_sent_with_the_current_name(self):
        body = f"{r.marker(HEAD)}\nActionable findings\n\n[P2] parser.ts:8 breaks."
        self.m.h.comments[1][0]["body"] = body
        self.rename()
        sent = []

        def launch(job, excluded, guard):
            sent.append(job["brief"])
            return dict(decision="fresh-session", agent="fresh")

        with r.ledger() as db:
            db.execute("update reviews set result='actionable', report=?", (r.verdict(body, HEAD)[0],))
            db.execute("update review_checks set digest=?", (r.comment_digest(body),))
            pr_opinion.request(db, self.m.actor, 1, HEAD, "source", "owner", 1, lambda *_: True)
            self.assertEqual(pr_opinion.dispatch(db, self.m.actor, 1, HEAD, lambda *_: True, launch), "reserved")
        self.names_only(sent[0], NEW)

    def test_a_review_is_not_sent_for_another_repository_at_the_old_address(self):
        """Another repository has the original name. Its answer has the old name and its own number."""
        self.rename()
        h = self.m.h
        h.dispatches.clear()
        self.add(2, fixture.B, [fixture.edit("docs/a.md")])
        real = self.answer

        def replaced(value):
            value = real(value)
            for item in value if isinstance(value, list) else [value]:
                if isinstance(item.get("base"), dict):
                    item["base"]["repo"] = {"full_name": r.REPO, "id": 5}
            return value

        with patch.object(self, "answer", side_effect=replaced), self.assertRaisesRegex(RuntimeError, "not this repository"):
            h.wake()
        self.assertEqual(h.dispatches, [])

    def test_without_a_name_the_review_gets_only_the_number(self):
        brief = r.review_brief([(1, HEAD, base.BASE, "ticket", "light")])
        self.assertIn(f"Independent review of GitHub repository number {r.REPO_ID}.", brief)
        self.assertNotIn(r.REPO, brief)

    def test_a_second_opinion_finds_a_review_from_before_the_rename(self):
        body = f"{r.marker(HEAD)}\nActionable findings\n\n[P2] parser.ts:8 breaks."
        self.m.h.comments[1][0]["body"] = body
        with r.ledger() as db:
            db.execute("update reviews set result='actionable', report=?", (r.verdict(body, HEAD)[0],))
            db.execute("update review_checks set digest=?", (r.comment_digest(body),))
            self.rename()
            self.assertEqual(pr_opinion._evidence(db, 1, HEAD)["url"], LINK.format(r.REPO))

    def test_the_integration_check_fetches_from_the_current_name(self):
        folder = tempfile.TemporaryDirectory
        for name in (r.REPO, NEW):
            self.rename(name)
            # The isolated check of the server cannot write directly in /private/tmp.
            with patch.object(tempfile, "TemporaryDirectory", side_effect=lambda **options: folder()), \
                    patch.object(pr_integration, "candidate", return_value="tree") as candidate, patch.object(pr_integration, "checks"):
                REAL_INTEGRATE(1, "base", "head")
            self.assertEqual(candidate.call_args.args[1:], (f"git@github.com:{name}.git", 1, "base", "head"))

    def create(self):
        me = {"agent": {"id": "owner", "place": "idea"}, "workstream": {"id": "ws", "name": "Agent Manager"}, "idea": {"id": "source"}}
        with patch.object(r, "current_identity", return_value=me), \
                patch("sys.argv", ["pr_review.py", "open", "--idea", "source", "claude", "--", "--draft"]):
            r.main()

    def opened(self):
        with r.ledger() as db:
            row = db.execute("select kind,idea from openers where pr=7").fetchone()
            return row and tuple(row)

    def test_a_new_pull_request_goes_to_the_current_name(self):
        for name in (r.REPO, NEW):
            with self.subTest(name=name):
                self.setUp()
                self.rename(name)
                self.create()
                self.assertEqual(self.opened(), ("claude", "source"))

    def test_a_new_pull_request_in_another_repository_is_not_recorded(self):
        self.rename()
        for name in (r.REPO, "someone/project-atlas", NEW + "-2"):
            self.created = f"https://github.com/{name}/pull/7"
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, "could not identify"):
                self.create()
            self.assertIsNone(self.opened())

    def test_a_link_matches_only_the_same_comment(self):
        self.assertTrue(r.same_link(LINK.format(r.REPO), LINK.format(NEW)))
        self.assertTrue(r.same_link("https://example.test/1", "https://example.test/1"))
        for other in (LINK.format("someone/project-atlas"), LINK.format(NEW).replace("pull/1", "pull/2"),
                      LINK.format(NEW) + "1", LINK.format(NEW).replace("https", "http"), None):
            self.assertFalse(r.same_link(LINK.format(r.REPO), other), other)


REAL_INTEGRATE = pr_integration.integrate


if __name__ == "__main__":
    unittest.main()
