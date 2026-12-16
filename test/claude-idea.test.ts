import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareIdeaProof } from "../server/ideaCaller.ts";
import { claudeSession } from "../server/claudeIdea.ts";
import { ideaOwners, initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { Registry } from "../server/registry.ts";
import { view } from "./helpers.ts";
import { desktopInbox } from "../server/desktopTrial.ts";
import type { ActionContext } from "../server/actions.ts";

const threadId="local_11111111-1111-1111-1111-111111111111", sid="22222222-2222-2222-2222-222222222222";
const owner={threadId,agent:"a",generation:1,workstream:"w",idea:"i"};
const raw='{"op":"status","key":"smoke"}';
const command="python3 -I -B ~/.agents/skills/agent-manager/idea_request.py --claude '"+raw+"'";
let dir:string, meta:string, transcript:string;
beforeEach(()=>{
  dir=realpathSync(mkdtempSync(join(tmpdir(),"claude-idea-")));
  vi.stubEnv("HOME",dir);
  vi.stubEnv("CLAUDE_CONFIG_DIR",undefined);
  const d=join(dir,"Library/Application Support/Claude/claude-code-sessions/account/org");
  mkdirSync(d,{recursive:true});
  meta=join(d,threadId+".json");
  writeFileSync(meta,JSON.stringify({sessionId:threadId,cliSessionId:sid,cwd:"/project"}));
  const logs=join(dir,".claude/projects/-project");
  mkdirSync(logs,{recursive:true});
  transcript=join(logs,sid+".jsonl");
  writeFileSync(transcript,"");
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});

async function proof(){
  let now=20000;
  const read=vi.fn(async()=>{throw Error("Codex must not be used");});
  const p=await prepareIdeaProof(threadId,raw,()=>owner,read,()=>now);
  now+=50;
  const common={sessionId:sid,isSidechain:false,entrypoint:"claude-desktop",userType:"external"};
  const call={...common,type:"assistant",uuid:"parent",timestamp:new Date(19900).toISOString(),
    message:{content:[{type:"tool_use",id:"id",name:"Bash",input:{command}}]}};
  const reply={...common,type:"user",uuid:"reply",sourceToolAssistantUUID:"parent",parentUuid:"parent",
    timestamp:new Date(20030).toISOString(),toolUseResult:{stdout:p.marker,stderr:"",interrupted:false},
    message:{content:[{type:"tool_result",tool_use_id:"id",is_error:false,content:p.marker}]}};
  const update=(events:object[])=>writeFileSync(transcript,events.map(e=>JSON.stringify(e)).join("\n")+"\n");
  update([call,reply]);
  return {p,call,reply,update};
}

it("accepts exactly one verified Desktop command receipt",async()=>{
  const {p}=await proof();
  expect(await p.verify()).toMatchObject({binding:owner,raw,turnId:"parent",itemId:"reply"});
  expect(await p.verify()).toBeNull();
});
it("refuses stale, ambiguous, pasted, subagent, CLI and unrelated command evidence",async()=>{
  const {p,call,reply,update}=await proof();
  for (const events of [[call,reply,reply],[call,call,reply],[reply,call],[reply],
    [{...call,isSidechain:true},reply],[call,{...reply,entrypoint:"cli"}],[call,{...reply,sessionId:"different"}],
    [{...call,timestamp:new Date(-600000).toISOString()},reply],[call,{...reply,sourceToolAssistantUUID:"other"}],
    [{...call,message:{content:[{...call.message.content[0],input:{command:command+" | cat"}}]}},reply],
    [call,{...reply,toolUseResult:{...reply.toolUseResult,interrupted:true}}]]){
    update(events);
    expect(await p.verify()).toBeNull();
  }
});
it("allows a slow permission dialog but requires a fresh result",async()=>{
  const {p,call,reply,update}=await proof();
  const proposal={...call,timestamp:new Date(20000-120000).toISOString()};
  update([proposal,{...reply,timestamp:new Date(19999).toISOString()}]);
  expect(await p.verify()).toBeNull();
  update([proposal,reply]);
  expect(await p.verify()).toMatchObject({binding:owner,raw});
});
it("invalidates a pending command on host rotation",async()=>{
  const {p}=await proof();
  writeFileSync(meta,JSON.stringify({sessionId:threadId,cliSessionId:"33333333-3333-3333-3333-333333333333",cwd:"/project"}));
  expect(await p.verify()).toBeNull();
});
it("requires an enrolled user link and a live host record",()=>{
  const reg=new Registry(":memory:");
  try{
    const app=(id:string)=>view({key:"claude-app:"+id,source:"claude-app",kind:"claude"});
    const rows=reg.reconcile([app("main"),app(threadId)],10,true);
    const ws=reg.createWorkstream("Work",rows.get(app("main").key)!.id);
    const idea=reg.addIdea(ws.id,"Task","","user",false);
    const b={threadId,agent:rows.get(app(threadId).key)!.id,idea:idea.id,workstream:ws.id};
    const db=reg.getDatabase();
    initializeIdeaPins(db);
    const policy={instance:"example",enabledLocal:()=>true,primary:()=>false,claude:(id:string)=>!!claudeSession(id)};
    expect(()=>pinIdeaOwner(db,policy,b)).toThrow();
    reg.setAgentIdea(b.agent,b.idea,"user");
    pinIdeaOwner(db,policy,b);
    const live=ideaOwners(db,policy);
    expect(live.byThread(threadId)).toMatchObject(b);
    writeFileSync(meta,JSON.stringify({isArchived:true,sessionId:threadId,cliSessionId:sid,cwd:"/project"}));
    expect(live.byThread(threadId)).toBeNull();
  }finally{reg.close();}
});
it("checks the recipient session before logging and waking",async()=>{
  const logMessage=vi.fn(m=>({...m,id:5}));
  const sendClaudeNotice=vi.fn(async()=>sid);
  const to={id:"a",key:"claude-app:"+threadId,kind:"claude",source:"claude-app",app:{id:threadId,cliSessionId:sid}};
  const inbox=desktopInbox(()=>({agents:[to],registry:{logMessage},sendClaudeNotice,now:()=>1} as unknown as ActionContext));
  expect(await inbox(owner,{},()=>true,true)).toBe(true);
  expect(sendClaudeNotice).toHaveBeenCalledOnce();
  to.app.cliSessionId="replacement";
  expect(await inbox(owner,{},()=>true,true)).toBe(false);
  expect(logMessage).toHaveBeenCalledOnce();
});

it("blocks review and approval commands from Claude before issuing a challenge",async()=>{
  const {IdeaRequests}=await import("../server/ideaRequests.ts");
  const requests=new IdeaRequests({lookup:()=>owner} as unknown as ConstructorParameters<typeof IdeaRequests>[0]);
  for(const command of [{op:"dispute",key:"review",pr:1,head:"a".repeat(40)},
    {op:"answer",key:"choice",fingerprint:"a".repeat(64),choice:1}]){
    const response=await requests.receive("token","Bearer token",{thread:threadId,raw:JSON.stringify(command)});
    expect(response.status).toBe(403);
  }
});

import { desktopProcess } from "../server/claudeIdea.ts";
import { claudeRefusal } from "../server/claudePeer.ts";
import { desktopCommands } from "../server/localTrial.ts";
import { ideaDelivery } from "../server/ideaDelivery.ts";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { ideaScope } from "../server/executionStore.ts";

it("reads both CLI proof and pid binding from the configured Claude directory",()=>{
  const root=join(dir,"custom");
  vi.stubEnv("CLAUDE_CONFIG_DIR",root);
  mkdirSync(join(root,"sessions"),{recursive:true});
  writeFileSync(join(root,"sessions/42.json"),JSON.stringify({pid:42,hostSessionId:threadId,
    sessionId:sid,entrypoint:"claude-desktop",kind:"interactive"}));
  expect(claudeSession(threadId)?.path).toBe(join(root,"projects/-project",sid+".jsonl"));
  expect(desktopProcess(42,threadId,sid)).toBe(true);
  expect(desktopProcess(42,threadId,"other")).toBe(false);
});

it("routes --claude with the Desktop host and refuses an unverified peer before admission",async()=>{
  const requests:unknown[]=[];
  const server=createServer(async(req,res)=>{
    let data="";
    for await(const chunk of req)data+=chunk;
    const body=JSON.parse(data);
    requests.push(body);
    const refusal=await claudeRefusal(req.socket,body.thread,async()=>false);
    res.writeHead(refusal?.status??500).end(JSON.stringify(refusal?.body));
  });
  server.listen(0,"127.0.0.1");
  try {
    await once(server,"listening");
    const address=server.address();
    if(!address || typeof address==="string")throw Error();
    mkdirSync(join(dir,".config/agent-manager"),{recursive:true});
    writeFileSync(join(dir,".config/agent-manager/token"),"fixture");
    const invoke=(id:string)=>promisify(execFile)("python3",["-I","-B","plugin/skills/agent-manager/idea_request.py","--claude",raw],
      {env:{HOME:dir,PATH:process.env.PATH,CLAUDE_CODE_HOST_SESSION_ID:id,AM_PORT:String(address.port)}});
    await expect(invoke("other")).rejects.toThrow("Request not sent");
    await expect(invoke(threadId)).rejects.toThrow("HTTP 403");
    expect(requests).toEqual([{thread:threadId,raw}]);
  }finally{server.close();}
});

it("keeps command replies silent and sends a single notice for completed work",async()=>{
  const logMessage=vi.fn(m=>({...m,id:5})),sendClaudeNotice=vi.fn(async()=>sid);
  const to={id:"a",key:"claude-app:"+threadId,kind:"claude",source:"claude-app",app:{id:threadId,cliSessionId:sid}};
  const commands=desktopCommands(()=>({agents:[to],registry:{logMessage},sendClaudeNotice,now:()=>1} as unknown as ActionContext));
  expect(await commands.reply({binding:owner,raw,turnId:"t",itemId:"i"},{state:"queued"},()=>true)).toBe(true);
  expect(sendClaudeNotice).not.toHaveBeenCalled();
  const delivery=ideaDelivery({current:()=>owner,inbox:commands.inbox});
  const scope=ideaScope(owner.idea);
  const report:Parameters<typeof delivery.send>[1]={batch:null,cancelled:[],abandonedAfterStart:[],results:[{workstream:"w",scope,
    seq:1,taskId:"t",kind:"attempt-result",createdAt:1,state:"claimed",receiptId:"r",attemptId:"att",payload:{digest:"digest",status:"succeeded",result:"sample"}}]};
  expect(await delivery.send({...owner,scope},report)).toBe(true);
  expect(logMessage).toHaveBeenCalledTimes(2);
  expect(sendClaudeNotice).toHaveBeenCalledOnce();
});
