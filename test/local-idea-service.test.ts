import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localIdeaService } from "../server/localIdeaService.ts";
import { initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { localReviewService } from "../server/localReviewService.ts";
import { view } from "./helpers.ts";
import { fixture } from "./idleWorkerFixture.ts";

const close: Array<()=>Promise<void>> = [];
afterEach(async () => { for (const dispose of close.splice(0)) await dispose(); });

function harness() {
  const dir = mkdtempSync(join(tmpdir(),"local-host-"));
  const w = fixture(1);
  w.advance(Date.now());
  w.ws.name = "Agent Manager";
  w.snapshot.workstreams![0]!.name = w.ws.name;
  const registry = w.registry;
  registry.updateWorkstream(w.ws.id,{name:w.ws.name});
  const db = registry.getDatabase();
  const ws = w.ws.id;
  const app = view({ key: "codex-app:first", kind: "codex", source: "codex-app" });
  const main = view({ key:"codex-app:main",kind:"codex",source:"codex-app" });
  registry.addThread(ws,registry.reconcile([main],9,true).get(main.key)!.id,9);
  const agent = registry.reconcile([app],10,true).get(app.key)!.id;
  registry.setAgentIdea(agent,w.idea.id,"user",10);
  w.snapshot.health = (["herdr","registry"] as const).map(source=>({source,ok:true,count:1,error:null}));
  w.snapshot.workstreams![0]!.coordinatorId = null;
  w.snapshot.ideas = [{id:w.idea.id,name:"job",workstreamId:ws} as NonNullable<typeof w.snapshot.ideas>[number]];
  const enabledLocal = vi.fn((name:string)=>name===ws);
  const profile = { instance:"fixture",enabledLocal,primary:(id:string,a:string)=>id==="first" && a===agent };
  initializeMapReceipts(db);
  initializeIdeaPins(db);
  pinIdeaOwner(db,profile,{workstream:ws,idea:w.idea.id,threadId:"first",agent});
  const live = async () => [...w.occupants.values()];
  const alert = vi.fn(async () => {});
  const issue = vi.fn();
  const reply = vi.fn(async (_intent:unknown,_output:object,guard:()=>boolean) => guard());
  const rpc = vi.fn(async (method:string,params:Record<string,unknown>):Promise<unknown> => {
    expect(params.threadId).toBe("first");
    if(method==="thread/read") return {thread:{id:"first",status:{type:"idle"}}};
    if(method==="turn/start") return {turn:{id:"wake",status:"inProgress"}};
    if(method==="thread/inject_items") return {};
    throw Error("unexpected RPC");
  });
  const observe = vi.fn();
  const turn = {id:"turn",status:"inProgress",items:[] as unknown[]};
  const make = (phase:"active"|"draining") => localIdeaService({
    registry,runtime:w.runtime,workstream:ws,profile,phase,path:join(dir,"jobs.db"),
    machine:"local",account:()=>null,live,alert,issue,observe,reply,
    read:async()=>turn,connect:run=>run(rpc as Parameters<typeof run>[0]),
  });
  let service = make("active");
  const lifecycle = () => new WorkerLifecycle({
    current:()=>w.snapshot,list:live,read:async p=>w.history.get(p)??"",
    dispatch:async (s,id,events,now,tails)=>{
      await w.runtime.onWorkerTurnEvents(s,id,events,now,tails);
      service.pump();
    },terminal:(s,id,event)=>service.terminal(s,id,event),
    blocked:async()=>{},publish:async()=>{},error:issue,
  });
  let events = lifecycle();
  close.push(async()=>{await service.close();rmSync(dir,{recursive:true,force:true});});
  async function poll() {
    w.advance(4100);
    await w.refresh();
    events.observe(w.snapshot,w.snapshot.generatedAt,await live());
    await service.settle();
  }
  async function restart(phase:"active"|"draining") {
    await service.close();
    await w.refresh();
    service = make(phase);
    events = lifecycle();
    service.recover(w.snapshot,events);
  }
  async function submit(key:string,completion="individual") {
    const raw=JSON.stringify({op:"dispatch",key,brief:"Check fixture",label:key,kind:"claude",completion});
    const result=await service.requests.receive("token","Bearer token",{thread:"first",raw});
    if (result.status!==202) return result.status;
    const command="python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '"+raw+"'";
    turn.items=[{type:"commandExecution",id:key,command:"/bin/zsh -lc "+JSON.stringify(command),
      source:"unifiedExecStartup",aggregatedOutput:result.marker+"\n",status:"completed",exitCode:0,
      startedAtMs:Date.now()-5000,completedAtMs:Date.now()}];
    await result.settled;
    await service.settle();
    return result.status;
  }
  function finish() {
    const id=service.store.openAttempts(ws).find(a=>a.state==="running")!.attemptId;
    w.occupants.get("p1")!.agent_status="done";
    w.history.set("p1","⏺ AM-RESULT "+id+" OK\n  private report\n  AM-END\n❯");
    return id;
  }
  const review = () => localReviewService({workstream:ws,generation:1,instance:"test"}, {
    service,runtime:w.runtime,live,screen:w.herdr.readWorkerScreenAnsi,main:()=>false,account:()=>null,
    context:w.actionCtx,
  }).host;
  const key="a".repeat(16);
  const job={idea:w.idea.id,label:"review-pr-1-"+key,tier:"light",reviewAuthor:"agy",reviewImplementer:agent,
    brief:"PR #1, head "+"a".repeat(40)+", base "+"b".repeat(40)+". Review depth full.\n begin "+key+
      "; save finish "+key+" --body-file FILE"};
  return {w, pool:()=>service.scheduler.verifiedPool(ws), review, job, start:()=>service.recover(w.snapshot,events),restart,submit,poll,finish,issue,alert,rpc,observe,enabledLocal,
    async pump(){service.pump();await service.settle();}, state:(id:string)=>service.store.getAttempt(id)?.state};
}

it("accepts native owner commands only after startup and delivers one result across service restarts",async()=>{
  const h=harness();
  expect(await h.submit("before")).toBe(403);
  h.start();
  expect(await h.submit("one")).toBe(202);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  const id=h.finish();
  await h.restart("active");
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.state(id)).toBe("succeeded"));
  await h.pump();
  await h.restart("active");
  await h.pump();
  expect(h.rpc.mock.calls.map(([method])=>method)).toEqual(["thread/read","thread/inject_items","thread/read","turn/start"]);
  expect(h.observe).toHaveBeenCalledTimes(2);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.issue).not.toHaveBeenCalled();
});

