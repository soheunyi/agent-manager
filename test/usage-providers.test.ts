import { afterEach, beforeEach, expect, it } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { TokenUsage, usageReport } from "../server/tokenUsage.ts";
import { UsageFiles } from "../server/usageFiles.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const sid="01234567-89ab-cdef-0123-456789abcdef";
const other="01234567-89ab-cdef-0123-456789abcdea";
const now=Date.UTC(2025,0,1);
const stamp=new Date(now+1000).toISOString();
const json=(x:unknown)=>JSON.stringify(x)+"\n";
const agy={type:"PLANNER_RESPONSE",source:"MODEL",status:"DONE",created_at:stamp,step_index:0,
  input_tokens:3,cache_read_tokens:90,output_tokens:5,content:"private reply",thinking:"private thinking"};
const codex={type:"event_msg",timestamp:stamp,payload:{type:"token_count",info:{
  total_token_usage:{input_tokens:200,output_tokens:20},
  last_token_usage:{input_tokens:30,cached_input_tokens:21,output_tokens:4}}}};
const worker=(kind:string,id=sid):AgentView=>({...herdrView("p"+id,kind,id),id:"worker"+id,ideaId:"ws",
  session:{product:kind==="agy"?"agy-cli":kind,id}});
const app=view({id:"app",key:"desktop",source:"agy-app",kind:"agy",app:{id:other,model:null},ideaId:"idea"});
function snapshot(agents:AgentView[],generatedAt=now):Snapshot {
  return {generatedAt,agents,health:[{source:"registry",ok:true,error:null,count:1}],
    workstreams:[{id:"ws",name:"Example",mainId:null,threadIds:["app"]}]};
}

let home:string, file:string, tracker:TokenUsage;
let verified:boolean;
beforeEach(()=>{
  home=realpathSync(mkdtempSync(join(tmpdir(),"native-usage-")));
  file=join(home,"usage.db");
  verified=true;
  tracker=new TokenUsage(file,{home,second:(agent,id)=>verified && agent==="worker"+sid && id===sid});
});
afterEach(()=>{tracker.close();rmSync(home,{recursive:true,force:true});});
function report(){
  const db=new DatabaseSync(file,{readOnly:true});
  try { return usageReport(db,now,now+60_000); } finally { db.close(); }
}
function log(cli:boolean,id:string,content:string){
  const path=join(home,".gemini",cli?"antigravity-cli":"antigravity","brain",id,".system_generated","logs","transcript.jsonl");
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,content);
  return path;
}
function second(header=sid){
  const dir=join(home,".codex-second");
  const path=join(dir,"sessions","2025","01","01","rollout-test-"+sid+".jsonl");
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,json({type:"session_meta",payload:{id:header}})+json(codex)+json(codex));
  const db=new DatabaseSync(join(dir,"state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT,rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES (?,?)").run(sid,path);
  db.close();
  return path;
}
const scan=()=>tracker.scanNative(()=>now+5000);

it("counts AGY Desktop and CLI independently, tolerates rewrites and skips non-model and malformed usage", async()=>{
  const path=log(true,sid,json(agy)+json(agy)+"{bad}\n"+json({...agy,step_index:1,status:"RUNNING"})+
    json({...agy,step_index:2,input_tokens:-1})+json({...agy,step_index:3,type:"CHECKPOINT",source:"SYSTEM"})+
    json({...agy,step_index:4,created_at:new Date(now-1000).toISOString()}));
  log(false,other,json(agy));
  tracker.refresh(snapshot([worker("agy"),app]));
  await Promise.all([scan(),scan()]);
  expect(report()).toMatchObject([
    {provider:"agy",role:"idea",requests:1,cache_read:90,input:3,output:5,cache_write:null},
    {provider:"agy",role:"worker",requests:1,excluding_cache_reads:8},
  ]);
  writeFileSync(path,json(agy)+json({...agy,step_index:1}).trim());
  await scan();
  expect(report()[1]?.requests).toBe(1);
  appendFileSync(path,"\n");
  await scan();
  expect(report()[1]?.requests).toBe(2);
  for(const word of [sid,other,"private reply","private thinking"]) expect(readFileSync(file).toString()).not.toContain(word);
});

