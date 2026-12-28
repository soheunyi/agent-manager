// A code stays valid in Main across a server restart, and only for the exact link to Main that it was issued for.
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import type {ActionContext} from "../server/actions.ts";
import {mainBinding} from "../server/mainBinding.ts";
import {initializeMainExceptions,mainException} from "../server/mainExceptions.ts";
import {watchMain} from "../server/mergeApproval.ts";
import {mergeFrame} from "../server/mergeQueue.ts";
import {Registry} from "../server/registry.ts";
import {view} from "./helpers.ts";

const NONCE="ab1234567890abcd",APPROVE="approve #17 "+NONCE,DECLINE="decline #17 "+NONCE,HEAD="a".repeat(40);
const CLI="11111111-2222-3333-4444-555555555555",HOST="local_66666666-7777-8888-9999-000000000000";
const AGY="99999999-8888-4777-8666-555555555555";
let home:string,registry:Registry,ws:string,other:string,agents:Record<string,string>,logs:Record<string,string>;

const codex=(text:string,at:number)=>({type:"response_item",timestamp:new Date(at).toISOString(),
  payload:{type:"message",role:"user",id:"m"+at,content:[{type:"input_text",text}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:["user.text"],content_item_metadata:[{provenance:{type:"user"}}]}}});
const claude=(text:string,at:number)=>({type:"user",message:{role:"user",content:text},sessionId:CLI,entrypoint:"claude-desktop",
  userType:"external",origin:{kind:"human"},isSidechain:false,timestamp:new Date(at).toISOString(),uuid:"c"+at});
const agy=(text:string,at:number)=>({type:"USER_INPUT",status:"DONE",source:"USER_EXPLICIT",created_at:new Date(at).toISOString(),
  step_index:3,content:"<USER_REQUEST>\n"+text+"\n</USER_REQUEST>\n"});
const line={main:codex,next:codex,idea:codex,foreign:codex,[HOST]:claude,[AGY]:agy} as Record<string,typeof codex|typeof claude|typeof agy>;
const type=(chat:string,text:string,at=Date.now())=>writeFileSync(logs[chat]!,JSON.stringify(line[chat]!(text,at))+"\n");
const lead=(chat:string)=>registry.updateWorkstream(ws,{mainAgentId:agents[chat]!});

beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"am-main-restart-")));
  vi.stubEnv("HOME",home);
  for(const name of ["CODEX_HOME","CLAUDE_CONFIG_DIR"])vi.stubEnv(name,undefined);
  const sessions=join(home,".codex/sessions"),desktop=join(home,"Library/Application Support/Claude/claude-code-sessions/a/b");
  const antigravity=join(home,".gemini/antigravity"),steps=join(antigravity,"brain",AGY,".system_generated/logs");
  for(const dir of [sessions,desktop,join(home,".claude/projects/p"),steps])mkdirSync(dir,{recursive:true});
  const threads=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  threads.exec("create table threads(id,originator,archived,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id)");
  const chats=["idea","main","next","foreign"];
  logs={[HOST]:join(home,".claude/projects/p",CLI+".jsonl"),[AGY]:join(steps,"transcript_full.jsonl")};
  for(const id of chats){
    logs[id]=join(sessions,"rollout-"+id+".jsonl");
    threads.prepare("insert into threads values(?,'Codex Desktop',0,'user',?)").run(id,logs[id]!);
  }
  threads.close();
  writeFileSync(join(desktop,HOST+".json"),JSON.stringify({sessionId:HOST,cliSessionId:CLI,cwd:"/p"}));
  const summaries=new DatabaseSync(join(antigravity,"conversation_summaries.db"));
  summaries.exec("create table conversation_summaries(conversation_id,source,killed,nesting_depth,parent_conversation_id)");
  summaries.prepare("insert into conversation_summaries values(?,'',0,0,'')").run(AGY);
  summaries.close();
  for(const file of Object.values(logs))writeFileSync(file,"\n");
  registry=new Registry(join(home,"registry.db"));
  const rows=registry.reconcile([...chats.map(id=>view({key:"codex-app:"+id,source:"codex-app",kind:"codex"})),
    view({key:"claude-app:"+HOST,source:"claude-app",kind:"claude"}),view({key:"agy-app:"+AGY,source:"agy-app",kind:"agy"})],1,true);
  agents=Object.fromEntries([...rows].map(([key,row])=>[key.slice(key.indexOf(":")+1),row.id]));
  ws=registry.createWorkstream("Agent Manager",agents.main!).id;
  other=registry.createWorkstream("Other",agents.foreign!).id;
  for(const id of ["idea","next",HOST,AGY])registry.addThread(ws,agents[id]!);
  initializeMainExceptions(registry.getDatabase());
});
afterEach(()=>{registry.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});

