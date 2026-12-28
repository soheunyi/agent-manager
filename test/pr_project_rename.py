"""The project that reviews this repository was renamed. The workstream id in the ledger decides, not the name."""
import json
import sqlite3
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import pr_review_policy_132 as fixture

sys.path.insert(0, str(Path(__file__).parents[1] / "scripts"))
import worker_usage

r = fixture.review
OLD, NEW = "Agent Manager", "Project Atlas"


class Renamed(unittest.TestCase):
    def setUp(self):
        h = self.h = fixture.WorkflowTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        self.assertEqual(r._transfer_review_writer("local", "ws", 0, "server"), 1)

    def me(self, ws="ws", name=NEW, place="main"):
        return dict(agent=dict(id="chat", place=place), isMain=place == "main", workstream=dict(id=ws, name=name),
                    idea=dict(id="source"))

    def as_chat(self, me, streams=None):
        streams = streams or [dict(me["workstream"], mainId="chat")]
        for name, answer in (("current_identity", me), ("manager", dict(workstreams=streams))):
            change = patch.object(r, name, return_value=answer)
            change.start()
            self.addCleanup(change.stop)

    def test_the_bound_workstream_counts_under_either_name(self):
        with r.ledger() as db:
            for name in (OLD, NEW):
                self.assertTrue(r.review_workstream(dict(id="ws", name=name), db))
                self.assertFalse(r.review_workstream(dict(id="copy", name=name), db))
            for other in (dict(id="ws", name="project-atlas"), dict(id="ws"), {}, None):
                self.assertFalse(r.review_workstream(other, db))

    def test_a_chat_records_its_idea_only_from_the_bound_workstream(self):
        with r.ledger() as db:
            for name in (OLD, NEW):
                self.assertEqual(r.opener_identity(None, self.me(name=name, place="idea"), db), ("source", "chat"))
                self.assertEqual(r.opener_identity(None, self.me("copy", name, "idea"), db), (None, None))

    def test_main_pauses_and_resumes_a_pull_request_across_the_rename(self):
        self.as_chat(self.me(name=OLD))
        with r.ledger() as db:
            self.h.enroll(db, 1, fixture.A, [fixture.edit("docs/guide.md")])
            r.pause_pr(db, 1, None, "wait")
        self.as_chat(self.me())
        with r.ledger() as db:
            self.assertEqual(r.paused_pr(db, 1)["reason"], "wait")
            r.resume_pr(db, 1, None, "go on")
            self.assertIsNone(r.paused_pr(db, 1))

    def test_main_of_another_workstream_decides_nothing(self):
        for name in (OLD, NEW):
            self.as_chat(self.me("copy", name))
            with r.ledger() as db:
                db.execute("insert or replace into round_holds(pr,sha,reason) values(1,?,'scope')", (fixture.A,))
                for call in (lambda: r.pause_pr(db, 1, None, "wait"), lambda: r.confirm_legacy(db, 1, fixture.A, "note")):
                    with self.assertRaisesRegex(ValueError, "only Agent Manager Main"):
                        call()
            with self.assertRaisesRegex(ValueError, "only Agent Manager Main"):
                self.h.cli("continue-round", "1", fixture.A, "--note", "narrow: one fix")
            with r.ledger() as db:
                self.assertIsNone(db.execute("select decision from round_holds where pr=1").fetchone()[0])
                self.assertIsNone(r.paused_pr(db, 1))

    def test_two_workstreams_with_the_names_stop_a_pause(self):
        self.as_chat(self.me(), [dict(id="ws", name=NEW, mainId="chat"), dict(id="copy", name=OLD, mainId="other")])
        with r.ledger() as db, self.assertRaisesRegex(ValueError, "only Agent Manager Main"):
            r.pause_pr(db, 1, None, "wait")

    def test_the_server_answer_must_come_from_the_bound_workstream(self):
        for ws, name, fits in (("ws", OLD, True), ("ws", NEW, True), ("copy", NEW, False), ("ws", "Other", False)):
            answer = dict(workstream=dict(id=ws, name=name))
            actor = r._ReviewRuntime("local", "ws", 1, lambda op, **fields: answer)
            with self.subTest(ws=ws, name=name):
                if fits:
                    self.assertEqual(REAL_IDEA(actor, "health"), answer)
                else:
                    with self.assertRaisesRegex(ValueError, "workstream changed"):
                        REAL_IDEA(actor, "health")

    def test_a_command_line_actor_from_a_copy_cannot_link_or_hand_off(self):
        board = dict(workstream=dict(id="copy", name=NEW), ideas=[dict(id="source")], agents=[dict(id="m", place="main", idea="copy")])
        with patch.object(r, "idea", return_value=board), r.ledger() as db:
            with self.assertRaisesRegex(ValueError, "origin must be an idea"):
                r.resolve(db, "w1:p1", 1, "source", None)
            with self.assertRaisesRegex(ValueError, "resolve Agent Manager Main"):
                r.send_main(db, "w1:p1", "key", "text")

    def test_the_usage_report_needs_one_project(self):
        db = sqlite3.connect(":memory:")
        db.execute("create table workstreams(id text, name text)")
        db.execute("insert into workstreams values('ws',?),('copy',?)", (NEW, OLD))
        with self.assertRaisesRegex(ValueError, "unique"):
            worker_usage.report(db, 0, 1)


REAL_IDEA = r.idea


if __name__ == "__main__":
    unittest.main()
