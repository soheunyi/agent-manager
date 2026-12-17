import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {approvalEvidence,approvalText} from "../server/mergeApproval.ts";
import {mergeFrame} from "../server/mergeQueue.ts";

const nonce="ab1234567890abcd", approve="승인 #17 "+nonce, deny="거절 #17 "+nonce;
const thread="primary",stamp="2026-12-16T01:02:03.500Z",now=Date.parse(stamp);
const binding={instance:"test",workstream:"ws",generation:1};
const owner={agent:"agent",idea:"idea",workstream:"ws",generation:2,threadId:thread};
const fields={pr:17,owner,nonce,issued:now-1000};
const codex=(text:string,provenance="user")=>({type:"response_item",timestamp:stamp,
  payload:{type:"message",role:"user",id:"msg_1",content:[{type:"input_text",text}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:["user.text"],content_item_metadata:[{provenance:{type:provenance}}]}}});
let home:string,file:string;
beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"am-merge-")));
  vi.stubEnv("HOME",home);vi.stubEnv("CODEX_HOME",undefined);
  mkdirSync(join(home,".codex/sessions"),{recursive:true});
  file=join(home,".codex/sessions/rollout-primary.jsonl");
  const db=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  db.exec("create table threads(id,originator,archived,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id)");
  db.prepare("insert into threads values('primary','Codex Desktop',0,'user',?)").run(file);
  db.close();
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
function write(...rows:object[]){writeFileSync(file,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");}

it("matches only the direct user reply, PR, challenge and time window",()=>{
  const read=()=>approvalEvidence(thread,17,nonce,fields.issued,now);
  write(codex(approve,"agent"),codex("Quoted: "+approve),codex("승인 #18 "+nonce),codex(approve+"0"));
  expect(read()).toBeNull();
  write(codex(approve+"\n"));
  expect(read()).toEqual({decision:"approved",id:"msg_1",at:now});
  expect(approvalEvidence(thread,17,nonce,now+1,now+2)).toBeNull();
  expect(approvalEvidence(thread,17,nonce,now-10,now-1)).toBeNull();
  write(codex(approve),codex(deny));
  expect(read()?.decision).toBe("denied");
  const db=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  db.exec("insert into thread_spawn_edges values('primary')");db.close();
  expect(read()).toBeNull();
});

it("rejects Claude background notifications, subagents and Antigravity tool output",()=>{
  const cli={type:"user",message:{role:"user",content:approve},sessionId:"x",entrypoint:"claude-desktop",
    userType:"external",origin:{kind:"human"},isSidechain:false,timestamp:stamp,uuid:"msg"};
  expect(approvalText(cli,"claude","x")?.text).toBe(approve);
  for(const patch of [{isMeta:true},{origin:{kind:"peer"}},{entrypoint:"cli"},{sessionId:"y"},{isSidechain:true}])
    expect(approvalText({...cli,...patch},"claude","x")).toBeUndefined();
  const agy={type:"USER_INPUT",status:"DONE",source:"USER_EXPLICIT",created_at:stamp,step_index:3,
    content:"<USER_REQUEST>\n"+approve+"\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>"};
  expect(approvalText(agy,"agy","a")?.text).toBe(approve);
  for(const patch of [{source:"MODEL"},{type:"GENERIC"},{content:approve}])
    expect(approvalText({...agy,...patch},"agy","a")).toBeUndefined();
});

it("sends the question only to the pinned Idea and refuses stale bindings and a spoofed answer",async()=>{
  vi.useFakeTimers();vi.setSystemTime(now);
  const inbox=vi.fn(async()=>true);
  const host={lookup:vi.fn(()=>owner),current:vi.fn(()=>true),inbox,issue:vi.fn()};
  const notice={owner,pr:17,head:"f".repeat(40),text:"approval"};
  expect(await mergeFrame(binding,host,"notice",notice)).toEqual({ok:true});
  expect(inbox).toHaveBeenCalledWith(owner,expect.objectContaining({pr:17,head:notice.head}),expect.any(Function),true);
  expect(await mergeFrame(binding,host,"approval",{...fields,decision:"approved"})).toEqual({});
  write(codex(approve));
  expect(await mergeFrame(binding,host,"approval",fields)).toMatchObject({decision:"approved"});
  host.lookup.mockReturnValue({...owner,generation:3});
  expect(await mergeFrame(binding,host,"approval",fields)).toEqual({});
  expect(await mergeFrame(binding,host,"notice",notice)).toEqual({});
  expect(await mergeFrame(binding,host,"owner",{idea:"ws"})).toEqual({});
  expect(inbox).toHaveBeenCalledTimes(1);
});

import {execFileSync} from "node:child_process";
import {mergeQueue,needsMain} from "../server/mergeQueue.ts";

it("reads the verified Claude and Antigravity Desktop records in a temporary home",()=>{
  const id="11111111-1111-4111-8111-111111111111",host="local_"+id;
  const sessions=join(home,"Library/Application Support/Claude/claude-code-sessions/account/org");
  const projects=join(home,".claude/projects/work");
  vi.stubEnv("CLAUDE_CONFIG_DIR",join(home,".claude"));
  const agy=join(home,".gemini/antigravity");
  const logs=join(agy,"brain",id,".system_generated/logs");
  for(const dir of [sessions,projects,logs])mkdirSync(dir,{recursive:true});
  writeFileSync(join(sessions,host+".json"),JSON.stringify({sessionId:host,cliSessionId:id,cwd:home}));
  file=join(projects,id+".jsonl");
  write({type:"user",message:{role:"user",content:approve},sessionId:id,entrypoint:"claude-desktop",
    userType:"external",origin:{kind:"human"},isSidechain:false,timestamp:stamp,uuid:"msg"});
  expect(approvalEvidence(host,17,nonce,now-1,now)?.decision).toBe("approved");
  const db=new DatabaseSync(join(agy,"conversation_summaries.db"));
  db.exec("create table conversation_summaries(conversation_id,source,killed,nesting_depth,parent_conversation_id)");
  db.prepare("insert into conversation_summaries values(?,'',0,0,null)").run(id);
  file=join(logs,"transcript_full.jsonl");
  write({type:"USER_INPUT",status:"DONE",source:"USER_EXPLICIT",created_at:stamp,step_index:3,
    content:"<USER_REQUEST>\n"+deny+"\n</USER_REQUEST>"});
  expect(approvalEvidence("agy:"+id,17,nonce,now-1,now)?.decision).toBe("denied");
  db.exec("update conversation_summaries set nesting_depth=1");db.close();
  expect(approvalEvidence("agy:"+id,17,nonce,now-1,now)).toBeNull();
});

it("runs the private Python pass only for open complete inventories and stops at a missing owner",async()=>{
  expect(needsMain("merge-request")).toBe(false);
  expect(needsMain("deployment-request")).toBe(true);
  expect(needsMain("dispute","clean")).toBe(true);
  execFileSync("python3",["-I","-B","-c",`
import json,sys
sys.path.insert(0,'plugin/skills/agent-manager')
import pr_review as r
r._transfer_review_writer('test','ws',0,'server')
with r.ledger() as db:
    db.execute("create table review_inventory(repo,snapshot)")
    db.execute("insert into review_inventory values(?,?)",(r.REPO,json.dumps(dict(known=True,status='ok',inventory={"17":dict(sha="a"*40,draft=False)}))))
    db.execute("insert into openers values(17,'codex','idea')")
    db.execute("insert into heads values(17,?,'base','codex','idea','done',null,null)",("a"*40,))
    db.execute("insert into reviews values(17,?,'url','ok','clean',1)",("a"*40,))
    db.execute("insert into review_checks values(17,?,'base','full','digest')",("a"*40,))
`],{env:{HOME:home,PATH:process.env.PATH}});
  const host={current:()=>true,lookup:vi.fn(()=>null),issue:vi.fn(),inbox:vi.fn()};
  const tick=mergeQueue(binding,host);
  await tick({limited:true,open:1});
  await tick({limited:false,open:0});
  expect(host.lookup).not.toHaveBeenCalled();
  await tick({limited:false,open:1});
  expect(host.lookup).toHaveBeenCalledWith("idea");
  expect(host.issue).not.toHaveBeenCalled();
  expect(host.inbox).not.toHaveBeenCalled();
});
