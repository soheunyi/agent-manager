"""Local review and merge simulation. No network or real refs."""
import json
import unittest
from unittest.mock import patch
import pr_review_policy_132 as fixture

import sys
from pathlib import Path
sys.path.insert(0,str(Path(fixture.review.__file__).parent))
sys.modules["pr_review"]=fixture.review
import pr_merge as merge
import pr_observe
import pr_review as r

HEAD,BASE=fixture.A,fixture.BASE
TREE="d"*40
COMMIT="e"*40


class Merges(unittest.TestCase):
    def setUp(self):
        h=self.h=fixture.WorkflowTests()
        h.setUp()
        self.addCleanup(h.doCleanups)
        with r.ledger() as db:
            h.enroll(db,1,HEAD,[fixture.edit("docs/change.md")])
        h.wake()
        h.save(1,HEAD,"No findings")
        h.wake()
        self.pull=h.pulls[1]
        for side in ("base","head"):
            self.pull[side].update(repo={"full_name":r.REPO},ref="main" if side=="base" else "feature")
        self.actor=r._ReviewRuntime("local","ws",r._transfer_review_writer("local","ws",0,"server"),self.frame)
        h.actor=self.actor
        self.identity=dict(idea="source",agent="owner",workstream="ws",threadId="thread",generation=1)
        self.calls=[]
        self.notices=[]
        self.response={}
        self.checked=[]
        self.during=lambda:None
        self.failure=False
        for name,func in [("api",self.api),("gh",self.gh)]:
            change=patch.object(r,name,side_effect=func)
            change.start()
            self.addCleanup(change.stop)
        check=patch.object(merge,"integrate",side_effect=self.integrate)
        check.start()
        self.addCleanup(check.stop)
        self.observe()

    def observe(self):
        with patch.object(r,"idea",side_effect=lambda actor,*a,**kw:self.h.idea(self.actor,*a,**kw)):
            r.reconcile_server_reviews("local","ws",self.actor.generation,self.frame,observe=pr_observe.observe)

    def frame(self,op,**fields):
        if op=="owner":
            return self.identity
        if op=="notice":
            self.assertEqual(fields["owner"],self.identity)
            self.notices.append(fields)
            return {"ok":True}
        if op=="approval":
            return self.response
        self.fail(op)

    def api(self,path,pages=False):
        if path.endswith("/git/ref/heads/main"):
            return {"object":{"sha":BASE}}
        if "/git/commits/" in path:
            return {"parents":[{"sha":BASE},{"sha":HEAD}],"tree":{"sha":TREE}}
        return self.h.api(path,pages)

    def gh(self,*args,body=None):
        if ".merge_base_commit.sha" in args:return BASE
        if "PUT" not in args:
            return self.h.gh(*args,body=body)
        self.calls.append(json.loads(body))
        self.assertIn("repos/"+r.REPO+"/pulls/1/merge",args)
        if self.failure:raise TimeoutError()
        return json.dumps(dict(merged=True,sha=COMMIT))

    def integrate(self,*args):
        self.checked.append(args)
        self.during()
        return TREE

    def row(self):
        with r.ledger() as db:
            return merge.record(db,1)

    def protect(self):
        self.h.diffs[HEAD]=[fixture.edit("server/mergeQueue.ts")]
        with r.ledger() as db:
            db.execute("update review_checks set depth='full'")
        merge.run(self.actor)
        self.assertEqual(self.row()["state"],"waiting")
        self.assertEqual(self.calls,[])
        self.assertEqual(self.checked,[])

    def test_clean_single_write_no_main(self):
        merge.run(self.actor)
        merge.run(self.actor)
        self.assertEqual(self.calls,[dict(sha=HEAD,merge_method="merge")])
        self.assertEqual(self.row()["state"],"merged")
        self.assertEqual(self.checked,[(1,BASE,HEAD)])
        self.assertEqual(len(self.notices),1)

    def test_light_plan_keeps_protected_approval(self):
        self.h.diffs[HEAD]=[fixture.edit("server/mergeQueue.ts")]
        with r.ledger() as db:
            db.execute("insert into review_plans values(1,'source','owner',1,'plan',?,'light','light')",(HEAD,))
            self.assertEqual(db.execute("select depth from review_checks").fetchone()[0],"light")
        merge.run(self.actor)
        self.assertEqual(self.row()["state"],"waiting")
        self.assertEqual(self.calls,[])
        self.assertEqual(self.checked,[])

    def test_protected_once(self):
        self.protect()
        merge.run(self.actor)
        self.assertEqual(len(self.notices),1)
        self.response=dict(decision="approved",at=self.row()["issued"],id="one")
        merge.run(self.actor)
        self.assertEqual(self.row()["state"],"merged")
        self.assertEqual(len(self.calls),1)

    def test_denial_survives_restart(self):
        self.protect()
        self.response=dict(decision="denied",at=self.row()["issued"],id="one")
        merge.run(self.actor)
        self.response["decision"]="approved"
        merge.run(self.actor)
        self.assertEqual(self.row()["state"],"denied")
        self.assertFalse(self.calls)

    def test_revokes_head_even_after_restore(self):
        self.protect()
        previous=self.row()["nonce"]
        self.pull["draft"]=True
        self.pull["head"]["sha"]=fixture.B
        self.observe()
        self.assertIsNone(self.row())
        self.pull["draft"]=False
        self.pull["head"]["sha"]=HEAD
        self.observe()
        merge.run(self.actor)
        self.assertNotEqual(self.row()["nonce"],previous)
        self.assertFalse(self.calls)

    def test_owner_replacement(self):
        self.protect()
        prior=self.row()
        self.response=dict(decision="approved",at=prior["issued"],id="a")
        self.identity["generation"]=2
        merge.run(self.actor)
        self.assertNotEqual(prior["nonce"],self.row()["nonce"])
        self.assertFalse(self.calls)

    def test_post_check_head_and_base(self):
        for side in ("head","base"):
            with self.subTest(side=side):
                original=self.pull[side]["sha"]
                self.during=lambda:self.pull[side].update(sha=fixture.B)
                merge.run(self.actor)
                self.assertFalse(self.calls)
                self.pull[side]["sha"]=original

    def test_review_changed(self):
        self.during=lambda:self.h.comments[1][0].update(body="unexpected")
        merge.run(self.actor)
        self.assertFalse(self.calls)

    def test_pause_during_checks(self):
        def pause():
            with r.ledger() as db:
                db.execute("insert into pr_pauses values(?,?,?,?,?,?,?)",(r.REPO,1,1,"owner","hold",1,1))
        self.during=pause
        merge.run(self.actor)
        self.assertFalse(self.calls)

    def test_hold_and_draft_and_fork(self):
        for patch in [dict(draft=True),dict(mergeable=None),dict(mergeable_state="blocked"),
                      dict(head=dict(sha=HEAD,repo={"full_name":"other/repo"}))]:
            with patch_dict(self.pull,patch):
                merge.run(self.actor)
        with r.ledger() as db:
            db.execute("insert into round_holds(pr,sha,reason) values(1,?,'held')",(HEAD,))
        merge.run(self.actor)
        self.assertFalse(self.calls)
        self.assertFalse(self.checked)

    def test_integration_failure_blocks(self):
        self.during=lambda:(_ for _ in ()).throw(RuntimeError("test failed"))
        merge.run(self.actor)
        merge.run(self.actor)
        self.assertEqual(self.row()["state"],"failed")
        self.assertFalse(self.calls)
        self.assertEqual(len(self.checked),1)

    def test_retry_is_explicit(self):
        import pr_runtime
        self.during=lambda:(_ for _ in ()).throw(RuntimeError("failed"))
        merge.run(self.actor)
        with patch.object(pr_runtime,"request",return_value={"ok":True}):
            state=pr_runtime.command(dict(instance="local",workstream="ws",generation=self.actor.generation),
                dict(op="merge-request",idea="source",pr=1,head=HEAD,agent="owner",generation=1))
        self.assertEqual(state,{"state":"retry"})
        self.during=lambda:None
        merge.run(self.actor)
        self.assertEqual(len(self.calls),1)

    def test_drain_transfer_and_batch_require_a_settled_write(self):
        import pr_trial
        self.failure=True
        merge.run(self.actor)
        for state in ("unknown","sending"):
            with r.ledger() as db:
                db.execute("update server_merges set state=?",(state,))
                with self.assertRaisesRegex(ValueError,"outstanding server merge"):
                    pr_trial._settled(db)
                with self.assertRaisesRegex(ValueError,"outstanding server merge"):
                    r.batch(db,self.actor,[1],[],"")
            with self.assertRaisesRegex(ValueError,"outstanding server merge"):
                r._transfer_review_writer("local","ws",self.actor.generation,"coordinator")
        with r.ledger() as db:
            db.execute("update server_merges set state='merged'")
            pr_trial._settled(db)

    def test_lost_write_ack_never_retries(self):
        self.failure=True
        merge.run(self.actor)
        merge.run(self.actor)
        self.assertEqual(self.row()["state"],"unknown")
        self.assertEqual(len(self.calls),1)

patch_dict=patch.dict
if __name__=="__main__":unittest.main()
