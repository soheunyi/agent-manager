"""Probe the real wake, claim and publication paths with synthetic GitHub replies."""
import json
import re
import unittest
from unittest.mock import patch

import pr_review_policy_132 as fixture

review, A, B, BASE = fixture.review, fixture.A, fixture.B, fixture.BASE


class ComparisonTests(unittest.TestCase):
    def setUp(self):
        self.h = fixture.WorkflowTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)

    def test_one_comparison_per_single_dispatch_and_fresh_plan(self):
        h = self.h
        doc = fixture.edit("docs/guide.md")
        with review.ledger() as db:
            h.enroll(db, 1, A, [doc])
            h.enroll(db, 2, B, [fixture.edit("server/registry.ts")])
        with patch.object(review, "gh", wraps=h.gh) as gh:
            h.wake()
            self.assertEqual([c.args[3] for c in gh.call_args_list],
                             [f"repos/{review.REPO}/compare/{BASE}...{head}" for head in (A, B)])
            self.assertEqual([d["tier"] for d in h.dispatches], ["light", "heavy"])
            self.assertIn("Review depth light", h.dispatches[0]["brief"])
            self.assertIn("Review depth full", h.dispatches[1]["brief"])
            # Same pins, newly unavailable patch. Never reuse a dispatch verdict for planning.
            h.diffs[A] = [dict(doc, patch=None)]
            start = h.output.tell()
            h.cli("plan")
            status = json.loads(h.output.getvalue()[start:])
            self.assertEqual(gh.call_count, 4)
            self.assertEqual(status[0]["depth"], "full")
            self.assertIn("api-uncertain", status[0]["protected"])

    def test_missing_path_evidence_leaves_no_claim_and_retries_on_fresh_evidence(self):
        h = self.h
        with review.ledger() as db:
            h.enroll(db, 1, A, [fixture.edit("docs/guide.md")])
        for response in ["bad json", "null", "{}", '[{}]', '[{"filename":"a.md","status":"renamed"}]']:
            with patch.object(review, "gh", return_value=response), self.assertRaises(RuntimeError):
                h.wake()
            self.assertIsNone(h.ticket(1, A))
            self.assertFalse(h.dispatches)
        h.diffs[A] = [dict(fixture.edit("docs/guide.md"), previous_filename="server/dispatch/check.ts",
                           status="renamed")]
        h.wake()
        self.assertEqual(h.dispatches[0]["tier"], "heavy")
        self.assertIn("Review depth full", h.dispatches[0]["brief"])

    def test_hidden_paths_require_heavy_review(self):
        h = self.h
        with review.ledger() as db:
            h.enroll(db, 1, A, [fixture.edit(f"docs/{i}.md") for i in range(300)])
        h.wake()
        self.assertEqual(h.dispatches[0]["tier"], "heavy")
        self.assertIn("Review depth full", h.dispatches[0]["brief"])

    def test_commands_in_mixed_group_keep_separate_claims_checks_and_publications(self):
        h = self.h
        with review.ledger() as db:
            h.enroll(db, 1, A, [fixture.edit("server/parser.ts", "// old", "// new")])
            h.enroll(db, 2, B, [fixture.edit("server/parser.ts")])
        h.wake(groups=[(1, 2)])
        group, = h.dispatches
        text = group["brief"]
        for pr, head, depth in [(1, A, "light"), (2, B, "full")]:
            ticket = h.ticket(pr, head)
            block, = [block for block in text.split("\n\n") if f"PR #{pr}," in block]
            self.assertIn(f"head {head}, base {BASE}", block)
            self.assertIn("Review depth " + depth, block)
            self.assertEqual("npm run typecheck" in block, depth == "full")
            self.assertEqual("targeted vitest" in block, depth == "full")
            self.assertEqual(re.findall(r" begin ([0-9a-f.]+);", block), [ticket])
            self.assertEqual(re.findall(r" finish ([0-9a-f.]+) --body-file FILE", block), [ticket])
            self.assertIn("AM_REVIEW_SAVE_ONLY=1", block)
        h.save(2, B, "Actionable findings\n\n[P2] Recheck parsing.")
        h.save(1, A, "No findings")
        self.assertFalse(any(h.comments.values()))
        h.cli("publish-ready", group["label"])
        self.assertIn("No findings", h.comments[1][0]["body"])
        self.assertIn("Recheck parsing", h.comments[2][0]["body"])


if __name__ == "__main__":
    unittest.main()
