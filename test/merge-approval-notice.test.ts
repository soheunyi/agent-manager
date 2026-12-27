import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {approvalEvidence,approvalText} from "../server/mergeApproval.ts";

const nonce="ab1234567890abcd",approve="approve #17 "+nonce,deny="decline #17 "+nonce;
const stamp="2026-12-26T08:27:38.150Z",now=Date.parse(stamp);
const cli="11111111-2222-3333-4444-555555555555",host="local_66666666-7777-8888-9999-000000000000";
const block=(body:string)=>"<system-reminder>\n"+body+"\n</system-reminder>\n";
const notice=block("Auto-fix is on for this pull request.")+"\n";
// Claude Desktop puts every notice for one message in the same part.
const notices=block("The user started your proposal.")+block("Linked sessions now:\n- one, idle")+"\n";
const text=(value:unknown)=>({type:"text",text:value});
const image={type:"image",source:{type:"base64",media_type:"image/png",data:""}};
const row=(content:unknown,patch:object={})=>({type:"user",message:{role:"user",content},sessionId:cli,
  entrypoint:"claude-desktop",userType:"external",origin:{kind:"human"},isSidechain:false,timestamp:stamp,uuid:"msg",...patch});
const read=(content:unknown,patch:object={})=>approvalText(row(content,patch),"claude",cli);

let home:string;
beforeEach(()=>{home=realpathSync(mkdtempSync(join(tmpdir(),"am-notice-")));vi.stubEnv("HOME",home);vi.stubEnv("CLAUDE_CONFIG_DIR",undefined);});
afterEach(()=>{vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});
function evidence(...rows:object[]){
  const desktop=join(home,"Library/Application Support/Claude/claude-code-sessions/a/b"),logs=join(home,".claude/projects/p");
  mkdirSync(desktop,{recursive:true});mkdirSync(logs,{recursive:true});
  writeFileSync(join(desktop,host+".json"),JSON.stringify({sessionId:host,cliSessionId:cli,cwd:"/p"}));
  writeFileSync(join(logs,cli+".jsonl"),rows.map(r=>JSON.stringify(r)).join("\n")+"\n");
  return approvalEvidence(host,17,nonce,now-1000,now);
}

it("reads only the typed part when Desktop put its notice before it",()=>{
  for(const added of [notice,notices])
    expect(read([text(added),text(approve)])).toEqual({text:approve,at:now,id:"msg"});
  expect(evidence(row([text(notices),text(approve)]))).toEqual({decision:"approved",at:now,id:"msg"});
  expect(evidence(row([text(notice),text(deny)]))?.decision).toBe("denied");
});

it("never takes an approval line from the notice",()=>{
  const quoted=block("Type this line:\n"+approve)+"\n";
  expect(read([text(quoted),text("what is this?")])?.text).toBe("what is this?");
  expect(evidence(row([text(quoted),text("what is this?")]))).toBeNull();
  expect(read([text(quoted)])).toBeUndefined();
  expect(read([text(quoted),text(notice)])).toBeUndefined();
});

it("refuses every other list of parts",()=>{
  for(const content of [
    [],[text(approve)],[text(notice)],[text(approve),text(notice)],
    [text(approve),text(approve)],[text("hello"),text(approve)],
    [text(notice),text(approve),text("hello")],[text(notice),text(approve),text(approve)],[text(notice),text(notice),text(approve)],
    [image,text(notice),text(approve)],[text(notice),image],[text(notice),text(approve),image],[image,text(approve)],
    [text(notice),{type:"tool_result",tool_use_id:"t",content:approve}],[{type:"tool_result",tool_use_id:"t",content:notice},text(approve)],
    [text(notice),{type:"document",text:approve}],[{type:"document",text:notice},text(approve)],
    [text(notice),text(undefined)],[text(notice),text([approve])],[text(undefined),text(approve)],
    [text(notice),null],[null,text(approve)],[notice,approve],{0:text(notice),1:text(approve),length:2},
  ])expect(read(content),JSON.stringify(content)).toBeUndefined();
});

it("refuses a first part that is not made only of complete notices",()=>{
  const open="<system-reminder>\n",close="\n</system-reminder>\n";
  for(const first of [
    "","\n","hello",open+"cut off\n","cut off"+close+"\n",notice+"hello","hello"+notice,"hello\n"+notice,
    block("one")+"hello\n"+block("two")+"\n",open+"a "+open+"b"+close+close+"\n",block("a</system-reminder> b")+"\n",
    block("a <system-reminder> b")+"\n",notice.replaceAll("system-reminder","other-notice"),notice.replace("<system-reminder>","<system-reminder x>"),
  ])expect(read([text(first),text(approve)]),JSON.stringify(first)).toBeUndefined();
  for(const typed of [notice+approve,approve+"\n"+notice,"</system-reminder>\n"+approve])
    expect(read([text(notice),text(typed)]),JSON.stringify(typed)).toBeUndefined();
});

it("keeps every sender check for the new shape",()=>{
  const content=[text(notice),text(approve)];
  expect(read(content)?.text).toBe(approve);
  for(const patch of [{isMeta:true},{origin:{kind:"peer"}},{origin:{kind:"task-notification"}},{origin:undefined},{entrypoint:"cli"},
    {sessionId:"y"},{isSidechain:true},{isSidechain:undefined},{userType:"internal"},{toolUseResult:{}},{type:"assistant"},
    {message:{role:"assistant",content}}])
    expect(read(content,patch),JSON.stringify(patch)).toBeUndefined();
});

it("does not extend the shape to mid-turn messages, Codex or Antigravity",()=>{
  const content=[text(notice),text(approve)];
  expect(approvalText({type:"attachment",attachment:{type:"queued_command",prompt:content,commandMode:"prompt",origin:{kind:"human"},humanTurn:true},
    sessionId:cli,entrypoint:"claude-desktop",userType:"external",isSidechain:false,timestamp:stamp,uuid:"msg"},"claude",cli)).toBeUndefined();
  // Codex reviewer transcripts label agent text as user text in lists like this one.
  expect(approvalText({type:"response_item",timestamp:stamp,payload:{type:"message",role:"user",id:"m",
    content:[{type:"input_text",text:notice},{type:"input_text",text:approve}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:["user.text","user.text"],
      content_item_metadata:[{provenance:{type:"user"}},{provenance:{type:"user"}}]}}},"codex","x")).toBeUndefined();
  expect(approvalText({type:"USER_INPUT",status:"DONE",source:"USER_EXPLICIT",created_at:stamp,step_index:3,
    content:"The user has left some comments on their files.\n"+approve+"\n<USER_REQUEST>\n\n</USER_REQUEST>\n"},"agy","a")).toBeUndefined();
});
