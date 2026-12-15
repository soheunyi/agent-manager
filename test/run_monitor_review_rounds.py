"""Tests for pr_review.py whole-comparison review policy, max-round helper, and exact-head P3 reporting."""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

BASE, A, B, C = (ch * 40 for ch in "fabc")


def edit(path, before="old", after="new", **fields):
    return dict(dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                     patch=f"@@ -1 +1 @@\n-{before}\n+{after}"), **fields)


class RunMonitorReviewRoundsTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.pulls = {}
        self.diffs = {}
        self.comments = {}
        self.dispatches = []
        self.deliveries = {}
        self.output = io.StringIO()
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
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
        if args[:2] == ("pr", "create"):
            return f"https://github.com/{review.REPO}/pull/1"
        path = next(arg for arg in args if arg.startswith("repos/"))
        if "/compare/" in path:
            left, right = path.split("/compare/", 1)[1].split("...", 1)
            self.assertEqual(left, BASE, "every comparison must use the PR base three-dot diff")
            files = self.diffs.get((left, right), self.diffs.get(right))
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            return left
        number = int(path.split("/")[-2])
        comments = self.comments.setdefault(number, [])
        result = dict(user={"login": review.OWNER}, body=json.loads(body)["body"],
                      html_url=f"https://example.test/{number}/{len(comments)}")
        comments.append(result)
        return json.dumps(result)

    def idea(self, actor, op, **fields):
        ws = dict(id="ws-1", name="Agent Manager")
        if op == "health":
            return dict(workstream=ws, workers=[], problems=[], prReviewWake=True)
        if op == "list":
            return dict(workstream=ws, ideas=[dict(id="src")], agents=[
                dict(id="main", place="main", idea=None, reach={"via": "queue"}),
                dict(id="owner", place="idea", idea="src", reach={"via": "queue"}),
                dict(id="impl", place="worker", idea="src", kind="codex", reach={"via": "herdr"}),
            ])
        if op == "dispatch":
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent="reviewer")
        if op == "review-delivery":
            self.deliveries[fields["reviewKey"]] = fields
            return {"status": "delivered"}
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def init_pr1(self, head=A, files=None):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=False,
                             head={"sha": head}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[head] = files or [edit("server/worker.ts", "const a = 1;", "const a = 2;")]
        with patch.object(review, "current_identity", return_value={
            "agent": {"id": "impl", "place": "worker"}, "workstream": {"id": "ws-1", "name": "Agent Manager"}, "idea": {"id": "src"},
        }):
            self.cli("attest", "codex", "1", "--idea", "src")
        self.cli("resolve", "--actor", "coord", "1", "--idea", "src", "--implementer", "impl")

    def finish_head(self, sha, body):
        with review.ledger() as db:
            ticket = db.execute("select ticket from heads where pr=1 and sha=?", (sha,)).fetchone()["ticket"]
        self.cli("begin", ticket)
        body_path = self.root / "rev.txt"
        body_path.write_text(body)
        self.cli("finish", ticket, "--body-file", str(body_path))
        self.cli("wake", "--actor", "coord")

    def test_unrelated_docs_change_keeps_whole_comparison_and_full_depth(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[0]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[0]["brief"])
        self.finish_head(A, "Actionable findings\n\n[P3] Naming nit in server/worker.ts:1.")
        self.assertIn(f"fix-pr-1-{A}", self.deliveries)

        # Head B adds an unrelated docs commit while whole comparison BASE...B still includes server/worker.ts:
        # must inspect three-dot diff from BASE and stay Review depth full, and still route fix-pr-1-B.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 1;", "const a = 2;"), edit("docs/notes.md", "a", "b")]
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[1]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[1]["brief"])
        self.finish_head(B, "Actionable findings\n\n[P3] Another nit in docs/notes.md:1.")
        self.assertIn(f"fix-pr-1-{B}", self.deliveries)
        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "clean independent review"):
                review.batch(db, "coord", [1], [], "clean")

    def test_p1_then_p3_preserves_fix_gate_and_reports_exact_head_p3_readonly(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P1] Real bug in server/worker.ts:1.")
        self.assertIn(f"fix-pr-1-{A}", self.deliveries)

        before = self.output.tell()
        self.cli("status", "--verdicts")
        self.assertEqual(self.output.getvalue()[before:].splitlines()[0], f"PR #1 {A}: actionable")

        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 1;", "const a = 3;")]
        self.cli("wake", "--actor", "coord")
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[1]["brief"])
        self.finish_head(B, "Actionable findings\n\n[P3] Minor nit in server/worker.ts:2.")

        # Fix requests and holds remain unchanged; P3 does not auto-clear or pass batch().
        self.assertIn(f"fix-pr-1-{B}", self.deliveries)
        with review.ledger() as db:
            self.assertIsNone(review.check_rounds(db, 1))
            with self.assertRaisesRegex(ValueError, "clean independent review"):
                review.batch(db, "coord", [1], [], "clean")

        before = self.output.tell()
        self.cli("status", "--verdicts")
        self.assertIn(f"PR #1 {B}: actionable (P3: 1)", self.output.getvalue()[before:])

        before = self.output.tell()
        self.cli("plan")
        plan = json.loads(self.output.getvalue()[before:])
        self.assertEqual(plan[0]["p3Items"], ["[P3] Minor nit in server/worker.ts:2."])
        self.assertTrue(plan[0]["allP3"])

    def test_delayed_stale_verdict_does_not_bleed_onto_live_head_or_clear_clean_gate(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket_a = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket_a)
        body_path = self.root / "stale.txt"
        body_path.write_text("Actionable findings\n\n[P3] Stale head nit.")
        with patch.dict("os.environ", {"AM_REVIEW_SAVE_ONLY": "1"}):
            self.cli("finish", ticket_a, "--body-file", str(body_path))

        # Live head moves to B before stale verdict on A is published/routed.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 1;", "const a = 4;")]
        self.cli("wake", "--actor", "coord")
        self.assertIn(f"PR #1", self.dispatches[1]["brief"])
        self.assertIn(f"head {B}", self.dispatches[1]["brief"])

        # Publish delayed A comment afterward: exact-head P3 status/plan on live B must report empty/unreviewed.
        self.cli("publish-ready", self.dispatches[0]["label"])
        self.cli("wake", "--actor", "coord")

        before = self.output.tell()
        self.cli("status", "--verdicts")
        self.assertNotIn("(P3:", self.output.getvalue()[before:])

        before = self.output.tell()
        self.cli("plan")
        plan = json.loads(self.output.getvalue()[before:])
        self.assertIsNone(plan[0]["verdict"])
        self.assertEqual(plan[0]["p3Items"], [])
        self.assertFalse(plan[0]["allP3"])

        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "clean independent review"):
                review.batch(db, "coord", [1], [], "clean")

    def test_recurring_finding_preserves_fix_and_hold_policy_and_max_rounds_helper(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P1] Missing check in server/worker.ts:10.")

        # Round 2 repeats the same finding (shifted line number) -> recurring finding does NOT trigger hold, still dispatches fix.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 1;", "const a = 20;")]
        self.cli("wake", "--actor", "coord")
        self.finish_head(B, "Actionable findings\n\n[P1] Missing check in server/worker.ts:25.")
        self.assertIn(f"fix-pr-1-{B}", self.deliveries)
        with review.ledger() as db:
            self.assertIsNone(review.check_rounds(db, 1))

        # max_rounds=3 helper triggers on 3rd round with a new P1/P2 finding while default remains 2.
        with review.ledger() as db:
            db.execute("delete from reviews")
            db.execute("delete from round_holds")
            for sha, msg in [(A, "[P1] Bug 1"), (B, "[P2] Bug 2")]:
                db.execute("insert into reviews(pr,sha,url,report,result) values(1,?,?,?,'actionable')",
                           (sha, "https://example.test/r", msg))
            self.assertIsNone(review.check_rounds(db, 1, max_rounds=3))
            db.execute("insert into reviews(pr,sha,url,report,result) values(1,?,?,?,'actionable')",
                       (C, "https://example.test/r", "[P1] Bug 3"))
            hold3 = review.check_rounds(db, 1, max_rounds=3)
            self.assertIsNotNone(hold3)
            self.assertEqual(hold3["sha"], C)

    def test_absence_of_delta_receipts_and_light_tier_rules(self):
        self.init_pr1(A, [edit("docs/notes.md")])
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth light", self.dispatches[0]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[0]["brief"])
        self.finish_head(A, "No findings\n\nVerified docs.")

        with review.ledger() as db:
            tables = {r[0] for r in db.execute("select name from sqlite_master where type='table'").fetchall()}
            self.assertNotIn("incremental_chains", tables)
            self.assertNotIn("p3_items", tables)
            chk = db.execute("select pr, sha, base, depth, digest from review_checks where pr=1 and sha=?", (A,)).fetchone()
            self.assertEqual((chk["base"], chk["depth"]), (BASE, "light"))
            self.assertTrue(bool(chk["digest"]))
            review.batch(db, "coord", [1], [], "clean")

        self.assertEqual(review.classify_files([edit("docs/notes.md")])["depth"], "light")
        self.assertEqual(review.classify_files([edit("server/dispatch/runtime.ts", "// a", "// b")])["depth"], "full")

    def test_exact_head_p3_display_preserves_same_title_findings_on_distinct_lines(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        line1 = "[P3] Naming nit in server/worker.ts:10."
        line2 = "[P3] Naming nit in server/worker.ts:42."
        self.finish_head(A, f"Actionable findings\n\n{line1}\n{line2}")

        before = self.output.tell()
        self.cli("status", "--verdicts")
        self.assertIn(f"PR #1 {A}: actionable (P3: 2)", self.output.getvalue()[before:])

        before = self.output.tell()
        self.cli("plan")
        plan = json.loads(self.output.getvalue()[before:])
        self.assertEqual(plan[0]["p3Items"], [line1, line2])
        self.assertTrue(plan[0]["allP3"])


if __name__ == "__main__":
    unittest.main()
