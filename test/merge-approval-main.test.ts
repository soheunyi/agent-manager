import {afterEach,beforeEach,expect,it,vi} from "vitest";
import {mkdtempSync,mkdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {submitLoadedChat} from "../server/codexDirect.ts";
import {watchMain} from "../server/mergeApproval.ts";
import {Registry} from "../server/registry.ts";
import {view} from "./helpers.ts";

const nonce="ab1234567890abcd",approve="approve #17 "+nonce,deny="decline #17 "+nonce;
const cli="11111111-2222-3333-4444-555555555555",host="local_66666666-7777-8888-9999-000000000000";
const agy="99999999-8888-4777-8666-555555555555";
let home:string,registry:Registry,codexDb:DatabaseSync,logs:Record<string,string>;
let ws:string,other:string,agents:Record<string,string>;

const pause=()=>new Promise(resolve=>setTimeout(resolve,5));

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
  }
  logs[host]=join(home,".claude/projects/p",cli+".jsonl");
  writeFileSync(join(desktop,host+".json"),JSON.stringify({sessionId:host,cliSessionId:cli,cwd:"/p"}));
  const rows=registry.reconcile([...chats.map(id=>view({key:"codex-app:"+id,source:"codex-app",kind:"codex"})),
    view({key:"claude-app:"+host,source:"claude-app",kind:"claude"}),
    view({key:"agy-app:"+agy,source:"agy-app",kind:"agy"})],1,true);
  agents=Object.fromEntries([...chats.map(id=>[id,rows.get("codex-app:"+id)!.id]),
    [host,rows.get("claude-app:"+host)!.id],[agy,rows.get("agy-app:"+agy)!.id]]);
  ws=registry.createWorkstream("Agent Manager",agents.main!).id;
  other=registry.createWorkstream("Other",agents.foreign!).id;
  for(const id of ["idea","next",host,agy])registry.addThread(ws,agents[id]!);
});
afterEach(()=>{codexDb.close();registry.close();vi.unstubAllEnvs();rmSync(home,{recursive:true,force:true});});

it("tracks the current Main across Codex, Claude and Antigravity",()=>{
  const main=watchMain(registry.getDatabase(),ws,()=>true);
  expect(main()).toMatchObject({workstream:ws,agent:agents.main,threadId:"main"});
  registry.updateWorkstream(ws,{mainAgentId:agents[host]!});
  expect(main()).toMatchObject({workstream:ws,agent:agents[host],threadId:host});
  registry.updateWorkstream(ws,{mainAgentId:agents[agy]!});
  expect(main()).toMatchObject({workstream:ws,agent:agents[agy],threadId:"agy:"+agy});
});

it("scopes watchMain to its own workstream and never reports another workstream's chat",()=>{
  const mainWs=watchMain(registry.getDatabase(),ws,()=>true);
  const mainOther=watchMain(registry.getDatabase(),other,()=>true);
  expect(mainWs()).toMatchObject({workstream:ws,agent:agents.main,threadId:"main"});
  expect(mainOther()).toMatchObject({workstream:other,agent:agents.foreign,threadId:"foreign"});
});

it("starts watchMain since strictly after earlier timestamps",()=>{
  const before=Date.now()-1000;
  const main=watchMain(registry.getDatabase(),ws,()=>true);
  expect(main()!.since).toBeGreaterThan(before);
});

it("advances since on a replaced Main and keeps it newer after switching back",async()=>{
  const main=watchMain(registry.getDatabase(),ws,()=>true);
  await pause();
  const initial=main()!.since;
  const issued=Date.now();
  expect(initial).toBeLessThan(issued);
  registry.updateWorkstream(ws,{name:"Agent Manager",mainAgentId:agents.main!});
  expect(main()!.since).toBe(initial); // Same Main, so the binding goes on.
  await pause();
  registry.updateWorkstream(ws,{mainAgentId:agents.next!});
  expect(main()).toMatchObject({agent:agents.next,threadId:"next"});
  expect(main()!.since).toBeGreaterThan(issued);
  registry.updateWorkstream(ws,{mainAgentId:agents.main!});
  expect(main()).toMatchObject({agent:agents.main,threadId:"main"});
  expect(main()!.since).toBeGreaterThan(issued);
  await pause();
  expect(main()!.since).toBeLessThan(Date.now());
});

it("advances since when the Main chat is rebound, ended, removed or changed by another connection",async()=>{
  const db=registry.getDatabase(),row="where id='"+agents.main+"'";
  for(const [name,change] of [
    ["rebound",()=>{db.exec("update agents set external_id='x' "+row);db.exec("update agents set external_id='main' "+row);}],
    ["ended",()=>{db.exec("update agents set ended_at=5 "+row);db.exec("update agents set ended_at=null "+row);}],
    ["removed",()=>{registry.removeThread(ws,agents.main!);registry.addThread(ws,agents.main!);registry.updateWorkstream(ws,{mainAgentId:agents.main!});}],
    ["outside",()=>{const out=new DatabaseSync(join(home,"registry.db"));out.exec("update workstreams set created_at=created_at+1");out.close();}],
  ] as const){
    const main=watchMain(db,ws,()=>true);
    await pause();
    const before=Date.now();
    expect(main()!.since,name).toBeLessThan(before);
    await pause();
    change();
    expect(main()!.since,name).toBeGreaterThan(before);
  }
  const main=watchMain(db,ws,()=>true);
  db.exec("update agents set ended_at=5 "+row);
  expect(main()).toBeNull();
});

it("returns null when Main is unverified, missing or unlinked",()=>{
  const verify=vi.fn(()=>false);
  const main=watchMain(registry.getDatabase(),ws,verify);
  expect(main()).toBeNull();
  expect(verify).toHaveBeenCalledWith(ws,agents.main,"main");
  verify.mockReturnValue(true);
  expect(main()).toMatchObject({workstream:ws,agent:agents.main,threadId:"main"});
  registry.updateWorkstream(ws,{mainAgentId:null});
  expect(main()).toBeNull();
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
