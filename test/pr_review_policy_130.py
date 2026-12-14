"""Isolated unit and ledger tests for issue #130 five review policy rules and automation."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "plugin/skills/agent-manager"))
import pr_review as review

A, B, C, D, E, BASE = (c * 40 for c in "abcde0")


class TierAndP2DetectionTests(unittest.TestCase):
    def test_tier_classification_light_vs_full(self):
        # Pure docs/config -> light policy tier, light worker tier.
        light_docs = review.classify_files([], detailed_files=[
            {"filename": "docs/hub-plan.md", "status": "added", "additions": 120, "deletions": 0},
            {"filename": "README.md", "status": "modified", "additions": 2, "deletions": 1},
        ])
        self.assertEqual(light_docs["policy_tier"], "light")
        self.assertEqual(light_docs["worker_tier"], "light")

        light_cfg = review.classify_files([], detailed_files=[
            {"filename": "config/worker-defaults.json", "status": "modified", "additions": 1, "deletions": 1},
        ])
        self.assertEqual(light_cfg["policy_tier"], "light")
        self.assertEqual(light_cfg["worker_tier"], "light")

        # Small comment-only code edit -> light.
        comment_patch = "@@ -1,3 +1,5 @@\n // existing comment\n+// explain why we keep this guard\n+/* block note */\n const x = 1;"
        light_comment = review.classify_files([], detailed_files=[
            {"filename": "server/triage.ts", "status": "modified", "additions": 2, "deletions": 0, "patch": comment_patch},
        ])
        self.assertEqual(light_comment["policy_tier"], "light")

        # Arithmetic `* 2;` without block-comment context must NOT be misclassified as a comment.
        arith_patch = "@@ -1,2 +1,3 @@\n const total = count\n+  * 2;\n return total;"
        not_comment = review.classify_files([], detailed_files=[
            {"filename": "server/triage.ts", "status": "modified", "additions": 1, "deletions": 0, "patch": arith_patch},
        ])
        self.assertEqual(not_comment["policy_tier"], "full")

        # Missing/truncated patch on code file stays full.
        truncated = review.classify_files([], detailed_files=[
            {"filename": "server/triage.ts", "status": "modified", "additions": 2, "deletions": 0},
        ])
        self.assertEqual(truncated["policy_tier"], "full")

        # Heavy path stays full + worker heavy, even for comment-only edits.
        heavy = review.classify_files([], detailed_files=[
            {"filename": "server/dispatch/decide.ts", "status": "modified", "additions": 1, "deletions": 0, "patch": comment_patch},
        ])
        self.assertEqual(heavy["policy_tier"], "full")
        self.assertEqual(heavy["worker_tier"], "heavy")
        self.assertEqual(heavy["tier_reason"], "Review changes to server/dispatch/decide.ts")

        # New isolated test file vs modified existing test file.
        new_test = review.classify_files([], detailed_files=[
            {"filename": "test/new-isolated.test.ts", "status": "added", "additions": 50, "deletions": 0},
        ])
        self.assertEqual(new_test["policy_tier"], "full")
        self.assertEqual(new_test["existing_test_edits"], [])

        mod_test = review.classify_files([], detailed_files=[
            {"filename": "test/existing.test.ts", "status": "modified", "additions": 2, "deletions": 1},
        ])
        self.assertEqual(mod_test["existing_test_edits"], ["test/existing.test.ts"])

        # Fail-closed API surface detection: plain interface-field addition in shared/types.ts MUST flag api_edits.
        plain_iface = review.classify_files([], detailed_files=[{
            "filename": "shared/types.ts",
            "status": "modified",
            "additions": 1,
            "deletions": 0,
            "patch": "@@ -10,2 +10,3 @@\n+export interface Snapshot { newField: string }",
        }])
        self.assertEqual(plain_iface["api_edits"], ["shared/types.ts"])

        plain_field = review.classify_files([], detailed_files=[{
            "filename": "shared/types.ts",
            "status": "modified",
            "additions": 1,
            "deletions": 0,
            "patch": "@@ -20,2 +20,3 @@\n export interface AgentView {\n+  newField: string;\n }",
        }])
        self.assertEqual(plain_field["api_edits"], ["shared/types.ts"])

        # Comment-only edit in shared/types.ts is not an API change.
        comment_types = review.classify_files([], detailed_files=[{
            "filename": "shared/types.ts",
            "status": "modified",
            "additions": 1,
            "deletions": 0,
            "patch": "@@ -1,2 +1,3 @@\n+// clarify existing field semantics",
        }])
        self.assertEqual(comment_types["api_edits"], [])
        self.assertEqual(comment_types["api_status"], "clear")

        # P2 API-surface gate: server/*Routes.ts, everything under shared/, and non-comment /api/ or query param edits under server/.
        for path, patch in (
            ("server/boardRoutes.ts", "@@ -1,1 +1,2 @@\n+return sendJson(res, 200, { ok: true });"),
            ("server/todoRoutes.ts", "@@ -1,1 +1,2 @@\n+if (url.pathname === '/api/todos') return listTodos(res);"),
            ("shared/wireFrame.ts", "@@ -1,1 +1,2 @@\n+export type WireDelta = { seq: number };"),
            ("shared/router.ts", "@@ -1,1 +1,2 @@\n+export const ROUTE_VERSION = 2;"),
            ("shared/usageScore.ts", "@@ -1,1 +1,2 @@\n+export const FLOOR = 0.1;"),
            ("server/customHandler.ts", "@@ -1,1 +1,2 @@\n+if (url.pathname === '/api/custom') return ok();"),
            ("server/customQuery.ts", "@@ -1,1 +1,2 @@\n+const limit = url.searchParams.get('limit');"),
            ("server/customLink.ts", "@@ -1,1 +1,2 @@\n+const target = `${base}?peek=1`;"),
        ):
            with self.subTest(path=path):
                res = review.classify_files([], detailed_files=[{
                    "filename": path, "status": "modified", "additions": 1, "deletions": 0, "patch": patch,
                }])
                self.assertEqual(res["api_edits"], [path])
                self.assertEqual(res["api_status"], "api-surface")
                self.assertEqual(res["policy_tier"], "full")

        # Non-API server edit with a clean patch stays clear; missing/truncated patch marks api-uncertain.
        non_api_server = review.classify_files([], detailed_files=[{
            "filename": "server/triage.ts",
            "status": "modified",
            "additions": 2,
            "deletions": 0,
            "patch": "@@ -1,1 +1,3 @@\n+// mentions /api/ only in a comment\n+const capped = Math.min(a, b);",
        }])
        self.assertEqual(non_api_server["api_edits"], [])
        self.assertEqual(non_api_server["api_uncertain"], [])
        self.assertEqual(non_api_server["api_status"], "clear")

        uncertain_server = review.classify_files([], detailed_files=[{
            "filename": "server/triage.ts", "status": "modified", "additions": 120, "deletions": 40,
        }])
        self.assertEqual(uncertain_server["api_edits"], [])
        self.assertEqual(uncertain_server["api_uncertain"], ["server/triage.ts"])
        self.assertEqual(uncertain_server["api_status"], "api-uncertain")
        self.assertEqual(uncertain_server["policy_tier"], "full")

    def test_new_p2_plus_detection_for_round_two(self):
        round1 = ["Actionable findings\n\n- [P2] server/foo.ts:10 race when clearing cache\nTypecheck passed."]
        # P3 only -> does not trigger stop.
        self.assertEqual(
            review.detect_new_p2_plus("Actionable findings\n\n- [P3] server/foo.ts:12 rename helper", round1),
            (False, []),
        )
        # P3-only round 2 whose summary prose mentions P0/P1/P2 must NOT trigger the two-round cap.
        repro_r1 = ["Actionable findings\n\n[P1] a.ts:1 foo breaks bar"]
        repro_r2 = "Actionable findings\n\n[P3] b.ts:4 naming nit\n\nNo P0/P1/P2 issues beyond the above."
        self.assertEqual(review.detect_new_p2_plus(repro_r2, repro_r1), (False, []))
        prose_r2 = "Actionable findings\n\n- [P3] b.ts:4 naming nit\nFixed round-1 P1 and P2 issues; only minor naming left."
        self.assertEqual(review.detect_new_p2_plus(prose_r2, repro_r1), (False, []))
        # Same recurring P2 -> does not trigger stop.
        self.assertEqual(
            review.detect_new_p2_plus("Actionable findings\n\n- [P2] server/foo.ts:10 race when clearing cache", round1),
            (False, []),
        )
        self.assertEqual(
            review.detect_new_p2_plus("Actionable findings\n\n- [P2] (recurring) server/foo.ts:10 race when clearing cache", round1),
            (False, []),
        )
        # New P2 / P1 / P0 with leading tags -> triggers stop.
        triggered, lines = review.detect_new_p2_plus(
            "Actionable findings\n\n- [P2] server/bar.ts:44 stale revision dropped on reconnect", round1
        )
        self.assertTrue(triggered)
        self.assertEqual(len(lines), 1)
        self.assertTrue(review.detect_new_p2_plus("Actionable findings\n\nP2: server/bar.ts:44 stale revision", round1)[0])
        self.assertTrue(review.detect_new_p2_plus("Actionable findings\n\n- **P1:** crash on empty snapshot", round1)[0])
        self.assertTrue(review.detect_new_p2_plus("Actionable findings\n\n- [P0] auth bypass on route", round1)[0])
        # Legacy identical untagged blocking line -> does not trigger stop.
        legacy_r1 = ["Actionable findings\n\nBlocking finding at parser.ts:8. Targeted tests passed."]
        self.assertFalse(review.detect_new_p2_plus(legacy_r1[0], legacy_r1)[0])
        # Legacy NEW untagged blocking line -> triggers stop.
        self.assertTrue(review.detect_new_p2_plus(
            "Actionable findings\n\nBlocking finding at router.ts:99 causes data loss.", legacy_r1
        )[0])


class PolicyWorkflowTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(review, "ROOT", self.root))
        self._ledger_cm = review.ledger()
        self.db = self._ledger_cm.__enter__()
        self.addCleanup(self._close_ledger)
        self.ws_id = "ws-am"
        self.pulls = {}
        self.compares = {}
        self.comments = {}
        self.workers = []
        self.agents = [
            dict(id="main-1", idea=None, place="main", reach={"via": "queue"}, kind="codex"),
            dict(id="idea-owner-1", idea="idea-1", place="idea", reach={"via": "queue"}, kind="codex"),
            dict(id="worker-1", idea="idea-1", place="worker", reach={"via": "herdr"}, kind="codex"),
            dict(id="idea-owner-2", idea="idea-2", place="idea", reach={"via": "queue"}, kind="codex"),
            dict(id="worker-2", idea="idea-2", place="worker", reach={"via": "herdr"}, kind="codex"),
        ]
        self.dispatched = []
        self.deliveries = []
        self.sent_main = []
        self.main_inbox = []
        self.fail_next_main_send = False
        self.drop_next_main_send_after_delivery = False
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        stack.enter_context(patch.object(review, "manager", side_effect=self.manager))

    def _close_ledger(self):
        if self._ledger_cm is not None:
            cm = self._ledger_cm
            self._ledger_cm = None
            cm.__exit__(None, None, None)

    def run_cli(self, *args, env=None):
        self._close_ledger()
        try:
            with patch.object(sys, "argv", ["pr_review.py", *args]):
                if env:
                    with patch.dict("os.environ", env):
                        review.main()
                else:
                    review.main()
        finally:
            self._ledger_cm = review.ledger()
            self.db = self._ledger_cm.__enter__()

    def add_pr(self, number, sha, *, kind="codex", idea_id="idea-1", impl="worker-1",
               files=None, mergeable=True, mergeable_state="clean", title=None):
        self.pulls[number] = {
            "number": number,
            "title": title or f"PR #{number}",
            "user": {"login": review.OWNER},
            "state": "open",
            "draft": False,
            "head": {"sha": sha},
            "base": {"sha": BASE},
            "mergeable": mergeable,
            "mergeable_state": mergeable_state,
        }
        self.compares[(BASE, sha)] = files if files is not None else [
            {"filename": "docs/note.md", "status": "modified", "additions": 5, "deletions": 2}
        ]
        self.comments.setdefault(number, [])
        review.record(self.db, number, kind, idea_id, impl)

    def api(self, path, pages=False):
        if path == "user":
            return {"login": review.OWNER}
        if path == f"repos/{review.REPO}/pulls?state=open&per_page=100":
            return [p for p in self.pulls.values() if p["state"] == "open"]
        if path.startswith(f"repos/{review.REPO}/pulls/"):
            num = int(path.rsplit("/", 1)[-1])
            return self.pulls[num]
        if path.startswith(f"repos/{review.REPO}/issues/") and "/comments?" in path:
            num = int(path.split("/issues/")[1].split("/")[0])
            return list(self.comments.get(num, []))
        if path.startswith(f"repos/{review.REPO}/compare/"):
            pair = path.split("/compare/")[1]
            base, sha = pair.split("...")
            return {"files": self.compares.get((base, sha), [])}
        self.fail(f"unexpected api call: {path}")

    def gh(self, *args, body=None):
        if "POST" in args:
            path = next(a for a in args if a.startswith(f"repos/{review.REPO}/issues/"))
            num = int(path.split("/issues/")[1].split("/")[0])
            payload = json.loads(body)
            comment = {
                "user": {"login": review.OWNER},
                "body": payload["body"],
                "html_url": f"https://example.test/pr/{num}/comment/{len(self.comments[num]) + 1}",
            }
            self.comments[num].append(comment)
            return json.dumps(comment)
        if "--jq" in args:
            path = next(a for a in args if "/compare/" in a)
            base, sha = path.split("/compare/")[1].split("...")
            names = []
            for f in self.compares.get((base, sha), []):
                if f.get("filename"):
                    names.append(f["filename"])
                if f.get("previous_filename"):
                    names.append(f["previous_filename"])
            return "\n".join(names)
        self.fail(f"unexpected gh call: {args}")

    def idea(self, actor, op, **fields):
        if op == "health":
            return {"workstream": {"id": self.ws_id, "name": "Agent Manager"}, "workers": self.workers, "prReviewWake": True}
        if op == "list":
            return {
                "workstream": {"id": self.ws_id, "name": "Agent Manager"},
                "ideas": [{"id": "idea-1"}, {"id": "idea-2"}],
                "agents": self.agents,
            }
        if op == "dispatch":
            self.dispatched.append(fields)
            return {"decision": "fresh-session", "agent": f"reviewer-{len(self.dispatched)}"}
        if op == "review-delivery":
            self.deliveries.append(fields)
            return {"status": "delivered"}
        self.fail(f"unexpected idea op: {op}")

    def manager(self, path, payload=None):
        if path.startswith("inbox?"):
            return {"agent": "codex-app:main", "messages": list(self.main_inbox),
                    "text": "\n".join(m["text"] for m in self.main_inbox)}
        if path == "send":
            if self.fail_next_main_send:
                self.fail_next_main_send = False
                raise OSError("network dropped before send")
            msg = {"id": len(self.sent_main) + 1, "to": payload["to"], "text": payload["text"]}
            self.sent_main.append(msg)
            self.main_inbox.append(msg)
            if self.drop_next_main_send_after_delivery:
                self.drop_next_main_send_after_delivery = False
                raise OSError("connection reset after server queued message")
            return {"outcome": "queued", "id": msg["id"]}
        self.fail(f"unexpected manager path: {path}")

    def test_light_tier_uses_light_independent_review_brief(self):
        self.add_pr(10, A, files=[{"filename": "config/worker-defaults.json", "status": "modified", "additions": 1, "deletions": 1}])
        review.wake(self.db, "coord-1")
        self.assertEqual(len(self.dispatched), 1)
        task = self.dispatched[0]
        self.assertEqual(task["tier"], "light")
        self.assertIn("Light independent review", task["brief"])
        self.assertEqual(task["reviewAuthor"], "codex")

    def test_plan_reports_tiers_overlaps_and_eligible_groups_read_only(self):
        self.add_pr(10, A, idea_id="idea-1", files=[{"filename": "docs/a.md", "status": "added", "additions": 40, "deletions": 0}])
        self.add_pr(11, B, idea_id="idea-2", files=[{"filename": "config/worker-defaults.json", "status": "modified", "additions": 2, "deletions": 2}])
        self.add_pr(12, C, idea_id="idea-1", files=[{"filename": "server/dispatch.ts", "status": "modified", "additions": 20, "deletions": 5}])
        self.add_pr(13, D, idea_id="idea-2", files=[{"filename": "server/dispatch/queue.ts", "status": "modified", "additions": 30, "deletions": 10}])
        before = (self.root / "reviews/pr-review.db").read_bytes()
        buf = io.StringIO()
        with redirect_stdout(buf):
            report = review.plan_report()
        self.assertEqual(before, (self.root / "reviews/pr-review.db").read_bytes())
        by_pr = {e["pr"]: e for e in report["prs"]}
        self.assertEqual(by_pr[10]["policy_tier"], "light")
        self.assertEqual(by_pr[11]["policy_tier"], "light")
        self.assertEqual(by_pr[12]["policy_tier"], "full")
        self.assertEqual(by_pr[12]["worker_tier"], "heavy")
        self.assertEqual(report["area_overlaps"], {"server/dispatch": [12, 13]})
        self.assertEqual(report["suggested_groups"], [
            {"reason": "light-tier", "prs": [10, 11], "diff_lines": 44},
            {"reason": "related-area", "prs": [12, 13], "diff_lines": 65},
        ])

    def test_combined_review_guardrails_individual_verdicts_and_isolated_fixes(self):
        # 1. Rejects over 800 combined diff lines.
        self.add_pr(20, A, idea_id="idea-1", files=[{"filename": "docs/a.md", "status": "added", "additions": 500, "deletions": 0}])
        self.add_pr(21, B, idea_id="idea-2", impl="worker-2", files=[{"filename": "docs/b.md", "status": "added", "additions": 301, "deletions": 0}])
        with self.assertRaisesRegex(ValueError, "801 lines"):
            review.dispatch_group(self.db, "coord-1", [20, 21])

        # 2. Rejects unrelated full-tier PRs.
        self.add_pr(22, C, idea_id="idea-1", files=[{"filename": "server/usage.ts", "status": "modified", "additions": 20, "deletions": 5}])
        self.add_pr(23, D, idea_id="idea-2", files=[{"filename": "web/App.tsx", "status": "modified", "additions": 15, "deletions": 3}])
        with self.assertRaisesRegex(ValueError, "unrelated full-tier PRs"):
            review.dispatch_group(self.db, "coord-1", [22, 23])

        # 3. Rejects mixing incompatible agent author providers.
        self.add_pr(24, E, kind="claude", idea_id="idea-2", impl="worker-2",
                    files=[{"filename": "docs/c.md", "status": "added", "additions": 10, "deletions": 0}])
        with self.assertRaisesRegex(ValueError, "mixes agent author providers"):
            review.dispatch_group(self.db, "coord-1", [20, 24])

        # 4. Accepts light-tier PRs under 800 lines with compatible provider, publishes individual SHA verdicts,
        # and isolates actionable fix from clean PR.
        self.compares[(BASE, B)] = [{"filename": "docs/b.md", "status": "added", "additions": 50, "deletions": 0}]
        gticket = review.dispatch_group(self.db, "coord-1", [20, 21])
        self.assertIsNotNone(gticket)
        self.assertEqual(len(self.dispatched), 1)
        self.assertEqual(self.dispatched[0]["label"], f"review-pr-group-{gticket}")
        self.assertIn(f"finish {gticket} --pr 20", self.dispatched[0]["brief"])
        self.assertIn(f"finish {gticket} --pr 21", self.dispatched[0]["brief"])

        # Begin and finish each PR separately (save-only).
        clean_file = self.root / "clean.txt"
        bad_file = self.root / "bad.txt"
        clean_file.write_text("No findings\n\nDocs links verified.")
        bad_file.write_text("Actionable findings\n\n- [P2] docs/b.md:4 broken command syntax.")
        self.run_cli("begin", gticket)
        self.run_cli("finish", gticket, "--pr", "20", "--body-file", str(clean_file), env={"AM_REVIEW_SAVE_ONLY": "1"})
        self.run_cli("finish", gticket, "--pr", "21", "--body-file", str(bad_file), env={"AM_REVIEW_SAVE_ONLY": "1"})

        # Turn-end publish-ready publishes both PRs with their own SHA markers.
        self.run_cli("publish-ready", f"review-pr-group-{gticket}")
        self.assertEqual(len(self.comments[20]), 1)
        self.assertEqual(len(self.comments[21]), 1)
        self.assertIn(review.marker(A), self.comments[20][0]["body"])
        self.assertIn(review.marker(B), self.comments[21][0]["body"])

        # Wake routes clean notice for #20, actionable notice + isolated fix ONLY for #21!
        # Use --plan-only so unrelated PRs 22/23/24 aren't dispatched during this routing check.
        review.wake(self.db, "coord-1", plan_only=True)
        keys = [d["reviewKey"] for d in self.deliveries]
        self.assertIn(f"notice-pr-20-{A}-1", keys)
        self.assertIn(f"notice-pr-21-{B}-1", keys)
        self.assertIn(f"fix-pr-21-{B}", keys)
        self.assertNotIn(f"fix-pr-20-{A}", keys)

        # Clean PR #20 can be batched immediately without waiting for PR #21!
        batch_key = review.batch_handoff(self.db, "coord-1", [20])
        self.assertIsNotNone(batch_key)
        self.assertEqual(len(self.sent_main), 1)
        self.assertIn("PR #20", self.sent_main[0]["text"])
        self.assertNotIn("PR #21", self.sent_main[0]["text"])

    def test_combined_review_partial_stop_preserves_saved_member_and_requeues_unfinished(self):
        self.add_pr(30, A, idea_id="idea-1", files=[{"filename": "docs/a.md", "status": "added", "additions": 10, "deletions": 0}])
        self.add_pr(31, B, idea_id="idea-2", files=[{"filename": "docs/b.md", "status": "added", "additions": 10, "deletions": 0}])
        gticket = review.dispatch_group(self.db, "coord-1", [30, 31])
        self.run_cli("begin", gticket)
        clean_file = self.root / "c30.txt"
        clean_file.write_text("No findings\n\nChecked.")
        self.run_cli("finish", gticket, "--pr", "30", "--body-file", str(clean_file), env={"AM_REVIEW_SAVE_ONLY": "1"})
        # Worker stops before finishing PR #31.
        self.workers = [{"label": f"review-pr-group-{gticket}", "status": "stopped", "id": "rev-stopped"}]
        review.wake(self.db, "coord-1", plan_only=True)
        # PR #30 published and done; PR #31 reset cleanly back to pending!
        self.assertEqual(self.db.execute("select state from heads where pr=30 and sha=?", (A,)).fetchone()[0], "done")
        self.assertEqual(self.db.execute("select state, ticket from heads where pr=31 and sha=?", (B,)).fetchone()[:], ("pending", None))
        self.assertEqual(len(self.comments[30]), 1)
        self.assertEqual(len(self.comments[31]), 0)

    def test_round2_new_p2_stops_fixing_escalates_durably_holds_round3_and_resumes_on_override(self):
        self.add_pr(40, A, idea_id="idea-1", files=[{"filename": "server/triage.ts", "status": "modified", "additions": 30, "deletions": 5}])
        # Round 1: actionable [P2] -> fix IS sent.
        self.db.execute("insert into heads(pr,sha,base,author,idea,state) values(40,?,?,'codex','idea-1','done')", (A, BASE))
        self.db.execute("insert into reviews values(40,?,'https://example.test/r1',?,'actionable',0)",
                        (A, "Actionable findings\n\n- [P2] server/triage.ts:10 missing guard"))
        review.wake(self.db, "coord-1", plan_only=True)
        self.assertEqual([d["reviewKey"] for d in self.deliveries], [f"notice-pr-40-{A}-1", f"fix-pr-40-{A}"])
        self.assertEqual(len(self.sent_main), 0)

        # Round 2: NEW [P2] finding, and simulate lost HTTP response after Main inbox queued!
        self.pulls[40]["head"]["sha"] = B
        self.compares[(BASE, B)] = [{"filename": "server/triage.ts", "status": "modified", "additions": 35, "deletions": 6}]
        self.db.execute("insert into heads(pr,sha,base,author,idea,state) values(40,?,?,'codex','idea-1','done')", (B, BASE))
        self.db.execute("insert into reviews values(40,?,'https://example.test/r2',?,'actionable',0)",
                        (B, "Actionable findings\n\n- [P2] server/triage.ts:88 new deletion ordering bug"))
        self.drop_next_main_send_after_delivery = True
        with self.assertRaisesRegex(RuntimeError, "connection reset"):
            review.wake(self.db, "coord-1", plan_only=True)
        # No fix dispatched for round 2! Escalation was queued in Main inbox once.
        self.assertFalse(any(d["reviewKey"] == f"fix-pr-40-{B}" for d in self.deliveries))
        self.assertEqual(len(self.sent_main), 1)
        self.assertIn(f"[escalate-pr-40-{B}]", self.sent_main[0]["text"])

        # Retry wake: inbox peek reconciles the queued escalation WITHOUT sending a second copy!
        review.wake(self.db, "coord-1", plan_only=True)
        self.assertEqual(len(self.sent_main), 1)
        self.assertEqual(self.db.execute("select routed from reviews where pr=40 and sha=?", (B,)).fetchone()[0], 1)
        self.assertEqual(self.db.execute("select state from escalations where pr=40 and sha=?", (B,)).fetchone()[0], "escalated")

        # Round-3 head pushed BEFORE continue-round -> wake HOLDS dispatch!
        self.pulls[40]["head"]["sha"] = C
        self.compares[(BASE, C)] = [{"filename": "server/triage.ts", "status": "modified", "additions": 40, "deletions": 6}]
        err = io.StringIO()
        with redirect_stderr(err):
            review.wake(self.db, "coord-2")  # Simulated fresh rotated coordinator!
        self.assertIn("held by open round-2 P2+ escalation", err.getvalue())
        self.assertEqual(len(self.dispatched), 0)
        self.assertEqual(self.db.execute("select state from heads where pr=40 and sha=?", (C,)).fetchone()[0], "pending")

        # Coordinator runs continue-round after Main resolves scope/design -> round 3 dispatches, no stale round-2 fix!
        self.run_cli("continue-round", "40", B, "--note", "Main approved scope")
        review.wake(self.db, "coord-2")
        self.assertEqual(len(self.dispatched), 1)
        self.assertIn(C, self.dispatched[0]["brief"])
        self.assertFalse(any(d["reviewKey"] == f"fix-pr-40-{B}" for d in self.deliveries))

    def test_batch_handoff_gate_checks_and_durable_retry(self):
        # PR 50: clean, mergeable, newly added isolated test file -> PASSES gate.
        self.add_pr(50, A, files=[
            {"filename": "docs/hub.md", "status": "added", "additions": 20, "deletions": 0},
            {"filename": "test/new-feature.test.ts", "status": "added", "additions": 30, "deletions": 0},
        ])
        self.comments[50].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(A)}", "html_url": "https://example.test/50"})
        self.db.execute("insert into reviews values(50,?,'https://example.test/50','No findings.','clean',1)", (A,))

        # PR 51: modifies an existing test -> BLOCKED unless --approved-pr 51.
        self.add_pr(51, B, files=[{"filename": "test/core.test.ts", "status": "modified", "additions": 3, "deletions": 1}])
        self.comments[51].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(B)}", "html_url": "https://example.test/51"})
        self.db.execute("insert into reviews values(51,?,'https://example.test/51','No findings.','clean',1)", (B,))

        # PR 52: not mergeable -> BLOCKED.
        self.add_pr(52, C, mergeable=False, mergeable_state="dirty")
        self.comments[52].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(C)}", "html_url": "https://example.test/52"})
        self.db.execute("insert into reviews values(52,?,'https://example.test/52','No findings.','clean',1)", (C,))

        # PR 53: route-file change in server/*Routes.ts -> BLOCKED unless --approved-pr 53.
        self.add_pr(53, D, files=[{
            "filename": "server/todoRoutes.ts", "status": "modified", "additions": 2, "deletions": 0,
            "patch": "@@ -1,1 +1,3 @@\n+if (url.pathname === '/api/todos/export') return exportTodos(res);\n",
        }])
        self.comments[53].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(D)}", "html_url": "https://example.test/53"})
        self.db.execute("insert into reviews values(53,?,'https://example.test/53','No findings.','clean',1)", (D,))

        # PR 55: truncated/missing patch under server/ -> marked api-uncertain and BLOCKED unless --approved-pr 55.
        f_sha = "f" * 40
        self.add_pr(55, f_sha, files=[{
            "filename": "server/health.ts", "status": "modified", "additions": 80, "deletions": 20,
        }])
        self.comments[55].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(f_sha)}", "html_url": "https://example.test/55"})
        self.db.execute("insert into reviews values(55,?,'https://example.test/55','No findings.','clean',1)", (f_sha,))

        with self.assertRaisesRegex(ValueError, "edits existing tests"):
            review.batch_handoff(self.db, "coord-1", [50, 51])
        with self.assertRaisesRegex(ValueError, "not GitHub mergeable"):
            review.batch_handoff(self.db, "coord-1", [52])
        with self.assertRaisesRegex(ValueError, "touches API surface"):
            review.batch_handoff(self.db, "coord-1", [53])
        with self.assertRaisesRegex(ValueError, "api-uncertain"):
            review.batch_handoff(self.db, "coord-1", [55])
        # Explicit user approval allows an api-uncertain PR through dry-run gate.
        self.assertIsNotNone(review.batch_handoff(self.db, "coord-1", [55], approved_prs=[55], dry_run=True))

        # With explicit user approval on #51, batch succeeds; simulate lost HTTP response after send and verify durable retry!
        self.drop_next_main_send_after_delivery = True
        with self.assertRaisesRegex(OSError, "connection reset"):
            review.batch_handoff(self.db, "coord-1", [50, 51], approved_prs=[51])
        self.assertEqual(len(self.sent_main), 1)
        # Retry reconciles via inbox peek without duplicating!
        bkey = review.batch_handoff(self.db, "coord-1", [50, 51], approved_prs=[51])
        self.assertEqual(len(self.sent_main), 1)
        self.assertIn("Main alone merges this batch", self.sent_main[0]["text"])
        self.assertIn("scripts/restart-server.sh", self.sent_main[0]["text"])
        self.assertIn("No auto-merge was performed", self.sent_main[0]["text"])
        # Third call is an idempotent no-op.
        self.assertEqual(review.batch_handoff(self.db, "coord-1", [50, 51], approved_prs=[51]), bkey)
        self.assertEqual(len(self.sent_main), 1)

        # Simulate uncertain send where message is NOT in unread inbox -> fenced until settle absent, then retries cleanly.
        self.add_pr(54, E)
        self.comments[54].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(E)}", "html_url": "https://example.test/54"})
        self.db.execute("insert into reviews values(54,?,'https://example.test/54','No findings.','clean',1)", (E,))
        self.fail_next_main_send = True
        with self.assertRaisesRegex(OSError, "network dropped"):
            review.batch_handoff(self.db, "coord-1", [54], urgent=True)
        # Second attempt sees sending fence & empty inbox -> refuses to duplicate!
        with self.assertRaisesRegex(RuntimeError, "handoff to Main is unconfirmed"):
            review.batch_handoff(self.db, "coord-1", [54], urgent=True)
        batch_row = self.db.execute("select batch_key from batches where state='sending'").fetchone()
        self.assertIsNotNone(batch_row)
        # Coordinator settles absent -> next batch sends cleanly!
        self.run_cli("settle", "--actor", "coord-1", batch_row["batch_key"], "main-1", "absent")
        bkey2 = review.batch_handoff(self.db, "coord-1", [54], urgent=True)
        self.assertEqual(bkey2, batch_row["batch_key"])
        self.assertIn("URGENT", self.sent_main[-1]["text"])

    def test_single_dispatch_records_reviewed_tier_matching_batch_label_and_multi_implementer_group_excludes_idle_pane(self):
        # Comment-only edit in server/triage.ts: single-PR dispatch runs full review and records 'full',
        # so batch_handoff reports 'full' (matching the review depth that actually ran).
        comment_patch = "@@ -1,2 +1,3 @@\n+// explain guard\n const x = 1;"
        self.add_pr(60, A, idea_id="idea-1", impl="worker-1", files=[{
            "filename": "server/triage.ts", "status": "modified", "additions": 1, "deletions": 0, "patch": comment_patch,
        }])
        review.wake(self.db, "coord-1")
        self.assertEqual(
            self.db.execute("select policy_tier from reviewed_tiers where pr=60 and sha=?", (A,)).fetchone()[0],
            "full",
        )
        self.comments[60].append({"user": {"login": review.OWNER}, "body": f"No findings.\n\n{review.marker(A)}", "html_url": "https://example.test/60"})
        self.db.execute("insert into reviews values(60,?,'https://example.test/60','No findings.','clean',1)", (A,))
        self.db.execute("update heads set state='done' where pr=60 and sha=?", (A,))
        review.batch_handoff(self.db, "coord-1", [60])
        self.assertIn("PR #60 (full,", self.sent_main[-1]["text"])

        # Multi-implementer combined group: prefers excluding an idle implementer pane instead of None.
        self.add_pr(61, B, idea_id="idea-1", impl="worker-1", files=[{"filename": "docs/x.md", "status": "added", "additions": 10, "deletions": 0}])
        self.add_pr(62, C, idea_id="idea-2", impl="worker-2", files=[{"filename": "docs/y.md", "status": "added", "additions": 10, "deletions": 0}])
        self.workers = [{"id": "worker-2", "label": "impl-2", "status": "idle"}]
        self.dispatched.clear()
        review.dispatch_group(self.db, "coord-1", [61, 62])
        self.assertEqual(self.dispatched[0]["reviewImplementer"], "worker-2")


if __name__ == "__main__":
    unittest.main()
