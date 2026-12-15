"""Tests for pr_review.py idle coordinator wake skip (Item 8)."""
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

BASE, A, B, C = (ch * 40 for ch in "fabc")


def edit(path, before="old", after="new"):
    return dict(filename=path, status="modified", additions=1, deletions=1, changes=2,
                patch=f"@@ -1 +1 @@\n-{before}\n+{after}")


class RunMonitorWakeSkipTests(unittest.TestCase):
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
        self.threads = []
        self.problems = []
        self.dispatch_queue = []
        self.peer_digest = "peer-0"
        self.hold_delivery = False
        self.user_login = review.OWNER
        self.defer_dispatch = False
        self.api_calls = []
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.object(review, "api", side_effect=self.api))
        stack.enter_context(patch.object(review, "gh", side_effect=self.gh))
        stack.enter_context(patch.object(review, "idea", side_effect=self.idea))
        self.output = io.StringIO()
        stack.enter_context(contextlib.redirect_stdout(self.output))
        stack.enter_context(contextlib.redirect_stderr(io.StringIO()))

    def api(self, path, pages=False):
        self.api_calls.append(path)
        if path == "user":
            return {"login": self.user_login}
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
            files = self.diffs[path.rsplit("...", 1)[1]]
            if args[-1] == ".files | @json":
                return json.dumps(files)
            if args[-1].startswith(".files[]?"):
                return "\n".join(f[key] for f in files or [] for key in ("filename", "previous_filename") if key in f)
            return BASE
        number = int(path.split("/")[-2])
        comments = self.comments.setdefault(number, [])
        result = dict(user={"login": self.user_login}, body=json.loads(body)["body"],
                      html_url=f"https://example.test/{number}/{len(comments)}")
        comments.append(result)
        return json.dumps(result)

    def idea(self, actor, op, **fields):
        ws = dict(id="ws-1", name="Agent Manager")
        if op == "health":
            return dict(
                workstream=ws, workers=self.workers, threads=self.threads,
                problems=self.problems, dispatchQueue=self.dispatch_queue,
                peerDigest=self.peer_digest, prReviewWake=True,
            )
        if op == "list":
            return dict(workstream=ws, agents=[
                dict(id="main", place="main", idea=None, reach={"via": "queue"}),
                dict(id="owner", place="idea", idea="src", reach={"via": "queue"}),
                dict(id="impl", place="worker", idea="src", reach={"via": "herdr"}),
            ])
        if op == "dispatch":
            if self.defer_dispatch:
                raise urllib.error.HTTPError(
                    "http://localhost/api/act/idea/dispatch", 409, "Conflict", {},
                    io.BytesIO(b"review deferred: waiting for worker capacity"),
                )
            self.dispatches.append(fields)
            return dict(decision="fresh-session", agent="reviewer")
        if op == "review-delivery":
            self.deliveries.append(fields)
            if self.hold_delivery:
                return {"status": "held", "reason": "unavailable"}
            return {"status": "delivered"}
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def setup_pr1(self):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=False,
                             head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[A] = [edit("server/worker.ts", "const a = 1;", "const a = 2;")]
        with patch.object(review, "current_identity", return_value={
            "agent": {"id": "impl", "place": "worker"}, "workstream": {"id": "ws-1", "name": "Agent Manager"}, "idea": {"id": "src"},
        }):
            self.cli("open", "codex", "--idea", "src", "--", "--title", "test")

    def test_skips_unchanged_idle_wake_and_wakes_on_activity_or_head_change(self):
        self.setup_pr1()

        # Dispatch, review, publish, and route head A so no unresolved local work remains
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 1)
        with review.ledger() as db:
            ticket_a = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket_a)
        body_path = self.root / "rev.txt"
        body_path.write_text("No findings\n\nAll checks passed.")
        self.cli("finish", ticket_a, "--body-file", str(body_path))
        self.cli("wake", "--actor", "coord")
        self.api_calls.clear()

        # Immediate second wake checks active account and PR list, skipping per-PR checks
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertIn('"wakeSkipped": true', out)
        self.assertEqual(self.api_calls, ["user", "repos/soheunyi/agent-manager/pulls?state=open&per_page=100"])
        self.assertEqual(len(self.dispatches), 1)

        # Updating a real production health field (adding queued thread, then changing queued count alone on unchanged thread) resumes wake
        self.threads = [{"ref": "owner", "status": "idle", "queued": 1}]
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertIn("user", self.api_calls)

        # Idle wake with queued=1 now skips; changing queued=1 -> queued=2 alone on same thread resumes wake
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])
        self.threads[0]["queued"] = 2
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertIn("user", self.api_calls)

        # Updating peerDigest (production mailbox activity digest) also wakes from idle
        self.peer_digest = "peer-1"
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertIn("user", self.api_calls)

        # New PR head resumes wake processing even when worker list is empty
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "old", "new")]
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertEqual(len(self.dispatches), 2)

    def test_retries_deferred_pending_review_after_provider_capacity_recovers(self):
        self.setup_pr1()
        self.defer_dispatch = True

        # Wake 1 defers dispatch due to provider capacity and leaves head A pending
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 0)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "pending")

        # Provider recovers without changing health workers, PR head, or ledger rows
        self.defer_dispatch = False
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertEqual(len(self.dispatches), 1)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "reserved")

    def test_keeps_checking_public_markers_while_claim_reserved_and_running(self):
        self.setup_pr1()

        # Wake 1 reserves head A
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "reserved")

        # A late public marker appears with zero changes to health, PRs, or local ledger
        self.comments[1] = [{
            "user": {"login": review.OWNER},
            "body": f"No findings\n\nAll checks passed.\n\n{review.marker(A)}",
            "html_url": "https://example.test/1/late",
        }]
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "done")
            rev = db.execute("select result, routed from reviews where pr=1 and sha=?", (A,)).fetchone()
            self.assertEqual((rev["result"], rev["routed"]), ("clean", 1))

        # Running claims also keep checking GitHub markers and must not skip
        self.pulls[1]["head"]["sha"] = B
        self.diffs[B] = [edit("docs/notes.md", "old", "new")]
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            ticket_b = db.execute("select ticket from heads where pr=1 and sha=?", (B,)).fetchone()["ticket"]
        self.cli("begin", ticket_b)
        self.comments[1].append({
            "user": {"login": review.OWNER},
            "body": f"Actionable findings\n\n[P1] Regression.\n\n{review.marker(B)}",
            "html_url": "https://example.test/1/late-b",
        })
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        with review.ledger() as db:
            rev_b = db.execute("select result, routed from reviews where pr=1 and sha=?", (B,)).fetchone()
            self.assertEqual((rev_b["result"], rev_b["routed"]), ("actionable", 1))

        # Once done and routed, an unchanged subsequent wake skips
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])

    def test_rejects_wrong_github_account_before_persisting_manual_enrollment(self):
        self.pulls[1] = dict(number=1, user={"login": review.OWNER}, state="open", draft=True,
                             head={"sha": A}, base={"sha": BASE}, mergeable=True, mergeable_state="clean")
        self.diffs[A] = [edit("docs/notes.md", "old", "new")]
        self.user_login = "wrong-account"

        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "gh must be signed in as soheunyi"):
                review.wake(db, "coord", requested=1)
            self.assertIsNone(db.execute("select 1 from manual where pr=1").fetchone())

        # An ordinary wake under the valid account must not find or dispatch the rejected PR
        self.user_login = review.OWNER
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 0)
        with review.ledger() as db:
            self.assertIsNone(db.execute("select 1 from manual where pr=1").fetchone())

    def test_retries_unconfirmed_round_hold_escalation_before_saving_digest(self):
        self.setup_pr1()
        with review.ledger() as db:
            db.execute("insert into reviews values(1,?,'https://example.test/1/a','Actionable findings\n\n[P1] Bug 1','actionable',1)", (A,))
            db.execute("insert into reviews values(1,?,'https://example.test/1/b','Actionable findings\n\n[P2] Bug 2','actionable',1)", (B,))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-a',null)", (A, BASE))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-b',null)", (B, BASE))
        self.pulls[1]["head"]["sha"] = B

        # Wake 1 hits transient Main delivery failure -> must NOT save wake_state
        self.hold_delivery = True
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.deliveries), 1)
        with review.ledger() as db:
            self.assertIsNotNone(db.execute("select 1 from round_holds where pr=1 and sha=? and decision is null", (B,)).fetchone())
            self.assertIsNone(db.execute("select digest from wake_state where key='wake'").fetchone())
            self.assertIsNone(db.execute("select 1 from deliveries where key=? and state='done'", (f"notice-pr-1-{B}-1000000",)).fetchone())

        # Wake 2 with identical state must retry escalation and succeed when delivery recovers
        self.hold_delivery = False
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertNotIn("wakeSkipped", self.output.getvalue()[before:])
        self.assertEqual(len(self.deliveries), 2)
        with review.ledger() as db:
            self.assertIsNotNone(db.execute("select 1 from deliveries where key=? and state='done'", (f"notice-pr-1-{B}-1000000",)).fetchone())
            self.assertIsNotNone(db.execute("select digest from wake_state where key='wake'").fetchone())

        # Wake 3 with identical state now skips because hold escalation is confirmed
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])

    def test_skips_closed_deferred_pr_and_retries_when_reopened(self):
        self.setup_pr1()
        self.defer_dispatch = True
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (A,)).fetchone()["state"], "pending")

        # Closing the deferred PR makes Wake #1 save baseline and Wake #2 skip despite pending row in ledger
        self.pulls[1]["state"] = "closed"
        self.cli("wake", "--actor", "coord")
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertIn('"wakeSkipped": true', out)
        self.assertEqual(self.api_calls, ["user", "repos/soheunyi/agent-manager/pulls?state=open&per_page=100"])
        self.assertEqual(len(self.dispatches), 0)

        # Reopening the PR when capacity is available wakes and dispatches head A
        self.pulls[1]["state"] = "open"
        self.defer_dispatch = False
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertNotIn("wakeSkipped", self.output.getvalue()[before:])
        self.assertEqual(len(self.dispatches), 1)

        # Saving a ready review while PR closes skips unchanged idle wakes and publishes once reopened.
        with review.ledger() as db:
            ticket_a = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", ticket_a)
        body_path = self.root / "ready-closed.txt"
        body_path.write_text("No findings\n\nChecks passed.")
        with patch.dict(os.environ, {"AM_REVIEW_SAVE_ONLY": "1"}):
            self.cli("finish", ticket_a, "--body-file", str(body_path))
        self.pulls[1]["state"] = "closed"
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.comments.get(1, [])), 0)
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])
        self.assertEqual(self.api_calls, ["user", "repos/soheunyi/agent-manager/pulls?state=open&per_page=100"])

        self.pulls[1]["state"] = "open"
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertNotIn("wakeSkipped", self.output.getvalue()[before:])
        self.assertEqual(len(self.comments[1]), 1)

    def test_ignores_non_oldest_hold_and_retries_matching_digest_with_unconfirmed_alert(self):
        self.setup_pr1()
        with review.ledger() as db:
            db.execute("insert into reviews values(1,?,'https://example.test/1/a','Actionable findings\n\n[P1] Bug 1','actionable',1)", (A,))
            db.execute("insert into reviews values(1,?,'https://example.test/1/b','Actionable findings\n\n[P2] Bug 2','actionable',1)", (B,))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-a',null)", (A, BASE))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-b',null)", (B, BASE))
            # Seed oldest hold (A, confirmed) + newer queued hold (B, unconfirmed) -> only oldest is actionable
            db.execute("insert into round_holds values(1,?,'Hold A',null)", (A,))
            db.execute("insert into round_holds values(1,?,'Hold B',null)", (B,))
            db.execute("insert into deliveries values(?,'main','done')", (f"notice-pr-1-{A}-1000000",))
        self.pulls[1]["head"]["sha"] = B

        # Wake sees confirmed oldest hold A, saves wake_state despite non-oldest unconfirmed hold B, and next wake skips
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.deliveries), 0)
        with review.ledger() as db:
            self.assertIsNotNone(db.execute("select digest from wake_state where key='wake'").fetchone())
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])

        # When Main decides Hold A, Hold B becomes the actionable oldest hold; even if wake_state already matches
        # digest_now, unconfirmed Hold B must prevent skipping and retry escalation until confirmed.
        with review.ledger() as db:
            db.execute("update round_holds set decision='continue' where pr=1 and sha=?", (A,))
            health = self.idea("coord", "health")
            digest = review.wake_state_digest(db, health, list(self.pulls.values()))
            db.execute("insert or replace into wake_state(key,digest,updated_at_ms) values('wake',?,1)", (digest,))
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertNotIn("wakeSkipped", self.output.getvalue()[before:])
        self.assertEqual([d["reviewKey"] for d in self.deliveries], [f"notice-pr-1-{B}-1000000"])
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])

    def test_skips_confirmed_hold_with_routed_0_and_resumes_after_main_decision(self):
        self.setup_pr1()
        with review.ledger() as db:
            db.execute("insert into reviews values(1,?,'https://example.test/1/a','Actionable findings\n\n[P1] Bug 1','actionable',1)", (A,))
            # Second actionable review starts unrouted (routed=0)
            db.execute("insert into reviews values(1,?,'https://example.test/1/b','Actionable findings\n\n[P2] Bug 2','actionable',0)", (B,))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-a',null)", (A, BASE))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-b',null)", (B, BASE))
        self.pulls[1]["head"]["sha"] = B

        # Wake 1 routes review notice + confirms Main hold escalation while leaving routed=0 on B.
        self.cli("wake", "--actor", "coord")
        keys = {d["reviewKey"] for d in self.deliveries}
        self.assertEqual(keys, {f"notice-pr-1-{B}-1000000", f"notice-pr-1-{B}-1"})
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (B,)).fetchone()["routed"], 0)
            self.assertIsNotNone(db.execute("select digest from wake_state where key='wake'").fetchone())

        # Wake 2 with identical pending Main decision skips per-PR calls even though B has routed=0.
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertIn('"wakeSkipped": true', self.output.getvalue()[before:])
        self.assertEqual(self.api_calls, ["user", "repos/soheunyi/agent-manager/pulls?state=open&per_page=100"])

        # Once Main decides, next wake resumes immediately, delivers fix-pr-1-B, and marks routed=1.
        with review.ledger() as db:
            db.execute("update round_holds set decision='continue' where pr=1 and sha=?", (B,))
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        self.assertNotIn("wakeSkipped", self.output.getvalue()[before:])
        self.assertTrue(any(d["reviewKey"] == f"fix-pr-1-{B}" for d in self.deliveries))
        with review.ledger() as db:
            self.assertEqual(db.execute("select routed from reviews where pr=1 and sha=?", (B,)).fetchone()["routed"], 1)

    def test_ignores_thread_waiting_elapsed_minutes_while_reporting_live_health(self):
        self.setup_pr1()
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            tkt = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", tkt)
        p = self.root / "clean.txt"
        p.write_text("No findings\n\nAll passed.")
        self.cli("finish", tkt, "--body-file", str(p))
        self.threads = [{"ref": "owner", "status": "idle", "queued": 2}]
        self.problems = [{"kind": "thread-waiting", "agent": "claude:owner", "detail": "2 message(s) unread for 12 min; the wake may have failed"}]
        self.cli("wake", "--actor", "coord")

        # Changing only the elapsed minute age leaves digest stable -> reports live age and skips.
        self.problems = [{"kind": "thread-waiting", "agent": "claude:owner", "detail": "2 message(s) unread for 13 min; the wake may have failed"}]
        self.api_calls.clear()
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertIn("unread for 13 min", out)
        self.assertIn('"wakeSkipped": true', out)
        self.assertEqual(self.api_calls, ["user", "repos/soheunyi/agent-manager/pulls?state=open&per_page=100"])

    def test_wrong_github_account_fails_even_when_idle_digest_matches(self):
        self.setup_pr1()
        self.cli("wake", "--actor", "coord")
        with review.ledger() as db:
            tkt = db.execute("select ticket from heads where pr=1 and sha=?", (A,)).fetchone()["ticket"]
        self.cli("begin", tkt)
        p = self.root / "clean-acct.txt"
        p.write_text("No findings\n\nChecks passed.")
        self.cli("finish", tkt, "--body-file", str(p))
        self.cli("wake", "--actor", "coord")

        # Saved wake digest matches, but wrong active GitHub account must fail instead of reporting idle success.
        self.user_login = "wrong-account"
        before = self.output.tell()
        with review.ledger() as db:
            with self.assertRaisesRegex(ValueError, "gh must be signed in as soheunyi"):
                review.wake(db, "coord")
        self.assertNotIn("wakeSkipped", self.output.getvalue()[before:])

    def test_reconciles_late_marker_on_live_pending_head_despite_confirmed_hold(self):
        self.setup_pr1()
        with review.ledger() as db:
            db.execute("insert into reviews values(1,?,'https://example.test/1/a','Actionable findings\n\n[P1] Bug 1','actionable',1)", (A,))
            db.execute("insert into reviews values(1,?,'https://example.test/1/b','Actionable findings\n\n[P2] Bug 2','actionable',1)", (B,))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-a',null)", (A, BASE))
            db.execute("insert into heads values(1,?,?, 'codex','src','done','tkt-b',null)", (B, BASE))
            db.execute("insert into round_holds values(1,?,'Bug 2',null)", (B,))
            db.execute("insert into deliveries values(?,'main','done')", (f"notice-pr-1-{B}-1000000",))
            db.execute("insert into heads values(1,?,?, 'codex','src','pending',null,null)", (C, BASE))
        self.pulls[1]["head"]["sha"] = C

        # Wake 1 sees held live pending C (still pending without public marker), leaves C pending without dispatching.
        self.cli("wake", "--actor", "coord")
        self.assertEqual(len(self.dispatches), 0)

        # Late public marker for C arrives on GitHub with no other health/PR/ledger change.
        self.comments[1] = [{
            "user": {"login": review.OWNER},
            "body": f"No findings\n\nChecks passed.\n\n{review.marker(C)}",
            "html_url": "https://example.test/1/late-c",
        }]
        before = self.output.tell()
        self.cli("wake", "--actor", "coord")
        out = self.output.getvalue()[before:]
        self.assertNotIn("wakeSkipped", out)
        self.assertEqual(len(self.dispatches), 0)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads where pr=1 and sha=?", (C,)).fetchone()["state"], "done")
            rev = db.execute("select result from reviews where pr=1 and sha=?", (C,)).fetchone()
            self.assertIsNotNone(rev)
            self.assertEqual(rev["result"], "clean")


if __name__ == "__main__":
    unittest.main()