it("drains an old quiet result without accepting new work or starting a queued job",async()=>{
  const h=harness();
  h.start();
  await h.submit("first","record-only");
  await h.submit("queued");
  const id=h.finish();
  await h.restart("draining");
  expect(await h.submit("late")).toBe(403);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.state(id)).toBe("succeeded"));
  await h.pump();
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.rpc).not.toHaveBeenCalled();
  expect(h.alert).not.toHaveBeenCalled();
});

it("records an uncertain prompt for reconciliation without replay",async()=>{
  const h=harness();
  h.w.promptAgent.mockRejectedValueOnce(Error("lost acknowledgment"));
  h.start();
  await h.submit("first");
  expect(h.alert).toHaveBeenCalledWith({kind:"uncertain-execution",id:expect.stringMatching(/^att_/)});
  await h.restart("active");
  await h.pump();
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("keeps Codex out of automatic worker and review selection even with only Codex telemetry",async()=>{
  const h=harness();
  h.start();
  h.w.snapshot.usage=[{provider:"codex",plan:null,windows:[],updatedAt:Date.now(),stale:false,headroom:100,note:null}];
  expect((await h.pool()).usage.map(u=>u.provider)).toEqual(["claude","agy"]);
  expect(await h.review().dispatch(h.job,new AbortController().signal)).toEqual({status:"deferred"});
  expect(h.w.promptAgent).not.toHaveBeenCalled();
});

it("executes a fresh review without using a second start ledger or the legacy queue",async()=>{
  const h=harness();
  h.start();
  const host=h.review();
  const signal=new AbortController().signal;
  const result=await host.dispatch(h.job,signal);
  expect(result).toEqual({decision:"new-slot",agent:expect.any(String)});
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.promptAgent.mock.calls[0]?.[1]).toContain(h.job.brief);
  expect(h.w.promptAgent.mock.calls[0]?.[1]).not.toContain("AM-RESULT");
  expect(h.w.runtime.queue.size()).toBe(0);
});

it("defers a review at the shared cap while the Idea worker is in flight",async()=>{
  const h=harness();
  h.start();
  await h.submit("first");
  const host=h.review();
  expect(await host.dispatch(h.job,new AbortController().signal)).toEqual({status:"deferred"});
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.runtime.queue.size()).toBe(0);
});

it("retains uncertain review dispatch after loss of prompt acknowledgment",async()=>{
  const h=harness();
  h.start();
  h.w.promptAgent.mockRejectedValueOnce(new Error("ack lost"));
  await expect(h.review().dispatch(h.job,new AbortController().signal)).rejects.toThrow("ack lost");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.runtime.queue.size()).toBe(0);
});
