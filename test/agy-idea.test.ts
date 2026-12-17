import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { agySession,hookAncestor } from "../server/agyIdea.ts";
import { prepareIdeaProof } from "../server/ideaCaller.ts";
import { IdeaRequests,type RequestHost } from "../server/ideaRequests.ts";
import { desktopCommands } from "../server/localTrial.ts";
import { type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import { ideaOwners } from "../server/ideaOwnership.ts";
import { trialOperator } from "../server/trialOperator.ts";
import { reserveModeAwareService,reserveServiceProfile } from "../server/registryWriter.ts";
import { localIdeaProfile } from "../server/localIdeaProfile.ts";
import { herdrView,view } from "./helpers.ts";

const id="12345678-1234-1234-1234-123456789abc", threadId="agy:"+id;
const binding={threadId,agent:"agent",idea:"idea",workstream:"test",generation:4};
const raw='{"op":"status","key":"sample"}';
const command="python3 -I -B ~/.gemini/config/plugins/agent-manager/skills/agent-manager/idea_request.py --agy "+id+" '"+raw+"'";
let home:string,log:string,summary:DatabaseSync;
beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"am-agy-")));
  vi.stubEnv("HOME",home);
  for(const key of ["CODEX_HOME","AM_REGISTRY","AM_HUB_MODE","AM_HUB_WORKSTREAMS_SHA256"])vi.stubEnv(key,undefined);
  const base=join(home,".gemini","antigravity");
  const folder=join(base,"brain",id,".system_generated/logs");
  mkdirSync(folder,{recursive:true});
  log=join(folder,"transcript_full.jsonl");
  summary=new DatabaseSync(join(base,"conversation_summaries.db"));
  summary.exec("CREATE TABLE conversation_summaries(conversation_id,source,killed,nesting_depth,parent_conversation_id)");
  summary.prepare("INSERT INTO conversation_summaries VALUES(?,?,0,0,'')").run(id,"");
});
afterEach(()=>{summary.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});

async function fixture(){
  let now=20500;
  const owner={...binding};
  const proof=await prepareIdeaProof(threadId,raw,()=>owner,async()=>{throw Error("unexpected Codex read");},()=>now);
  const result="Command exited with code 0.\n\nCommand output:\n"+proof.marker;
  const hook={conversationId:id,rootConversationId:id,command,call:"call_1",result,transcriptPath:log};
  const event={status:"DONE",source:"MODEL"};
  const start={...event,type:"PLANNER_RESPONSE",step_index:10,tool_calls:[{name:"run_command",args:{CommandLine:command}}]};
  const end={...event,type:"GENERIC",step_index:11,exit_code:0,
    content:"Created At: 1970-01-01T00:00:05Z\nCompleted At: 1970-01-01T00:00:20Z\n"+result+"\r\n"};
  const put=(...rows:unknown[])=>writeFileSync(log,rows.map(r=>JSON.stringify(r)).join("\n")+"\n");
  put(start,end);
  return {owner,proof,hook,start,end,put,expire:()=>{now+=15001;}};
}

it("requires both a hook and the native command, then consumes the challenge once",async()=>{
  const {proof,hook}=await fixture();
  expect(await proof.verify()).toBeNull();
  for(const patch of [{rootConversationId:"other"},{conversationId:"other"},{transcriptPath:"/other"},
    {command:command+" | cat"},{call:""},{result:"copied"}])expect(proof.acceptHook({...hook,...patch})).toBe(false);
  expect(proof.acceptHook(hook)).toBe(true);
  expect(proof.acceptHook(hook)).toBe(false);
  expect(await proof.verify()).toMatchObject({binding,raw,itemId:"call_1"});
  expect(await proof.verify()).toBeNull();
});

it("rejects ambiguous transcripts, mixed calls, failure, stale output and moved owners",async()=>{
  const {proof,hook,owner,start,end,put}=await fixture();
  proof.acceptHook(hook);
  for(const rows of [[start,end,end],[{...start,tool_calls:[...start.tool_calls,...start.tool_calls]},end],
    [{...start,tool_calls:[{name:"run_command",args:{CommandLine:"echo"}}]},end],
    [start,{...end,step_index:12}],[start,{...end,exit_code:1}],[start,{...end,content:end.content.replace("20Z","01Z")}]]){
    put(...rows);
    expect(await proof.verify()).toBeNull();
  }
  put(start,end);
  owner.generation++;
  expect(await proof.verify()).toBeNull();
});

