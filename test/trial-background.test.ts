import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localIdeaService } from "../server/localIdeaService.ts";
import { localReviewService } from "../server/localReviewService.ts";
import { trialQuota } from "../server/localTrial.ts";
import { initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { freshCodexQuota } from "../server/codexWorkerAccounts/fresh.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { view } from "./helpers.ts";

const cleanups: Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.unstubAllEnvs();for(const close of cleanups.splice(0)) await close();});

it("requires an active trial and exact operator opt-in",()=>{
  for(const value of [undefined,"0","true"," 1"]) {
    vi.stubEnv("AM_CODEX_SECOND_WORKERS",value);
    expect(trialQuota("active")).toBeUndefined();
  }
  vi.stubEnv("AM_CODEX_SECOND_WORKERS","1");
  expect(trialQuota("draining")).toBeUndefined();
  expect(trialQuota("active")).toBeTypeOf("function");
});

function setup(primary=false) {
  const dir=mkdtempSync(join(tmpdir(),"trial-bg-"));
  const w=fixture(1), ws=w.ws.id, registry=w.registry, db=registry.getDatabase();
  w.advance(Date.now());
  w.ws.name="Agent Manager";
  w.snapshot.workstreams![0]!.name=w.ws.name;
  registry.updateWorkstream(ws,{name:w.ws.name});
  const main=view({key:"codex-app:main",kind:"codex",source:"codex-app"});
  registry.addThread(ws,registry.reconcile([main],9,true).get(main.key)!.id,9);
  const app=view({key:"codex-app:first",kind:"codex",source:"codex-app"});
  const agent=registry.reconcile([app],10,true).get(app.key)!.id;
  registry.setAgentIdea(agent,w.idea.id,"user",10);
  Object.assign(w.snapshot.workstreams![0]!,{coordinatorId:null,mainId:w.actor.id});
  w.snapshot.agents=[{...w.actor,projects:[dir]}];
  w.snapshot.health=(["registry","herdr"] as const).map(source=>({source,ok:true,count:1,error:null}));
  const usage={provider:"codex" as const,updatedAt:Date.now(),stale:false,plan:null,note:null,headroom:90,
    windows:[{name:"primary",windowMinutes:300,resetsAt:Date.now()+18000000,usedPercent:10}]};
  w.snapshot.usage=[usage];
  const profile={instance:"fixture",enabledLocal:(id:string)=>ws===id,primary:(id:string)=>id==="first"};
  initializeIdeaPins(db);
  initializeMapReceipts(db);
  pinIdeaOwner(db,profile,{workstream:ws,idea:w.idea.id,threadId:"first",agent});
  const prepare=vi.fn(async()=>({id:"verified",name:"empty"}));
  const reports=vi.fn(async()=>[{accountKey:primary?"primary" as const:"second" as const,status:"measured" as const,source:"sessions" as const,usage}]);
  const quota=freshCodexQuota(dir,reports,prepare);
  const split=vi.fn(async()=>({pane_id:"p1",terminal_id:"terminal"}));
  Object.assign(w.herdr,{splitTargetPane:split,getPane:async(pane:string)=>({
    pane_id:pane,terminal_id:"terminal",agent:w.occupants.get(pane)?.agent??null})});
  const start=w.startAgent.getMockImplementation()!;
  w.startAgent.mockImplementation(async(pane,name,kind)=>{
    await start(pane,name,kind);
    if(kind!=="codex") return;
    w.occupants.get(pane)!.agent_session={value:"verified",source:"herdr:codex"};
    w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
  });
  const live=async()=>[...w.occupants.values()];
  const account=(a:string,s:string)=>registry.codexWorkerAccount(a,s);
  const turn={id:"turn",status:"inProgress",items:[] as unknown[]};
  const make=(enabled:boolean)=>localIdeaService({registry,runtime:w.runtime,profile,workstream:ws,
    phase:"active",path:join(dir,"jobs.db"),machine:"local",live,account,quota:enabled?quota:undefined,
    alert:async()=>{},issue:vi.fn(),read:async()=>turn,reply:async()=>true});
  let svc=make(true);
  const recover=()=>svc.recover(w.snapshot,{restored:vi.fn()} as unknown as WorkerLifecycle);
  recover();
  cleanups.push(async()=>{await svc.close();rmSync(dir,{recursive:true,force:true});});
  async function submit(key:string,extra:object={kind:"codex"}) {
    const raw=JSON.stringify({op:"dispatch",key,label:key,brief:"Fixture",completion:"record-only",...extra});
    const result=await svc.requests.receive("token","Bearer token",{thread:"first",raw});
    if(result.status!==202) return result.status;
    const cmd="python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '"+raw+"'";
    turn.items=[{type:"commandExecution",id:key,command:"/bin/zsh -lc "+JSON.stringify(cmd),
      source:"unifiedExecStartup",aggregatedOutput:result.marker+"\n",status:"completed",exitCode:0,
      startedAtMs:Date.now()-1000,completedAtMs:Date.now()}];
    await result.settled;
    await svc.settle();
    return result.status;
  }
  const review=()=>localReviewService({workstream:ws,generation:1,instance:"fixture"},{
    runtime:w.runtime,service:svc,live,screen:w.herdr.readWorkerScreenAnsi,main:()=>false,account,context:w.actionCtx
  });
  return {w,ws,agent,dir,prepare,reports,split,submit,review,get service(){return svc;},
    async disable(){await svc.close();await w.refresh();svc=make(false);recover();}};
}

