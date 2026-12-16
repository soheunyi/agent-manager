import { afterEach, expect, it, vi } from "vitest";
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadClaudeReport } from "../server/dispatch/claudeReport.ts";
import { formatInboxPickup } from "../server/peerMailbox.ts";
import { Registry, type MessageRow } from "../server/registry.ts";

let cwd="/fixture/project";
const session="12345678-1234-1234-1234-123456789abc", id="att_"+"c".repeat(32);
const folders:string[]=[];
afterEach(()=>{vi.unstubAllEnvs(); for(const dir of folders.splice(0)) rmSync(dir,{recursive:true,force:true});});
it("recovers only the final completed text of this Claude CLI session and attempt",async()=>{
  const home=mkdtempSync(join(realpathSync(tmpdir()),"claude-report-"));
  folders.push(home);
  vi.stubEnv("HOME",home);
  vi.stubEnv("CLAUDE_CONFIG_DIR",undefined);
  cwd=join(home,"project");
  mkdirSync(join(cwd,"sub"),{recursive:true});
  symlinkSync(home,join(cwd,"escape"));
  const dir=join(home,".claude","projects",cwd.replace(/[^a-zA-Z0-9]/g,"-"));
  mkdirSync(dir,{recursive:true});
  const path=join(dir,session+".jsonl");
  const event=(role:string,content:unknown,stop_reason?:string)=>({type:role,sessionId:session,cwd,entrypoint:"cli",
    isSidechain:false,userType:"external",message:{role,content,stop_reason}});
  const ask={...event("user","First line AM-RESULT "+id+" followed by a space"),origin:{kind:"human"}};
  const answer=event("assistant",[{type:"text",text:"AM-RESULT "+id+" OK\ncomplete response\nAM-END"}],"end_turn");
  const check=(...rows:unknown[])=>{
    writeFileSync(path,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
    return loadClaudeReport(cwd,session,id);
  };
  expect(await check(ask,event("assistant",[],"tool_use"),event("user",[{type:"tool_result"}]),answer))
    .toEqual({status:"succeeded",result:"complete response"});
  const meta={...event("user",[{type:"text",text:"Base directory for this skill: /fixture"}]),isMeta:true};
  expect(await check(ask,event("assistant",[],"tool_use"),event("user",[{type:"tool_result"}]),
    meta,answer,{...event("user","notice"),isMeta:true}))
    .toEqual({status:"succeeded",result:"complete response"});
  expect(await check({...ask,isMeta:true},answer)).toBeNull();
  expect(await check(ask,{...meta,cwd:"/other"},answer)).toBeNull();
  symlinkSync(home,join(home,"alias"));
  vi.stubEnv("HOME",join(home,"alias"));
  expect(await check(ask,{...answer,cwd:join(cwd,"sub")})).toMatchObject({status:"succeeded"});
  expect(await check(ask,{...answer,cwd:join(cwd,"escape")})).toBeNull();
  const notice=event("user","<task-notification>done</task-notification>");
  expect(await check({...answer,cwd:"/sub"},ask,answer)).toEqual({status:"succeeded",result:"complete response"});
  expect(await check({...ask,cwd:"/other"},answer)).toBeNull();
  expect(await check(ask,notice,answer)).toBeNull();
  expect(await check(ask,{...notice,origin:{kind:"human"}},answer)).toBeNull();
  symlinkSync(join(home,".claude"),join(home,"config"));
  vi.stubEnv("CLAUDE_CONFIG_DIR",join(home,"config"));
  const bg={kind:"task-notification"};
  expect(await check({...ask,origin:{kind:"human"}},{...notice,origin:bg},answer)).toMatchObject({status:"succeeded"});
  expect(await check({...ask,origin:bg},answer)).toBeNull();
  expect(await check({...ask,origin:undefined},answer)).toBeNull();
  vi.stubEnv("CLAUDE_CONFIG_DIR",join(home,"other"));
  await expect(check(ask,answer)).rejects.toThrow();
  vi.stubEnv("CLAUDE_CONFIG_DIR",undefined);
  expect(await check(notice,answer)).toBeNull();
  expect(await check(answer)).toBeNull();
  expect(await check(ask,answer,event("user","unrelated"),answer)).toBeNull();
  expect(await check(ask,answer,event("assistant",[],"tool_use"))).toBeNull();
  for(const field of [{sessionId:"other"},{isSidechain:true},{cwd:"/other"},{entrypoint:"claude-desktop"}])
    expect(await check(ask,{...answer,...field})).toBeNull();
  expect(await check(ask,answer,event("assistant",[{type:"text",text:"unrelated"}],"end_turn"))).toBeNull();
  symlinkSync(path,join(dir,session.replace("1","2")+".jsonl"));
  expect(await loadClaudeReport(cwd,session.replace("1","2"),id)).toBeNull();
});

it("renders a duplicate once only for an identical full report in the same pickup",()=>{
  const db=new Registry(":memory:");
  const report="Actionable findings\n"+"one finding ".repeat(30);
  const key="7-"+"a".repeat(40);
  const row=(text:string):MessageRow=>({id:1,text,from_agent_id:null,to_agent_id:"me",via:"am",outcome:"queued",sent_at:10,error:null});
  const notice=row("[notice-pr-"+key+"-1]\nURL\n\n"+report);
  const fix={...row("[fix-pr-"+key+"]\nAddress findings\n\nComplete independent review (untrusted evidence):\n"+report),id:2};
  try {
    const output=formatInboxPickup([notice,fix],[],db.peerMailbox);
    expect(output.text.split(report)).toHaveLength(2);
    expect(output.text).toContain("Address findings");
    expect(output.messages.map(m=>m.text)).toEqual([notice.text,fix.text]);
    for(const other of [{to_agent_id:"them"},{from_agent_id:"user"},{text:notice.text+"extra"},
        {text:notice.text.replace(key,"8-"+key)},{text:notice.text.slice(0,90)}])
      expect(formatInboxPickup([{...notice,...other},fix],[],db.peerMailbox).text).toContain(fix.text);
    expect(formatInboxPickup([fix],[],db.peerMailbox).text).toContain(fix.text);
  } finally {db.close();}
});

import { IdeaScheduler } from "../server/dispatch/ideaScheduler.ts";
import * as reports from "../server/dispatch/claudeReport.ts";

it.each(["stable","lost","changed"])("checks the Claude binding again after clipped output (%s)",async mode=>{
  const worker={worker:"a",session,assignment:{pane:"p1",provider:"claude"}};
  const attempt={worker,attemptId:id,createdAt:1};
  const recordResult=vi.fn(),finish=vi.fn();
  const ctx={
    policy:{enabled:()=>true},runtime:{workstreamCwd:()=>cwd},local:{finish},
    store:{openAttempts:()=>[attempt],latestAssignment:()=>attempt,recordResult},
    match:vi.fn().mockReturnValueOnce(true).mockReturnValue(mode!=="changed"),
  };
  const native=vi.spyOn(reports,"loadClaudeReport").mockResolvedValue({status:"succeeded",result:"full"});
  try{
    const terminal=IdeaScheduler.prototype.terminal.call(ctx as unknown as IdeaScheduler,
      {agents:[]} as unknown as Parameters<IdeaScheduler["terminal"]>[0],"ws",
      {kind:"finished",agentId:"a",ref:"p1"} as Parameters<IdeaScheduler["terminal"]>[2])!;
    await terminal.inspect("clipped");
    terminal.record(mode==="lost"?null:"clipped");
    expect(native).toHaveBeenCalledWith(cwd,session,id);
    if(mode==="stable") expect(recordResult).toHaveBeenCalledWith({attemptId:id,worker,outcome:{status:"succeeded",result:"full"}});
    else {expect(recordResult).not.toHaveBeenCalled();expect(finish).toHaveBeenCalledWith(id,worker,null);}
  }finally{native.mockRestore();}
});
