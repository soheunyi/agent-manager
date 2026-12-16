import { expect, it, vi } from "vitest";
import { localReviewService } from "../server/localReviewService.ts";
import { fixture } from "./idleWorkerFixture.ts";

function setup(){
  const w=fixture();
  w.snapshot.workstreams![0]!.name="Agent Manager";
  w.registry.updateWorkstream(w.ws.id,{name:"Agent Manager"});
  const pool=vi.fn(async()=>{throw Error("Local pool changed during slot preparation");});
  const open=vi.fn(()=>[] as object[]);
  const service={admit:()=>true,store:{openAttempts:open},scheduler:{verifiedPool:pool,local:{queued:()=>true}}};
  const host=localReviewService({instance:"test",generation:1,workstream:w.ws.id},{
    runtime:w.runtime,context:w.actionCtx,live:async()=>[],screen:async()=>"",account:()=>null,main:()=>false,
    service:service as unknown as Parameters<typeof localReviewService>[1]["service"],
  }).host;
  const key="a".repeat(16);
  const job={idea:w.idea.id,label:"review-pr-1-"+key,tier:"light",reviewAuthor:"agy",reviewImplementer:null,
    brief:"PR #1, head "+"a".repeat(40)+", base "+"b".repeat(40)+". Review depth full.\n begin "+key+
      "; save finish "+key+" --body-file FILE"};
  const abort=new AbortController();
  return {pool,open,w,abort,dispatch:()=>host.dispatch(job,abort.signal)};
}
it("defers behind queued work before reading the pool",async()=>{
  const h=setup();
  h.open.mockReturnValue([{state:"queued",attemptId:"job"}]);
  expect(await h.dispatch()).toEqual({status:"deferred"});
  expect(h.pool).not.toHaveBeenCalled();
  expect(h.w.startAgent).not.toHaveBeenCalled();
});
it("returns a definite refusal on pre-launch inventory loss only while still authorized",async()=>{
  const h=setup();
  expect(await h.dispatch()).toEqual({status:"deferred"});
  h.pool.mockImplementation(async()=>{h.abort.abort();throw Error("lost");});
  await expect(h.dispatch()).rejects.toThrow(/stale/);
  expect(h.w.startAgent).not.toHaveBeenCalled();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
});
