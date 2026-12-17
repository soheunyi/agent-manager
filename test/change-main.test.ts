import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { changeServerMain } from "../server/changeMain.ts";
import { mainException, initializeMainExceptions } from "../server/mainExceptions.ts";
import { Registry } from "../server/registry.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { eligibleThreadCandidates } from "../web/src/threadCandidates.ts";
import { herdrView, view } from "./helpers.ts";

it("offers only available Desktop chats and rolls back a failed join", () => {
  const registry = new Registry(":memory:");
  try {
    const chat = (id:string)=>view({key:"claude-app:"+id,app:{id,model:null}});
    const rows = registry.reconcile(["old","new","elsewhere","linked"].map(chat),1,true);
    const desktop = (id:string)=>({...chat(id),id:rows.get(chat(id).key)!.id});
    const old=desktop("old"), next=desktop("new"), other=desktop("elsewhere"), linked=desktop("linked");
    const ws = registry.createWorkstream("Local",old.id);
    const foreign = registry.createWorkstream("Elsewhere",other.id);
    registry.setAgentIdea(linked.id,registry.addIdea(ws.id,"Work","","user",false).id,"user");
    const stream={id:ws.id,name:ws.name,mainId:old.id,threadIds:[old.id,linked.id],
      workerRouting:{mode:"server" as const,state:"active" as const,eligibleIdeas:[]}};
    const agents=[old,next,other,{...linked,ideaId:"work"},{...herdrView("p","claude"),id:"pane"},
      {...next,id:"child",parentKey:old.key},{...next,id:"remote",key:"machine:other"}];
    expect(eligibleThreadCandidates(null,old.id,stream,agents,[stream,
      {id:foreign.id,name:foreign.name,mainId:other.id,threadIds:[other.id]}])).toEqual([next]);
    const change=(id:string,active=true)=>changeServerMain(registry,ws.id,{mainAgentId:id},[next,old,other,linked],active);
    expect(()=>change(other.id)).toThrow();
    expect(()=>change(linked.id)).toThrow();
    expect(()=>change(next.id,false)).toThrow();
    expect(registry.workstreamOf(other.id)).toBe(foreign.id);
    const db=registry.getDatabase();
    for(const field of ["ended_at=1","role='executor'","parent_id='"+old.id+"'"]){

      db.prepare("UPDATE agents SET "+field+" WHERE id=?").run(next.id);
      expect(()=>change(next.id)).toThrow();
      db.prepare("UPDATE agents SET ended_at=null,role='unassigned',parent_id=null WHERE id=?").run(next.id);
    }
    registry.markDispatched(next.id,ws.id,"worker","test");
    expect(()=>change(next.id)).toThrow();
    db.prepare("DELETE FROM dispatch_workers WHERE agent_id=?").run(next.id);
    db.exec("CREATE TRIGGER fail_main BEFORE UPDATE OF main_agent_id ON workstreams BEGIN SELECT RAISE(ABORT,'fail main'); END");
    expect(()=>change(next.id)).toThrow("fail main");
    expect(registry.workstreamOf(next.id)).toBeNull();
    db.exec("DROP TRIGGER fail_main");
    expect(change(next.id).main_agent_id).toBe(next.id);
    expect(change(old.id).main_agent_id).toBe(old.id);
    expect(registry.workstreamOf(next.id)).toBe(ws.id);
  } finally {registry.close();}
});

