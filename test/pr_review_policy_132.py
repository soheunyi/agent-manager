"""Regression cases for exact-head review, approval and recovery in issue #132."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location(
    "pr_review", Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager/pr_review.py")
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)
BASE, A, B, C, D = (char * 40 for char in "fabcd")


def edit(path, before="old", after="new", **fields):
    return dict(dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                     patch=f"@@ -1 +1 @@\n-{before}\n+{after}"), **fields)


def moved(previous, *, modified=False):
    return edit("docs/foo.ts", "let n = 1;", "let n = 2;", previous_filename=previous, status="renamed",
                **({} if modified else dict(additions=0, deletions=0, changes=0, patch=None)))


class ClassificationTests(unittest.TestCase):
    def test_moves_and_incomplete_or_mixed_patches_fail_closed(self):
        docs = edit("docs/notes.md")
        incomplete = edit("web/src/code.ts", "// old", "// new", patch="@@ -1 +1 @@\n-// old")
        cases = [
            [moved("server/foo.ts", modified=True)], [moved("web/src/foo.ts")], [moved("server/foo.ts")],
            [incomplete], [docs, incomplete], [docs, edit("web/src/other.ts", truncated=True)],
            [edit("docs/foo.ts", "x();", "y();")], None, [docs] * 300,
        ]
        for files in cases:
            with self.subTest(files=files if not files or len(files) < 3 else "compare file cap"):
                info = review.classify_files(files)
                self.assertEqual(info["depth"], "full")
                self.assertIn("api-uncertain", info["protected"])
        self.assertIsNone(review.classify_files([docs, incomplete])["lines"])
        self.assertEqual(review.classify_files(cases[0])["areas"], ["docs/foo", "server/foo"])
        self.assertEqual(review.classify_files([docs, edit("web/src/foo.ts")])["depth"], "full")

    def test_protected_surfaces_and_language_aware_comments(self):
        for file, protected in [
            (edit("server/boardRoutes.ts"), "api-surface"),
            (edit("shared/types.ts", "oldField: string;", "newField: string;"), "api-surface"),
            (edit("shared/wireFrame.ts"), "api-surface"),
            (edit("web/src/foo.ts", 'url = "/other"', 'url = "/api"'), "api-surface"),
            (edit("web/src/foo.ts", 'get("owner")', 'req.query.owner'), "api-surface"),
            (edit("web/src/foo.ts", 'text = "?sort=name"', 'text = "?sort=date"'), "api-surface"),
            (edit("test/old.test.ts"), "existing-test"),
            (edit("scripts/identity-migrate.ts"), "migration"),
        ]:
            with self.subTest(file=file["filename"], patch=file["patch"]):
                info = review.classify_files([file])
                self.assertEqual(info["depth"], "full")
                self.assertIn(protected, info["protected"])
        self.assertEqual(review.classify_files([edit("server/actions.ts", "#count = 0;", "#count = 1;")])["depth"], "full")
        self.assertEqual(review.classify_files([edit("web/src/foo.ts", "// one", "// two")])["depth"], "light")
        self.assertEqual(review.classify_files([edit("script.py", "# one", "# two")])["depth"], "light")
        directive = edit("web/src/foo.ts", "// normal note", "//@ts-ignore")
        self.assertEqual(review.classify_files([directive])["depth"], "full")

    def test_severities_are_headers_and_recognize_review_formats(self):
        report = "[P3] nit\nNo P0/P1/P2 issues beyond the above.\nNo regression observed."
        self.assertEqual([level for level, _ in review.findings(report).values()], [3])
        self.assertFalse(review.findings("No regression observed in the other path."))
        for line in ("### P1: data loss", "| P1 | data loss |", "P1 — data loss", "- [P1] data loss", "**P1** data loss"):
            with self.subTest(line=line):
                self.assertEqual(review.findings(line)["data loss"][0], 1)


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.dispatches, self.deliveries, self.comments, self.pulls, self.diffs = [], {}, {}, {}, {}
        self.workers = []
        self.actor = "coordinator"
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        self.output = io.StringIO()
        stack.enter_context(contextlib.redirect_stdout(self.output))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))

    def api(self, path, pages=False):
        if path == "user":
            return {"login": review.OWNER}
        if "/pulls?" in path:
            return list(self.pulls.values())
        if "/issues/" in path:
            return self.comments.get(int(path.split("/")[-2]), [])
        if "/pulls/" in path:
            return self.pulls[int(path.rsplit("/", 1)[1])]
        self.fail(path)

    def gh(self, *args, body=None):
        path = next(arg for arg in args if arg.startswith("repos/"))
        if "/compare/" in path:
            files = self.diffs[path.rsplit("...", 1)[1]]
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            self.fail(args)
        self.assertIn("POST", args)
        number = int(path.split("/")[-2])
        comments = self.comments.setdefault(number, [])
        result = dict(user={"login": review.OWNER}, body=json.loads(body)["body"],
                      html_url=f"https://example.test/{number}/{len(comments)}")
        comments.append(result)
        return json.dumps(result)

    def idea(self, actor, op, **fields):
        self.assertEqual(actor, self.actor)
        ws = dict(id="root-id", name="Agent Manager")
        if op == "health":
            return dict(workstream=ws, workers=self.workers, prReviewWake=True)
        if op == "list":
            agents = [dict(id="main", place="main"), dict(id="owner", place="idea"), dict(id="impl", place="worker")]
            for agent in agents:
                agent.update(idea="source", reach={"via": "queue"})
            return dict(workstream=ws, agents=agents)
        if op == "dispatch":
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent="reviewer")
        if op == "review-delivery":
            key = fields["reviewKey"]
            if fields["probe"]:
                self.assertIn(key, self.deliveries)
            else:
                self.assertNotIn(key, self.deliveries)
                self.deliveries[key] = fields
            return {"status": "delivered"}
        self.fail(op)

    def enroll(self, db, number, sha, files, impl="impl"):
        self.pulls[number] = dict(number=number, user={"login": review.OWNER}, state="open", draft=False,
                                  head={"sha": sha}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[sha] = files
        review.record(db, number, "codex", "source", impl)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def ticket(self, number, sha):
        with review.ledger() as db:
            row = db.execute("select ticket from heads where pr=? and sha=?", (number, sha)).fetchone()
            return row[0] if row else None

    def save(self, number, sha, body):
        ticket = self.ticket(number, sha)
        self.cli("begin", ticket)
        path = self.root / "body"
        path.write_text(body)
        with patch.dict(os.environ, AM_REVIEW_SAVE_ONLY="1"):
            self.cli("finish", ticket, "--body-file", str(path))

    def wake(self, **options):
        with review.ledger() as db:
            review.wake(db, self.actor, **options)

    def batch(self, numbers, approvals=(), note=""):
        with review.ledger() as db:
            review.batch(db, self.actor, numbers, approvals, note)

    def test_plan_single_group_and_handoff_share_policy_after_rotation(self):
        with review.ledger() as db:
            self.enroll(db, 1, A, [edit("docs/guide.md")])
            self.enroll(db, 2, B, [moved("server/foo.ts", modified=True)])
            self.enroll(db, 3, C, [edit("server/foo.ts", "// old", "// new")])
        before = self.output.tell()
        self.cli("plan")
        plan = {row["pr"]: row for row in json.loads(self.output.getvalue()[before:])}
        self.assertEqual([plan[n]["depth"] for n in (1, 2, 3)], ["light", "full", "light"])
        self.assertEqual(plan[2]["overlaps"], [3])
        self.assertEqual(plan[2]["protected"], ["api-uncertain"])
        self.wake(groups=[(2, 3)])
        group, single = self.dispatches
        self.assertIn("Review depth full", group["brief"])
        self.assertIn("Review depth light", group["brief"])
        self.assertIn("Review depth light", single["brief"])
        self.assertEqual(group["tier"], "light")
        self.assertEqual((group["reviewAuthor"], group["reviewImplementer"]), ("codex", "impl"))

        self.save(2, B, "No findings\n\nFull checks passed.")
        self.save(3, C, "Actionable findings\n\n[P3] Incorrect documentation.")

        def lose_public_response(*args, body=None):
            result = self.gh(*args, body=body)
            if "POST" in args and f"repos/{review.REPO}/issues/2/comments" in args:
                raise OSError("lost comment response")
            return result

        with patch.object(review, "gh", side_effect=lose_public_response):
            with self.assertRaisesRegex(RuntimeError, "lost comment response"):
                self.cli("publish-ready", group["label"])
        self.assertEqual(len(self.comments[3]), 1)
        self.save(1, A, "No findings")
        self.cli("publish-ready", single["label"])

        self.actor = "rotated-coordinator"
        self.wake()
        before = self.output.tell()
        self.cli("status", "--verdicts")
        status = self.output.getvalue()[before:]
        self.assertIn(f"PR #2 {B}: clean", status)
        self.assertEqual(len(self.comments[2]), 1)
        self.assertIn(f"PR #3 {C}: actionable", status)
        self.assertIn(f"fix-pr-3-{C}", self.deliveries)
        self.assertNotIn(f"fix-pr-2-{B}", self.deliveries)
        with self.assertRaisesRegex(ValueError, "explicit user approval"):
            self.batch([1, 2])
        with self.assertRaisesRegex(ValueError, "current full head SHA"):
            self.batch([1, 2], [f"2@{A}"], "User approved the old head")
        with self.assertRaisesRegex(ValueError, "clean independent review"):
            self.batch([3])

        def lose_handoff_response(actor, op, **fields):
            result = self.idea(actor, op, **fields)
            if op == "review-delivery":
                raise OSError("lost handoff response")
            return result

        with patch.object(review, "idea", side_effect=lose_handoff_response):
            with self.assertRaisesRegex(OSError, "lost handoff response"):
                self.batch([1, 2], [f"2@{B}"], "User approval in issue #132")
        self.actor = "another-coordinator"
        with self.assertRaisesRegex(ValueError, "original batch approval"):
            self.batch([1, 2], [f"2@{B}"], "Replacement note")
        self.batch([1, 2])  # Probe the original delivery with its durable approval.
        handoff, = [d for d in self.deliveries.values() if "Merge batch for Main" in d["text"]]
        self.assertEqual(handoff["agent"], "main")
        self.assertIn("api-uncertain", handoff["text"])
        self.assertIn("User approval in issue #132", handoff["text"])
        self.assertEqual(handoff["text"].count("scripts/restart-server.sh"), 1)

    def test_light_verdict_cannot_clear_full_risk_or_unconfirmed_mergeability(self):
        with review.ledger() as db:
            self.enroll(db, 1, A, [edit("web/src/foo.ts", "// old", "// new")])
        self.wake()
        self.save(1, A, "No findings")
        self.cli("publish-ready", self.dispatches[0]["label"])
        self.diffs[A] = None  # An incomplete comparison now requires full review.
        with self.assertRaisesRegex(ValueError, "recorded full independent review"):
            self.batch([1], [f"1@{A}"], "User approved")
        self.diffs[A] = [edit("web/src/foo.ts", "// old", "// new")]
        self.pulls[1]["mergeable"] = None
        with self.assertRaisesRegex(ValueError, "mergeability unconfirmed"):
            self.batch([1])
        self.pulls[1]["mergeable"] = True

        def changed(path, pages=False):
            if "/issues/" in path:
                self.pulls[1]["head"] = {"sha": D}
            return self.api(path, pages)

        with patch.object(review, "api", side_effect=changed):
            with self.assertRaisesRegex(ValueError, "batch changed during verification"):
                self.batch([1])

    def test_round_hold_blocks_new_reviews_and_fixes_after_rotation(self):
        with review.ledger() as db:
            self.enroll(db, 1, A, [edit("docs/guide.md")])
        self.wake()
        self.save(1, A, "Actionable findings\n\n[P1] Previously found issue.")
        self.cli("publish-ready", self.dispatches[-1]["label"])
        self.wake()
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = self.diffs[A]
        self.wake()
        self.save(1, B, "Actionable findings\n\n[P3] A nit.\n### P2: New issue.\nNo P0/P1 findings.")
        self.pulls[1]["head"]["sha"] = C
        self.diffs[C] = self.diffs[A]
        self.actor = "rotated-coordinator"
        self.wake()
        self.assertEqual(len(self.dispatches), 2)
        self.assertIn(f"fix-pr-1-{A}", self.deliveries)
        self.assertNotIn(f"fix-pr-1-{B}", self.deliveries)
        self.assertIn("New issue", self.deliveries[f"notice-pr-1-{B}-1000000"]["text"])
        with review.ledger() as db:
            db.execute("update heads set ticket='early',state='reserved' where pr=1 and sha=?", (C,))
        with self.assertRaisesRegex(ValueError, "held for Main"):
            self.cli("begin", "early")
        with patch.object(review, "current_identity", return_value={"isMain": False}):
            with self.assertRaisesRegex(ValueError, "only Agent Manager Main"):
                self.cli("continue-round", "1", B, "--note", "Revise scope")
        with patch.object(review, "current_identity", return_value={
                "isMain": True, "workstream": {"name": "Agent Manager"}}):
            self.cli("continue-round", "1", B, "--note", "narrow: Main confirmed the revised scope")
        self.cli("begin", "early")
        self.assertEqual(len([d for d in self.deliveries.values() if d["agent"] == "main"]), 1)

    def test_p3_round_with_severity_mentions_does_not_create_a_hold(self):
        with review.ledger() as db:
            for sha, report in ((A, "[P1] Existing failure"),
                                (B, "[P3] Nit\nNo P0/P1/P2 issues beyond the above.")):
                db.execute("insert into reviews(pr,sha,url,report,result) values(1,?,?,?,'actionable')",
                           (sha, "https://example.test/review", report))
            self.assertIsNone(review.check_rounds(db, 1))

    def test_group_refuses_unbounded_size_or_incompatible_implementers(self):
        with review.ledger() as db:
            self.enroll(db, 1, A, [edit("docs/guide.md", truncated=True)])
            self.enroll(db, 2, B, [edit("docs/other.md")], impl="other")
        with self.assertRaisesRegex(RuntimeError, "complete diffs"):
            self.wake(groups=[(1, 2)])
        self.diffs[A] = [edit("docs/guide.md", status="added", additions=799, deletions=0, changes=799,
                             patch="@@ -0,0 +1,799 @@\n" + "+line\n" * 799)]
        with self.assertRaisesRegex(RuntimeError, "at most 800 lines"):
            self.wake(groups=[(1, 2)])
        self.diffs[A] = [edit("docs/guide.md")]
        with self.assertRaisesRegex(RuntimeError, "incompatible authors or implementers"):
            self.wake(groups=[(1, 2)])
        self.assertEqual(self.dispatches, [])


if __name__ == "__main__":
    unittest.main()
