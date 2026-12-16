"""One disposable ledger. No real profile, server, GitHub or worker."""
from contextlib import ExitStack
from pathlib import Path
import json
import os
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugin/skills/agent-manager"))
import pr_review as review

HEAD, BASE = "a" * 40, "b" * 40


class WriterTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(review, "ROOT", self.root))
        stack.enter_context(patch.dict(os.environ, {"AM_REVIEW_SAVE_ONLY": "0"}))
        self.api = stack.enter_context(patch.object(review, "api", side_effect=self.github))
        self.manager = stack.enter_context(patch.object(review, "manager", side_effect=AssertionError("legacy call")))
        self.gh = stack.enter_context(patch.object(review, "gh", side_effect=self.command))
        self.comments = []
        self.requests = []
        self.pull = dict(number=1, user=dict(login=review.OWNER), state="open", head=dict(sha=HEAD),
                         base=dict(sha=BASE), draft=False)
        with review.ledger() as db:
            review.record(db, 1, "codex", "source", "original")

    def github(self, path, pages=False):
        if path == "user":
            return {"login": review.OWNER}
        if "/pulls?" in path:
            return [self.pull]
        if path.endswith("/pulls/1"):
            return self.pull
        if "/comments?" in path:
            return self.comments
        self.fail(path)

    def command(self, *args, body=None):
        if any("/compare/" in arg for arg in args):
            return "[]"
        self.assertIn("POST", args)
        comment = dict(user=dict(login=review.OWNER), html_url="fixture", **json.loads(body))
        self.comments.append(comment)
        return json.dumps(comment)

    def request(self, op, **fields):
        self.requests.append((op, fields))
        ws = dict(name="Agent Manager", id="ws")
        if op == "health":
            return dict(workstream=ws, workers=[], prReviewWake=True)
        if op == "dispatch":
            return dict(decision="fresh-session", agent="reviewer")
        if op == "list":
            return dict(workstream=ws, agents=[
                dict(id="original", idea="source", place="worker", reach=dict(via="herdr")),
                dict(id="owner", idea="source", place="idea", reach=dict(via="codex-app")),
            ])
        if op == "review-delivery":
            return dict(status="delivered")
        self.fail(op)

    def cli(self, *args):
        with patch.object(sys, "argv", ["pr_review.py", *args]):
            review.main()

    def advance(self, old=0, target="server"):
        return review._transfer_review_writer("instance", "ws", old, target)

    def run_server(self, generation=1, handler=None):
        review.reconcile_server_reviews("instance", "ws", generation, handler or self.request)

    def test_legacy_default_and_stale_generations(self):
        with review.ledger() as db:
            self.assertEqual(review._review_writer(db), ("coordinator", None, None, 0))
            review._require_writer(db, "coordinator")
        with self.assertRaises(ValueError):
            self.run_server()
        self.assertEqual(self.advance(), 1)
        for args in [("different", "ws", 1), ("instance", "other", 1), ("instance", "ws", True),
                     ("instance", "ws", 0), ("instance", "ws", 1.0)]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                review.reconcile_server_reviews(*args, self.request)
            with self.assertRaises(ValueError):
                review._transfer_review_writer(*args, "coordinator")
        self.assertEqual(self.advance(1, "coordinator"), 2)
        self.assertEqual(self.advance(2), 3)
        with self.assertRaises(ValueError):
            self.run_server(1)
        self.assertFalse(self.requests)
        self.api.assert_not_called()
        with self.assertRaises(ValueError):
            self.cli("wake", "--actor", "server")
        self.manager.assert_not_called()

    def test_one_dispatch_worker_save_server_publish_and_fix_once(self):
        self.advance()
        self.run_server()
        self.run_server()
        self.assertEqual([op for op, _ in self.requests].count("dispatch"), 1)
        with review.ledger() as db:
            job, = db.execute("select * from heads").fetchall()
            self.assertEqual(job["state"], "reserved")
            self.assertEqual(job["sha"], HEAD)
        ticket = job["ticket"]
        self.cli("begin", ticket)
        report = self.root / "report"
        report.write_text("Actionable findings\n\n[P2] Example defect")
        self.cli("finish", ticket, "--body-file", str(report))
        self.cli("publish-ready", review.label(job))
        self.assertEqual(self.comments, [])
        with review.ledger() as db:
            with self.assertRaises(ValueError):
                review.publish(db, job)
            self.assertEqual(db.execute("select state from heads").fetchone()[0], "ready")
        self.run_server()
        self.run_server()
        self.assertEqual(len(self.comments), 1)
        self.assertIn(review.marker(HEAD), self.comments[0]["body"])
        deliveries = [fields for op, fields in self.requests if op == "review-delivery"]
        self.assertEqual([d["agent"] for d in deliveries], ["owner", "original"])
        self.assertEqual(deliveries[1]["reviewReport"], report.read_text())
        self.assertIn("Example defect", deliveries[0]["text"])
        self.advance(1, "coordinator")
        self.cli("publish-ready", review.label(job))
        self.assertEqual(len(self.comments), 1)

    def test_legacy_running_ticket_survives_transfer_and_pause(self):
        with review.ledger() as db:
            db.execute("insert into heads values(?,?,?,?,?,?,?,?)",
                       (1, HEAD, BASE, "codex", "source", "running", "ticket", None))
            db.execute("insert into pr_pauses values(?,1,1,'Main','stop',0,1)", (review.REPO,))
        self.advance()
        report = self.root / "review"
        report.write_text("No findings")
        self.cli("finish", "ticket", "--body-file", str(report))
        self.run_server()
        self.assertFalse(self.comments)
        self.advance(1, "coordinator")
        with review.ledger() as db:
            self.assertTrue(review.paused_pr(db, 1))
            self.assertEqual(tuple(db.execute("select ticket,state,body from heads").fetchone()),
                             ("ticket", "ready", "No findings"))
        self.assertFalse(any(op == "dispatch" for op, _ in self.requests))

    def test_unconfirmed_publication_not_replayed_after_transfer(self):
        with review.ledger() as db:
            db.execute("insert into heads values(?,?,?,?,?,?,?,?)",
                       (1, HEAD, BASE, "codex", "source", "posting", "ticket", "No findings"))
        self.advance()
        self.run_server()
        self.advance(1, "coordinator")
        self.cli("publish-ready", "review-pr-1-ticket")
        self.assertFalse(self.comments)
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads").fetchone()[0], "posting")

    def test_round_hold_survives_transfer_and_alerts_main_once(self):
        with review.ledger() as db:
            db.execute("insert into round_holds values(1,?,'decision needed',null)", (HEAD,))
        self.advance()

        def handler(op, **fields):
            value = self.request(op, **fields)
            if op == "list":
                value["agents"].append(dict(id="main", place="main", reach=dict(via="herdr")))
            return value

        self.run_server(handler=handler)
        self.run_server(handler=handler)
        self.assertFalse(any(op == "dispatch" for op, _ in self.requests))
        self.assertEqual([fields["agent"] for op, fields in self.requests if op == "review-delivery"], ["main"])
        self.advance(1, "coordinator")
        with review.ledger() as db:
            self.assertEqual(review.check_rounds(db, 1)["reason"], "decision needed")

    def test_result_lost_after_post_reconciles_public_marker_without_resending(self):
        with review.ledger() as db:
            db.execute("insert into heads values(?,?,?,?,?,?,?,?)",
                       (1, HEAD, BASE, "codex", "source", "ready", "ticket", "No findings"))
        self.advance()

        def lose_reply(*args, **kwargs):
            self.command(*args, **kwargs)
            raise OSError("lost response")

        self.gh.side_effect = lose_reply
        with self.assertRaisesRegex((RuntimeError, OSError), "lost response"):
            self.run_server()
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads").fetchone()[0], "posting")
        self.run_server()
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads").fetchone()[0], "done")
        self.assertEqual(len(self.comments), 1)

    def test_uncertain_fix_only_probes_and_retains_the_full_report(self):
        self.advance()
        report = "Actionable findings\n[P2] " + "x" * 25000
        with review.ledger() as db:
            db.execute("insert into heads values(?,?,?,?,?,?,?,?)",
                       (1, HEAD, BASE, "codex", "source", "done", "ticket", None))
            db.execute("insert into reviews values(?,?,?,?,?,0)", (1, HEAD, "url", report, "actionable"))

        def handler(op, **fields):
            value = self.request(op, **fields)
            if fields.get("reviewKey", "").startswith("fix-"):
                return {"status": "unknown"}
            return value

        self.run_server(handler=handler)
        self.run_server(handler=handler)
        fixes = [f for op, f in self.requests if f.get("reviewKey", "").startswith("fix-")]
        self.assertEqual([f["probe"] for f in fixes], [False, True])
        self.assertEqual([f["reviewReport"] for f in fixes], [report, report])
        self.assertEqual(len({f["reviewKey"] for f in fixes}), 1)

    def test_invalid_authority_cannot_fall_back_to_legacy(self):
        self.advance()
        with review.ledger() as db:
            db.execute("delete from review_writer")
        with self.assertRaises(ValueError):
            self.cli("wake", "--actor", "coordinator")
        with self.assertRaises(ValueError):
            self.run_server()
        self.assertFalse(self.requests)

    def test_rejects_wrong_workstream_before_github_or_dispatch(self):
        self.advance()
        with self.assertRaises(ValueError):
            self.run_server(handler=lambda op: dict(workstream=dict(id="other", name="Agent Manager")))
        self.api.assert_not_called()
        self.assertFalse(self.requests)

    def test_transfer_serializes_with_in_flight_dispatch(self):
        self.advance()
        entered, release, transferred = threading.Event(), threading.Event(), threading.Event()
        errors = []

        def blocked(op, **fields):
            if op == "dispatch":
                entered.set()
                if not release.wait(3):
                    raise RuntimeError("fixture timeout")
            return self.request(op, **fields)

        def run():
            try:
                self.run_server(handler=blocked)
            except Exception as error:
                errors.append(error)

        def rollback():
            try:
                self.advance(1, "coordinator")
                transferred.set()
            except Exception as error:
                errors.append(error)

        writer = threading.Thread(target=run)
        writer.start()
        self.assertTrue(entered.wait(2))
        change = threading.Thread(target=rollback)
        change.start()
        try:
            self.assertFalse(transferred.wait(.05))
        finally:
            release.set()
            writer.join(3)
            change.join(3)
        self.assertEqual(errors, [])
        self.assertTrue(transferred.is_set())
        with self.assertRaises(ValueError):
            self.run_server()
        with review.ledger() as db:
            self.assertEqual(db.execute("select state from heads").fetchone()[0], "reserved")


if __name__ == "__main__":
    unittest.main()
