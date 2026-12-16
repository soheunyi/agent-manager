import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localIdeaService } from "../server/localIdeaService.ts";
import { initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { freshCodexQuota } from "../server/codexWorkerAccounts/fresh.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { view } from "./helpers.ts";

const cleanups: Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.unstubAllEnvs();for(const close of cleanups.splice(0)) await close();});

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
  let number=0;
  const split=vi.fn(async()=>({pane_id:"p"+(++number),terminal_id:"terminal"}));
  const resume=vi.fn(async(session:string)=>({home:join(dir,".codex-second"),key:"second" as const,session}));
  const load=w.runtime.localPool.bind(w.runtime);
  vi.spyOn(w.runtime,"localPool").mockImplementation(async id=>({...await load(id),cwd:dir}));
  Object.assign(w.herdr,{splitTargetPane:split,getPane:async(pane:string)=>w.occupants.has(pane) || pane==="p"+number ? ({
    pane_id:pane,terminal_id:"terminal",agent:w.occupants.get(pane)?.agent??null}):null, getPaneProcessInfo:async(pane_id:string)=>({pane_id,foreground_processes:[{name:"zsh",pid:23}]})});
  const start=w.startAgent.getMockImplementation()!;
  w.startAgent.mockImplementation(async(pane,name,kind)=>{
    await start(pane,name,kind);
    if(kind!=="codex") return;
    w.occupants.get(pane)!.agent_session={value:"verified",source:"herdr:codex"};
    w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
  });
  const live=async()=>[...w.occupants.values()];
  const account=vi.fn((a:string,s:string)=>registry.codexWorkerAccount(a,s));
  const turn={id:"turn",status:"inProgress",items:[] as unknown[]};
  const reply=vi.fn(async()=>true);
  const delivered: unknown[]=[];
  const rpc = async <T>(method:string, params:Record<string,unknown>):Promise<T> => {
    if (method==="thread/read") return {thread:{id:"first",status:{type:"active"}}} as T;
    if (method==="thread/inject_items") {
      delivered.push(params);
      return {} as T;
    }
    throw Error("Unexpected owner command");
  };
  const make=(enabled:boolean)=>localIdeaService({registry,runtime:w.runtime,profile,workstream:ws,
    phase:"active",path:join(dir,"jobs.db"),machine:"local",live,account,quota:enabled?quota:undefined,resume:enabled?resume:undefined,
    connect:async run=>run(rpc),
    alert:async()=>{},issue:vi.fn(),read:async()=>turn,reply});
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
  const owner = { ...svc.owners.byThread("first")!, scope:"idea:"+w.idea.id };
  const local = svc.scheduler.local;
  const store = svc.store;
  const queue = (key:string, followUp?:string, completion: "record-only" | {batch:string;size:number} = "record-only") =>
    local.submit(owner,key,{ idea:w.idea.id,label:"task",brief:"Check again",kind:"codex",followUp },completion);
  const drain = () => svc.scheduler.drain(ws);
  async function finish(id:string) {
    const worker = store.getAttempt(id)!.worker!;
    const pane = worker.assignment!.pane;
    w.occupants.get(pane)!.agent_status="done";
    await w.refresh();
    const capture = svc.terminal(w.snapshot,ws,{kind:"finished",ref:pane,agentId:worker.worker,
      idea:w.idea.id,label:"task",status:"done"});
    capture!.record("• AM-RESULT "+id+" OK\n  report\n  AM-END\n›");
    if (!primary) await vi.waitFor(()=>expect(w.occupants.size).toBe(0));
    await w.refresh();
    await w.runtime.onWorkerTurnEvents(w.snapshot,ws,[{kind:"stopped",ref:pane,agentId:worker.worker,
      idea:w.idea.id,label:"task",status:"gone"}],Date.now());
    return worker;
  }
  async function first() {
    const id=queue("first").attemptId;
    expect(await drain()).toBe(1);
    await finish(id);
    return id;
  }
  return {w,ws,dir,store,owner,local,queue,drain,first,finish,account,resume,prepare,split,svc,submit,reply,delivered};
}

it("resumes the exact closed session on a new pane and binds a new generation before input", async()=>{
  const h=setup();
  const id=await h.first();
  const before=h.store.getAttempt(id)!.worker!;
  const a=h.queue("next",id);
  h.w.promptAgent.mockImplementationOnce(async pane=>{
    expect(h.store.getAttempt(a.attemptId)).toMatchObject({state:"starting",worker:{
      worker:before.worker,session:before.session,assignment:{pane,accountKey:"second",provider:"codex",
        generation:before.assignment!.generation+1}}});
  });
  expect(await h.drain()).toBe(1);
  expect(h.w.startAgent.mock.calls[1]?.at(3)).toEqual(expect.arrayContaining(["resume","verified"]));
  expect(h.split.mock.calls[1]?.at(-1)).toEqual({CODEX_HOME:join(h.dir,".codex-second")});
  expect(h.resume).toHaveBeenCalledWith(before.session,h.dir);
  expect(h.prepare).toHaveBeenCalledOnce();
  expect(h.store.getAttempt(a.attemptId)?.worker?.assignment?.pane).toBe("p2");
  await h.finish(a.attemptId);
  expect(h.store.getAttempt(a.attemptId)?.state).toBe("succeeded");
  const old=h.queue("old",id);
  expect(await h.drain()).toBe(0);
  expect(h.store.getAttempt(old.attemptId)?.state).toBe("failed");
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
});

