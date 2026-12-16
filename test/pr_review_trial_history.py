"""A server handover must not replay stale notifications."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent))
import pr_review_writer as f

r=f.review


class ServerHistory(unittest.TestCase):
    def setUp(self):
        self.h=f.WriterTests()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)
        self.h.advance()
        with r.ledger() as db:
            db.execute("insert into heads(pr,sha,base,author,idea,state) values(1,?,?,'codex','source','done')",
                       (f.HEAD,f.BASE))
            db.execute("insert into reviews(pr,sha,url,report,result) values(1,?,'fixture','No findings','clean')",(f.HEAD,))

    def deliveries(self):
        return [fields["reviewKey"] for op,fields in self.h.requests if op=="review-delivery"]

    def test_closed_then_reopened(self):
        with patch.object(r,"api",side_effect=lambda path,**kw: [] if "/pulls?" in path else self.h.github(path,**kw)):
            self.h.run_server()
            self.assertEqual(self.deliveries(),[])
        self.h.run_server()
        self.h.run_server()
        self.assertEqual(self.deliveries(),[f"notice-pr-1-{f.HEAD}-1"])

    def test_superseded_then_restored(self):
        self.h.pull["head"]["sha"]="c"*40
        self.h.run_server()
        self.assertEqual(self.deliveries(),[])
        self.assertTrue(any(op=="dispatch" for op,_ in self.h.requests))
        self.h.pull["head"]["sha"]=f.HEAD
        self.h.run_server()
        self.assertEqual(self.deliveries(),[f"notice-pr-1-{f.HEAD}-1"])

    def test_closed_hold_preserved_and_escalated_when_open(self):
        with r.ledger() as db:
            db.execute("insert into round_holds values(1,?,'reason',null)",(f.HEAD,))
        with patch.object(r,"api",side_effect=lambda path,**kw: [] if "/pulls?" in path else self.h.github(path,**kw)):
            self.h.run_server()
            self.assertEqual(self.deliveries(),[])
        with r.ledger() as db:
            self.assertIsNotNone(r.check_rounds(db,1))
        with patch.object(r,"escalate",return_value=True) as escalate:
            self.h.run_server()
            self.assertTrue(escalate.called)
        self.assertEqual(self.deliveries(),[f"notice-pr-1-{f.HEAD}-1"])

    def test_current_draft_is_still_current(self):
        self.h.pull["draft"]=True
        self.h.run_server()
        self.assertEqual(self.deliveries(),[f"notice-pr-1-{f.HEAD}-1"])


if __name__=="__main__":
    unittest.main()
