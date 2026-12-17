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
        self.coord_identity = {
            "agent": {"id": "coord", "place": "coordinator"},
            "workstream": {"id": "ws-1", "name": "Agent Manager"},
            "isMain": False,
        }
        self.main_identity = {
            "agent": {"id": "main", "place": "main"},
            "workstream": {"id": "ws-1", "name": "Agent Manager"},
            "isMain": True,
        }
        self.output = io.StringIO()
        self._real_current_identity = review.current_identity
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        stack.enter_context(patch.object(review, "manager", side_effect=self.manager))
        stack.enter_context(patch.object(review, "current_identity", return_value=self.main_identity))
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
        if path == "snapshot":
            return {"workstreams": getattr(self, "workstreams", [
                dict(id="ws-1", name="Agent Manager", mainId="main", coordinatorId="coord")])}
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

    def test_authorizes_only_main_for_pause_and_resume(self):
        self.init_pr(1, A)
        unauthorized_pause_cases = [
            ({}, ()),
            ({}, ("--actor", "coord")),
            ({}, ("--actor", "main")),
            ({}, ("--actor", "impl")),
            ({}, ("--actor", "owner")),
            ({}, ("--actor", "not-present")),
            ({}, ("--actor", "")),
            (self.main_identity, ("--actor", "")),
            (self.main_identity, ("--actor", "coord")),
            (self.coord_identity, ("--actor", "main")),
            (self.coord_identity, ("--actor", "coord")),
            (self.coord_identity, ("--actor", "")),
            (self.coord_identity, ("--actor", "not-present")),
            ({"agent": {"place": "coordinator"}, "workstream": {"name": "Agent Manager"}}, ()),
            ({"agent": {"id": "coord", "place": "coordinator"}, "workstream": {"id": "ws-other", "name": "Agent Manager"}}, ("--actor", "coord")),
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
                with self.assertRaisesRegex(ValueError, "Agent Manager Main|unknown agent"):
                    self.cli("pause", "1", *extra, "--reason", "unauthorized")
            with review.ledger() as db:
                self.assertIsNone(review.paused_pr(db, 1))

        # Matching Main identity + explicit --actor succeeds cleanly.
        with patch.object(review, "current_identity", return_value=self.main_identity):
            self.cli("pause", "1", "--actor", "main", "--reason", "superseded by split")
        with review.ledger() as db:
            row = review.paused_pr(db, 1)
            self.assertIsNotNone(row)
            self.assertEqual((row["actor"], row["reason"], row["revision"]), ("main", "superseded by split", 1))

        # Unverified, absent, or mismatched identities also fail closed on resume without altering the pause row.
        for identity, extra in unauthorized_pause_cases:
            with patch.object(review, "current_identity", return_value=identity):
                with self.assertRaisesRegex(ValueError, "Agent Manager Main|unknown agent"):
                    self.cli("resume", "1", *extra, "--reason", "unauthorized")
            with review.ledger() as db:
                row = review.paused_pr(db, 1)
                self.assertIsNotNone(row)
                self.assertEqual((row["actor"], row["reason"], row["revision"]), ("main", "superseded by split", 1))

        # Production role contract: idea(actor="main", "list") rejects Main, while verified Main
        # caller + matching explicit --actor main works via whoami.
        with self.assertRaisesRegex(ValueError, "coordinator"):
            self.idea("main", "list")
        with patch.object(review, "current_identity", return_value=self.main_identity):
            self.cli("resume", "1", "--actor", "main", "--reason", "Main explicit actor resume")
            self.cli("pause", "1", "--actor", "main", "--reason", "Main explicit actor pause")
        with review.ledger() as db:
            row = review.paused_pr(db, 1)
            self.assertIsNotNone(row)
            self.assertEqual((row["actor"], row["reason"], row["revision"]), ("main", "Main explicit actor pause", 3))

        # Main via implicit current_identity without --actor also resumes cleanly, incrementing revision.
        with patch.object(review, "current_identity", return_value=self.main_identity):
            self.cli("resume", "1", "--reason", "Main approved continuation")
        with review.ledger() as db:
            self.assertIsNone(review.paused_pr(db, 1))
            hist = db.execute("select revision, paused, actor from pr_pauses where repo=? and pr=1", (review.REPO,)).fetchone()
            self.assertEqual((hist["revision"], hist["paused"], hist["actor"]), (4, 0, "main"))

        # End-to-end binding via real current_identity() env resolution (mocked manager whoami).
        with patch.object(review, "current_identity", side_effect=self._real_current_identity):
            with patch.dict(os.environ, {}, clear=True):
                with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
                    self.cli("pause", "1", "--actor", "coord", "--reason", "no caller env")
                with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
                    self.cli("pause", "1", "--actor", "main", "--reason", "no caller env")
            with patch.dict(os.environ, {"HERDR_PANE_ID": "w1:p2"}, clear=True):
                with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
                    self.cli("pause", "1", "--actor", "coord", "--reason", "worker spoofing coord")
            with patch.dict(os.environ, {"HERDR_PANE_ID": "w1:p1"}, clear=True):
                with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
                    self.cli("pause", "1", "--actor", "main", "--reason", "coord spoofing main")
                with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
                    self.cli("pause", "1", "--actor", "w1:p1", "--reason", "retired pane")
            with patch.dict(os.environ, {"CODEX_THREAD_ID": "main"}, clear=True):
                with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
                    self.cli("resume", "1", "--actor", "coord", "--reason", "main spoofing coord")
                self.cli("pause", "1", "--actor", "main", "--reason", "verified Main")
                self.cli("resume", "1", "--actor", "codex-app:main", "--reason", "verified main thread")
        with review.ledger() as db:
            self.assertIsNone(review.paused_pr(db, 1))

    def test_paused_pr_blocks_redispatch_across_stopped_claim_pane_reuse_head_change_restart_manual_and_group_wake(self):
        self.init_pr(1, A, draft=True)
        self.init_pr(2, A, draft=False)
        self.init_pr(3, C, draft=False)

        # Wake dispatches PR #1, #2, #3 initially.
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 1)
        label_1 = next(d["label"] for d in self.dispatches if d["label"].startswith("review-pr-1-"))

        # Explicit pause stops PR #1; stopped worker + pane reuse must NOT redispatch #1.
        self.cli("pause", "1", "--actor", "main", "--reason", "superseded by split PRs")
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
        self.cli("resume", "1", "--actor", "main", "--reason", "ready to review B")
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
        self.cli("pause", "1", "--actor", "main", "--reason", "stop before begin")
        with self.assertRaisesRegex(ValueError, "paused: stop before begin"):
            self.cli("begin", t1)
        label_1 = next(d["label"] for d in self.dispatches if d["label"].startswith("review-pr-1-"))
        self.workers = [{"id": "reviewer-1", "label": label_1, "status": "idle"}]
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 1)
        self.cli("resume", "1", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(1)), 2)

        # 2. Pause while running: (a) finish before resume saves locally (`ready`) without posting remotely,
        #    and publish-ready does not publish while paused; when PR #2 moves to B, resume supersedes A cleanly.
        self.cli("begin", t2)
        self.cli("pause", "2", "--actor", "main", "--reason", "hold before publication")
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
        self.cli("resume", "2", "--actor", "main")
        self.assertEqual(len(self.comments.get(2, [])), 0)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=2 and sha=?", (A,)).fetchone()["state"], "superseded")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(2, [])), 0)
        self.assertEqual(len(self.dispatches_for(2)), 2)

        # (b) resume before finish: stale running PR #4 moved to B supersedes on resume so later finish/publish-ready cannot post A.
        self.cli("begin", t4)
        self.cli("pause", "4", "--actor", "main", "--reason", "hold stale running")
        self.pulls[4]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b4-old", "b4-new")]
        self.cli("resume", "4", "--actor", "main")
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
        self.cli("pause", "5", "--actor", "main", "--reason", "reconcile running marker")
        self.comments[5] = [{"user": {"login": review.OWNER}, "body": f"No findings\n\n{review.marker(A)}", "html_url": "https://example.test/5/0"}]
        self.pulls[5]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b5-old", "b5-new")]
        self.cli("resume", "5", "--actor", "main")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=5 and sha=?", (A,)).fetchone()["state"], "done")
            self.assertEqual(db.execute("select result from reviews where pr=5 and sha=?", (A,)).fetchone()["result"], "clean")

        # 3. Uncertain posting state while paused reconciles existing public marker without re-POSTing.
        self.cli("begin", t3)
        self.comments[3] = [{"user": {"login": review.OWNER}, "body": f"No findings\n\n{review.marker(A)}", "html_url": "https://example.test/3/0"}]
        with review.ledger() as db:
            db.execute("update heads set state='posting' where pr=3 and sha=?", (A,))
        self.cli("pause", "3", "--actor", "main", "--reason", "paused during post confirmation")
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
        self.cli("pause", "1", "--actor", "main", "--reason", "stop fix loop")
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
        self.cli("resume", "1", "--actor", "main")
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
        self.cli("pause", "1", "--actor", "main", "--reason", "hold fix while moving head")
        self.cli("pause", "2", "--actor", "main", "--reason", "hold fix on same head")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))

        # PR #1 advances to unreviewed B: resume + wake dispatches B and never delivers stale fix for A.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b1", "b2")]
        self.cli("resume", "1", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertEqual(len(self.dispatches_for(1)), 2)
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (A,)).fetchone()["routed"], 1)

        # PR #2 remains on live head A: resume + wake still delivers its deferred fix for A.
        self.cli("resume", "2", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        self.assertTrue(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))

    def test_paused_ready_review_suppressed_when_head_moves_after_resume(self):
        for pr in (1, 2, 3, 4):
            self.init_pr(pr, A, draft=False)
        self.cli("wake", "--actor", "coord")
        tickets = {}
        labels = {}
        with review.ledger() as db:
            for pr in (1, 2, 3, 4):
                tickets[pr] = db.execute("select ticket from heads where pr=? and sha=?", (pr, A)).fetchone()["ticket"]
                labels[pr] = next(d["label"] for d in self.dispatches if d["label"].startswith(f"review-pr-{pr}-"))

        body = self.root / "paused_ready.txt"
        body.write_text("Actionable findings\n\n[P1] Issue on A.")
        for pr in (1, 2, 3, 4):
            self.cli("begin", tickets[pr])
            self.cli("pause", str(pr), "--actor", "main", "--reason", f"pause during review {pr}")
            with patch.dict(os.environ, {"AM_REVIEW_SAVE_ONLY": "1"}):
                self.cli("finish", tickets[pr], "--body-file", str(body))
            # Resume while A is still the live head on every PR.
            self.cli("resume", str(pr), "--actor", "main")

        # PR #1: head moves A -> B between resume and wake -> wake supersedes A without posting or routing fix, dispatches B.
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "b-old", "b-new")]
        # PR #2: head moves A -> B between resume and publish-ready -> publish-ready supersedes A, wake dispatches B.
        self.pulls[2]["head"]["sha"] = B
        self.cli("publish-ready", labels[2])
        self.assertEqual(len(self.comments.get(2, [])), 0)
        # PR #3: publish-ready publishes A while A is still live, then head moves A -> B before wake routes -> stale fix suppressed.
        self.cli("publish-ready", labels[3])
        self.assertEqual(len(self.comments.get(3, [])), 1)
        self.pulls[3]["head"]["sha"] = B
        # PR #4: head remains A through wake -> publishes A and delivers deferred fix for A.

        self.cli("wake", "--actor", "coord")

        self.assertEqual(len(self.comments.get(1, [])), 0)
        self.assertEqual(len(self.comments.get(2, [])), 0)
        self.assertEqual(len(self.comments.get(3, [])), 1)
        self.assertEqual(len(self.comments.get(4, [])), 1)
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-3-{A}") for d in self.deliveries))
        self.assertTrue(any(d["reviewKey"].startswith(f"fix-pr-4-{A}") for d in self.deliveries))
        for pr in (1, 2, 3):
            self.assertEqual(len(self.dispatches_for(pr)), 2)
        self.assertEqual(len(self.dispatches_for(4)), 1)
        with review.ledger() as db:
            for pr in (1, 2):
                row = db.execute("select state, body, ticket from heads where pr=? and sha=?", (pr, A)).fetchone()
                self.assertEqual((row["state"], row["body"], row["ticket"]), ("superseded", None, None))
                self.assertIsNone(db.execute("select 1 from reviews where pr=? and sha=?", (pr, A)).fetchone())
            self.assertEqual(db.execute("select routed from reviews where pr=3 and sha=?", (A,)).fetchone()["routed"], 1)
            self.assertEqual(db.execute("select routed from reviews where pr=4 and sha=?", (A,)).fetchone()["routed"], 1)

    def test_resume_keeps_obsolete_fix_deferred_on_draft_and_ineligible_transitions(self):
        self.init_pr(1, A, draft=False)
        self.init_pr(2, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            t1 = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
            t2 = db.execute("select ticket from heads where pr=2 and sha=?", (A,)).fetchone()["ticket"]
        body = self.root / "draft_actionable.txt"
        body.write_text("Actionable findings\n\n[P1] Must not route to draft.")
        for ticket in (t1, t2):
            self.cli("begin", ticket)
            self.cli("finish", ticket, "--body-file", str(body))
        self.cli("pause", "1", "--actor", "main", "--reason", "hold before draft move")
        self.cli("pause", "2", "--actor", "main", "--reason", "hold before same-head draft")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))

        # PR #1 advances A -> B and becomes a non-enrolled draft; PR #2 becomes a non-enrolled draft on A.
        self.pulls[1]["head"]["sha"] = B
        self.pulls[1]["draft"] = True
        self.diffs[B] = [edit("docs/notes.md", "d1", "d2")]
        self.pulls[2]["draft"] = True
        self.cli("resume", "1", "--actor", "main")
        self.cli("resume", "2", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))
        self.assertEqual(len(self.dispatches_for(1)), 1)
        self.assertEqual(len(self.dispatches_for(2)), 1)

        # Once both leave draft, PR #1 (moved to B) suppresses stale A fix and dispatches B,
        # while PR #2 (still on A) delivers its deferred A fix.
        self.pulls[1]["draft"] = False
        self.pulls[2]["draft"] = False
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertEqual(len(self.dispatches_for(1)), 2)
        self.assertTrue(any(d["reviewKey"].startswith(f"fix-pr-2-{A}") for d in self.deliveries))
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (A,)).fetchone()["routed"], 1)
            self.assertEqual(db.execute("select routed from reviews where pr=2 and sha=?", (A,)).fetchone()["routed"], 1)

    def test_interrupted_old_posting_reconciles_late_marker_counts_rounds_and_unblocks_new_head(self):
        for pr in (1, 2, 3, 4):
            self.init_pr(pr, A, draft=False)
        self.cli("wake", "--actor", "coord")
        tickets = {}
        with review.ledger() as db:
            for pr in (1, 2, 3, 4):
                tickets[pr] = db.execute("select ticket from heads where pr=? and sha=?", (pr, A)).fetchone()["ticket"]
        body = self.root / "interrupted.txt"
        body.write_text("Actionable findings\n\n[P1] Interrupted old finding.")

        def fail_post(*args, body=None):
            if "POST" in args:
                raise OSError("post interrupted before marker")
            return self.gh(*args, body=body)

        with patch.object(review, "gh", side_effect=fail_post):
            for pr in (1, 2, 3, 4):
                self.cli("begin", tickets[pr])
                with self.assertRaisesRegex(OSError, "post interrupted before marker"):
                    self.cli("finish", tickets[pr], "--body-file", str(body))
        for pr in (1, 2, 3, 4):
            self.assertEqual(len(self.comments.get(pr, [])), 0)

        # PR #1: interrupted posting A without marker, paused, moved to B -> resume retains posting
        # reconciliation (body/ticket cleared), wake dispatches B without re-POSTing A, and when A's
        # late marker appears later it counts toward the round cap without sending a stale fix for A
        # or a round-2 fix for B without Main's decision.
        self.cli("pause", "1", "--actor", "main", "--reason", "interrupted post moved head")
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "p1-a", "p1-b")]
        self.cli("resume", "1", "--actor", "main")
        with review.ledger() as db:
            row1 = db.execute("select state, body, ticket from heads where pr=1 and sha=?", (A,)).fetchone()
            self.assertEqual((row1["state"], row1["body"], row1["ticket"]), ("posting", None, None))
        posts_before = len(self.post_calls)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.post_calls), posts_before)
        self.assertEqual(len(self.comments.get(1, [])), 0)
        self.assertEqual(len(self.dispatches_for(1)), 2)

        # Late comment from A's interrupted POST becomes visible after resume; B finishes with a new P2.
        self.comments[1] = [{
            "user": {"login": review.OWNER},
            "body": f"Independent review of commit `{A}`.\n\nActionable findings\n\n[P1] Interrupted old finding.\n\n{review.marker(A)}",
            "html_url": "https://example.test/1/late-a",
        }]
        with review.ledger() as db:
            t1_b = db.execute("select ticket from heads where pr=1 and sha=?", (B,)).fetchone()["ticket"]
        body_b = self.root / "rev1_b.txt"
        body_b.write_text("Actionable findings\n\n[P2] New issue introduced on B.")
        self.cli("begin", t1_b)
        with patch.dict(os.environ, {"AM_REVIEW_SAVE_ONLY": "1"}):
            self.cli("finish", t1_b, "--body-file", str(body_b))

        posts_before_b = len(self.post_calls)
        self.cli("wake", "--actor", "coord")
        # Exactly one POST (for B), never a duplicate POST for A.
        self.assertEqual(len(self.post_calls), posts_before_b + 1)
        self.assertIn(review.marker(B), json.loads(self.post_calls[-1][1])["body"])
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{A}") for d in self.deliveries))
        self.assertFalse(any(d["reviewKey"].startswith(f"fix-pr-1-{B}") for d in self.deliveries))
        self.assertTrue(any(d["reviewKey"] == f"notice-pr-1-{B}-1000000" and d["agent"] == "main" for d in self.deliveries))
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "done")
            rev_a = db.execute("select result, routed from reviews where pr=1 and sha=?", (A,)).fetchone()
            self.assertEqual((rev_a["result"], rev_a["routed"]), ("actionable", 1))
            hold = db.execute("select sha, decision from round_holds where pr=1 and sha=?", (B,)).fetchone()
            self.assertIsNotNone(hold)
            self.assertIsNone(hold["decision"])

        # PR #2: explicit recover run on moved PR after verifying POST ended still supersedes A cleanly.
        self.cli("pause", "2", "--actor", "main", "--reason", "recover before resume on moved head")
        self.pulls[2]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "p2-a", "p2-b")]
        self.cli("recover", "2", A)
        with review.ledger() as db:
            row2 = db.execute("select state, body, ticket from heads where pr=2 and sha=?", (A,)).fetchone()
            self.assertEqual((row2["state"], row2["body"], row2["ticket"]), ("superseded", None, None))
        self.cli("resume", "2", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(2, [])), 0)
        self.assertEqual(len(self.dispatches_for(2)), 2)

        # PR #3: interrupted posting on live current head A stays recoverable across pause/resume -> wake publishes A.
        self.cli("pause", "3", "--actor", "main", "--reason", "current head recovery preserved")
        self.cli("resume", "3", "--actor", "main")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=3 and sha=?", (A,)).fetchone()["state"], "posting")
        self.cli("recover", "3", A)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(3, [])), 1)
        self.assertIn(review.marker(A), self.comments[3][0]["body"])

        # PR #4: unpaused interrupted posting on A after moving to B still holds dispatch of B until reconciled.
        self.pulls[4]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "p4-a", "p4-b")]
        dispatches_4_before = len(self.dispatches_for(4))
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches_for(4)), dispatches_4_before)
        self.cli("recover", "4", A)
        self.cli("wake", "--actor", "coord")
        self.assertEqual(sum(review.marker(A) in c["body"] for c in self.comments.get(4, [])), 1)

    def test_never_paused_review_keeps_existing_fix_routing(self):
        self.init_pr(1, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket)
        body = self.root / "unpaused"
        body.write_text("Actionable findings\n\n[P2] Verify original routing.")
        self.cli("finish", ticket, "--body-file", str(body))
        self.pulls[1]["draft"] = True
        for _ in range(2):
            self.cli("wake", "--actor", "coord")
        self.assertEqual(sum(d["reviewKey"] == f"fix-pr-1-{A}" for d in self.deliveries), 1)
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (A,)).fetchone()["routed"], 1)

    def test_rejects_ambiguous_workstream_even_with_matching_actor(self):
        self.init_pr(1, A)
        self.workstreams = [dict(id=w, name="Agent Manager", coordinatorId="coord") for w in ("ws-1", "ws-2")]
        with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
            self.cli("pause", "1", "--actor", "main", "--reason", "duplicate")
        self.workstreams.pop(0)
        with self.assertRaisesRegex(ValueError, "Agent Manager Main"):
            self.cli("pause", "1", "--reason", "different id")

    def _pause_after_review(self):
        self.init_pr(1, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket)
        body = self.root / "saved"
        body.write_text("Actionable findings\n\n[P2] Initial issue.")
        self.cli("finish", ticket, "--body-file", str(body))
        self.cli("pause", "1", "--actor", "main", "--reason", "wait")

    def test_restored_head_gets_one_outstanding_fix(self):
        self._pause_after_review()
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/b.md")]
        self.cli("resume", "1", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith("fix-pr-") for d in self.deliveries))
        self.pulls[1]["head"]["sha"] = A
        for _ in range(2):
            self.cli("wake", "--actor", "coord")
        self.assertEqual(sum(d["reviewKey"] == f"fix-pr-1-{A}" for d in self.deliveries), 1)

    def test_eligibility_is_rechecked_at_delivery(self):
        self._pause_after_review()
        self.cli("resume", "1", "--actor", "main")
        for update in ({"draft": True}, {"head": {"sha": B}}):
            def changed(path, pages=False):
                original = self.api(path, pages)
                return {**original, **update} if path.endswith("/pulls/1") else original
            with patch.object(review, "api", side_effect=changed):
                self.cli("wake", "--actor", "coord")
            self.assertFalse(any(d["reviewKey"].startswith("fix-pr-") for d in self.deliveries))

    def test_late_first_verdict_holds_second_fix(self):
        self.init_pr(1, A, draft=False)
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            db.execute("update heads set state='posting',body='saved' where pr=1 and sha=?", (A,))
        self.cli("pause", "1", "--actor", "main", "--reason", "uncertain")
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/b.md")]
        self.cli("resume", "1", "--actor", "main")
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket = db.execute("select ticket from heads where pr=1 and sha=?", (B,)).fetchone()["ticket"]
        self.cli("begin", ticket)
        body = self.root / "second"
        body.write_text("Actionable findings\n\n[P2] Second problem.")
        self.cli("finish", ticket, "--body-file", str(body))
        self.cli("wake", "--actor", "coord")
        self.assertFalse(any(d["reviewKey"].startswith("fix-pr-") for d in self.deliveries))
        self.comments[1].append(dict(user={"login": review.OWNER}, body="Actionable findings\n\n[P2] First defect.\n\n"+review.marker(A),
                                     html_url="https://example.test/late"))
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            self.assertEqual(review.check_rounds(db, 1)["sha"], B)
        self.assertFalse(any(d["reviewKey"].startswith("fix-pr-") for d in self.deliveries))


if __name__ == "__main__":
    unittest.main()