/** Starts the approval side of one server on the current registry. Only the Idea lookup is a stand-in. */
function serve(verify=()=>true){
  const db=registry.getDatabase(),id=mainBinding(db,ws),chat=watchMain(db,ws,verify);
  const owner={agent:agents.idea!,idea:"idea-1",workstream:ws,generation:2,threadId:"idea"};
  const main=()=>{const m=chat();return m && {...m,binding:id()};};
  const ask=vi.fn(async()=>true);
  const host={current:()=>true,lookup:()=>owner,main,inbox:vi.fn(async()=>true),issue:vi.fn(),ask};
  const frame=(op:string,fields:object)=>mergeFrame({instance:"test",workstream:ws,generation:1},host,op,{owner,...fields});
  return {id,ask,host,frame,
    link:async()=>(await frame("owner",{idea:"idea-1",main:true}) as {main:string}).main,
    read:(issued:number,binding:string)=>frame("approval",{pr:17,nonce:NONCE,issued,main:binding})};
}
function restart(verify?:Parameters<typeof serve>[0]){
  registry.close();
  registry=new Registry(join(home,"registry.db"));
  return serve(verify);
}

describe.each([["Codex","main"],["Claude",HOST],["Antigravity",AGY]])("a %s Main",(_name,chat)=>{
  it("answers after a restart with the code it got before, and a decline wins",async()=>{
    lead(chat);
    const link=await serve().link(),issued=Date.now();
    expect(link).toMatch(/^[a-f0-9]{32}$/);
    const next=restart();
    expect(await next.read(issued,link)).toEqual({});
    type(chat,APPROVE);
    expect(await next.read(issued,link)).toMatchObject({decision:"approved"});
    type("idea",DECLINE);
    expect(await restart().read(issued,link)).toMatchObject({decision:"denied"});
  });

  it("needs a new code after another chat led in between, also while no server ran",async()=>{
    lead(chat);
    const link=await serve().link(),issued=Date.now();
    type(chat,APPROVE);
    registry.close();
    registry=new Registry(join(home,"registry.db"));
    lead("next");
    lead(chat);
    const next=serve();
    expect(await next.read(issued,link)).toEqual({renew:true});
    const renewed=await next.link();
    expect(renewed).not.toBe(link);
    expect(await next.read(Date.now()+1,renewed)).toEqual({}); // The line from before the change is too old.
  });
});

it("reads only the current Main: not the previous one, a member or another workstream",async()=>{
  const h=serve(),link=await h.link(),issued=Date.now();
  type("next",APPROVE);type("foreign",APPROVE);
  expect(await h.read(issued,link)).toEqual({});
  type("main",APPROVE);
  lead("next");
  expect(await h.read(issued,link)).toEqual({renew:true});
  expect(await h.read(issued,mainBinding(registry.getDatabase(),other)()!)).toEqual({renew:true});
});

it("keeps the Idea answer and asks for no new code while no Main is verified",async()=>{
  const link=await serve().link(),issued=Date.now();
  type("main",APPROVE);
  const h=restart(()=>false);
  expect(await h.link()).toBe("");
  expect(await h.read(issued,link)).toEqual({});
  type("idea",APPROVE);
  expect(await h.read(issued,link)).toMatchObject({decision:"approved"});
});

it("treats a code without a known link as unproven, and asks the verified Main again",async()=>{
  const h=serve(),issued=Date.now();
  type("main",APPROVE);
  expect(await h.read(issued,"")).toEqual({renew:true});
  type("idea",DECLINE);
  expect(await h.read(issued,"")).toMatchObject({decision:"denied"});
});

