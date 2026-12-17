import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { TokenUsage, usageReport } from "../server/tokenUsage.ts";
import { herdrView, view } from "./helpers.ts";
import type { Snapshot } from "../shared/types.ts";

const now = Date.UTC(2026,11,17);
const app = view({key:"app",id:"a",kind:"codex",source:"codex-app",app:{id:"secret-id",model:null}});
const claude = {...herdrView("p","claude","cli-session"),id:"w",ideaId:"ws"};
const agy = view({key:"agy",id:"i",source:"agy-app",kind:"agy",ideaId:"idea"});
function snapshot(generatedAt=now): Snapshot {
  return { generatedAt, agents:[app,claude,agy],
    workstreams:[{id:"ws",name:"Example",mainId:"a",threadIds:["a","i"]}],
    health:[{source:"registry",count:3,error:null,ok:true}] };
}
function codex(at=now+1,total=100) {
  return {type:"event_msg", timestamp:new Date(at).toISOString(),payload:{type:"token_count",info:{
    total_token_usage:{input_tokens:total,output_tokens:40},
    last_token_usage:{input_tokens:10,cached_input_tokens:8,output_tokens:3},
  }}};
}
function response(at=now+2) {
  return {type:"assistant",sessionId:"cli-session",timestamp:new Date(at).toISOString(),
    message:{id:"private-msg",content:"private text",usage:{
      input_tokens:2,cache_read_input_tokens:7,cache_creation_input_tokens:3,output_tokens:4}}};
}
let dir: string;
let tracker: TokenUsage;
let file: string;
function setup() {
  dir = mkdtempSync(join(tmpdir(),"usage-test-"));
  file = join(dir,"registry.db.usage.db");
  tracker = new TokenUsage(file);
  tracker.refresh(snapshot());
}
afterEach(()=>{ tracker.close(); rmSync(dir,{recursive:true,force:true}); });
function report(from=now,until=now+60_000) {
  const db = new DatabaseSync(file,{readOnly:true});
  try { return usageReport(db,from,until); } finally { db.close(); }
}
it("counts request samples once across repeated counters, Claude blocks, restarts and replay",()=>{
  setup();
  tracker.record("codex","secret-id",codex(),now+2);
  tracker.record("claude","cli-session",response(),now+2);
  tracker.close();
  const raw = readFileSync(file).toString();
  for (const s of ["secret-id","private-msg","private text","cli-session"]) expect(raw).not.toContain(s);
  tracker = new TokenUsage(file);
  tracker.refresh(snapshot(now+3));
  tracker.record("codex","secret-id",codex(now+4),now+4);
  tracker.record("codex","secret-id",codex(now+5,110),now+5);
  tracker.record("claude","cli-session",response(now+4),now+5);
  expect(report()).toMatchObject([
    {provider:"agy",role:"idea",requests:null,output:null,observed_minutes:1},
    {provider:"claude",role:"worker",requests:1,input:2,cache_read:7,cache_write:3,output:4,excluding_cache_reads:9},
    {provider:"codex",role:"main",requests:2,input:4,cache_read:16,cache_write:null,output:6,excluding_cache_reads:10},
  ]);
  expect(report(now+1,now+2)).toMatchObject([{provider:"codex",requests:1}]);
});
it("ignores stale, ambiguous, invalid and pre-binding records",()=>{
  setup();
  const record=(at:number,t=at)=>tracker.record("codex","secret-id",codex(at),t);
  record(now-10,now);
  record(now+1,now);
  record(now+31_000);
  const invalid=codex();
  invalid.payload.info.last_token_usage.cached_input_tokens=50;
  tracker.record("codex","secret-id",invalid,now+2);
  const ambiguous=snapshot(now+3);
  ambiguous.agents.push({...app,key:"shadow",id:"b"});
  tracker.refresh(ambiguous);
  record(now+4);
  tracker.refresh({...snapshot(now+5),health:[]});
  record(now+6);
  expect(report().every(r=>r.requests===null)).toBe(true);
});
it("retains attribution across role changes, never assigns older backlog to the new role",()=>{
  setup();
  tracker.record("codex","secret-id",codex(),now+1);
  const next=snapshot(now+5);
  next.agents=[{...app,ideaId:"idea"}];
  next.workstreams![0]!.mainId=null;
  tracker.refresh(next);
  tracker.record("codex","secret-id",codex(now+4,110),now+6);
  tracker.record("codex","secret-id",codex(now+6,120),now+6);
  expect(report().filter(r=>r.provider==="codex")).toMatchObject([{role:"idea",requests:1},{role:"main",requests:1}]);
  tracker.refresh(snapshot(now+91*86_400_000));
  expect(report()).toEqual([]);
});
it("reports two adjacent windows with no invented zero for a missing interval",()=>{
  setup();
  tracker.record("codex","secret-id",codex(),now+1);
  const data=execFileSync(process.execPath,["scripts/token-usage.ts","--json","--workstream","ws",
    "--hours","1","--until",new Date(now+3600000).toISOString()],
    {env:{...process.env,AM_REGISTRY:join(dir,"registry.db")},encoding:"utf8"});
  const [previous,current]=JSON.parse(data);
  expect(previous.rows).toEqual([]);
  expect(current.rows.find((r:{provider:string})=>r.provider==="codex").requests).toBe(1);
});

it("captures a short worker before the next poll, including a resolved Codex identity",()=>{
  setup();
  const worker={...herdrView("p2","codex"),id:"early",session:{product:"codex",id:"resolved"}};
  tracker.assigned(worker,"ws",now+1,[worker]);
  tracker.record("codex","resolved",codex(now+2),now+2);
  expect(report().find(r=>r.provider==="codex" && r.role==="worker")).toMatchObject({requests:1,output:3});
});