it.each([true,false])("starts one verified background task and collects after opt-out, primary=%s",async primary=>{
  const h=setup(primary);
  expect(await h.submit("first",primary?{}:{kind:"codex"})).toBe(202);
  const a=h.service.store.openAttempts(h.ws)[0]!;
  expect(a.state).toBe("running");
  expect(a.worker?.assignment?.accountKey).toBe(primary?"primary":"second");
  expect(h.split.mock.calls[0]?.at(-1)).toEqual({CODEX_HOME:join(h.dir,primary?".codex":".codex-second")});
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(await h.submit("follow",{kind:"codex",followUp:a.attemptId})).toBe(409);
  expect(await h.submit("queued")).toBe(202);
  const queued=h.service.store.openAttempts(h.ws).find(r=>r.state==="queued")!;
  expect(queued).toBeTruthy();
  h.w.occupants.get("p1")!.agent_status="done";
  await h.disable();
  const capture=h.service.terminal(h.w.snapshot,h.ws,{kind:"finished",ref:"p1",agentId:a.worker!.worker,
    idea:h.w.idea.id,label:"first",status:"done"});
  expect(capture?.accepts([...h.w.occupants.values()])).toBe(true);
  capture!.record("• AM-RESULT "+a.attemptId+" OK\n  report\n  AM-END\n›");
  expect(h.service.store.getAttempt(a.attemptId)?.state).toBe("succeeded");
  expect(h.service.scheduler.local.queued(h.ws,queued.attemptId)).toBeNull();
  expect(await h.service.scheduler.drain(h.ws)).toBe(0);
  expect(await h.submit("disabled")).toBe(409);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.prepare).toHaveBeenCalledOnce();
  if(!primary) await vi.waitFor(()=>expect(h.w.occupants.size).toBe(0));
});

it("does not expose the quota to reviewers or accept client account selectors",async()=>{
  const h=setup();
  expect(await h.submit("forged",{kind:"codex",accountKey:"second"})).toBe(403);
  const key="a".repeat(16);
  const job={idea:h.w.idea.id,label:"review-pr-1-"+key,tier:"light",reviewAuthor:"agy",reviewImplementer:h.agent,
    brief:"PR #1, head "+"a".repeat(40)+", base "+"b".repeat(40)+". Review depth full.\n begin "+key+
    "; save finish "+key+" --body-file FILE"};
  const review=h.review();
  expect(await review.host.dispatch(job,new AbortController().signal)).toEqual({status:"deferred"});
  // Simulate the Python writer returning its second-reviewer exclusions.
  vi.spyOn(review.runtime,"command").mockImplementation(async(_input,current,host)=>{
    expect(current()).toBe(true);
    return await host.dispatch({...job,excluded:[h.agent,"first-reviewer"]},new AbortController().signal);
  });
  const binding=h.service.owners.byThread("first")!;
  expect(await review.command(binding,{op:"dispute",key:"second",pr:1,head:"a".repeat(40)},()=>true))
    .toEqual({status:"deferred"});
  expect(h.reports).not.toHaveBeenCalled();
  expect(h.w.startAgent).not.toHaveBeenCalled();
});