it("switches Main over HTTP with a stopped coordinator, preserving the Idea and other guards",async()=>{
  const home=mkdtempSync(join(tmpdir(),"change-main-"));
  vi.stubEnv("HOME",home);
  for(const key of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"])vi.stubEnv(key,undefined);
  const socket=join(home,"test.sock");
  const transport=createServer(conn=>{
    conn.on("error",()=>{});
    let buffer="";
    conn.on("data",data=>{
      buffer+=data;
      while(buffer.includes("\n")){
        const line=buffer.slice(0,buffer.indexOf("\n"));
        buffer=buffer.slice(line.length+1);
        const {id,method}=JSON.parse(line);
        conn.write(JSON.stringify({id,result:method==="agent.list"?{agents:[]}:{workspaces:[],tabs:[],panes:[]}})+"\n");
      }
    });
  });
  const config=join(home,".config/agent-manager");
  mkdirSync(join(home,".codex"));
  const db=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  db.exec(`CREATE TABLE threads(id,cwd,title,name,model,updated_at_ms,updated_at,agent_nickname,source,archived,thread_source,originator);
    CREATE TABLE thread_spawn_edges(parent_thread_id,child_thread_id,status);`);
  const chats=["old","owner","new"].map(id=>{
    db.prepare("INSERT INTO threads VALUES (?,?,?,NULL,NULL,?,NULL,NULL,NULL,0,'user','Codex Desktop')").run(id,home,id,Date.now());
    return view({key:"codex-app:"+id,source:"codex-app",kind:"codex"});
  });
  db.close();
  const claude=join(home,"Library/Application Support/Claude/claude-code-sessions");
  mkdirSync(claude,{recursive:true});
  writeFileSync(join(claude,"local_fixture.json"),JSON.stringify({sessionId:"local_fixture",lastActivityAt:Date.now()}));
  const agy=join(home,".gemini/antigravity");
  mkdirSync(agy,{recursive:true});
  const summaries=new DatabaseSync(join(agy,"conversation_summaries.db"));
  summaries.exec("CREATE TABLE conversation_summaries(conversation_id,title,status,source,workspace_uris,last_modified_time,killed,parent_conversation_id,agent_name)");
  summaries.prepare("INSERT INTO conversation_summaries VALUES('agy','fixture','IDLE','','[]',?,0,NULL,NULL)").run(new Date().toISOString());
  summaries.close();
  reserveServiceProfile().close();
  const registry=new Registry(join(config,"registry.db"));
  try {
    const pane=herdrView("p","claude","original");
    const rows=registry.reconcile([...chats,pane],1,true);
    const old=rows.get("codex-app:old")!.id, agent=rows.get("codex-app:owner")!.id, next=rows.get("codex-app:new")!.id;
    const coordinator=rows.get(pane.key)!.id;
    const workstream=registry.createWorkstream("Work",old).id;
    registry.setCoordinator(workstream,coordinator);
    const idea=registry.addIdea(workstream,"Task","","user",false).id;
    registry.setAgentIdea(agent,idea,"user");
    const sql=registry.getDatabase();
    sql.prepare("UPDATE agents SET ended_at=42 WHERE id=?").run(coordinator);
    const op=trialOperator(m=>m.coordinator===coordinator);
    const staged=op.stage({workstream,coordinator,session:"original",pane:"p"},0,42);
    op.activate(staged,[{workstream,agent,idea,threadId:"owner"}],42);
    const pins=()=>sql.prepare("SELECT * FROM idea_owner_pins").all();
    const before=pins();
    expect(before).toHaveLength(1);
    const token="fixture".repeat(6);
    writeFileSync(join(config,"token"),token,{mode:0o600});
    transport.listen(socket);
    await once(transport,"listening");
    const child=spawn(process.execPath,["server/main.ts"],{env:{HOME:home,PATH:home,AM_PORT:"0",AM_HERDR_SOCKET:socket},
      stdio:["ignore","pipe","pipe"]});
    const exit=once(child,"exit");
    let output="";
    child.stdout.on("data",d=>{output+=d;});
    try {
      await vi.waitFor(()=>expect(output).toContain("agent-manager on "),{timeout:5000});
      const base=/agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)![1];
      const headers={Authorization:"Bearer "+token,"content-type":"application/json"};
      const change=(body:object,method="PATCH")=>fetch(base+"/api/workstreams/"+workstream,
        {method,headers,body:method==="PATCH"?JSON.stringify(body):undefined});
      for (const body of [{mainAgentId:next,name:"bad"},{coordinatorId:null},{mainAgentId:null},{mainAgentId:agent}])
        expect((await change(body)).status).toBe(409);
      expect((await change({},"DELETE")).status).toBe(409);
      expect(registry.workstreamOf(next)).toBeNull();
      const result=await change({mainAgentId:next});
      expect(await result.json()).toMatchObject({id:workstream,mainId:next,name:"Work"});
      expect(registry.workstreamOf(old)).toBe(workstream);
      expect(registry.getWorkstream(workstream)?.coordinator_id).toBe(coordinator);
      expect(registry.get(coordinator)?.ended_at).toBe(42);
      expect(pins()).toEqual(before);
      const snapshot=await (await fetch(base+"/api/snapshot",{headers})).json();
      expect(snapshot.workstreams).toContainEqual(expect.objectContaining({id:workstream,mainId:next}));
      for(const source of ["claude-app","agy-app"]){
        const id=snapshot.agents.find((a:{source:string})=>a.source===source)?.id;
        expect(id).toBeTruthy();
        expect(await (await change({mainAgentId:id})).json()).toMatchObject({mainId:id});
        expect(pins()).toEqual(before);
      }
    } finally {child.kill();await exit;}
  } finally {transport.close();registry.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});}
},15000);

it("keeps old Main notices in place and delivers only new items to its successor",async()=>{
  const registry=new Registry(":memory:");
  try{
    initializeMainExceptions(registry.getDatabase());
    const agents=["one","two"].map(id=>view({key:"claude-app:"+id,app:{id,model:null}}));
    const rows=registry.reconcile(agents,1,true);
    for(const a of agents)a.id=rows.get(a.key)!.id;
    const first=agents[0]!.id, second=agents[1]!.id;
    const workstream=registry.createWorkstream("Work",first).id;
    const ctx={registry,agents,parentOf:new Map(),now:Date.now,prompt:vi.fn()};
    const permits=(ws:string,id:string)=>registry.getWorkstream(ws)?.main_agent_id===id;
    const alert=(id:string)=>mainException(ctx,{workstream,permits},{kind:"blocked",id});
    const initial=await alert("first");
    expect(initial.status).toBe("recorded");
    changeServerMain(registry,workstream,{mainAgentId:second},agents,true);
    expect(await alert("first")).toEqual({status:"recorded",id:initial.id});
    expect(registry.inbox(first)).toHaveLength(1);
    expect(registry.inbox(second)).toHaveLength(0);
    expect((await alert("second")).status).toBe("recorded");
    expect(registry.inbox(second)).toHaveLength(1);
  } finally {registry.close();}
});
