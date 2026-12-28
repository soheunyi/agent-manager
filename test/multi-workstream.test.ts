import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Registry } from "../server/registry.ts";
import { inspectStoppedMode, reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { localTrial } from "../server/localTrial.ts";
import { describeRouting } from "../server/workerRouting.ts";
import { HookContextTracker } from "../server/hookContext.ts";
import { sendIdeaToCoordinator } from "./legacyActions.ts";
import { sendMessage, whoAmI, type ActionContext } from "../server/actions.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import type { Snapshot } from "../shared/types.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { herdrView, view } from "./helpers.ts";

const dispose:Array<()=>void>=[];
afterEach(()=>{for(const close of dispose.splice(0).reverse()) close();vi.unstubAllEnvs();});

function setup() {
  const root=mkdtempSync(join(tmpdir(),"multi-local-"));
  dispose.push(()=>rmSync(root,{recursive:true,force:true}));
  vi.stubEnv("HOME",root);
  for(const key of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256","AM_CODEX_SECOND_WORKERS"])
    vi.stubEnv(key,undefined);
  mkdirSync(join(root,".codex"));
  const source=new DatabaseSync(join(root,".codex/state_5.sqlite"));
  source.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('one','Codex Desktop',0,'user'),('two','Codex Desktop',0,'user');`);
  dispose.push(()=>source.close());
  reserveServiceProfile().close();
  const registry=new Registry(join(root,".config/agent-manager/registry.db"));
  dispose.push(()=>registry.close());
  const app=(id:string)=>view({key:"codex-app:"+id,kind:"codex",source:"codex-app"});
  const agents=[app("one"),app("two"),app("main1"),app("main2"),herdrView("p1","claude","s1"),herdrView("p2","claude","s2")];
  const ids=registry.reconcile(agents,1,true);
  for(const a of agents) a.id=ids.get(a.key)!.id;
  const build=(index:number,name:string)=>{
    const agent=agents[index]!.id, mainId=agents[index+2]!.id, coordinator=agents[index+4]!.id;
    const id=registry.createWorkstream(name,mainId).id;
    registry.setCoordinator(id,coordinator);
    const idea=registry.addIdea(id,"Theory","","user",false).id;
    registry.setAgentIdea(agent,idea,"user");
    agents[index]!.ideaId=idea;
    return {stream:{id,name,mainId,threadIds:[mainId,agent],coordinatorId:coordinator},
      target:{workstream:id,coordinator,session:"s"+(index+1),pane:"p"+(index+1)},
      owner:{workstream:id,agent,idea,threadId:index?"two":"one"}};
  };
  const a=build(0,"Primary"), b=build(1,"Transport with Lineage Topics");
  const db=registry.getDatabase();
  const member={...b.target,project:b.stream.name,ended:123};
  db.prepare("UPDATE agents SET ended_at=123 WHERE id=?").run(member.coordinator);
  const op=trialOperator(()=>true);
  const mode=op.activate(op.stage(a.target,0),[a.owner]);
  const f=fixture();
  const snapshot={agents,workstreams:[a.stream,b.stream],generatedAt:100,
    health:["registry","herdr"].map(source=>({source,ok:true,count:1,error:null})),
    ideas:[a,b].map(w=>({id:w.owner.idea,workstreamId:w.stream.id,name:"Theory"}))} as Snapshot;
  function start(){
    const reservation=reserveModeAwareService();
    dispose.push(()=>{if(reservation.db.isOpen) reservation.db.close();});
    const ctx:ActionContext={...f.actionCtx(),agents,registry,workstreams:snapshot.workstreams,localTrial:reservation.mode!};
    const live=localTrial(reservation,registry,f.runtime,{
      context:()=>ctx,live:async()=>[],screen:async()=>"",account:()=>null,issue:vi.fn(),
    })!;
    const service=live.service;
    vi.spyOn(service.scheduler,"drain").mockResolvedValue(0);
    const poll=()=>live.poll(snapshot,{} as WorkerLifecycle,100);
    ctx.workerRouting=ws=>describeRouting(ws,snapshot,service);
    return {ctx,poll,service,async close(){await service.close();reservation.db.close();}};
  }
  return {mode,op,registry,member,a,b,agents,start,db,snapshot,source};
}

it("extends only an exact stopped workstream and rolls back both without changing user links",async()=>{
  const h=setup();
  const {op,mode,b,member}=h;
  expect(()=>op.extend(mode,{...member,project:"wrong project"},[b.owner])).toThrow();
  expect(()=>op.extend(mode,member,[b.owner,h.a.owner])).toThrow();
  expect(h.db.prepare("SELECT count(*) AS n FROM idea_owner_pins").get()?.n).toBe(1);
  const expanded=op.extend(mode,member,[b.owner]);
  expect(inspectStoppedMode().mode).toEqual(expanded);
  expect(()=>reserveServiceProfile()).toThrow();
  expect(()=>op.drain(mode)).toThrow();
  const run=h.start();
  expect(()=>op.extend(expanded,member,[b.owner])).toThrow();
  run.poll();
  expect(run.service.admit(h.a.stream.id)).toBe(true);
  expect(run.service.admit(b.stream.id)).toBe(true);
  expect(run.service.admit("other")).toBe(false);
  await run.close();
  op.rollback(op.drain(expanded));
  expect(inspectStoppedMode().mode).toBeNull();
  expect(h.registry.agentIdeas().get(b.owner.agent)).toBe(b.owner.idea);
  expect(h.db.prepare("SELECT count(*) AS n FROM idea_owner_pins").get()?.n).toBe(0);
});

it("keeps queued attempts separate across restart and refuses stale or cross-scope owners",async()=>{
  const h=setup();
  const {a,b}=h;
  const expanded=h.op.extend(h.mode,h.member,[b.owner]);
  const run=h.start();
  run.poll();
  const service=run.service;
  const first=service.owners.target(a.stream.id,"idea:"+a.owner.idea)!;
  const second=service.owners.target(b.stream.id,"idea:"+b.owner.idea)!;
  expect(service.owners.target(a.stream.id,second.scope)).toBeNull();
  const job={idea:b.owner.idea,label:"independent",brief:"Inspect the fixture"};
  expect(()=>service.scheduler.local.submit(first,"same",job)).toThrow();
  const one=service.scheduler.local.submit(first,"same",{...job,idea:a.owner.idea});
  const two=service.scheduler.local.submit(second,"same",job);
  expect(one.attemptId).not.toBe(two.attemptId);
  expect(()=>service.scheduler.local.cancel(first,two.attemptId)).toThrow();
  service.scheduler.local.cancel(first,one.attemptId);
  await run.close();
  expect(()=>h.op.drain(expanded)).toThrow();
  const resumed=h.start();
  resumed.poll();
  expect(resumed.service.store.openAttempts(b.stream.id).map(x=>x.attemptId)).toEqual([two.attemptId]);
  expect(resumed.service.store.openAttempts(a.stream.id)).toEqual([]);
  resumed.service.scheduler.local.cancel(second,two.attemptId);
  h.registry.setAgentIdea(b.owner.agent,null,"user");
  expect(resumed.service.owners.permits(second)).toBe(false);
  expect(resumed.service.owners.permits(first)).toBe(true);
  await resumed.close();
});

it("shows Main only its own eligible chats and never wakes a parked coordinator",async()=>{
  const h=setup();
  const {a,b,snapshot}=h;
  h.op.extend(h.mode,h.member,[b.owner]);
  const {ctx,poll,service,close}=h.start();
  type Info=import("../server/hookContext.ts").WhoAmISummary & {workerRouting:ReturnType<typeof describeRouting>};
  const main=()=>whoAmI(ctx,b.stream.mainId) as Info;
  expect(main().workerRouting.state).toBe("unavailable");
  poll();
  expect(main()).toMatchObject({workerRouting:{mode:"server",state:"active",
    eligibleIdeas:[{idea:b.owner.idea,agent:b.owner.agent,thread:"two"}]}});
  const tracker=new HookContextTracker();
  expect(tracker.nextHeader("m",main())).toContain("dispatch=server state=active eligibleIdeas=1");
  expect(tracker.nextHeader("m",main())).toBe("");
  expect(tracker.nextHeader("i",whoAmI(ctx,b.owner.agent) as Info)).toContain("enrolled=yes");
  expect(describeRouting(a.stream,snapshot,service,true).state).toBe("draining");
  await expect(sendIdeaToCoordinator(ctx,b.owner.idea)).rejects.toThrow("enrolled Idea chat");
  await expect(sendMessage(ctx,{from:b.stream.mainId,to:b.target.coordinator,text:"test"})).rejects.toThrow("parked");
  h.source.exec("UPDATE threads SET archived=1 WHERE id='two'");
  expect(tracker.nextHeader("m",main())).toContain("state=no-eligible-idea");
  expect(describeRouting(a.stream,snapshot,service).state).toBe("active");
  expect(describeRouting({...b.stream,coordinatorId:null},snapshot).state).toBe("unavailable");
  await close();
});


import { localIdeaService } from "../server/localIdeaService.ts";
import { initializeIdeaPins,pinIdeaOwner } from "../server/ideaOwnership.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";

it("executes one verified request in the added workstream and delivers only to its Idea",async()=>{
  const w=fixture(1);
  const dir=mkdtempSync(join(tmpdir(),"multi-job-"));
  dispose.push(()=>rmSync(dir,{recursive:true,force:true}));
  w.advance(Date.now());
  const registry=w.registry, db=registry.getDatabase();
  const primary=registry.createWorkstream("Original").id;
  const ws=w.ws.id;
  const thread="transport";
  const app=view({key:"codex-app:"+thread,kind:"codex",source:"codex-app"});
  const main=view({key:"codex-app:transport-main",kind:"codex",source:"codex-app"});
  registry.addThread(ws,registry.reconcile([main],8,true).get(main.key)!.id,8);
  const agent=registry.reconcile([app],9,true).get(app.key)!.id;
  registry.setAgentIdea(agent,w.idea.id,"user");
  initializeIdeaPins(db);
  initializeMapReceipts(db);
  const profile={instance:"fixture",enabledLocal:(id:string)=>id===ws || id===primary,
    primary:(id:string,a:string)=>id===thread && a===agent};
  pinIdeaOwner(db,profile,{workstream:ws,idea:w.idea.id,agent,threadId:thread});
  w.snapshot.health=(["herdr","registry"] as const).map(source=>({source,ok:true,count:1,error:null}));
  w.snapshot.workstreams![0]!.coordinatorId=null;
  w.snapshot.workstreams!.push({id:primary,name:"Original",mainId:null,threadIds:[]});
  w.snapshot.ideas=[{id:w.idea.id,workstreamId:ws,name:"Theory"} as NonNullable<Snapshot["ideas"]>[number]];
  const live=async()=>[...w.occupants.values()];
  const issue=vi.fn();
  const turn={id:"turn",status:"inProgress",items:[] as unknown[]};
  const rpc=vi.fn(async(method:string,params:Record<string,unknown>)=>{
    expect(params.threadId).toBe(thread);
    if(method==="thread/read") return {thread:{id:thread,status:{type:"idle"}}};
    if(method==="turn/start") return {turn:{id:"wake",status:"inProgress"}};
    if(method==="thread/inject_items") return {};
    throw Error("unexpected RPC");
  });
  const service=localIdeaService({registry,workstream:primary,members:[ws],runtime:w.runtime,profile,
    path:join(dir,"jobs.db"),machine:"local",phase:"active",live,account:()=>null,issue,
    alert:async()=>{throw Error("unexpected alert");},read:async()=>turn,
    reply:async(intent,output,guard)=>intent.binding.threadId===thread && guard(),
    connect:run=>run(rpc as Parameters<typeof run>[0])});
  const lifecycle=new WorkerLifecycle({current:()=>w.snapshot,list:live,read:async p=>w.history.get(p)??"",
    dispatch:async(s,id,events,now,tails)=>{
      await w.runtime.onWorkerTurnEvents(s,id,events,now,tails);
      service.pump(id);
    },terminal:(s,id,e)=>service.terminal(s,id,e),blocked:async()=>{},publish:async()=>{},error:issue});
  const poll=async()=>{
    w.advance(4100);
    await w.refresh();
    lifecycle.observe(w.snapshot,w.snapshot.generatedAt,await live());
    await service.settle();
  };
  try {
    service.recover(w.snapshot,lifecycle);
    const raw=JSON.stringify({op:"dispatch",key:"audit-1",label:"fixture",brief:"Read a synthetic sample",kind:"claude"});
    const request=()=>service.requests.receive("token","Bearer token",{thread,raw});
    expect((await request()).status).toBe(403);
    service.recover(w.snapshot,lifecycle,ws);
    const answer=await request();
    if(answer.status!==202) throw Error("missing proof");
    const command="python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '"+raw+"'";
    turn.items=[{type:"commandExecution",id:"check",command:"/bin/zsh -lc "+JSON.stringify(command),
      source:"unifiedExecStartup",aggregatedOutput:answer.marker+"\n",status:"completed",exitCode:0,
      startedAtMs:Date.now()-5000,completedAtMs:Date.now()}];
    await answer.settled;
    await service.settle();
    expect(w.promptAgent).toHaveBeenCalledOnce();
    expect(service.store.openAttempts(primary)).toEqual([]);
    const id=service.store.openAttempts(ws)[0]!.attemptId;
    await poll();
    w.occupants.get("p1")!.agent_status="done";
    w.history.set("p1","⏺ AM-RESULT "+id+" OK\n  private report\n  AM-END\n❯");
    await poll();
    await poll();
    await vi.waitFor(()=>expect(service.store.getAttempt(id)?.state).toBe("succeeded"));
    await service.settle();
    expect(rpc.mock.calls.map(([method])=>method)).toEqual(["thread/read","thread/inject_items","thread/read","turn/start"]);
    expect(issue).not.toHaveBeenCalled();
  } finally { await service.close(); }
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IdeaMap } from "../web/src/IdeaMap.tsx";
import { PR_REVIEW_WORKSTREAM } from "../server/health.ts";

it("admits an unregistered coordinator only when actually absent and excludes the review workstream",async()=>{
  const {db,op,mode,b,member}=setup();
  const empty={...member,coordinator:null,session:null,pane:null,ended:null};
  expect(()=>op.extend(mode,{...empty,project:"mismatch"},[b.owner])).toThrow();
  db.prepare("UPDATE workstreams SET coordinator_id=NULL,name=? WHERE id=?").run(PR_REVIEW_WORKSTREAM,b.stream.id);
  expect(()=>op.extend(mode,{...empty,project:PR_REVIEW_WORKSTREAM},[b.owner])).toThrow();
  db.prepare("UPDATE workstreams SET name=? WHERE id=?").run(member.project,b.stream.id);
  expect(op.extend(mode,empty,[b.owner]).members).toEqual([{workstream:member.workstream,project:member.project}]);
});

it("renders the server header and per-Idea controls even with a parked coordinator",async()=>{
  const h=setup();
  const {b,snapshot,agents}=h;
  h.op.extend(h.mode,h.member,[b.owner]);
  const run=h.start();
  run.poll();
  const route=describeRouting(b.stream,snapshot,run.service);
  const ws={...b.stream,workerRouting:route};
  const card=(selectedNodeId:string)=>renderToStaticMarkup(createElement(IdeaMap,{
    ws,members:agents,allAgents:agents,workstreams:[ws],ideas:snapshot.ideas!.filter(i=>i.workstreamId===ws.id),
    selectedNodeId,onSelectNode:()=>{},rootFinding:null,now:100,flash:()=>{},renderOpen:()=>null,
  }));
  try {
    const root=card(ws.id);
    expect(root).toContain("Server dispatch · 1 eligible agent");
    expect(root).not.toMatch(/Start coordinator|Rotate coordinator|ask the coordinator/);
    expect(card(b.owner.idea)).toContain("Request workers from the connected chat.");
    route.eligibleIdeas=[];
    route.state="no-eligible-idea";
    expect(card(b.owner.idea)).toContain("Direct worker requests are unavailable for this agent.");
  }finally{await run.close();}
});

it("alerts only the member Main when a queued attempt loses its owner",async()=>{
  const h=setup();
  const {a,b}=h;
  h.op.extend(h.mode,h.member,[b.owner]);
  h.source.exec("INSERT INTO threads VALUES('main2','Codex Desktop',0,'user')");
  h.agents[3]!.app={id:"main2",model:null};
  const run=h.start();
  run.ctx.queueCodexNotice=undefined;
  run.poll();
  const {service}=run;
  const target=service.owners.target(b.stream.id,"idea:"+b.owner.idea)!;
  const job=service.scheduler.local.submit(target,"member",{idea:b.owner.idea,label:"member",brief:"Inspect fixture"});
  h.registry.setAgentIdea(b.owner.agent,null,"user");
  service.pump(b.stream.id);
  await service.settle();
  const notices=h.registry.inbox(b.stream.mainId);
  expect(notices).toHaveLength(1);
  expect(notices[0]!.text).toContain(job.attemptId);
  expect(h.registry.inbox(a.stream.mainId)).toEqual([]);
  await run.close();
});

import {retireLocalSeats} from "../server/registryWriter.ts";
it("pre-upgrade two enrolled workstreams recover twice without either seat",async()=>{
  const {op,mode,member,a,b,db,start}=setup();
  const expanded=op.extend(mode,member,[b.owner]);
  db.prepare("UPDATE agents SET ended_at=124 WHERE id=?").run(a.target.coordinator);
  const pins=()=>db.prepare("SELECT * FROM idea_owner_pins ORDER BY generation").all();
  const prior=pins();
  const auth=new DatabaseSync(join(process.env.HOME!,".config/agent-manager/writer/authority.db"));
  auth.exec(`DROP TABLE local_dispatch_members; DROP TABLE local_dispatch_mode;CREATE TABLE local_dispatch_mode(
  id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL, workstream TEXT NOT NULL,
  generation INTEGER NOT NULL, coordinator TEXT NOT NULL, session TEXT NOT NULL, pane TEXT NOT NULL,
  registry TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('staged','active','draining'))
) STRICT;CREATE TABLE local_dispatch_members(
  workstream TEXT NOT NULL, project TEXT NOT NULL, coordinator TEXT,
  session TEXT, pane TEXT, ended INTEGER
) STRICT`);
  auth.prepare("INSERT INTO local_dispatch_mode VALUES(1,?,?,?,?,?,?,?,?)").run(mode.instance,a.target.workstream,mode.generation,a.target.coordinator,a.target.session,a.target.pane,mode.registry,"active");
  auth.prepare("INSERT INTO local_dispatch_members VALUES(?,?,?,?,?,?)").run(member.workstream,member.project,member.coordinator,member.session,member.pane,member.ended);
  auth.close();
  expect(await retireLocalSeats()).toContain("-retire-");
  expect(pins()).toEqual(prior);
  expect(inspectStoppedMode().mode).toEqual(expanded);
  expect(db.prepare("select count(*) n from workstreams where coordinator_id is not null").get()?.n).toBe(0);
  for(let i=0;i<2;i++){
    const run=start();
    try {
      run.poll();
      for(const w of [a,b]) {
        expect(run.service.admit(w.stream.id)).toBe(true);
        expect(run.service.owners.byThread(w.owner.threadId)).toMatchObject(w.owner);
      }
    } finally {await run.close();}
  }
});
