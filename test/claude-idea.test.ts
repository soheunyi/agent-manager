import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareIdeaProof } from "../server/ideaCaller.ts";
import { claudeSession, claudeProofSource } from "../server/claudeIdea.ts";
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
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});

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
it("accepts the native Claude path but rejects a lookalike",async()=>{
  const {p,call,reply,update}=await proof();
  const input=call.message.content[0]!.input;
  input.command=command.replace(".agents",".claude-copy");
  update([call,reply]);
  expect(await p.verify()).toBeNull();
  input.command=command.replace(".agents",".claude");
  update([call,reply]);
  expect(await p.verify()).toMatchObject({binding:owner,raw});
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
  const registry={logMessage,inbox:()=>[{id:5}]};
  const inbox=desktopInbox(()=>({agents:[to],registry,wakeCoalesceMs:600000,sendClaudeNotice,now:()=>1} as unknown as ActionContext));
  expect(await inbox(owner,{},()=>true,true)).toBe(true);
  expect(await inbox(owner,{},()=>true,true)).toBe(true);
  expect(sendClaudeNotice).toHaveBeenCalledTimes(2);
  vi.useFakeTimers();
  to.app.cliSessionId="old";
  const delivery=inbox(owner,{},()=>true,false,sid);
  to.app.cliSessionId=sid;
  await vi.advanceTimersByTimeAsync(250);
  expect(await delivery).toBe(true);
  to.app.cliSessionId="replacement";
  const stale=inbox(owner,{},()=>true,true);
  await vi.advanceTimersByTimeAsync(5600);
  expect(await stale).toBe(false);
  vi.useRealTimers();
  expect(logMessage).toHaveBeenCalledTimes(3);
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
  mkdirSync(join(root,"projects/-project"),{recursive:true});
  writeFileSync(join(root,"projects/-project",sid+".jsonl"),"");
  expect(claudeProofSource(threadId)?.path).toBe(join(root,"projects/-project",sid+".jsonl"));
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

import { appendFileSync, renameSync } from "node:fs";
import { IdeaRequests } from "../server/ideaRequests.ts";
import { LocalAdmission } from "../server/dispatch/localAdmission.ts";
import { ExecutionStore } from "../server/executionStore.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { localIdeaProfile } from "../server/localIdeaProfile.ts";
import { herdrView } from "./helpers.ts";

it("requires one transcript even when the Desktop cwd does not match the project key",async()=>{
  const moved=join(dir,".claude/projects/moved");
  mkdirSync(moved);
  const alt=join(moved,sid+".jsonl");
  renameSync(transcript,alt);
  expect(claudeProofSource(threadId)?.path).toBe(alt);
  const service=new IdeaRequests({lookup:()=>owner} as unknown as ConstructorParameters<typeof IdeaRequests>[0]);
  const submit=()=>service.receive("test","Bearer test",{thread:threadId,raw});
  writeFileSync(transcript,"");
  expect((await submit()).status).toBe(403);
  rmSync(transcript);
  rmSync(alt);
  expect((await submit()).status).toBe(403);
});

it("retries incomplete Claude evidence within the original challenge and consumes each operation once",async()=>{
  vi.useFakeTimers();
  vi.setSystemTime(20000);
  const store=new ExecutionStore(":memory:",{deliveryTarget:()=>({...owner,scope:ideaScope(owner.idea)})});
  try{
    const local=new LocalAdmission(store,{permits:()=>true,verify:async()=>null});
    const issue=vi.fn(),reply=vi.fn(async()=>true);
    const review=vi.fn(async()=>({state:"planned"}));
    const service=new IdeaRequests({lookup:()=>owner,store,local,schedule:()=>{},issue,reply,review});
    const {call,reply:result}=await proof();
    for(const op of ["dispatch","status","cancel","review-plan"]){
      const input=JSON.stringify({op,key:"task",...op==="dispatch"?{label:"one",brief:"test"}:op==="review-plan"?{pr:1,head:"a".repeat(40),depth:"light",tier:"heavy"}:{}});
      const req=await service.receive("test","Bearer test",{thread:threadId,raw:input});
      if(req.status!==202) throw Error("challenge denied");
      const start=Date.now();
      call.timestamp=new Date(start-100).toISOString();
      call.message.content[0]!.input.command=command.replace(raw,input);
      result.timestamp=new Date(start+30).toISOString();
      result.message.content[0]!.content=req.marker;
      result.toolUseResult.stdout=req.marker;
      rmSync(transcript);
      await vi.advanceTimersByTimeAsync(100);
      writeFileSync(transcript,"{bad}\n");
      await vi.advanceTimersByTimeAsync(250);
      writeFileSync(transcript,JSON.stringify({old:"x".repeat(1100000)})+"\n"+JSON.stringify(call)+"\n");
      appendFileSync(transcript,JSON.stringify(result).slice(0,-1));
      await vi.advanceTimersByTimeAsync(500);
      expect(issue).not.toHaveBeenCalled();
      appendFileSync(transcript,"}\n");
      await vi.advanceTimersByTimeAsync(1000);
      await req.settled;
      expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({claudeId:sid}),expect.objectContaining({
        state:op==="review-plan"?"planned":op==="cancel"?"abandoned":"queued"}),expect.any(Function));
    }
    expect(reply).toHaveBeenCalledTimes(4);
    expect(review).toHaveBeenCalledOnce();
    expect(issue).not.toHaveBeenCalled();
  }finally{store.close();}
});

it("activates and restores the same Claude pin via the stopped operator",()=>{
  for(const name of ["AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"])vi.stubEnv(name,undefined);
  reserveServiceProfile().close();
  const reg=new Registry(join(dir,".config/agent-manager/registry.db"));
  try{
    const pane=herdrView("p","claude","original");
    const app=(id:string)=>view({key:"claude-app:"+id,source:"claude-app",kind:"claude"});
    const rows=reg.reconcile([pane,app("main"),app(threadId)],1,true);
    const workstream=reg.createWorkstream("Work",rows.get(app("main").key)!.id).id;
    const coordinator=rows.get(pane.key)!.id;
    reg.setCoordinator(workstream,coordinator);
    const idea=reg.addIdea(workstream,"Task","","user",false).id;
    const agent=rows.get(app(threadId).key)!.id;
    reg.setAgentIdea(agent,idea,"user");
    const operator=trialOperator(()=>true);
    const staged=operator.stage({workstream},0);
    operator.activate(staged,[{agent,idea,threadId,workstream}]);
    const lock=reserveModeAwareService();
    try{
      const lookup=ideaOwners(reg.getDatabase(),localIdeaProfile(lock,reg));
      expect(lookup.byThread(threadId)).toMatchObject({workstream,agent,idea});
      rmSync(meta);
      expect(lookup.byThread(threadId)).toBeNull();
    }finally{lock.db.close();}
  }finally{reg.close();}
});
