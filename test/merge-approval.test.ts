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
