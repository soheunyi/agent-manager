"""Tests for pr_review.py review-round policy and light-tier rules (Items 6 & 7)."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

BASE, BASE2, A, B, C, D = (ch * 40 for ch in "feabcd")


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
        self.merge_bases = {}
        self.comments = {}
        self.dispatches = []
        self.deliveries = {}
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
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
            files = self.diffs.get((left, right), self.diffs.get(right))
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            return self.merge_bases.get((left, right), left)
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

    def test_consecutive_p3_followups_keep_full_depth_with_incremental_brief_and_batch(self):
        self.init_pr1(A)

        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[0]["brief"])
        self.finish_head(A, "Actionable findings\n\n[P3] Minor naming nit in server/worker.ts:1.")

        # Source changes after P3 stay Review depth full (#132) while using incremental diff A..B in brief
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 2;", "const a = 3;")]
        self.cli("wake", "--actor", "coord")
        self.assertIn(f"last reviewed head {A} to {B} ({A}..{B})", self.dispatches[1]["brief"])
        self.assertIn("Review depth full", self.dispatches[1]["brief"])
        self.finish_head(B, "Actionable findings\n\n[P3] One remaining nit in server/worker.ts:1.")
        # First P3 sends fix-pr-1-A; repeat all-P3 round B avoids automatic fix-pr-1-B while staying actionable
        self.assertIn(f"fix-pr-1-{A}", self.deliveries)
        self.assertNotIn(f"fix-pr-1-{B}", self.deliveries)
        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "clean independent review"):
                review.batch(db, "coord", [1], [], "clean")
            open_p3 = db.execute("select sha, item from p3_items where pr=1 and resolved_at_ms is null").fetchall()
            self.assertEqual([(r["sha"], r["item"]) for r in open_p3], [(B, "[P3] One remaining nit in server/worker.ts:1.")])

        # Follow-up C after P3 B also stays Review depth full with B..C incremental diff and passes batch()
        self.pulls[1]["head"]["sha"] = C
        self.diffs[C] = [edit("server/worker.ts", "const a = 3;", "const a = 4;")]
        self.cli("wake", "--actor", "coord")
        self.assertIn(f"last reviewed head {B} to {C} ({B}..{C})", self.dispatches[2]["brief"])
        self.assertIn("Review depth full", self.dispatches[2]["brief"])
        self.finish_head(C, "No findings\n\nFull checks passed.")

        with review.ledger() as db:
            remaining = db.execute("select count(*) from p3_items where pr=1 and resolved_at_ms is null").fetchone()[0]
            self.assertEqual(remaining, 0)
            review.batch(db, "coord", [1], [], "clean")
        self.assertTrue(any("Merge batch" in d["text"] for d in self.deliveries.values()))

    def test_p1_blocker_and_moved_base_require_full_three_dot_diff(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P1] Real bug in server/worker.ts:1.")

        # Follow-up B after a P1 blocker must inspect three-dot diff from base (not incremental A..B)
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "old", "new")]
        self.cli("wake", "--actor", "coord")
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[1]["brief"])
        self.assertNotIn(f"last reviewed head {A}", self.dispatches[1]["brief"])

        # After an all-P3 full review, a moved PR base invalidates same_comparison and requires full three-dot diff
        self.diffs[C] = [edit("server/worker.ts", "const a = 2;", "const a = 3;")]
        self.pulls[1]["head"]["sha"] = C
        self.finish_head(B, "Actionable findings\n\n[P3] Minor nit.")
        # Pretend B was full verified review on BASE, then base moves to BASE2 for head C
        with review.ledger() as db:
            db.execute("update review_checks set depth='full' where pr=1 and sha=?", (B,))
        self.pulls[1]["base"]["sha"] = BASE2
        with patch.object(review, "same_comparison", side_effect=lambda old_base, new_base, sha: old_base == new_base):
            self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[2]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[2]["brief"])

    def test_prior_p3_never_downgrades_heavy_substantive_or_incomplete_diffs(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P3] Naming nit.")

        # 1. Heavy path server/dispatch.ts must stay full
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/dispatch.ts", "a();", "b();")]
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[-1]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[-1]["brief"])

        # 2. Truncated >=300-file comparison must stay full plus api-uncertain
        self.pulls[1]["head"]["sha"] = C
        self.diffs[C] = [edit(f"docs/f{i}.md") for i in range(300)]
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[-1]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[-1]["brief"])
        c_info = review.compare_info(BASE, C)
        self.assertEqual(c_info["depth"], "full")
        self.assertIn("api-uncertain", c_info["protected"])
        self.assertIsNone(c_info["lines"])

        # 3. Incomplete/missing patch must stay full plus api-uncertain
        self.pulls[1]["head"]["sha"] = D
        self.diffs[D] = [dict(filename="server/worker.ts", status="modified", additions=1, deletions=1, changes=2, patch=None)]
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[-1]["brief"])
        d_info = review.compare_info(BASE, D)
        self.assertEqual(d_info["depth"], "full")
        self.assertIn("api-uncertain", d_info["protected"])

    def test_exact_bc_diff_incomplete_diverged_and_132_batch_fail_closed(self):
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P3] Minor nit.")

        # Null digest cannot authorize an incremental diff
        with review.ledger() as db:
            db.execute("update review_checks set digest=null where pr=1 and sha=?", (A,))
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 2;", "const a = 3;")]
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[1]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[1]["brief"])
        self.finish_head(B, "Actionable findings\n\n[P3] Minor nit 2.")

        # Diverged/amended B (merge_base != B) falls back to three-dot diff from BASE
        self.pulls[1]["head"]["sha"] = C
        self.diffs[(BASE, C)] = [edit("server/worker.ts", "const a = 1;", "const a = 4;")]
        self.merge_bases[(B, C)] = BASE
        self.cli("wake", "--actor", "coord")
        self.assertIn("Review depth full", self.dispatches[2]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[2]["brief"])
        del self.merge_bases[(B, C)]

        # Incomplete B..C evidence keeps full + api-uncertain + heavy tier even when BASE..C looks non-heavy
        self.pulls[1]["head"]["sha"] = D
        self.diffs[(BASE, D)] = [edit("server/worker.ts", "const a = 1;", "const a = 5;")]
        self.diffs[(B, D)] = [edit(f"docs/d{i}.md") for i in range(300)]
        self.cli("wake", "--actor", "coord")
        self.assertEqual(self.dispatches[3]["tier"], "heavy")
        self.assertIn("Review depth full", self.dispatches[3]["brief"])
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[3]["brief"])
        self.finish_head(D, "No findings\n\nAll good.")

        # #132 fail-closed: a clean light check can NEVER pass batch() for a source-changing PR, even after P3
        with review.ledger() as db:
            db.execute("update review_checks set depth='light' where pr=1 and sha=?", (D,))
            with self.assertRaisesRegex(ValueError, "needs a recorded full independent review"):
                review.batch(db, "coord", [1], [], "clean")

    def test_round_cap_ignores_env_overrides_and_requires_main_release(self):
        # Production check_rounds ignores env overrides (both AM_REVIEW_MAX_ROUNDS=3 and malformed strings)
        self.init_pr1(A)
        with patch.dict(os.environ, {"AM_REVIEW_MAX_ROUNDS": "3"}):
            self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P1] Bug 1.")

        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 2;", "const a = 3;")]
        with patch.dict(os.environ, {"AM_REVIEW_MAX_ROUNDS": "not-an-int"}):
            self.cli("wake", "--actor", "coord")
        self.finish_head(B, "Actionable findings\n\n[P2] Bug 2.")

        with review.ledger() as db:
            hold = review.check_rounds(db, 1)
            self.assertIsNotNone(hold)
            self.assertEqual(hold["sha"], B)
            with self.assertRaisesRegex(ValueError, "needs a recorded full|held|cannot merge"):
                review.batch(db, "coord", [1], [], "clean")

            # Main releases the hold explicitly via decision update (continue-round behavior)
            db.execute("update round_holds set decision='continue' where pr=1 and sha=?", (B,))
            self.assertIsNone(review.check_rounds(db, 1))

        # Direct max_rounds=3 helper remains tested while default stays 2 per coordinator.md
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

    def test_light_tier_classification_rules(self):
        self.assertEqual(review.classify_files([edit("docs/notes.md")])["depth"], "light")
        self.assertEqual(review.classify_files([edit("config/worker-defaults.json")])["depth"], "light")
        self.assertEqual(review.classify_files([edit("server/foo.ts", "// a", "// b")])["depth"], "light")
        self.assertEqual(review.classify_files([edit("server/dispatch/runtime.ts", "// a", "// b")])["depth"], "full")
        self.assertEqual(review.classify_files([edit("plugin/skills/relay/agents/openai.yaml", "a: 1", "a: 2")])["depth"], "full")

    def test_unstable_base_merge_base_fallback_and_batch_chain_recheck(self):
        # 1. If base merge-base at B differs from A even with same base string, dispatch falls back to whole comparison.
        self.init_pr1(A)
        self.cli("wake", "--actor", "coord")
        self.finish_head(A, "Actionable findings\n\n[P3] Nit 1.")

        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("server/worker.ts", "const a = 2;", "const a = 3;")]
        self.merge_bases[(BASE, A)] = BASE
        self.merge_bases[(BASE, B)] = D
        self.cli("wake", "--actor", "coord")
        self.assertIn("inspect the three-dot diff from the given base", self.dispatches[-1]["brief"])
        with review.ledger() as db:
            self.assertIsNone(db.execute("select 1 from incremental_chains where pr=1 and sha=?", (B,)).fetchone())
        del self.merge_bases[(BASE, A)]
        del self.merge_bases[(BASE, B)]
        self.finish_head(B, "Actionable findings\n\n[P3] Nit 2.")

        # 2. Authorize incremental review for C anchored cleanly to B, then verify batch() catches chain invalidation.
        self.pulls[1]["head"]["sha"] = C
        self.diffs[C] = [edit("server/worker.ts", "const a = 3;", "const a = 4;")]
        self.cli("wake", "--actor", "coord")
        self.assertIn(f"last reviewed head {B} to {C} ({B}..{C})", self.dispatches[-1]["brief"])
        self.finish_head(C, "No findings\n\nChecks passed.")

        # Diverged base at batch() time rejects the incremental clean C verdict
        self.merge_bases[(BASE, C)] = D
        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "whole-comparison review"):
                review.batch(db, "coord", [1], [], "clean")
        del self.merge_bases[(BASE, C)]

        # Tampered predecessor comment digest on B rejects C at batch() time too
        saved_body = self.comments[1][1]["body"]
        self.comments[1][1]["body"] = saved_body + " tampered"
        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "whole-comparison review"):
                review.batch(db, "coord", [1], [], "clean")
        self.comments[1][1]["body"] = saved_body

        # Unmodified verified chain passes batch() cleanly
        with review.ledger() as db:
            review.batch(db, "coord", [1], [], "clean")


if __name__ == "__main__":
    unittest.main()
