import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { realpathSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { activeDesktopTurn, desktopInbox } from "../server/desktopTrial.ts";
import { readOwnerTurn, replyToIdeaCommand } from "../server/codexDirect.ts";
import { prepareIdeaProof } from "../server/ideaCaller.ts";
import { ideaDelivery } from "../server/ideaDelivery.ts";
import type { ActionContext } from "../server/actions.ts";
import type { Report } from "../server/resultRouting.ts";

const owner={threadId:"chat",agent:"a",generation:1,workstream:"w",idea:"x"};
let home:string, file:string;
const event=(type:string)=>JSON.stringify({type:"event_msg",payload:{type,turn_id:"t"}})+"\n";
beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"desktop-")));
  vi.stubEnv("HOME",home);
  vi.stubEnv("CODEX_HOME",undefined);
  const base=join(home,".codex");
  mkdirSync(join(base,"sessions"),{recursive:true});
  file=join(base,"sessions","rollout-2026-chat.jsonl");
  writeFileSync(file,event("task_started"));
  const db=new DatabaseSync(join(base,"state_5.sqlite"));
  db.exec("create table threads(id,archived,originator,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id)");
  db.prepare("insert into threads values('chat',0,'Codex Desktop','user',?)").run(file);
  db.close();
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});

function source(){
  const turn={id:"t",status:"interrupted",items:[] as object[]};
  const calls:string[]=[]; const rpc=async <T>(method:string):Promise<T>=>{ calls.push(method);
    if(method==="thread/read") return {thread:{id:"chat",status:{type:"notLoaded"}}} as T;
    if(method==="thread/turns/list") return {data:[turn]} as T;
    throw Error("unexpected write");
  };
  return {rpc,calls,turn,read:(id:string,full:boolean)=>readOwnerTurn(rpc,id,full,activeDesktopTurn)};
}
it("requires the exact live turn and a fresh, completed native command even with a separate Desktop writer",async()=>{
  const h=source();
  const raw='{"op":"status","key":"one"}';
  const proof=await prepareIdeaProof("chat",raw,()=>owner,h.read,()=>40000);
  const command="/bin/zsh -lc "+JSON.stringify("python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '"+raw+"'");
  const item={id:"c",type:"commandExecution",command,source:"unifiedExecStartup",exitCode:0,
    startedAtMs:39990,completedAtMs:40000,status:"completed",aggregatedOutput:proof.marker+"\n"};
  for(const bad of [{type:"userMessage"},{source:"userShell"},{command:"echo"},{exitCode:1},{startedAtMs:1}]){
    h.turn.items=[{...item,...bad}];
    expect(await proof.verify()).toBeNull();
  }
  h.turn.items=[item];
  expect(await proof.verify()).toMatchObject({turnId:"t",raw});
  expect(await proof.verify()).toBeNull();
});
it.each(["turn_aborted","task_complete"])("fails closed on %s and mismatched identities",async end=>{
  const h=source();
  expect(await h.read("other",true)).toBeNull();
  h.turn.id="other";
  expect(await h.read("chat",true)).toBeNull();
  h.turn.id="t";
  appendFileSync(file,event(end));
  expect(await h.read("chat",true)).toBeNull();
});
it("uses the pinned inbox before any native write and refuses stale owners",async()=>{
  const h=source();
  const logMessage=vi.fn(m=>({...m,id:5}));
  const inbox=desktopInbox(()=>({agents:[{id:"a",source:"codex-app",app:{id:"chat"}}],
    registry:{logMessage},now:()=>1} as unknown as ActionContext));
  const reply=()=>inbox(owner,{status:"ok"},()=>true,false);
  expect(await replyToIdeaCommand(h.rpc,"chat","t",{op:"status",key:"test"},{},()=>true,reply)).toBe(true);
  expect(await inbox(owner,{},()=>false,false)).toBe(false);
  expect(logMessage).toHaveBeenCalledOnce();
  const send=vi.fn(async()=>true);
  const host=ideaDelivery({current:()=>owner,inbox:send},run=>run(h.rpc));
  const scope="idea:x";
  const report={batch:null,cancelled:[],abandonedAfterStart:[],results:[{workstream:"w",scope,state:"claimed",
    receiptId:"r",attemptId:"att",payload:{status:"succeeded",result:"ok"}}]} as unknown as Report;
  expect(await host.send({...owner,scope},report)).toBe(true);
  expect(send).toHaveBeenCalledOnce();
  expect(h.calls.every((m)=>m==="thread/read")).toBe(true);
});