it("keeps one ID through ordinary writes and changes it for every change of the link",()=>{
  const db=registry.getDatabase(),id=mainBinding(db,ws),row="where id='"+agents.main+"'";
  const first=id();
  registry.updateWorkstream(ws,{name:"Renamed",mainAgentId:agents.main!});
  registry.addThread(ws,agents.main!);
  db.exec("update agents set last_seen_at=99 "+row);
  lead("main");
  expect(id()).toBe(first);
  const outside=(sql:string)=>{const out=new DatabaseSync(join(home,"registry.db"));out.exec(sql);out.close();};
  const seen=new Set([first]);
  for(const [name,change] of [
    ["replaced",()=>{lead("next");lead("main");}],
    ["none",()=>{registry.updateWorkstream(ws,{mainAgentId:null});lead("main");}],
    ["rebound",()=>{db.exec("update agents set external_id='x' "+row);db.exec("update agents set external_id='main' "+row);}],
    ["ended",()=>{db.exec("update agents set ended_at=5 "+row);db.exec("update agents set ended_at=null "+row);}],
    ["removed",()=>{registry.removeThread(ws,agents.main!);registry.addThread(ws,agents.main!);lead("main");}],
    ["other connection",()=>outside(`update workstreams set main_agent_id=null where id='${ws}';update workstreams set main_agent_id='${agents.main}' where id='${ws}'`)],
  ] as const){
    change();
    expect(seen.has(id()),name).toBe(false);
    seen.add(id());
  }
  const last=id();
  outside("update workstreams set created_at=created_at+1");
  expect(id()).toBe(last);
});

it("proves nothing while a trigger is missing, and starts a new ID once it is back",()=>{
  const db=registry.getDatabase(),id=mainBinding(db,ws),first=id();
  db.exec("drop trigger main_binding_2");
  expect(id()).toBeNull();
  const again=mainBinding(db,ws)();
  expect(again).toMatch(/^[a-f0-9]{32}$/);
  expect(again).not.toBe(first);
  db.exec("drop trigger main_binding_2;create trigger main_binding_2 after update on workstreams begin select 1;end");
  expect(id()).toBeNull();
});

it("gives a question for Main only to the link it names",async()=>{
  const h=serve(),link=await h.link(),question={pr:17,head:HEAD,nonce:NONCE,text:"question"};
  expect(await h.frame("notice",{...question,main:link})).toEqual({ok:true});
  expect(h.ask).toHaveBeenCalledExactlyOnceWith(link,17,NONCE,"question");
  for(const patch of [{main:""},{main:"0".repeat(32)},{main:null},{main:link,nonce:"short"}])
    expect(await h.frame("notice",{...question,...patch})).toEqual({});
  lead("next");
  expect(await h.frame("notice",{...question,main:link})).toEqual({});
  expect(h.ask).toHaveBeenCalledOnce();
  expect(h.host.inbox).not.toHaveBeenCalled();
});

it("stores a question once for each code, also after a restart",async()=>{
  const send=(nonce=NONCE)=>{
    const main=view({key:"codex-app:main",source:"codex-app",kind:"codex",app:{id:"main",model:null}});
    const ctx={registry,agents:[{...main,id:agents.main}],parentOf:new Map(),now:()=>100,prompt:vi.fn(),queueCodexNotice:vi.fn(async()=>{}),
      isCodexTurnInProgress:()=>false} as unknown as ActionContext;
    return mainException(ctx,{workstream:ws,permits:()=>true},{kind:"merge-approval",pr:17,nonce,text:"Reason. ‘"+APPROVE+"’"});
  };
  expect(await send()).toMatchObject({status:"recorded"});
  registry.close();
  registry=new Registry(join(home,"registry.db"));
  expect(await send()).toMatchObject({status:"recorded"});
  expect(registry.inbox(agents.main!).map(m=>m.text)).toEqual(["[Agent Manager] Reason. ‘"+APPROVE+"’"]);
  await send("c".repeat(16));
  expect(registry.inbox(agents.main!)).toHaveLength(2);
  await expect(send("short")).rejects.toThrow("Invalid exception reference");
});