it("refuses expired, symlinked and non-root evidence",async()=>{
  const {proof,hook,start,end,put,expire}=await fixture();
  proof.acceptHook(hook);
  rmSync(log);
  symlinkSync(join(home,"other"),log);
  put(start,end);
  expect(await proof.verify()).toBeNull();
  rmSync(log);put(start,end);
  expire();
  expect(await proof.verify()).toBeNull();
  for(const patch of ["killed=1","source='CORTEX_TRAJECTORY_SOURCE_CLI'","nesting_depth=1","parent_conversation_id='parent'"]){
    summary.exec("UPDATE conversation_summaries SET killed=0,source='',nesting_depth=0,parent_conversation_id=''; UPDATE conversation_summaries SET "+patch);
    expect(agySession(threadId)).toBe(false);
  }
});

it("requires the Desktop server as the direct hook parent and rejects unverified receipts",async()=>{
  const app="/Applications/Antigravity.app/Contents/";
  const chain=["","",app+"MacOS/Antigravity",app+"Resources/bin/language_server","/opt/homebrew/bin/node"];
  const check=()=>hookAncestor(4,async n=>({pid:n-1,path:chain[n]!}));
  expect(await check()).toBe(true);
  for(const other of ["/bin/zsh","/usr/bin/agy","/tmp/language_server"]){
    chain[3]=other;
    expect(await check()).toBe(false);
  }
  const service=new IdeaRequests({lookup:()=>binding} as unknown as RequestHost);
  for(const req of [{op:"answer",key:"a",choice:1,fingerprint:"a".repeat(64)},{op:"merge-request",pr:1,head:"f".repeat(40),key:"a"}])
    expect((await service.receive("test","Bearer test",{thread:threadId,raw:JSON.stringify(req)})).status).toBe(403);
  vi.useFakeTimers();
  try{
    const submit=vi.fn(), issue=vi.fn();
    const host=new IdeaRequests({lookup:()=>binding,local:{submit},issue} as unknown as RequestHost);
    const res=await host.receive("test","Bearer test",{thread:threadId,raw:JSON.stringify({op:"dispatch",key:"test",label:"job",brief:"test"})});
    if(res.status!==202)throw Error();
    expect(await host.confirm({} as import("node:net").Socket,threadId,{})).toBe(false);
    await vi.advanceTimersByTimeAsync(16000);await res.settled;
    expect(issue).toHaveBeenCalledWith("unconfirmed-proof");
    expect(submit).not.toHaveBeenCalled();
  }finally{vi.useRealTimers();}
});

it("delivers to the exact AGY inbox only without waking another provider",async()=>{
  const logMessage=vi.fn(),queueCodexNotice=vi.fn(),sendClaudeNotice=vi.fn();
  const to={id:"agent",source:"agy-app",app:{id}};
  const commands=desktopCommands(()=>({agents:[to],registry:{logMessage},queueCodexNotice,sendClaudeNotice,now:Date.now} as unknown as ActionContext));
  expect(await commands.reply({binding,raw,itemId:"x",turnId:"y"},{state:"queued"},()=>true)).toBe(true);
  expect(await commands.inbox(binding,{result:"42"},()=>true,true)).toBe(true);
  to.app.id="other";
  expect(await commands.inbox(binding,{},()=>true,true)).toBe(false);
  expect(logMessage).toHaveBeenCalledTimes(2);
  expect(sendClaudeNotice).not.toHaveBeenCalled();
  expect(queueCodexNotice).not.toHaveBeenCalled();
});

