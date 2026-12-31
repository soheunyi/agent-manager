"""The repository was renamed on GitHub and its old address is gone or belongs to another repository.
The kept review inspection/helper tool addresses the repository by its permanent number and reads or writes nothing
at the old address."""
import copy
import json
import subprocess
import unittest
from unittest.mock import patch

import pr_review_policy_132 as fixture

r = fixture.review
HEAD, BASE = fixture.A, fixture.BASE
REAL = {name: getattr(r, name) for name in ("api", "gh")}

NEW = "soheunyi/project-atlas"
NUMBER = f"repositories/{r.REPO_ID}"
LINK = "https://github.com/{}/pull/1#issuecomment-7"


class GitHub(unittest.TestCase):
    """Stands in for the gh program. Only the permanent number reaches this repository."""

    def setUp(self):
        h = self.h = fixture.WorkflowTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        self.name = r.REPO
        self.fork = None
        self.calls = []
        self.created = None
        self.read, self.write = h.api, h.gh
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

    def wrote(self, method):
        return [next(a for a in args if a.startswith("repositories/")) for args in self.calls if method in args]


class Renamed(GitHub):
    def test_a_review_is_published_after_the_rename(self):
        self.add(1, fixture.B, [fixture.edit("docs/change.md")])
        self.h.wake()
        self.h.save(1, fixture.B, "No findings")
        self.rename()
        self.h.wake()
        self.assertEqual(self.wrote("POST"), [f"{NUMBER}/issues/1/comments"])

    def names_only(self, brief, name):
        """The reviewer gets the current name and the number, and no other address."""
        self.assertIn(f"Independent review of {name} (GitHub repository number {r.REPO_ID}).", brief)
        self.assertIn(f"gh api {NUMBER} --jq .full_name", brief)
        for other in {r.REPO, NEW} - {name}:
            self.assertNotIn(other, brief)

    def add(self, number, sha, files):
        with r.ledger() as db:
            self.h.enroll(db, number, sha, files)

    def test_a_single_and_a_grouped_review_name_the_current_repository(self):
        for name in (r.REPO, NEW):
            with self.subTest(name=name):
                self.setUp()
                self.rename(name)
                h = self.h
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
        h = self.h
        h.dispatches.clear()
        lines = "\n".join(f"+line {i}" for i in range(801))
        self.add(2, fixture.B, [dict(filename="web/src/big.ts", status="added", additions=801, deletions=0,
                                     changes=801, patch=f"@@ -0,0 +1,801 @@\n{lines}")])
        h.wake()
        h.wake()
        self.assertEqual(len(h.dispatches), 2)
        for sent in h.dispatches:
            self.names_only(sent["brief"], NEW)

    def test_a_review_is_not_sent_for_another_repository_at_the_old_address(self):
        """Another repository has the original name. Its answer has the old name and its own number."""
        self.rename()
        h = self.h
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
        brief = r.review_brief([(1, HEAD, BASE, "ticket", "light")])
        self.assertIn(f"Independent review of GitHub repository number {r.REPO_ID}.", brief)
        self.assertNotIn(r.REPO, brief)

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


if __name__ == "__main__":
    unittest.main()
