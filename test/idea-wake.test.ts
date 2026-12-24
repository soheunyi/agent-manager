import {afterEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {zstdCompressSync} from "node:zlib";
import {Registry} from "../server/registry.ts";
import {completedTurn,ideaWake,onlyNotice} from "../server/ideaWake.ts";
import {view} from "./helpers.ts";
import {codexWakes,queueCodexNotice} from "../server/desktopNotice.ts";
import {sendMessage} from "../server/actions.ts";
const cli=vi.hoisted(()=>vi.fn());
vi.mock("node:child_process",async importOriginal=>{
  const original=await importOriginal<typeof import("node:child_process")>();
  return {...original,execFile:cli};
});
import type {ActionContext} from "../server/actions.ts";

const thread="11111111-1111-4111-8111-111111111111";
let registry:Registry|undefined;
afterEach(()=>{registry?.close();registry=undefined;vi.unstubAllEnvs();});

function setup(){
  const r=registry=new Registry(":memory:");
  const chats=["main",thread].map(id=>view({key:"codex-app:"+id,source:"codex-app",kind:"codex",app:{id,model:null}}));
  const ids=r.reconcile(chats,1,true);
  const from=ids.get(chats[0]!.key)!.id,to=ids.get(chats[1]!.key)!.id;
  const ws=r.createWorkstream("Test",from);
  r.addThread(ws.id,to);
  const pin={idea:"a",agent:to,thread,generation:1};
  const ctx:ActionContext={registry:r,agents:chats.map(c=>({...c,id:ids.get(c.key)!.id})),parentOf:new Map(),prompt:async()=>{},now:Date.now,
    queueCodexNotice:vi.fn(),workstreams:[{...ws,mainId:from,threadIds:[from,to]}],
    workerRouting:()=>({mode:"server",state:"active",eligibleIdeas:[pin]})};
  const log=()=>r.logMessage({from_agent_id:from,to_agent_id:to,text:"brief",via:"am",outcome:"queued",sent_at:1,error:null}).id;
  const io={queue:vi.fn(async()=>({threadId:thread,queuedSubmissionId:"notice"})),idle:vi.fn(async()=>true),
    sole:vi.fn(()=>true),open:vi.fn(async(_thread:string)=>{})};
  const wake=()=>ideaWake(ctx,from,to,thread,io);
  return {ctx,io,pin,from,to,log,wake};
}

it("opens only the current enrolled recipient once, without sending another prompt",async()=>{
  const {ctx,io,to,log,wake}=setup();
  await wake()!(thread,log());
  expect(io.queue).toHaveBeenCalledTimes(1);
  expect(io.open).toHaveBeenCalledExactlyOnceWith(thread);
  expect(ctx.registry.inbox(to)).toHaveLength(1);
  ctx.workerRouting=()=>({mode:"server",state:"draining",eligibleIdeas:[]});
  expect(wake()).toBeUndefined();
});

it("opens Main for an enrolled Idea, and for nobody else",async()=>{
  const {ctx,io,pin,from:main,to:idea}=setup();
  const wake=()=>ideaWake(ctx,idea,main,thread,io);
  const log=()=>ctx.registry.logMessage({from_agent_id:idea,to_agent_id:main,text:"report",via:"am",outcome:"queued",sent_at:1,error:null}).id;
  // The binding holds the Idea's own thread, which never matches Main's.
  pin.thread="22222222-2222-4222-8222-222222222222";
  await wake()!(thread,log());
  expect(io.queue).toHaveBeenCalledTimes(1);
  expect(io.open).toHaveBeenCalledExactlyOnceWith(thread);
  // A second unread message leaves the chat alone.
  await wake()!(thread,log());
  expect(io.open).toHaveBeenCalledTimes(1);
  pin.agent="another-agent";
  expect(wake()).toBeUndefined();
});

it("does not open a former Main",async()=>{
  const {ctx,io,from:main,to:idea}=setup();
  const queue=ideaWake(ctx,idea,main,thread,io)!;
  const id=ctx.registry.logMessage({from_agent_id:idea,to_agent_id:main,text:"report",via:"am",outcome:"queued",sent_at:1,error:null}).id;
  vi.spyOn(ctx.registry,"getWorkstream").mockReturnValue({...ctx.registry.getWorkstream(ctx.workstreams![0]!.id)!,main_agent_id:idea});
  await queue(thread,id);
  expect(io.queue).toHaveBeenCalledTimes(1);
  expect(io.open).not.toHaveBeenCalled();
});

it.each(["prior mail","withdrawal","changed owner","pending input","active","unverified","open failed"])("does not replay on %s",async reason=>{
  const {ctx,io,pin,log,wake}=setup();
  if(reason==="prior mail")log();
  const queue=wake()!;
  const msg=log();
  if(reason==="withdrawal")log();
  if(reason==="changed owner")pin.generation++;
  if(reason==="pending input")io.sole.mockReturnValue(false);
  if(reason==="active")ctx.isCodexTurnInProgress=()=>true;
  if(reason==="unverified")io.idle.mockResolvedValue(false);
  if(reason==="open failed")io.open.mockRejectedValue(new Error("offline"));
  await queue(thread,msg);
  expect(io.queue).toHaveBeenCalledTimes(1);
  expect(io.open).toHaveBeenCalledTimes(reason==="open failed"?1:0);
});

it("recognizes compressed completed turns, prefers live data and refuses other queued input",async()=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),"am-idea-")));
  vi.stubEnv("HOME",home);vi.stubEnv("CODEX_HOME",undefined);
  const dir=join(home,".codex");
  mkdirSync(join(dir,"sessions"),{recursive:true});
  const path=join(dir,"sessions","rollout-"+thread+".jsonl");
  const db=new DatabaseSync(join(dir,"state_5.sqlite"));
  const q=new DatabaseSync(join(dir,"queue_1.sqlite"));
  try{
    db.exec("create table threads(id,originator,archived,thread_source,rollout_path); create table thread_spawn_edges(child_thread_id)");
    db.prepare("insert into threads values(?,'Codex Desktop',0,'user',?)").run(thread,path);
    q.exec("create table queued_items(thread_id,id)");
    q.prepare("insert into queued_items values(?,'notice')").run(thread);
    expect(onlyNotice(thread,"notice")).toBe(true);
    q.prepare("insert into queued_items values(?,'draft')").run(thread);
    expect(onlyNotice(thread,"notice")).toBe(false);
    const event=(type:string)=>JSON.stringify({type:"event_msg",payload:{type,turn_id:"turn"}})+"\n";
    expect(await completedTurn(thread)).toBe(false);
    writeFileSync(path+".zst",zstdCompressSync(event("task_complete")+event("task_started")+event("token_count")));
    expect(await completedTurn(thread)).toBe(false);
    writeFileSync(path+".zst",zstdCompressSync(event("task_complete")+event("token_count")));
    expect(await completedTurn(thread)).toBe(true);
    const {ctx,from,to}=setup();
    ctx.queueCodexNotice=queueCodexNotice;
    q.exec("delete from queued_items where id='draft';update queued_items set id='abc-123'");
    let running='ASN:0x0-0x1-"ChatGPT":\n';
    cli.mockImplementation((bin,args,opts,callback)=>{
      callback(null,{stdout:bin==="codex" ? "Queued message abc-123 for thread "+thread+"." : bin.endsWith("lsappinfo") ? running : ""});
    });
    const sent=await sendMessage(ctx,{from,to,text:"fresh brief"});
    expect(sent.codexNotice).toBe("queued");
    expect(cli.mock.calls.map(c=>c.slice(0,2))).toEqual([
      ["codex",["queue","--thread",thread,"--message",expect.stringContaining("#"+sent.id)]],
      ["/usr/bin/lsappinfo",["find","bundleid=com.openai.codex"]],
      ["/usr/bin/open",["-g","codex://threads/wake/"+thread]],
    ]);
    // A closed app is never launched. The notice stays queued.
    running="";
    cli.mockClear();
    ctx.registry.markRead([sent.id]);
    expect((await sendMessage(ctx,{from,to,text:"while closed"})).codexNotice).toBe("queued");
    expect(cli.mock.calls.map(c=>c[0])).toEqual(["codex","/usr/bin/lsappinfo"]);
    const cancel=vi.fn(async()=>{});
    await codexWakes.pickedUp([sent.id],cancel);
    expect(cancel).toHaveBeenCalledWith([{threadId:thread,queuedSubmissionId:"abc-123"}]);
    writeFileSync(path,event("task_started"));
    expect(await completedTurn(thread)).toBe(false);
    writeFileSync(path,event("task_complete")+"{");
    expect(await completedTurn(thread)).toBe(false);
    writeFileSync(path,event("task_complete"));
    expect(await completedTurn(thread)).toBe(true);
  } finally {q.close();db.close();rmSync(home,{recursive:true,force:true});}
});