it("adds a Desktop owner to an active member while stopped and preserves both Codex pins",()=>{
  mkdirSync(join(home,".codex"));
  const source=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  source.exec(`CREATE TABLE threads(id TEXT,originator TEXT,archived INTEGER,thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('a','Codex Desktop',0,'user'),('b','Codex Desktop',0,'user');`);
  source.close();
  reserveServiceProfile().close();
  const reg=new Registry(join(home,".config/agent-manager/registry.db"));
  try{
    const pane=herdrView("p","claude","existing");
    const chat=(key:string)=>view({key:"codex-app:"+key,source:"codex-app",kind:"codex"});
    const root=view({key:"agy-app:"+id,source:"agy-app",kind:"agy"});
    const agents=reg.reconcile([pane,root,...["main","other","a","b"].map(chat)],1,true);
    const agent=(k:string)=>agents.get(k)!.id;
    const ws=reg.createWorkstream("Primary",agent(chat("main").key)).id;
    const member=reg.createWorkstream("Transport",agent(chat("other").key)).id;
    const coordinator=agent(pane.key);
    reg.setCoordinator(ws,coordinator);
    function owner(workstream:string,key:string,threadId:string){
      const idea=reg.addIdea(workstream,"Task "+threadId,"","user",false).id;
      reg.setAgentIdea(agent(key),idea,"user");
      return {workstream,agent:agent(key),idea,threadId};
    }
    const a=owner(ws,chat("a").key,"a"),b=owner(member,chat("b").key,"b"),c=owner(member,root.key,threadId);
    const op=trialOperator(()=>true);
    const mode=op.activate(op.stage({workstream:ws},0),[a]);
    const active=op.extend(mode,{workstream:member,project:"Transport"},[b]);
    expect(()=>op.enroll(active,ws,[a,c])).toThrow();
    expect(()=>op.enroll(active,member,[c])).toThrow();
    expect(()=>trialOperator(()=>false).enroll(active,member,[b,c])).toThrow();
    expect(op.enroll(active,member,[b,c])).toEqual(active);
    op.enroll(active,member,[b,c]);
    const lock=reserveModeAwareService();
    try{
      const owners=ideaOwners(reg.getDatabase(),localIdeaProfile(lock,reg));
      expect(owners.byThread("a")).toMatchObject({...a,generation:1});
      expect(owners.byThread("b")).toMatchObject({...b,generation:2});
      expect(owners.byThread(threadId)).toMatchObject({...c,generation:3});
      expect(owners.byThread(id)).toBeNull();
      expect(()=>op.enroll(active,member,[b,c])).toThrow();
      reg.setAgentIdea(c.agent,null,"user");
      expect(owners.byThread(threadId)).toBeNull();
    } finally{lock.db.close();}
  }finally{reg.close();}
});

it("the installed hook filters child conversations, unrelated calls and errors",async()=>{
  const hook=await import("../plugin/hooks/"+"agy-idea.mjs");
  const {hook:evidence}=await fixture();
  const event={...evidence,hookEventName:"PostToolUse",toolCall:{name:"run_command",id:evidence.call,args:{CommandLine:command}}};
  expect(hook.receipt({...event,result:event.result+"\r\n"})).toEqual({thread:threadId,receipt:evidence});
  for(const patch of [{error:"failure"},{rootConversationId:"other"},{hookEventName:"Stop"},{result:"unrelated"},
    {toolCall:{name:"run_command",args:{CommandLine:"printf ok"}}}])expect(hook.receipt({...event,...patch})).toBeNull();
});

it("accepts a review plan only with verified AGY hook and native tool output",async()=>{
  vi.useFakeTimers();
  vi.setSystemTime(20500);
  const spy=vi.spyOn(await import("../server/agyIdea.ts"),"agyPeer").mockResolvedValue(true);
  try {
    const plan={op:"review-plan",key:"light",pr:2,head:"b".repeat(40),depth:"light",tier:"light"};
    const input=JSON.stringify(plan);
    const review=vi.fn(async()=>({state:"planned"}));
    const service=new IdeaRequests({lookup:()=>binding,review,reply:async()=>true,issue:vi.fn()} as unknown as RequestHost);
    const proof=await service.receive("test","Bearer test",{thread:threadId,raw:input});
    if(proof.status!==202)throw Error("plan denied");
    const {start,end,hook,put}=await fixture();
    const cmd=command.replace(raw,input);
    const result="Command exited with code 0.\n\nCommand output:\n"+proof.marker;
    start.tool_calls[0]!.args.CommandLine=cmd;
    end.content=end.content.replace(hook.result,result);
    put(start,end);
    expect(review).not.toHaveBeenCalled();
    expect(await service.confirm({} as import("node:net").Socket,threadId,{...hook,command:cmd,result})).toBe(true);
    await vi.advanceTimersByTimeAsync(16000);
    await proof.settled;
    expect(review).toHaveBeenCalledWith(binding,plan,expect.any(Function));
  } finally {spy.mockRestore();vi.useRealTimers();}
});