it.each(["quota","account","session","duplicate"])("refuses %s and asks the owning Idea even for a quiet job",async fault=>{
  const h=setup();
  const id=await h.first();
  if (fault==="quota") h.resume.mockRejectedValueOnce(Error("floor"));
  if (fault==="account") h.account.mockReturnValue(null);
  if (fault==="session") h.resume.mockResolvedValueOnce({key:"second",home:"wrong",session:"wrong"});
  if (fault==="duplicate") h.w.occupants.set("alias",{pane_id:"alias",tab_id:"t",workspace_id:"w",
    agent:"codex",agent_status:"idle",focused:false,agent_session:{value:"verified",source:"herdr:codex"}});
  const a=h.queue("again",id);
  expect(await h.drain()).toBe(0);
  expect(h.store.getAttempt(a.attemptId)).toMatchObject({state:"failed",worker:null});
  const candidates=h.store.localCandidates(h.ws);
  expect(candidates).toHaveLength(1);
  const result=h.store.claimReport(candidates[0]!.receiptId,h.owner);
  expect(result?.report.results[0]?.payload.result).toContain("Should this task wait");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.split).toHaveBeenCalledOnce();
});

it("routes verified Idea commands only for the same task and rejects forged selectors",async()=>{
  const h=setup();
  const id=await h.first();
  expect(await h.submit("forged",{label:"task",followUp:id,accountKey:"second"})).toBe(403);
  for(const extra of [{label:"different"},{label:"task",kind:"agy"}]) {
    expect(await h.submit("invalid",{followUp:id,...extra})).toBe(202);
    expect(h.reply).toHaveBeenLastCalledWith(expect.anything(),expect.objectContaining({error:expect.stringContaining("confirm")}),expect.anything());
    expect(h.store.openAttempts(h.ws)).toHaveLength(0);
  }
  expect(await h.submit("again",{kind:"codex",label:"task",followUp:id})).toBe(202);
  expect(h.store.openAttempts(h.ws)[0]?.state).toBe("running");
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
  expect(h.resume).toHaveBeenCalledOnce();
});

it("never resumes a primary session or another Idea's task",async()=>{
  const h=setup(true);
  const id=await h.first();
  expect(()=>h.queue("next",id)).toThrow();
  expect(()=>h.local.submit({...h.owner,scope:"idea:other"},"wrong",{idea:"other",label:"task",brief:"x",followUp:id})).toThrow();
  expect(h.resume).not.toHaveBeenCalled();
});

it("holds while capacity is full and cannot refuse a cancelled, stale or started job",async()=>{
  const h=setup();
  const id=await h.first();
  const a=h.queue("next",id);
  const load=vi.mocked(h.w.runtime.localPool);
  const original=load.getMockImplementation()!;
  load.mockImplementationOnce(async ws=>({...await original(ws),slots:[{pane:"other",state:"working",idleSince:null}]}));
  expect(await h.drain()).toBe(0);
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.store.refuseContinuation(a.attemptId,{...h.owner,generation:999},id)).toBe(false);
  h.local.cancel(h.owner,a.attemptId);
  expect(h.store.refuseContinuation(a.attemptId,h.owner,id)).toBe(false);
  const b=h.queue("more",id);
  expect(await h.drain()).toBe(1);
  expect(h.store.refuseContinuation(b.attemptId,h.owner,id)).toBe(false);
});

it("delivers a refusal before the batch fills, then delivers the remaining report once",async()=>{
  const h=setup();
  const id=await h.first();
  const mode={batch:"work",size:2};
  h.resume.mockRejectedValueOnce(Error("no session"));
  const a=h.queue("first-refusal",id,mode);
  await h.drain();
  const candidates=h.store.localCandidates(h.ws);
  expect(candidates).toHaveLength(1);
  const notice=h.store.claimReport(candidates[0]!.receiptId,h.owner)!;
  expect(notice.report.batch).toBeNull();
  h.store.finishReport(notice.claims,true);
  const b=h.queue("second-job",id,mode);
  expect(await h.drain()).toBe(1);
  await h.finish(b.attemptId);
  const later=h.store.localCandidates(h.ws);
  expect(later).toHaveLength(1);
  const report=h.store.claimReport(later[0]!.receiptId,h.owner)!.report;
  expect(report).toMatchObject({batch:"work",cancelled:[a.attemptId],results:[{attemptId:b.attemptId}]});
});

it("sends nothing when native identity differs from the recorded session",async()=>{
  const h=setup();
  const id=await h.first();
  const start=h.w.startAgent.getMockImplementation()!;
  h.w.startAgent.mockImplementationOnce(async(pane,name,kind)=>{
    await start(pane,name,kind);
    h.w.occupants.get(pane)!.agent_session={value:"different",source:"herdr:codex"};
  });
  const a=h.queue("next",id);
  expect(await h.drain()).toBe(0);
  expect(h.store.getAttempt(a.attemptId)?.state).toBe("failed");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.runtime.coordinator.reservations(h.ws)).toMatchObject([{status:"failed_occupied"}]);
});