it.each([true,false])("rejects implicit reuse of completed Codex work, primary=%s",async primary=>{
  const h=setup(primary);
  expect(await h.submit("first")).toBe(202);
  const a=h.service.store.openAttempts(h.ws)[0]!;
  h.w.occupants.get("p1")!.agent_status="done";
  await h.w.refresh();
  const capture=h.service.terminal(h.w.snapshot,h.ws,{kind:"finished",ref:"p1",agentId:a.worker!.worker,
    idea:h.w.idea.id,label:"first",status:"done"});
  capture!.record("• AM-RESULT "+a.attemptId+" OK\n  report\n  AM-END\n›");
  expect(h.service.store.getAttempt(a.attemptId)?.state).toBe("succeeded");
  // 202 acknowledges the proof challenge only. The verified command cannot enqueue reuse.
  expect(await h.submit("follow",{followUp:a.attemptId})).toBe(202);
  expect(h.service.store.openAttempts(h.ws)).toHaveLength(0);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.prepare).toHaveBeenCalledOnce();
  if(!primary) await vi.waitFor(()=>expect(h.w.occupants.size).toBe(0));
});

it("lets a Claude job start behind a held Codex job after opt-out",async()=>{
  const h=setup();
  const owner=h.service.owners.byThread("first")!;
  const held=h.service.scheduler.local.submit({...owner,scope:"idea:"+h.w.idea.id},"held",
    {idea:h.w.idea.id,label:"held",brief:"test",kind:"codex"});
  await h.disable();
  expect(await h.submit("eligible",{kind:"claude"})).toBe(202);
  expect(h.service.store.getAttempt(held.attemptId)?.state).toBe("queued");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.occupants.get("p1")?.agent).toBe("claude");
  expect(h.reports).not.toHaveBeenCalled();
});

it("ignores unverified Codex telemetry on a pinned low-quota Claude continuation",async()=>{
  const h=setup();
  const codex=h.w.snapshot.usage![0]!;
  h.w.snapshot.usage=[{...codex,provider:"claude"},codex];
  expect(await h.submit("initial",{kind:"claude"})).toBe(202);
  const a=h.service.store.openAttempts(h.ws)[0]!;
  expect(a.worker?.assignment?.provider).toBe("claude");
  const refresh=async()=>{
    h.w.advance(5000);
    await h.w.refresh();
    const input=await h.w.runtime.localPool(h.ws);
    h.w.runtime.coordinator.reconcile(h.ws,input.slots);
  };
  await refresh();
  h.w.occupants.get("p1")!.agent_status="done";
  await refresh();
  const capture=h.service.terminal(h.w.snapshot,h.ws,{kind:"finished",ref:"p1",agentId:a.worker!.worker,
    idea:h.w.idea.id,label:"initial",status:"done"});
  capture!.record("⏺ AM-RESULT "+a.attemptId+" OK\n  report\n  AM-END\n❯");
  expect(h.service.store.getAttempt(a.attemptId)?.state).toBe("succeeded");
  h.w.snapshot.usage=[{...codex,provider:"claude",headroom:3,windows:[{...codex.windows[0]!,usedPercent:97}]},codex];
  h.reports.mockClear();
  await refresh();
  expect(await h.submit("next",{kind:"claude",followUp:a.attemptId})).toBe(202);
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
  expect(h.w.startAgent).toHaveBeenCalledOnce();
  expect(h.reports).not.toHaveBeenCalled();
});
