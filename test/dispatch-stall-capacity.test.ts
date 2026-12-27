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
afterEach(async()=>{vi.restoreAllMocks();for(const close of cleanups.splice(0)) await close();});

function setup() {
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
  let session="verified";
  const prepare=vi.fn(async()=>({id:session,name:"empty"}));
  const reports=vi.fn(async()=>[{accountKey:"second" as const,status:"measured" as const,source:"sessions" as const,usage}]);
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
    w.occupants.get(pane)!.agent_session={value:session,source:"herdr:codex"};
    w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
  });
  const live=async()=>[...w.occupants.values()];
  const account=vi.fn((a:string,s:string)=>registry.codexWorkerAccount(a,s));
  const alert=vi.fn(async()=>{});
  const issue=vi.fn();
  const svc=localIdeaService({registry,runtime:w.runtime,profile,workstream:ws,
    phase:"active",path:join(dir,"jobs.db"),machine:"local",live,account,quota,resume,alert,issue});
  svc.recover(w.snapshot,{restored:vi.fn()} as unknown as WorkerLifecycle);
  cleanups.push(async()=>{await svc.close();rmSync(dir,{recursive:true,force:true});});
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
    await vi.waitFor(()=>expect(w.occupants.size).toBe(0));
    await w.refresh();
    await w.runtime.onWorkerTurnEvents(w.snapshot,ws,[{kind:"stopped",ref:pane,agentId:worker.worker,
      idea:w.idea.id,label:"task",status:"gone"}],Date.now());
    return worker;
  }
  return {w,svc,alert,issue,queue,drain,finish,resume,store,select:(id:string)=>{session=id;}};
}

it.each([false,true])("defers a secondary job at capacity and preserves later alerts (block=%s)",async block=>{
  const h=setup();
  const prior=h.queue("first").attemptId;
  expect(await h.drain()).toBe(1);
  await h.finish(prior);
  h.select("other");
  const busy=h.queue("occupant").attemptId;
  expect(await h.drain()).toBe(1);
  await h.w.refresh();
  const id=h.queue("continuation",prior).attemptId;
  const clock=vi.spyOn(performance,"now");
  async function pump(ms:number) {
    clock.mockReturnValue(ms);
    h.svc.pump();
    await h.svc.settle();
  }
  for (const time of [1000,61000,121000]) {
    await pump(time);
    expect(h.store.getAttempt(id)?.state).toBe("queued");
    expect(h.resume).not.toHaveBeenCalled();
    expect(h.issue).not.toHaveBeenCalled();
    expect(h.alert).not.toHaveBeenCalled();
  }
  if (block) {
    const inventory=vi.mocked(h.w.runtime.localPool);
    inventory.mockRejectedValueOnce(Error("inventory unavailable"));
    await pump(122000);
    expect(h.alert).not.toHaveBeenCalled();
    inventory.mockRejectedValueOnce(Error("inventory unavailable"));
    await pump(182000);
    expect(h.alert).toHaveBeenCalledExactlyOnceWith({kind:"worker-unavailable",id});
  }
  await h.finish(busy);
  h.select("verified");
  await pump(183000);
  expect(h.store.getAttempt(id)).toMatchObject({state:"running",worker:{
    session:"verified",assignment:{accountKey:"second"}}});
  expect(h.resume).toHaveBeenCalledOnce();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(3);
  expect(h.alert).toHaveBeenCalledTimes(block ? 1 : 0);
});