it("separates verified second Codex usage from primary without counting primary replays",async()=>{
  second();
  tracker.refresh(snapshot([worker("codex"),worker("codex",other)]));
  tracker.record("codex",sid,{...codex,payload:{...codex.payload,info:{...codex.payload.info,
    total_token_usage:{input_tokens:333,output_tokens:30}}}},now+5000);
  tracker.record("codex",other,codex,now+5000);
  await scan();
  await scan();
  expect(report()).toMatchObject([
    {provider:"codex",account:"primary",role:"worker",requests:1,observed_minutes:1},
    {provider:"codex",account:"second",role:"worker",requests:1,input:9,cache_read:21,output:4,observed_minutes:1},
  ]);
});

it.each(["unverified","wrong header","symlink","duplicate"])("rejects a %s secondary source",async reason=>{
  const path=second(reason==="wrong header"?other:sid);
  if(reason==="symlink"){
    const copy=join(home,"other");
    writeFileSync(copy,readFileSync(path));
    rmSync(path);
    symlinkSync(copy,path);
  }
  verified=reason!=="unverified";
  const a=worker("codex");
  tracker.refresh(snapshot(reason==="duplicate"?[a,{...a,key:"duplicate",id:"other"}]:[a]));
  await scan();
  expect(report().every(r=>r.requests===null)).toBe(true);
});

it("retains AGY CLI usage through a verified stop and rejects later steps",async()=>{
  log(true,sid,json(agy)+json({...agy,step_index:1,created_at:new Date(now+3000).toISOString()}));
  const a={...worker("agy"),status:"working" as const};
  tracker.refresh(snapshot([a]));
  tracker.refresh(snapshot([{...a,herdr:undefined,status:"stopped",
    stopped:{paneId:"p"+sid,agentSession:sid,stoppedAt:now+2000}}],now+4000));
  await scan();
  expect(report()).toMatchObject([{provider:"agy",role:"worker",interrupted_runs:1,requests:1}]);
});

it("does not follow a transcript outside its home or an invalid conversation ID",async()=>{
  const path=log(false,other,json(agy));
  const bad=log(false,sid,"");
  rmSync(bad);
  symlinkSync(path,bad);
  const files=new UsageFiles(home);
  expect(await files.rows("agy-app",sid,now)).toEqual([]);
  expect(await files.rows("agy-app","../"+other,now)).toEqual([]);
});

it("reads only complete secondary events through a long rollout and a split append",async()=>{
  const path=second();
  const update=json({...codex,payload:{...codex.payload,info:{...codex.payload.info,total_token_usage:{input_tokens:333,output_tokens:33}}}});
  appendFileSync(path,json({type:"other",data:"x".repeat(300000)})+update.slice(0,-15));
  tracker.refresh(snapshot([worker("codex")]));
  await scan();
  expect(report()[0]?.requests).toBe(1);
  appendFileSync(path,update.slice(-15));
  await scan();
  expect(report()[0]?.requests).toBe(2);
});

it("keeps an unbound AGY worker's first step after discovery and ignores a conflicting desktop claim",async()=>{
  log(true,sid,json(agy));
  tracker.refresh(snapshot([]));
  tracker.assigned({...herdrView("p"+sid,"agy"),id:"worker"+sid,sessionUnknown:true},"ws",now+1,[],"ws");
  tracker.refresh(snapshot([worker("agy")],now+2000));
  await scan();
  expect(report()[0]).toMatchObject({provider:"agy",requests:1});
  log(true,sid,json(agy)+json({...agy,step_index:1,created_at:new Date(now+3500).toISOString()}));
  tracker.refresh(snapshot([worker("agy"),{...app,app:{id:sid,model:null}}],now+3000));
  await scan();
  expect(report().find(r=>r.role==="worker")?.requests).toBe(1);
});
