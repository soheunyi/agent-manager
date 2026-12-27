import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {submitLoadedChat} from "../server/codexDirect.ts";
import {watchMain} from "../server/mergeApproval.ts";
import {mergeFrame} from "../server/mergeQueue.ts";
import {Registry} from "../server/registry.ts";
import {view} from "./helpers.ts";

const nonce="ab1234567890abcd",approve="approve #17 "+nonce,deny="decline #17 "+nonce;
const cli="11111111-2222-3333-4444-555555555555",host="local_66666666-7777-8888-9999-000000000000";
let home:string,registry:Registry,codexDb:DatabaseSync,logs:Record<string,string>;
let ws:string,other:string,agents:Record<string,string>,owner:{agent:string;idea:string;workstream:string;generation:number;threadId:string};

const pause=()=>new Promise(resolve=>setTimeout(resolve,5));
const codex=(text:string,at:number,provenance="user")=>({type:"response_item",timestamp:new Date(at).toISOString(),
  payload:{type:"message",role:"user",id:"m"+at,content:[{type:"input_text",text}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:["user.text"],content_item_metadata:[{provenance:{type:provenance}}]}}});
const claude=(content:unknown,at:number,patch:object={})=>({type:"user",message:{role:"user",content},sessionId:cli,
  entrypoint:"claude-desktop",userType:"external",origin:{kind:"human"},isSidechain:false,timestamp:new Date(at).toISOString(),uuid:"c"+at,...patch});
const write=(chat:string,...rows:object[])=>writeFileSync(logs[chat]!,rows.map(r=>JSON.stringify(r)).join("\n")+"\n");

beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"am-main-")));
  vi.stubEnv("HOME",home);
  for(const name of ["CODEX_HOME","CLAUDE_CONFIG_DIR"])vi.stubEnv(name,undefined);
  const sessions=join(home,".codex/sessions"),desktop=join(home,"Library/Application Support/Claude/claude-code-sessions/a/b");
  for(const dir of [sessions,desktop,join(home,".claude/projects/p")])mkdirSync(dir,{recursive:true});
  codexDb=new DatabaseSync(join(home,".codex/state_5.sqlite"));
  codexDb.exec("create table threads(id,originator,archived,thread_source,rollout_path);create table thread_spawn_edges(child_thread_id)");
  logs={};
  registry=new Registry(join(home,"registry.db"));
  const chats=["idea","main","next","foreign"];
  for(const id of chats){
    logs[id]=join(sessions,"rollout-"+id+".jsonl");
    codexDb.prepare("insert into threads values(?,'Codex Desktop',0,'user',?)").run(id,logs[id]!);
    write(id);
  }
  logs[host]=join(home,".claude/projects/p",cli+".jsonl");
  writeFileSync(join(desktop,host+".json"),JSON.stringify({sessionId:host,cliSessionId:cli,cwd:"/p"}));
  const rows=registry.reconcile([...chats.map(id=>view({key:"codex-app:"+id,source:"codex-app",kind:"codex"})),
    view({key:"claude-app:"+host,source:"claude-app",kind:"claude"})],1,true);
  agents=Object.fromEntries([...chats.map(id=>[id,rows.get("codex-app:"+id)!.id]),[host,rows.get("claude-app:"+host)!.id]]);
  ws=registry.createWorkstream("Agent Manager",agents.main!).id;
  other=registry.createWorkstream("Other",agents.foreign!).id;
  for(const id of ["idea","next",host])registry.addThread(ws,agents[id]!);
  owner={agent:agents.idea!,idea:"idea-1",workstream:ws,generation:2,threadId:"idea"};
});
afterEach(()=>{codexDb.close();registry.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});

// The registry, the watch, the chat logs and mergeFrame are real. Only the Idea lookup is a stand-in.
function start(verify=(_ws:string,_agent:string,_thread:string)=>true){
  const merge={current:vi.fn(()=>true),lookup:vi.fn(()=>owner as typeof owner|null),inbox:vi.fn(async()=>true),issue:vi.fn(),
    main:watchMain(registry.getDatabase(),ws,verify)};
  const ask=(issued:number,patch:object={})=>
    mergeFrame({instance:"test",workstream:ws,generation:1},merge,"approval",{owner,pr:17,nonce,issued,...patch});
  return {merge,ask};
}
async function challenge(verify?:Parameters<typeof start>[0]){
  const h=start(verify);
  await pause();
  const issued=Date.now();
  return {...h,issued,read:(patch:object={})=>h.ask(issued,patch)};
}

