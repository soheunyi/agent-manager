import { trialOperator } from "../server/trialOperator.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { localTrial, trialStore, trialStoreIdentity } from "../server/localTrial.ts";
import { ExecutionStore } from "../server/executionStore.ts";
import { ideaAction, sendIdeaToCoordinator } from "./legacyActions.ts";
import { whoAmI } from "../server/actions.ts";
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, rmSync, copyFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { localIdeaProfile } from "../server/localIdeaProfile.ts";
import { ideaOwners } from "../server/ideaOwnership.ts";
import { herdrView, view } from "./helpers.ts";

let home: string, file: string;
let source: DatabaseSync;
let registry: Registry;
const close: DatabaseSync[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "local-"));
  vi.stubEnv("HOME", home);
  for (const name of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"]) vi.stubEnv(name, undefined);
  mkdirSync(join(home,".codex"));
  source = new DatabaseSync(join(home,".codex/state_5.sqlite"));
  source.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('one','Codex Desktop',0,'user');`);
  reserveServiceProfile().close();
  file = join(home, ".config/agent-manager/registry.db");
  registry = new Registry(file);
});
afterEach(() => {
  for (const db of close.splice(0)) if (db.isOpen) db.close();
  registry.close();
  source.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function active(name="Work", issue=vi.fn()) {
  const pane = herdrView("p","claude","original");
  const chat = (id: string) => view({ key: "codex-app:" + id, source: "codex-app", kind: "codex" });
  const ids = registry.reconcile([pane,chat("main"),chat("one")], 1, true);
  const main = ids.get("codex-app:main")!.id, agent = ids.get("codex-app:one")!.id;
  const workstream = registry.createWorkstream(name,main).id;
  const coordinator = ids.get(pane.key)!.id;
  registry.setCoordinator(workstream,coordinator);
  const idea = registry.addIdea(workstream,"Idea","","user",false).id;
  registry.setAgentIdea(agent,idea,"user");
  const target = { workstream, coordinator, session: "original", pane: "p" };
  const operator = trialOperator(()=>true);
  const owner = { workstream, agent, idea, threadId:"one" };
  const expected = operator.stage(target,0);
  operator.activate(expected,[owner]);
  const reservation = reserveModeAwareService();
  close.push(reservation.db);
  const db = registry.getDatabase();
  const path = trialStore(expected.instance);
  const profile = localIdeaProfile(reservation,registry);
  const f=fixture();
  const stream={id:workstream,name,coordinatorId:coordinator,mainId:main,threadIds:[agent,main]};
  const ctx={...f.actionCtx(),registry,prompt:vi.fn(async()=>{}),agents:[{...pane,id:coordinator}],workstreams:[stream],localTrial:expected};
  const start=()=>localTrial(reservation,registry,f.runtime,{
    context:()=>ctx,live:async()=>[],screen:async()=>"",account:()=>null,issue,
  })!;
  return {operator,target,owner,reservation,profile,owners:ideaOwners(db,profile),ctx,start,path,coordinator};
}

it.each(["reserved","posting"])("refuses drain for %s, then rolls back after a confirmed public receipt",state=>{
  const run=(script:string)=>execFileSync("python3",["-I","-B","-c",
    "import sys;sys.path.insert(0,'plugin/skills/agent-manager');import pr_review as r\nwith r.ledger() as db:\n "+script],
    {env:{HOME:home,PATH:process.env.PATH}});
  run("pass");
  const h=active("Agent Manager");
  const m=h.reservation.mode!;
  h.reservation.db.close();
  run(`db.execute("INSERT INTO heads(pr,sha,base,author,state) VALUES(3,?,?,'human','${state}')",('a'*40,'b'*40))`);
  expect(()=>h.operator.drain(m)).toThrow("Local review handover unconfirmed");
  const retry=reserveModeAwareService();
  try {
    expect(retry.mode).toEqual(m);
    run("r.remember(db,db.execute('select * from heads').fetchone(),dict(body='No findings',html_url='fixture'))");
  } finally { retry.db.close(); }
  expect(h.operator.rollback(h.operator.drain(m))).toBeNull();
});

it("contains a trial recovery failure and retries on a healthy refresh",async()=>{
  const issue=vi.fn();
  const h=active("Work",issue);
  const live=h.start();
  const recover=vi.spyOn(live.service,"recover").mockImplementationOnce(()=>{throw Error("fixture");}).mockImplementation(()=>{});
  vi.spyOn(live.service,"pump").mockImplementation(()=>{});
  const s={workstreams:h.ctx.workstreams,health:["herdr","registry"].map(source=>({source,ok:true}))} as Parameters<typeof live.poll>[0];
  const refresh=()=>live.poll(s,{} as Parameters<typeof live.poll>[1],100);
  expect(refresh).not.toThrow();
  expect(issue).toHaveBeenCalledWith("trial-poll");
  refresh();
  expect(recover).toHaveBeenCalledTimes(2);
  await live.service.close();
});

it("leaves a legacy startup disconnected",()=>{
  const f=fixture();
  const held=reserveModeAwareService();
  close.push(held.db);
  expect(localTrial(held,registry,f.runtime,{context:f.actionCtx,live:async()=>[],screen:async()=>"",
    account:()=>null,issue:vi.fn()})).toBeUndefined();
});
it("rejects a replaced execution database on startup and during service",async()=>{
  const h=active();
  const live=h.start();
  expect(live.service.owners.byThread("one")).toMatchObject(h.owner);
  renameSync(h.path,h.path+".prior");
  copyFileSync(h.path+".prior",h.path);
  expect(live.service.owners.byThread("one")).toBeNull();
  expect(()=>h.start()).toThrow("Invalid local trial receipt");
  await live.service.close();
});
it("keeps the rollback coordinator registered but fences old map and launch calls",async()=>{
  const h=active();
  expect(()=>ideaAction(h.ctx,{actor:h.coordinator,op:"list"})).toThrow("direct Idea");
  expect(whoAmI(h.ctx,h.coordinator)).not.toHaveProperty("coordinator");
  await expect(sendIdeaToCoordinator(h.ctx,h.owner.idea)).rejects.toThrow();
  expect(h.ctx.prompt).not.toHaveBeenCalled();
  expect(registry.getWorkstream(h.owner.workstream)?.coordinator_id).toBe(h.coordinator);
});

it("preserves trial evidence and fences stale operators across two independent rollbacks",async()=>{
  const h=active();
  const live=h.start();
  const first=live.service.owners.byThread("one")!;
  const m=h.reservation.mode!;
  await live.service.close();
  h.reservation.db.close();
  const drain=h.operator.drain(m);
  expect(h.operator.rollback(drain)).toBeNull();
  expect(()=>h.operator.rollback(drain)).toThrow();
  const again=h.operator.activate(h.operator.stage(h.target,2),[h.owner]);
  const next=reserveModeAwareService();
  try {
    const policy=localIdeaProfile(next,registry);
    expect(ideaOwners(registry.getDatabase(),policy).byThread("one")!.generation).toBeGreaterThan(first.generation);
  } finally {next.db.close();}
  h.operator.rollback(h.operator.drain(again));
  expect(registry.getDatabase().prepare("SELECT count(*) AS n FROM local_trial").get()?.n).toBe(2);
  expect(trialStoreIdentity(h.path)).toBeTruthy();
});

it("does not strand queued work during drain or roll back with uncertain outcomes",async()=>{
  const h=active();
  const m=h.reservation.mode!;
  const service=h.start().service;
  const owner=service.owners.target(m.workstream,"idea:"+h.owner.idea)!;
  const task=service.store.submitLocalTask(owner,"pending",{request:{idea:h.owner.idea},completion:"individual"}).task;
  const queued=service.store.queueAttempt({taskId:task.taskId,attemptKey:"initial"});
  if (queued.kind!=="queued") throw Error();
  const attemptId=queued.attempt.attemptId;
  await service.close();
  h.reservation.db.close();
  expect(()=>h.operator.drain(m)).toThrow();
  const running=reserveModeAwareService();
  try {
    expect(running.mode?.phase).toBe("active");
    const resumed=new ExecutionStore(trialStore(m.instance),{deliveryTarget:()=>owner});
    try {
      const start=resumed.beginStart({attemptId,worker:{worker:"worker",session:"s"},
        placement:{provider:"claude",machine:m.instance,pane:"other",accountKey:null}});
      expect(start.kind).toBe("started");
    } finally {resumed.close();}
  } finally {running.db.close();}
  const drain=h.operator.drain(m);
  expect(()=>h.operator.rollback(drain)).toThrow("Incomplete local trial reconciliation");
  const recovering=reserveModeAwareService();
  try {expect(recovering.mode?.phase).toBe("draining");}
  finally {recovering.db.close();}
});

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { WebSocketServer } from "ws";
import { emptyBox } from "./idleWorkerFixture.ts";

it("starts the actual trial server and sends one authenticated Idea job to an isolated worker",async()=>{
  const h=active();
  h.reservation.db.close();
  const socket=join(home,"test.sock");
  const raw=JSON.stringify({op:"dispatch",key:"one",brief:"Check fixture",label:"demo",kind:"claude",completion:"individual"});
  let marker="";
  const proxy=new WebSocketServer({host:"127.0.0.1",port:0});
  await once(proxy,"listening");
  const addr=proxy.address();
  if (typeof addr!=="object" || !addr) throw Error();
  const receipts:string[]=[];
  proxy.on("connection",ws=>ws.on("message",data=>{
    const {id,method,params}=JSON.parse(data.toString());
    if (!id) return;
    let result:unknown={};
    if (method==="thread/read") result={thread:{id:"one",status:{type:"active"}}};
    if (method==="thread/turns/list") result={data:[{id:"turn",status:"inProgress",items:marker?[{
      type:"commandExecution",id:"cmd",source:"unifiedExecStartup",status:"completed",exitCode:0,
      command:"/bin/zsh -lc "+JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '"+raw+"'"),
      aggregatedOutput:marker+"\n",startedAtMs:Date.now()-5000,completedAtMs:Date.now(),
    }]:[]}]};
    if (method==="thread/inject_items") receipts.push(JSON.stringify(params));
    ws.send(JSON.stringify({id,result}));
  }));
  writeFileSync(join(home,"codex"),"#!"+process.execPath+"\nconst net=require('node:net'); const s=net.connect("+addr.port+",'127.0.0.1');process.stdin.pipe(s).pipe(process.stdout);",{mode:0o700});
  writeFileSync(join(home,".config/agent-manager/token"),"fixture".repeat(6),{mode:0o600});
  const panes=[{pane_id:"p",workspace_id:"w",tab_id:"c",agent:"claude",name:"coord",focused:false,
    agent_session:{value:"original"},interactive_ready:true,agent_status:"idle"}];
  let tail=emptyBox;
  const prompts:string[]=[];
  const transport=createServer(conn=>{
    conn.on("error",()=>{});
    let partial="";
    conn.on("data",chunk=>{
      partial+=chunk;
      while (partial.includes("\n")) {
        const line=partial.slice(0,partial.indexOf("\n"));
        partial=partial.slice(line.length+1);
        const {id,method,params:p}=JSON.parse(line);
        let result:unknown={};
        if(method==="workspace.list")result={workspaces:[{workspace_id:"w",label:"Work"}]};
        if(method==="tab.list")result={tabs:[{tab_id:"workers",workspace_id:"w",label:"workers"}]};
        if(method==="pane.list")result={panes:[...panes,...(panes.length===1?[{pane_id:"worker",tab_id:"workers",agent:null}]:[])]};
        if(method==="agent.list")result={agents:panes};
        if(method==="agent.get")result={agent:panes.find(a=>a.pane_id===p.target)};
        if(method==="agent.read")result={text:tail};
        if(method==="agent.start")panes.push({...panes[0]!,pane_id:p.pane_id,tab_id:"workers",name:p.name,
          agent:p.kind,agent_session:{value:"worker-fixture"}});
        if(method==="agent.prompt")prompts.push(p.target+" "+p.text);
        conn.write(JSON.stringify({id,result})+"\n");
      }
    });
  });
  transport.listen(socket);
  await once(transport,"listening");
  let output="";
  function startServer(){
  const child=spawn(process.execPath,["server/main.ts"],{env:{HOME:home,PATH:home,AM_PORT:"0",AM_HERDR_SOCKET:socket},
    stdio:["ignore","pipe","pipe"]});
  const exit=once(child,"exit");
  child.stdout.on("data",data=>{output+=data;});
  child.stderr.on("data",data=>{output+=data;});
  return {child,exit};
  }
  let running=startServer();
  async function restart(stopped?:()=>void){
    running.child.kill("SIGKILL");
    await running.exit;
    stopped?.();
    output="";
    running=startServer();
    await vi.waitFor(()=>expect(output).toContain("agent-manager on "),{timeout:5000});
  }
  try {
    await vi.waitFor(()=>expect(output).toContain("agent-manager on "),{timeout:5000});
    const base=/agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)![1];
    const unavailable=await fetch(base+"/api/act/idea-worker",{method:"POST",
      headers:{Authorization:"Bearer "+"fixture".repeat(6),"content-type":"application/json"},
      body:JSON.stringify({thread:"one",raw:JSON.stringify({...JSON.parse(raw),kind:"codex"})})});
    expect(unavailable.status).toBe(409);
    expect(await unavailable.text()).toContain("verified account bindings");
    expect(prompts).toHaveLength(0);
    const response=await fetch(base+"/api/act/idea-worker",{method:"POST",
      headers:{Authorization:"Bearer "+"fixture".repeat(6),"content-type":"application/json"},body:JSON.stringify({thread:"one",raw})});
    expect(response.status).toBe(202);
    marker=(await response.json() as {marker:string}).marker;
    await vi.waitFor(()=>expect(prompts).toHaveLength(1),{timeout:5000});
    expect(prompts[0]).toMatch(/^worker .*Check fixture/s);
    expect(prompts[0]).toContain("AM-RESULT att_");
    await vi.waitFor(()=>expect(receipts).toHaveLength(1));
    const id=prompts[0]!.match(/att_[a-f0-9]{32}/)![0];
    await vi.waitFor(()=>{
      const store=new DatabaseSync(h.path,{readOnly:true});
      try {expect(store.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(id)?.state).toBe("running");}
      finally {store.close();}
    });
    panes[1]!.agent_status="done";
    tail="⏺ AM-RESULT "+id+" OK\n  fixture complete\n  AM-END\n❯";
    await restart();
    await vi.waitFor(()=>expect(receipts).toHaveLength(2),{timeout:12000});
    expect(receipts[1]).toContain("fixture complete");
    expect(receipts[1]).toContain(id);
    await vi.waitFor(()=>{
      const store=new DatabaseSync(h.path,{readOnly:true});
      try {expect(store.prepare("SELECT state FROM delivery_claims").get()?.state).toBe("delivered");}
      finally {store.close();}
    });
    await restart();
    expect(prompts).toHaveLength(1);
    expect(receipts).toHaveLength(2);
    tail="──────\n❯ unsent text\n──────";
    await restart(()=>{
      const draining=h.operator.drain(h.reservation.mode!);
      expect(h.operator.rollback(draining)).toBeNull();
    });
    const legacy=/agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)![1];
    const refused=await fetch(legacy+"/api/act/idea-worker",{method:"POST",
      headers:{Authorization:"Bearer "+"fixture".repeat(6),"content-type":"application/json"},body:JSON.stringify({thread:"one",raw})});
    expect(refused.status).toBe(409);
    expect(registry.getWorkstream(h.owner.workstream)?.coordinator_id).toBe(h.coordinator);
    expect(registry.agentIdeas().get(h.owner.agent)).toBe(h.owner.idea);
    const old=new DatabaseSync(h.path,{readOnly:true});
    try {
      expect(old.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(id)?.state).toBe("succeeded");
      expect(old.prepare("SELECT state FROM delivery_claims").all().map(r=>r.state)).toEqual(["delivered"]);
    } finally {old.close();}
    expect(prompts).toHaveLength(1);
    expect(receipts).toHaveLength(2);
  } catch(e){console.error(output.replace(/token=\w+/g,"redacted").slice(-500),receipts);throw e;}
  finally {
    running.child.kill();await running.exit;
    transport.close();
    for(const client of proxy.clients) client.terminate();
    proxy.close();
  }
},30000);
it("preserves both the pre-activation registry and the final execution database",()=>{
  const h=active();
  const m=h.reservation.mode!;
  h.reservation.db.close();
  h.operator.rollback(h.operator.drain(m));
  const parent=join(home,".config/agent-manager/writer/backups");
  const images=readdirSync(parent);
  expect(images).toHaveLength(2);
  for(const name of images){
    const root=join(parent,name);
    const {files,operation}=JSON.parse(readFileSync(join(root,"manifest.json"),"utf8"));
    expect(files.map((f:{name:string})=>f.name)).toEqual(["registry.db","authority.db",
      ...(operation==="rollback"?["local-"+m.instance+".db"]:[])]);
    const db=new DatabaseSync(join(root,"registry.db"),{readOnly:true});
    try {
      expect(db.prepare("SELECT coordinator_id FROM workstreams WHERE id=?").get(h.owner.workstream)?.coordinator_id)
        .toBe(h.coordinator);
      expect(!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='local_trial'").get()).toBe(operation==="rollback");
    } finally {db.close();}
  }
});