it("never acknowledges a silent reply after the calling turn ends or changes",async()=>{
  const h=source(), send=vi.fn(async()=>true);
  const reply=(turn:string)=>replyToIdeaCommand(h.rpc,"chat",turn,{op:"status",key:"check"},{},()=>true,send);
  expect(await reply("previous")).toBe(false);
  appendFileSync(file,event("task_complete"));
  expect(await reply("t")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});
it("checks wake capability before logging and rechecks the owner before a wake",async()=>{
  const logMessage=vi.fn(m=>({...m,id:6}));
  const ctx={agents:[{id:"a",source:"codex-app",app:{id:"chat"}}],
    registry:{logMessage,message:()=>null},now:()=>1} as unknown as ActionContext;
  const inbox=desktopInbox(()=>ctx);
  expect(await inbox(owner,{},()=>true,true)).toBe(false);
  expect(logMessage).not.toHaveBeenCalled();
  appendFileSync(file,event("task_complete"));
  const notice=vi.fn(async()=>{});
  ctx.queueCodexNotice=notice;
  let reads=0;
  expect(await inbox(owner,{},()=>++reads<=2,true)).toBe(false);
  expect(notice).not.toHaveBeenCalled();
  expect(await inbox(owner,{},()=>true,true)).toBe(true);
  expect(notice).toHaveBeenCalledWith("chat",6);
});

it.each(["symlink","hardlink","outside","nonprimary","partial","malformed","clipped"])("rejects unsafe rollout evidence (%s)",async kind=>{
  const {renameSync,symlinkSync,linkSync}=await import("node:fs");
  const other=join(home,"outside-chat.jsonl");
  if(kind==="hardlink") linkSync(file,other);
  if(kind==="symlink"){renameSync(file,other);symlinkSync(other,file);}
  if(kind==="outside" || kind==="nonprimary"){
    const db=new DatabaseSync(join(home,".codex","state_5.sqlite"));
    if(kind==="outside"){
      renameSync(file,other);
      db.prepare("update threads set rollout_path=?").run(other);
    }else db.exec("update threads set thread_source='worker'");
    db.close();
  }
  if(kind==="partial") appendFileSync(file,event("task_complete").trimEnd());
  if(kind==="malformed") appendFileSync(file,'{"task_started":\n');
  if(kind==="clipped") appendFileSync(file,"x".repeat(16*1024*1024)+"\n");
  expect(activeDesktopTurn("chat")).toBeNull();
});

it("widens for an older start but prefers a newer end",()=>{
  appendFileSync(file,"x".repeat(300*1024)+"\n");
  expect(activeDesktopTurn("chat")).toBe("t");
  appendFileSync(file,event("turn_aborted"));
  expect(activeDesktopTurn("chat")).toBeNull();
});

it("leaves uncertain inbox delivery and post-injection disconnects unconfirmed without replay",async()=>{
  const scope="idea:x", report={batch:null,cancelled:[],abandonedAfterStart:[],results:[{workstream:"w",scope,
    state:"claimed",receiptId:"r",attemptId:"a",payload:{status:"succeeded",result:"ok"}}]} as unknown as Report;
  for(const initial of ["notLoaded","active"]){
    const calls:string[]=[];
    const inbox=vi.fn(async()=>false);
    const host=ideaDelivery({current:()=>owner,inbox},run=>run(async<T>(method:string):Promise<T>=>{
      calls.push(method);
      if(method==="thread/inject_items")return {} as T;
      if(method!=="thread/read")throw Error("unexpected wake");
      return {thread:{id:"chat",status:{type:calls.length===1?initial:"notLoaded"}}} as T;
    }));
    expect(await host.send({...owner,scope},report)).toBe(false);
    expect(inbox).toHaveBeenCalledTimes(initial==="active"?0:1);
    expect(calls.filter(m=>m==="thread/inject_items")).toHaveLength(initial==="active"?1:0);
  }
});

it("rejects a rollout owned by a different uid",()=>{
  const uid=process.getuid!();
  const spy=vi.spyOn(process,"getuid").mockReturnValueOnce(uid).mockReturnValue(uid+1);
  try { expect(activeDesktopTurn("chat")).toBeNull(); }
  finally { spy.mockRestore(); }
});

it("uses localTrial Desktop wiring to reread a partial append once and notify on an unread reply", async()=>{
  const {desktopCommands}=await import("../server/localTrial.ts");
  const h=source();
  const queueCodexNotice=vi.fn(async()=>{});
  const logMessage=vi.fn(m=>{appendFileSync(file,event("task_complete"));return {...m,id:17};});
  const commands=desktopCommands(()=>({agents:[{id:"a",source:"codex-app",app:{id:"chat"}}],
    registry:{logMessage,message:()=>null},now:()=>1,queueCodexNotice} as unknown as ActionContext),run=>run(h.rpc));
  appendFileSync(file,'{"type":"event_msg","payload":{"type":"progress"}}');
  const reading=commands.read("chat",true);
  setTimeout(()=>appendFileSync(file,"\n"),5);
  expect(await reading).toMatchObject({id:"t",status:"inProgress"});
  expect(h.calls.filter(m=>m==="thread/read")).toHaveLength(2);
  const intent={binding:owner,turnId:"t",itemId:"cmd",raw:JSON.stringify({op:"status",key:"one"})};
  expect(await commands.reply(intent,{state:"queued"},()=>true)).toBe(true);
  expect(queueCodexNotice).toHaveBeenCalledWith("chat",17);
  expect(logMessage.mock.calls[0]![0].text).toContain('"op":"status","key":"one","result":{"state":"queued"}');
  appendFileSync(file,'{"type":');
  expect(await commands.read("chat",true)).toBeNull();
  expect(h.calls.filter(m=>m==="thread/read")).toHaveLength(5);
});

it("waits for pickup on a partial append and keeps large worker batches within one inbox row",async()=>{
  const scope="idea:x";
  const report={batch:"checks",cancelled:[],abandonedAfterStart:[],results:Array.from({length:600},(_,i)=>({
    workstream:"w",scope,state:"claimed",receiptId:"r"+i,attemptId:"att_"+String(i).padStart(32,"0"),
    payload:{status:i===599?"failed":"succeeded",result:"x".repeat(100)}
  }))} as unknown as Report;
  const notice=vi.fn(async()=>{});
  const logMessage=vi.fn(m=>({...m,id:1}));
  const message=vi.fn().mockReturnValueOnce({read_at:null}).mockReturnValue({read_at:2});
  const inbox=desktopInbox(()=>({agents:[{id:"a",source:"codex-app",app:{id:"chat"}}],
    registry:{logMessage,message},now:()=>1,queueCodexNotice:notice} as unknown as ActionContext));
  appendFileSync(file,'{"type":');
  const host=ideaDelivery({current:()=>owner,inbox},run=>run(source().rpc));
  expect(await host.send({...owner,scope},report)).toBe(true);
  const text=logMessage.mock.calls[0]![0].text;
  expect(text.length).toBeLessThanOrEqual(20000);
  expect(JSON.parse(text.split("\n")[1]).untrusted).toMatchObject({truncated:true,totalResults:600,failed:1,omittedResults:472});
  expect(notice).not.toHaveBeenCalled();
});