it("accepts either answer from either chat",async()=>{
  const h=await challenge();
  expect(await h.read()).toEqual({});
  for(const chat of ["idea","main"])for(const [line,decision] of [[approve,"approved"],[deny,"denied"]] as const){
    write("idea");write("main");
    write(chat,codex(line,h.issued));
    expect(await h.read(),chat+" "+decision).toMatchObject({decision,at:h.issued,id:"m"+h.issued});
  }
  expect(h.merge.inbox).not.toHaveBeenCalled();
});

it("reads a Claude Main with the same sender rules, including the notice shape",async()=>{
  registry.updateWorkstream(ws,{mainAgentId:agents[host]!});
  const h=await challenge();
  const notice="<system-reminder>\nAuto-fix is on.\n</system-reminder>\n\n";
  write(host,claude([{type:"text",text:notice},{type:"text",text:approve}],h.issued));
  expect(await h.read()).toMatchObject({decision:"approved"});
  for(const patch of [{entrypoint:"cli"},{origin:{kind:"peer"}},{isSidechain:true},{isMeta:true}]){
    write(host,claude(approve,h.issued,patch));
    expect(await h.read(),JSON.stringify(patch)).toEqual({});
  }
});

it("lets a decline win over an approval in the other chat, in both orders",async()=>{
  const h=await challenge();
  await pause();
  for(const [yes,no] of [["idea","main"],["main","idea"]] as const)for(const [first,second] of [[0,1],[1,0]] as const){
    write(yes,codex(approve,h.issued+first));
    write(no,codex(deny,h.issued+second));
    expect(await h.read(),no+" declines at "+second).toMatchObject({decision:"denied"});
  }
});

it("refuses relayed, quoted and malformed Main lines and a wrong PR, code or time",async()=>{
  const h=await challenge();
  for(const row of [codex(approve,h.issued,"agent"),codex("[Agent Manager message from codex-app:next]\n"+approve,h.issued),
    codex("Quoted: "+approve,h.issued),codex(approve+"\n"+approve,h.issued),codex("Approve #17 "+nonce,h.issued),codex("`"+approve+"`",h.issued),
    codex("approve #18 "+nonce,h.issued),codex("approve #17 "+"0".repeat(16),h.issued),codex(approve,h.issued-1),codex(approve,h.issued+60_000)]){
    write("main",row);
    expect(await h.read(),JSON.stringify(row)).toEqual({});
  }
  write("main",codex(approve,h.issued));
  for(const patch of [{pr:18},{nonce:"0".repeat(16)},{nonce:"short"},{issued:h.issued+1000}])
    expect(await h.read(patch),JSON.stringify(patch)).toEqual({});
  expect(await h.read()).toMatchObject({decision:"approved"});
  // An archived chat or a spawned child is not the primary Desktop chat.
  codexDb.exec("update threads set archived=1 where id='main'");
  expect(await h.read()).toEqual({});
  codexDb.exec("update threads set archived=0;insert into thread_spawn_edges values('main')");
  expect(await h.read()).toEqual({});
});

it("never lets a request name the Main and never reads another chat",async()=>{
  const h=await challenge();
  for(const chat of ["next","foreign"])write(chat,codex(approve,h.issued));
  expect(await h.read({main:{workstream:ws,agent:agents.next,threadId:"next",since:0},threadId:"next"})).toEqual({});
  h.merge.main=watchMain(registry.getDatabase(),other,()=>true);
  await pause();
  const later=Date.now();
  write("foreign",codex(approve,later));
  expect(h.merge.main()).toMatchObject({workstream:other,threadId:"foreign"});
  expect(await h.ask(later)).toEqual({});
});

it("refuses a challenge issued before the rule was active in this server",async()=>{
  const issued=Date.now()-1000;
  const h=start();
  write("main",codex(approve,Date.now()));
  expect(await h.ask(issued)).toEqual({});
  write("idea",codex(approve,Date.now()));
  expect(await h.ask(issued)).toMatchObject({decision:"approved"});
});

it("refuses a replaced Main and a challenge older than the current binding, also after a switch back",async()=>{
  const h=await challenge();
  write("main",codex(approve,h.issued));
  registry.updateWorkstream(ws,{name:"Agent Manager",mainAgentId:agents.main!});
  expect(await h.read()).toMatchObject({decision:"approved"}); // Same Main, so the binding goes on.
  await pause();
  registry.updateWorkstream(ws,{mainAgentId:agents.next!});
  write("next",codex(approve,h.issued));
  expect(await h.read()).toEqual({});
  registry.updateWorkstream(ws,{mainAgentId:agents.main!});
  expect(await h.read()).toEqual({});
  await pause();
  const later=Date.now();
  write("main",codex(approve,later));
  expect(await h.ask(later)).toMatchObject({decision:"approved"});
});