it("never rebuilds lost profile evidence from a matching resume command",async()=>{
  const h=setup();
  const id=await h.first();
  const original=h.store.getAttempt(id)!.worker!;
  const start=h.w.startAgent.getMockImplementation()!;
  h.w.startAgent.mockImplementationOnce(async(pane,name,kind)=>{
    await start(pane,name,kind);
    h.w.registry.getDatabase().prepare("delete from codex_worker_accounts where agent_id=?").run(original.worker);
  });
  const a=h.queue("missing",id);
  expect(await h.drain()).toBe(0);
  expect(h.store.getAttempt(a.attemptId)?.state).toBe("failed");
  expect(h.w.registry.codexWorkerAccount(original.worker,original.session)).toBeNull();
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("does not start or report a refusal when cancelled during verification",async()=>{
  const h=setup();
  const id=await h.first();
  const a=h.queue("cancel",id);
  h.resume.mockImplementationOnce(async()=>{
    h.local.cancel(h.owner,a.attemptId);
    throw Error("cancelled");
  });
  await expect(h.drain()).rejects.toThrow("cancelled");
  expect(h.store.getAttempt(a.attemptId)?.state).toBe("abandoned");
  expect(h.store.localCandidates(h.ws)).toEqual([]);
  expect(h.w.startAgent).toHaveBeenCalledOnce();
});

it("does not reuse an idle session whose dispatch has not closed",async()=>{
  const h=setup();
  const a=h.queue("one");
  await h.drain();
  h.w.occupants.get("p1")!.agent_status="done";
  await h.w.refresh();
  h.w.resetPaneToShell.mockRejectedValueOnce(Error("cannot confirm exit"));
  const log=vi.spyOn(console,"error").mockImplementation(()=>{});
  const worker=h.store.getAttempt(a.attemptId)!.worker!;
  h.svc.terminal(h.w.snapshot,h.ws,{kind:"finished",ref:"p1",agentId:worker.worker,
    idea:h.w.idea.id,label:"task",status:"done"})!.record("• AM-RESULT "+a.attemptId+" OK\n  report\n  AM-END\n›");
  await vi.waitFor(()=>expect(log).toHaveBeenCalled());
  log.mockRestore();
  h.queue("next",a.attemptId);
  expect(await h.drain()).toBe(0);
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("asks only the owning Idea once without waiting for the rest of a batch",async()=>{
  const h=setup();
  const id=await h.first();
  h.resume.mockRejectedValueOnce(Error("unavailable"));
  expect(await h.submit("again",{label:"task",followUp:id,completion:{batch:"unfinished",size:2}})).toBe(202);
  h.svc.pump();
  await h.svc.settle();
  expect(h.delivered).toHaveLength(1);
  expect(h.delivered[0]).toMatchObject({threadId:"first"});
  expect(JSON.stringify(h.delivered)).toContain("Should this task wait");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("keeps a continuation queued across missing project snapshots and resumes it once the directory returns", async () => {
  const h = setup();
  const prior = await h.first();
  const attempt = h.queue("waiting", prior);
  const pool = vi.mocked(h.w.runtime.localPool);
  const load = pool.getMockImplementation()!;
  pool.mockImplementation(async ws => ({ ...await load(ws), cwd: null }));
  for (let i = 0; i < 2; i++) {
    expect(await h.drain()).toBe(0);
    expect(h.store.getAttempt(attempt.attemptId)).toMatchObject({ state: "queued", worker: null, result: null });
  }
  expect(h.store.localCandidates(h.ws)).toEqual([]);
  expect(h.resume).not.toHaveBeenCalled();
  expect(h.split).toHaveBeenCalledOnce();
  pool.mockImplementation(load);
  expect(await h.drain()).toBe(1);
  expect(await h.drain()).toBe(0);
  expect(h.resume).toHaveBeenCalledExactlyOnceWith("verified", h.dir);
  expect(h.store.getAttempt(attempt.attemptId)).toMatchObject({
    state: "running", worker: { session: "verified", assignment: { accountKey: "second" } },
  });
  expect(h.prepare).toHaveBeenCalledOnce();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
});

it("reconciles a completed secondary exit missed between polls before continuing",async()=>{
  const h=setup();
  const stop=vi.spyOn(h.w.registry,"closeDispatched").mockImplementation(()=>{});
  const prior=await h.first();
  stop.mockRestore();
  const worker=h.store.getAttempt(prior)!.worker!;
  expect(h.w.registry.get(worker.worker)?.ended_at).toBeTruthy();
  expect(h.w.registry.dispatchedWorkers(h.ws)).toHaveLength(1);
  const job=h.queue("next",prior);
  expect(await h.drain()).toBe(1);
  expect(h.store.getAttempt(job.attemptId)?.worker?.session).toBe(worker.session);
  expect(h.prepare).toHaveBeenCalledOnce();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
});
