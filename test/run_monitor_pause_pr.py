"""Tests for explicit durable per-PR pause/resume in pr_review.py (#169)."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

BASE, A, B, C = (ch * 40 for ch in "fabc")


def edit(path, before="old", after="new"):
    return dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                patch=f"@@ -1 +1 @@\n-{before}\n+{after}")


class RunMonitorPausePrTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.pulls = {}
        self.diffs = {}
        self.comments = {}
        self.dispatches = []
        self.deliveries = []
        self.workers = []
        self.post_calls = []
        self.agents = [
            dict(id="main", key="codex-app:main", pane=None, place="main", idea=None, isMain=True, reach={"via": "queue"}),
            dict(id="coord", key="herdr:w1:p1", pane="w1:p1", place="coordinator", idea=None, isMain=False, reach={"via": "queue"}),
            dict(id="owner", key="codex-app:owner", pane=None, place="idea", idea="src", isMain=False, reach={"via": "queue"}),
            dict(id="impl", key="herdr:w1:p2", pane="w1:p2", place="worker", idea="src", isMain=False, reach={"via": "herdr"}),
        ]
        self.output = io.StringIO()
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        stack.enter_context(patch.object(review, "manager", side_effect=self.manager))
        stack.enter_context(patch.object(review, "current_identity", return_value={}))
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
            files = self.diffs.get(path.rsplit("...", 1)[1], [edit("docs/notes.md")])
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            return BASE
        number = int(path.split("/")[-2])
        self.post_calls.append((number, body))
        comments = self.comments.setdefault(number, [])
        result = dict(user={"login": review.OWNER}, body=json.loads(body)["body"],
                      html_url=f"https://example.test/{number}/{len(comments)}")
        comments.append(result)
        return json.dumps(result)

    def _find_agent(self, ref):
        if not isinstance(ref, str) or not ref:
            return None
        clean = ref.removeprefix("codex-thread:")
        return next(
            (a for a in self.agents if ref in (a.get("id"), a.get("pane"), a.get("key")) or clean == a.get("id")),
            None,
        )

    def manager(self, path, payload=None):
        if path.startswith("whoami?"):
            qs = parse_qs(path.split("?", 1)[1])
            ref = (qs.get("agent") or [None])[0]
            agent = self._find_agent(ref)
            if not agent:
                raise ValueError(f"unknown agent: {ref}")
            return {
                "agent": {"id": agent["id"], "title": agent["id"], "place": agent["place"]},
                "workstream": {"id": "ws-1", "name": "Agent Manager"},
                "isMain": bool(agent.get("isMain")),
            }
        self.fail(path)

    def idea(self, actor, op, **fields):
        ws = dict(id="ws-1", name="Agent Manager")
        caller = self._find_agent(actor)
        if not caller or caller.get("place") != "coordinator":
            raise ValueError("only a workstream's coordinator writes to its idea map")
        if op == "health":
            return dict(workstream=ws, workers=self.workers, problems=[], prReviewWake=True)
        if op == "list":
            return dict(workstream=ws, ideas=[dict(id="src")], agents=list(self.agents))
        if op == "dispatch":
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent=f"reviewer-{len(self.dispatches)}")
        if op == "review-delivery":
            self.deliveries.append(fields)
            return {"status": "delivered"}
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def init_pr(self, pr=1, sha=A, draft=True):
        self.pulls[pr] = dict(number=pr, user={"login": review.OWNER}, state="open", draft=draft,
                              head={"sha": sha}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[sha] = [edit("docs/notes.md", f"old-{pr}", f"new-{pr}")]
        with review.ledger() as db:
            if draft:
                db.execute("insert or ignore into manual values(?)", (pr,))
            review.record(db, pr, "codex", "src", "impl")

    def dispatches_for(self, pr):
        prefix = f"review-pr-{pr}-"
        return [d for d in self.dispatches if d["label"].startswith(prefix) or f"PR #{pr}," in d["brief"]]

    def test_baseline_stopped_claim_reproduces_duplicate_and_preserves_unpaused_recovery(self):
        self.init_pr(1, A, draft=False)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 1)
        label_1 = self.dispatches[0]["label"]

        # Unpaused stopped reviewer clears ticket back to pending and redispatches immediately.
        self.workers = [{"id": "reviewer-1", "label": label_1, "status": "stopped"}]
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 2)

    def test_authorizes_only_coordinator_or_main_for_pause_and_resume(self):
        self.init_pr(1, A)
        unauthorized_pause_cases = [
            ({}, ("--actor", "impl")),
            ({}, ("--actor", "owner")),
            ({}, ("--actor", "not-present")),
            ({}, ("--actor", "")),
            ({"isMain": True, "agent": {"id": "main", "place": "main"}, "workstream": {"name": "Agent Manager"}}, ("--actor", "")),
            ({"agent": {"id": "impl", "place": "worker"}, "workstream": {"name": "Agent Manager"}}, ()),
            ({"agent": {"id": "impl", "place": "worker"}, "workstream": {"name": "Agent Manager"}}, ("--actor", "not-present")),
            ({"agent": {"id": "impl", "place": "worker"}, "workstream": {"name": "Agent Manager"}}, ("--actor", "coord")),
            ({"agent": {"id": "impl", "place": "worker"}, "workstream": {"name": "Agent Manager"}}, ("--actor", "main")),
            ({"agent": {"id": "coord-other", "place": "coordinator"}, "workstream": {"name": "Other Workstream"}}, ("--actor", "coord")),
            ({"agent": {"id": "coord-2", "place": "coordinator"}, "workstream": {"name": "Agent Manager"}}, ("--actor", "coord")),
            ({"agent": {"id": "impl", "place": "coordinator"}, "workstream": {"name": "Agent Manager"}}, ("--actor", "impl")),
            ({"isMain": True, "agent": {"id": "impl", "place": "worker"}, "workstream": {"name": "Agent Manager"}}, ()),
        ]
        for identity, extra in unauthorized_pause_cases:
            with patch.object(review, "current_identity", return_value=identity):
                with self.assertRaisesRegex(ValueError, "coordinator or Main|unknown agent"):
                    self.cli("pause", "1", *extra, "--reason", "unauthorized")
            with review.ledger() as db:
                self.assertIsNone(review.paused_pr(db, 1))

        # Matching coordinator identity + explicit --actor succeeds cleanly.
        with patch.object(review, "current_identity", return_value={"agent": {"id": "coord", "place": "coordinator"}, "workstream": {"name": "Agent Manager"}}):
            self.cli("pause", "1", "--actor", "coord", "--reason", "superseded by split")
        with review.ledger() as db:
            row = review.paused_pr(db, 1)
            self.assertIsNotNone(row)
            self.assertEqual((row["actor"], row["reason"], row["revision"]), ("coord", "superseded by split", 1))

        # Unverified or mismatched identities also fail closed on resume without altering the pause row.
        for identity, extra in unauthorized_pause_cases:
            with patch.object(review, "current_identity", return_value=identity):
                with self.assertRaisesRegex(ValueError, "coordinator or Main|unknown agent"):
                    self.cli("resume", "1", *extra, "--reason", "unauthorized")
            with review.ledger() as db:
                row = review.paused_pr(db, 1)
                self.assertIsNotNone(row)
                self.assertEqual((row["actor"], row["reason"], row["revision"]), ("coord", "superseded by split", 1))

        # Production role contract: idea(actor="main", "list") rejects Main, while explicit --actor main works via whoami.
        with self.assertRaisesRegex(ValueError, "coordinator"):
            self.idea("main", "list")
        self.cli("resume", "1", "--actor", "main", "--reason", "Main explicit actor resume")
        self.cli("pause", "1", "--actor", "main", "--reason", "Main explicit actor pause")
        with review.ledger() as db:
            row = review.paused_pr(db, 1)
            self.assertIsNotNone(row)
            self.assertEqual((row["actor"], row["reason"], row["revision"]), ("main", "Main explicit actor pause", 3))

        # Main via implicit current_identity without --actor also resumes cleanly, incrementing revision.
        with patch.object(review, "current_identity", return_value={"isMain": True, "agent": {"id": "main", "place": "main"}, "workstream": {"name": "Agent Manager"}}):
            self.cli("resume", "1", "--reason", "Main approved continuation")
        with review.ledger() as db:
            self.assertIsNone(review.paused_pr(db, 1))
            hist = db.execute("select revision, paused, actor from pr_pauses where repo=? and pr=1", (review.REPO,)).fetchone()
            self.assertEqual((hist["revision"], hist["paused"], hist["actor"]), (4, 0, "main"))

    def test_paused_pr_blocks_redispatch_across_stopped_claim_pane_reuse_head_change_restart_manual_and_group_wake(self):
        self.init_pr(1, A, draft=True)
        self.init_pr(2, A, draft=False)
        self.init_pr(3, C, draft=False)

        # Wake dispatches PR #1, #2, #3 initially.
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 1)
        label_1 = next(d["label"] for d in self.dispatches if d["label"].startswith("review-pr-1-"))

        # Explicit pause stops PR #1; stopped worker + pane reuse must NOT redispatch #1.
        self.cli("pause", "1", "--actor", "coord", "--reason", "superseded by split PRs")
        self.workers = [{"id": "reviewer-1", "label": label_1, "status": "stopped"}]
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 1)

        # Advance head A -> B, simulate restart (fresh ledger connection + cleared in-memory state),
        # and invoke manual wake --request 1: pause must persist and emit zero dispatches for #1.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b1", "b2")]
        self.workers = []
        self.cli("wake", "--actor", "coord", "--request", "1")
        self.assertEqual(len(self.dispatches_for(1)), 1)

        # Unrelated group wake including paused #1 refuses the group while unpaused PRs keep working cleanly.
        self.pulls[2]["head"]["sha"] = B
        self.pulls[3]["head"]["sha"] = A
        self.diffs[A] = [edit("docs/notes.md", "c1", "c2")]
        with self.assertRaisesRegex(RuntimeError, "Group \\[1, 2\\]"):
            self.cli("wake", "--actor", "coord", "--group", "1,2")
        self.assertEqual(len(self.dispatches_for(1)), 1)
        self.assertGreaterEqual(len(self.dispatches_for(3)), 2)

        # batch() rejects paused PR, while status() / status --verdicts / plan display pause reason read-only.
        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "paused"):
                review.batch(db, "coord", [1], [], "clean")

        before = self.output.tell()
        self.cli("status")
        self.assertIn("paused (superseded by split PRs;", self.output.getvalue()[before:])

        before = self.output.tell()
        self.cli("plan")
        plan = {e["pr"]: e for e in json.loads(self.output.getvalue()[before:])}
        self.assertTrue(plan[1]["paused"])
        self.assertEqual(plan[1]["pauseReason"], "superseded by split PRs")
        self.assertFalse(plan[3]["paused"])

        # Explicit resume reconciles and allows exactly one dispatch for current head B.
        self.cli("resume", "1", "--actor", "coord", "--reason", "ready to review B")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 2)

    def test_pause_between_reserve_begin_and_finish_publish_and_reconciles_markers(self):
        self.init_pr(1, A, draft=False)
        self.init_pr(2, A, draft=False)
        self.init_pr(3, A, draft=False)
        self.init_pr(4, A, draft=False)
        self.init_pr(5, A, draft=False)
        self.cli("wake", "--actor", "coord")

        with review.ledger() as db:
            t1 = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
            t2 = db.execute("select ticket from heads where pr=2 and sha=?", (A,)).fetchone()["ticket"]
            t3 = db.execute("select ticket from heads where pr=3 and sha=?", (A,)).fetchone()["ticket"]
            t4 = db.execute("select ticket from heads where pr=4 and sha=?", (A,)).fetchone()["ticket"]
            t5 = db.execute("select ticket from heads where pr=5 and sha=?", (A,)).fetchone()["ticket"]

        # 1. Pause between reserve and begin releases rejected reservation and lets resume dispatch cleanly after idle return.
        self.cli("pause", "1", "--actor", "coord", "--reason", "stop before begin")
        with self.assertRaisesRegex(ValueError, "paused: stop before begin"):
            self.cli("begin", t1)
        label_1 = next(d["label"] for d in self.dispatches if d["label"].startswith("review-pr-1-"))
        self.workers = [{"id": "reviewer-1", "label": label_1, "status": "idle"}]
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 1)
        self.cli("resume", "1", "--actor", "coord")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 2)

        # 2. Pause while running: (a) finish before resume saves locally (`ready`) without posting remotely,
        #    and publish-ready does not publish while paused; when PR #2 moves to B, resume supersedes A cleanly.
        self.cli("begin", t2)
        self.cli("pause", "2", "--actor", "coord", "--reason", "hold before publication")
        body_file = self.root / "rev2.txt"
        body_file.write_text("No findings\n\nLocal checks passed.")
        self.cli("finish", t2, "--body-file", str(body_file))
        label_2 = next(d["label"] for d in self.dispatches if d["label"].startswith("review-pr-2-"))
        self.cli("publish-ready", label_2)
        self.assertEqual(len(self.comments.get(2, [])), 0)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=2 and sha=?", (A,)).fetchone()["state"], "ready")

        self.pulls[2]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b1", "b2")]
        self.cli("resume", "2", "--actor", "coord")
        self.assertEqual(len(self.comments.get(2, [])), 0)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=2 and sha=?", (A,)).fetchone()["state"], "superseded")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(2, [])), 0)
        self.assertEqual(len(self.dispatches_for(2)), 2)

        # (b) resume before finish: stale running PR #4 moved to B supersedes on resume so later finish/publish-ready cannot post A.
        self.cli("begin", t4)
        self.cli("pause", "4", "--actor", "coord", "--reason", "hold stale running")
        self.pulls[4]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b4-old", "b4-new")]
        self.cli("resume", "4", "--actor", "coord")
        label_4 = next(d["label"] for d in self.dispatches if d["label"].startswith("review-pr-4-"))
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=4 and sha=?", (A,)).fetchone()["state"], "superseded")
        body4 = self.root / "rev4.txt"
        body4.write_text("No findings\n\nStale running result.")
        with patch.dict(os.environ, {"AM_REVIEW_SAVE_ONLY": "1"}):
            with self.assertRaisesRegex(ValueError, "claim already used or superseded|review claim expired"):
                self.cli("finish", t4, "--body-file", str(body4))
        self.cli("publish-ready", label_4)
        self.assertEqual(len(self.comments.get(4, [])), 0)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(4, [])), 0)
        self.assertEqual(len(self.dispatches_for(4)), 2)

        # (c) Stale running PR #5 with an already-posted public marker on A still reconciles cleanly on resume.
        self.cli("begin", t5)
        self.cli("pause", "5", "--actor", "coord", "--reason", "reconcile running marker")
        self.comments[5] = [{"user": {"login": review.OWNER}, "body": f"No findings\n\n{review.marker(A)}", "html_url": "https://example.test/5/0"}]
        self.pulls[5]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b5-old", "b5-new")]
        self.cli("resume", "5", "--actor", "coord")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=5 and sha=?", (A,)).fetchone()["state"], "done")
            self.assertEqual(db.execute("select result from reviews where pr=5 and sha=?", (A,)).fetchone()["result"], "clean")

        # 3. Uncertain posting state while paused reconciles existing public marker without re-POSTing.
        self.cli("begin", t3)
        self.comments[3] = [{"user": {"login": review.OWNER}, "body": f"No findings\n\n{review.marker(A)}", "html_url": "https://example.test/3/0"}]
        with review.ledger() as db:
            db.execute("update heads set state='posting' where pr=3 and sha=?", (A,))
        self.cli("pause", "3", "--actor", "coord", "--reason", "paused during post confirmation")
        post_count_before = len(self.post_calls)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.post_calls), post_count_before)
        with review.ledger() as db:
            rev3 = db.execute("select result, routed from reviews where pr=3 and sha=?", (A,)).fetchone()
            self.assertEqual((rev3["result"], rev3["routed"]), ("clean", 1))

    def test_explicit_resume_skips_dispatch_when_public_marker_already_exists_and_holds_fix_routing_while_paused(self):
        self.init_pr(1, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            t1 = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", t1)
        body = self.root / "rev1.txt"
        body.write_text("Actionable findings\n\n[P1] Real issue.")
        self.cli("finish", t1, "--body-file", str(body))
        self.cli("pause", "1", "--actor", "coord", "--reason", "stop fix loop")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))

        # Head advances to B whose public marker already exists on GitHub.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b", "c")]
        self.comments[1].append({
            "user": {"login": review.OWNER},
            "body": f"No findings\n\n{review.marker(B)}",
            "html_url": "https://example.test/1/preposted",
        })
        dispatches_before = len(self.dispatches_for(1))
        self.cli("resume", "1", "--actor", "coord")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), dispatches_before)
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (A,)).fetchone()["routed"], 1)
            self.assertEqual(db.execute("select result from reviews where pr=1 and sha=?", (B,)).fetchone()["result"], "clean")
            review.batch(db, "coord", [1], [], "clean")

    def test_resume_suppresses_stale_fix_on_unreviewed_new_head_while_preserving_same_head_fix(self):
        self.init_pr(1, A, draft=False)
        self.init_pr(2, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            t1 = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
            t2 = db.execute("select ticket from heads where pr=2 and sha=?", (A,)).fetchone()["ticket"]
        body = self.root / "actionable.txt"
        body.write_text("Actionable findings\n\n[P1] Needs fix.")
        for ticket in (t1, t2):
            self.cli("begin", ticket)
            self.cli("finish", ticket, "--body-file", str(body))
        self.cli("pause", "1", "--actor", "coord", "--reason", "hold fix while moving head")
        self.cli("pause", "2", "--actor", "coord", "--reason", "hold fix on same head")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))

        # PR #1 advances to unreviewed B: resume + wake dispatches B and never delivers stale fix for A.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b1", "b2")]
        self.cli("resume", "1", "--actor", "coord")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertEqual(len(self.dispatches_for(1)), 2)
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (A,)).fetchone()["routed"], 1)

        # PR #2 remains on live head A: resume + wake still delivers its deferred fix for A.
        self.cli("resume", "2", "--actor", "coord")
        self.cli("wake", "--actor", "coord")
        self.assertTrue(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))

    def test_interrupted_old_posting_does_not_block_or_publish_after_move_and_preserves_current_head_recovery(self):
        for pr in (1, 2, 3):
            self.init_pr(pr, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            t1 = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
            t2 = db.execute("select ticket from heads where pr=2 and sha=?", (A,)).fetchone()["ticket"]
            t3 = db.execute("select ticket from heads where pr=3 and sha=?", (A,)).fetchone()["ticket"]
        body = self.root / "interrupted.txt"
        body.write_text("No findings\n\nInterrupted publish body.")

        def fail_post(*args, body=None):
            if "POST" in args:
                raise OSError("post interrupted before marker")
            return self.gh(*args, body=body)

        with patch.object(review, "gh", side_effect=fail_post):
            for ticket in (t1, t2, t3):
                self.cli("begin", ticket)
                with self.assertRaisesRegex(OSError, "post interrupted before marker"):
                    self.cli("finish", ticket, "--body-file", str(body))
        for pr in (1, 2, 3):
            self.assertEqual(len(self.comments.get(pr, [])), 0)

        # PR #1: interrupted posting A without marker, paused, moved to B -> resume supersedes A,
        # wake dispatches B immediately, and recover refuses to resurrect obsolete A.
        self.cli("pause", "1", "--actor", "coord", "--reason", "interrupted post moved head")
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "p1-a", "p1-b")]
        self.cli("resume", "1", "--actor", "coord")
        with review.ledger() as db:
            row1 = db.execute("select state, body, ticket from heads where pr=1 and sha=?", (A,)).fetchone()
            self.assertEqual((row1["state"], row1["body"], row1["ticket"]), ("superseded", None, None))
        with self.assertRaisesRegex(ValueError, "no interrupted claim to recover"):
            self.cli("recover", "1", A)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(1, [])), 0)
        self.assertEqual(len(self.dispatches_for(1)), 2)

        # PR #2: recover run on moved PR before resume also supersedes A cleanly instead of making it ready.
        self.cli("pause", "2", "--actor", "coord", "--reason", "recover before resume on moved head")
        self.pulls[2]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "p2-a", "p2-b")]
        self.cli("recover", "2", A)
        with review.ledger() as db:
            row2 = db.execute("select state, body, ticket from heads where pr=2 and sha=?", (A,)).fetchone()
            self.assertEqual((row2["state"], row2["body"], row2["ticket"]), ("superseded", None, None))
        self.cli("resume", "2", "--actor", "coord")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(2, [])), 0)
        self.assertEqual(len(self.dispatches_for(2)), 2)

        # PR #3: interrupted posting on live current head A stays recoverable across pause/resume -> wake publishes A.
        self.cli("pause", "3", "--actor", "coord", "--reason", "current head recovery preserved")
        self.cli("resume", "3", "--actor", "coord")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=3 and sha=?", (A,)).fetchone()["state"], "posting")
        self.cli("recover", "3", A)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(3, [])), 1)
        self.assertIn(review.marker(A), self.comments[3][0]["body"])


if __name__ == "__main__":
    unittest.main()
