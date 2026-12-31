import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {approvalEvidence,approvalText} from "../server/mergeApproval.ts";

const nonce="ab1234567890abcd", approve="승인 #17 "+nonce, deny="거절 #17 "+nonce;
const thread="primary",stamp="2026-12-16T01:02:03.500Z",now=Date.parse(stamp),issued=now-1000;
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
  const read=()=>approvalEvidence(thread,17,nonce,issued,now);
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
