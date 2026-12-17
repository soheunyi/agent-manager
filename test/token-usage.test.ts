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

it.each([false,true])("buffers only early usage proven by the assigned agent and pane, stopped=%s",stopped=>{
  setup();
  const a={...herdrView("new","claude"),id:"fresh",sessionUnknown:true};
  tracker.assigned(a,"ws",now+1,[a],"ws");
  const emit=(at:number,id:string)=>{
    const r=response(at);
    r.sessionId="fresh-session";
    r.message.id=id;
    tracker.record("claude",r.sessionId,r,now+10);
  };
  emit(now,"old");
  emit(now+2,"first");
  tracker.refresh({...snapshot(now+10),agents:[{...a,ideaId:"ws"}]});
  const s=snapshot(now+11);
  s.agents.push({...herdrView("new","claude","fresh-session"),id:a.id,ideaId:"ws",
    session:{product:"claude",id:"fresh-session"},
    ...(stopped ? {herdr:undefined,stopped:{paneId:"new",agentSession:"fresh-session",stoppedAt:now+6}}:{})});
  tracker.refresh(s);
  const late=response(now+4);
  late.sessionId="fresh-session";
  tracker.record("claude",late.sessionId,late,now+12);
  late.message.id="after";
  late.timestamp=new Date(now+9).toISOString();
  tracker.record("claude",late.sessionId,late,now+12);
  expect(report().find(r=>r.provider==="claude")?.requests).toBe(stopped?2:3);
});
it("fences old polls across assignment, equal timestamps and reversed clocks",()=>{
  setup();
  const early=tracker.beginPoll();
  const stale={...snapshot(now+2),agents:[]};
  tracker.assigned({...herdrView("fresh","codex","new"),id:"fresh"},"ws",now+2,[]);
  tracker.refresh(stale,early);
  tracker.record("codex","new",codex(now+3),now+3);
  expect(report().find(r=>r.provider==="codex" && r.role==="worker")?.requests).toBe(1);
  const older=tracker.beginPoll();
  tracker.refresh(snapshot(now+5));
  tracker.refresh({...stale,generatedAt:now+5},older);
  tracker.refresh(stale);
  tracker.record("codex","secret-id",codex(now+6),now+6);
  expect(report().find(r=>r.role==="main")?.requests).toBe(1);
});
it("refuses conflicting native identities at assignment",()=>{
  setup();
  tracker.assigned({...herdrView("fresh","codex","raw"),id:"fresh",session:{product:"codex",id:"other"}},"ws",now,[]);
  tracker.record("codex","raw",codex(),now+2);
  expect(report().every(r=>r.requests===null)).toBe(true);
});

it.each(["assigned","poll","pending"])("keeps delayed samples through a verified exit (%s)",source=>{
  setup();
  const live={...herdrView("p2","codex","fast"),id:"fast-worker",ideaId:"ws"};
  if (source==="assigned") tracker.assigned(live,"ws",now+1,[live],"ws");
  else {
    if (source==="pending") tracker.assigned({...live,herdr:{...live.herdr!,agentSession:null},sessionUnknown:true},"ws",now+1,[],"ws");
    tracker.refresh({...snapshot(now+3),agents:[live]});
  }
  const stopped={...live,herdr:undefined,stopped:{paneId:"p2",agentSession:"fast",stoppedAt:now+6}};
  tracker.refresh({...snapshot(now+10),agents:[stopped]});
  tracker.refresh({...snapshot(now+20),agents:[]});
  const emit=(at:number,read:number)=>tracker.record("codex","fast",codex(now+at,100+at),now+read);
  emit(0,4000);
  emit(4,4000);
  emit(6,4000);
  emit(7,4000);
  emit(5,30_007);
  expect(report().find(r=>r.provider==="codex" && r.role==="worker")?.requests).toBe(2);
});

it("preserves earlier usage on warm reuse but starts a new interval across workstreams",()=>{
  setup();
  tracker.assigned(claude,"ws",now+10,[claude]);
  tracker.record("claude","cli-session",response(now+2),now+15);
  tracker.assigned(claude,"other",now+20,[claude]);
  const stale=response(now+17);
  stale.message.id="stale";
  tracker.record("claude","cli-session",stale,now+25);
  expect(report().filter(r=>r.provider==="claude")).toMatchObject([{ws:"ws",requests:1}]);
});

it.each(["agent","pane","timestamp","collision"])("rejects unverified exits (%s)",reason=>{
  setup();
  const stopped={...claude,herdr:undefined,id:reason==="agent"?"different":claude.id,
    stopped:{paneId:reason==="pane"?"other":"p",agentSession:"cli-session",stoppedAt:now+(reason==="timestamp"?11:5)}};
  tracker.refresh({...snapshot(now+10),agents:reason==="collision"?[stopped,{...stopped,id:"second"}]:[stopped]});
  tracker.record("claude","cli-session",response(),now+12);
  expect(report().find(r=>r.provider==="claude")?.requests).toBeNull();
});

it.each(["working","done"] as const)("marks a verified stop after %s even without a sample",status=>{
  setup();
  tracker.refresh({...snapshot(now+1),agents:[{...claude,status}]});
  const stopped={...claude,herdr:undefined,stopped:{paneId:"p",agentSession:"cli-session",stoppedAt:now+5}};
  tracker.refresh({...snapshot(now+6),agents:[stopped]});
  tracker.refresh({...snapshot(now+7),agents:[stopped]});
  expect(report().find(r=>r.provider==="claude")).toMatchObject({
    interrupted_runs:status==="working"?1:0, requests:null,
  });
  tracker.record("claude","cli-session",response(now+3),now+8);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    expect(db.prepare("SELECT interrupted FROM worker_stops s JOIN requests r ON s.session=r.session AND r.at BETWEEN s.started AND s.at").all())
      .toMatchObject([{interrupted:status==="working"?1:0}]);
  } finally { db.close(); }
});

it.each(["idle","done","working","blocked"] as const)("uses the first resolved worker state %s for interruption tracking",status=>{
  setup();
  const fresh={...herdrView("p2","claude"),id:"pending",ideaId:"ws",sessionUnknown:true};
  tracker.assigned(fresh,"ws",now+1,[fresh],"ws");
  const live={...herdrView("p2","claude","resolved"),id:fresh.id,ideaId:"ws",status};
  tracker.refresh({...snapshot(now+2),agents:[live]});
  const stopped={...live,status:"stopped" as const,herdr:undefined,
    stopped:{paneId:"p2",agentSession:"resolved",stoppedAt:now+3}};
  tracker.refresh({...snapshot(now+4),agents:[stopped]});
  expect(report().find(r=>r.provider==="claude")?.interrupted_runs).toBe(
    status==="idle" || status==="done" ? 0 : 1);
});