it("starts a new binding when the Main chat is rebound, ended, removed or changed by another connection",async()=>{
  const db=registry.getDatabase(),row="where id='"+agents.main+"'";
  for(const [name,change] of [
    ["rebound",()=>{db.exec("update agents set external_id='x' "+row);db.exec("update agents set external_id='main' "+row);}],
    ["ended",()=>{db.exec("update agents set ended_at=5 "+row);db.exec("update agents set ended_at=null "+row);}],
    ["removed",()=>{registry.removeThread(ws,agents.main!);registry.addThread(ws,agents.main!);registry.updateWorkstream(ws,{mainAgentId:agents.main!});}],
    ["outside",()=>{const out=new DatabaseSync(join(home,"registry.db"));out.exec("update workstreams set created_at=created_at+1");out.close();}],
  ] as const){
    const h=await challenge();
    write("main",codex(approve,h.issued));
    expect(await h.read(),name).toMatchObject({decision:"approved"});
    await pause();
    change();
    expect(await h.read(),name).toEqual({});
  }
  const h=await challenge();
  write("main",codex(approve,h.issued));
  db.exec("update agents set ended_at=5 "+row);
  expect(await h.read()).toEqual({});
});

it("drops Main evidence when the Main changes during the read, and all evidence when the owner does",async()=>{
  const h=await challenge();
  const live=h.merge.main;
  const swap=(change:object|null)=>{
    let n=0;
    h.merge.main=()=>{const m=live();return n++?(change && m?{...m,...change}:null):m;};
  };
  for(const change of [null,{agent:"x"},{threadId:"next"},{since:1},{workstream:other}]){
    write("idea");write("main",codex(approve,h.issued));
    swap(change);
    expect(await h.read(),JSON.stringify(change)).toEqual({});
    write("idea",codex(approve,h.issued));
    swap(change);
    expect(await h.read(),JSON.stringify(change)).toMatchObject({decision:"approved"});
  }
  h.merge.main=live;
  write("main",codex(approve,h.issued));
  for(const next of [null,{...owner,generation:3},{...owner,agent:"x"},{...owner,threadId:"next"},{...owner,workstream:other}]){
    h.merge.lookup.mockReturnValueOnce(owner).mockReturnValueOnce(next);
    expect(await h.read(),JSON.stringify(next)).toEqual({});
    h.merge.lookup.mockReturnValueOnce(next);
    expect(await h.read(),JSON.stringify(next)).toEqual({});
  }
  h.merge.current.mockReturnValue(false);
  expect(await h.read()).toEqual({});
});

it("keeps the Idea answer when the Main is missing, unverified, unreadable or broken",async()=>{
  const verify=vi.fn(()=>false);
  const h=await challenge(verify);
  write("main",codex(approve,h.issued));
  expect(await h.read()).toEqual({});
  expect(verify).toHaveBeenCalledWith(ws,agents.main,"main");
  write("idea",codex(approve,h.issued));
  expect(await h.read()).toMatchObject({decision:"approved"});
  verify.mockImplementation(()=>{throw Error("fixture");});
  expect(await h.read()).toMatchObject({decision:"approved"});
  verify.mockReturnValue(true);
  rmSync(logs.main!);
  expect(await h.read()).toMatchObject({decision:"approved"});
  registry.updateWorkstream(ws,{mainAgentId:null});
  expect(await h.read()).toMatchObject({decision:"approved"});
});

it("leaves the stored registry schema unchanged",()=>{
  const db=registry.getDatabase(),schema=()=>db.prepare("select type,name,sql from main.sqlite_master order by 1,2").all();
  const before=schema(),version=db.prepare("pragma schema_version").get();
  watchMain(db,ws,()=>true);
  expect(schema()).toEqual(before);
  expect(db.prepare("pragma schema_version").get()).toEqual(version);
});

it("never types an answer line into a Codex chat, where the log would show it as the user's",async()=>{
  const rpc=vi.fn(async(method:string)=>method==="thread/read"?{thread:{id:"main",status:{type:"idle"}}}:{turn:{id:"t"}});
  const send=(text:string)=>submitLoadedChat(rpc as unknown as Parameters<typeof submitLoadedChat>[0],"main",text);
  for(const text of [approve,deny,"승인 #17 "+nonce,"거절 #17 "+nonce,"\n "+approve+" \r\n"])expect(await send(text),text).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
  for(const text of ["Please review PR #17","[Agent Manager]\n"+approve])expect(await send(text)).toBe(true);
});
