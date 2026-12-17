// Local observation only. Keep role attribution separate from dispatch and billing.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { placeIndex } from "../shared/places.ts";
import { resolveExplicitTranscriptSession } from "../shared/triage.ts";
import type { AgentView, Snapshot, TranscriptProvider } from "../shared/types.ts";
import { UsageFiles, type Feed } from "./usageFiles.ts";
import { requestSample } from "./workerMetrics.ts";

const DAY = 86_400_000;
const hash = (...values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const object = (v: unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;

function measurement(provider: TranscriptProvider, id: string, record: Record<string,unknown>) {
  const sample = requestSample(provider,id,record);
  if (!sample || sample.cacheRead === null) return;
  const { at, inputIncludingCache, cacheRead, output } = sample;
  let write = 0;
  let key: string;
  if (provider === "codex") {
    const p = record.payload;
    const total = object(p) && object(p.info) && p.info.total_token_usage;
    // Rate-limit updates repeat the last request. Only use cumulative counters
    // as an identity, never as spend or as a delta across gaps in indexing.
    if (!object(total) || !count(total.input_tokens) || !count(total.output_tokens) ||
        total.input_tokens < inputIncludingCache || total.output_tokens < output) return;
    key = hash(provider,id,total.input_tokens,total.output_tokens);
  } else {
    const m = record.message;
    if (!object(m) || typeof m.id !== "string" || !m.id.trim() || !object(m.usage) ||
        !count(m.usage.cache_creation_input_tokens)) return;
    write = m.usage.cache_creation_input_tokens;
    // Claude may put each content block of one response on a separate line.
    key = hash(provider,m.id);
  }
  return { at,key,provider,session:hash(provider+':'+id),cacheRead,write,input:inputIncludingCache-cacheRead-write,output };
}

function agyMeasurement(id:string, row:Record<string,unknown>) {
  if (row.type!=="PLANNER_RESPONSE" || row.source!=="MODEL" || row.status!=="DONE" ||
      !count(row.step_index) || typeof row.created_at!=="string" ||
      !count(row.input_tokens) || !count(row.cache_read_tokens) || !count(row.output_tokens)) return;
  const at=Date.parse(row.created_at);
  if (!count(at)) return;
  // AGY reports uncached input separately. Cache reads can exceed input.
  return {at,key:hash("agy",id,row.step_index),provider:"agy" as const,session:hash("agy:"+id),
    input:row.input_tokens,cacheRead:row.cache_read_tokens,write:0,output:row.output_tokens};
}

function identity(a: AgentView) {
  if (a.stopped || a.status === "stopped" || a.key.startsWith("machine:")) return null;
  if (a.source === "herdr" && a.kind === "codex" && !a.herdr?.agentSession &&
      a.session?.product === "codex" && a.session.id) return "codex:" + a.session.id;
  if (a.source==="herdr" && a.kind==="agy" && !a.herdr?.agentSession &&
      a.session?.product==="agy-cli" && a.session.id) return "agy:"+a.session.id;
  return resolveExplicitTranscriptSession(a).sessionId;
}

type Binding = {
  ws: string; role: string; since: number; until?: number;
  feed?: Feed; agent: string; pane?: string; runStart: number; active: boolean;
};
type Pending = { ws: string; idea?: string; pane: string; provider: string; since: number };
type Sample = NonNullable<ReturnType<typeof measurement> | ReturnType<typeof agyMeasurement>>;
type NativeOptions = { home:string; second:(agent:string,session:string)=>boolean };
function channel(provider:string, feed?:Feed) {
  return feed==="second" ? "codex-second" : provider;
}
const GAP = 30_000;

function activeWorker(a: AgentView) {
  return a.status==="working" || a.status==="blocked";
}

function consistent(a: AgentView, id: string) {
  return !a.sessionUnknown && (!a.session || (a.session.product === (a.kind==="agy" ? "agy-cli" : a.kind) && id === a.kind + ":" + a.session.id));
}

export class TokenUsage {
  private db: DatabaseSync;
  private bindings = new Map<string, Binding>();
  private pending = new Map<string,Pending>();
  private early: { id: string; sample: Sample }[] = [];
  private order = 0;
  private applied = 0;
  private latest = 0;
  private lastPoll = 0;
  private lastCleanup = 0;
  private seen = new Set<string>();
  private insert;
  private observe;
  private files?: UsageFiles;
  private native?: NativeOptions;
  private reading=false;
  constructor(file: string, native?: NativeOptions) {
    this.native=native;
    if (native) this.files=new UsageFiles(native.home);
    const db = this.db = new DatabaseSync(file);
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS requests(
          key TEXT PRIMARY KEY, at INTEGER, ws TEXT, provider TEXT, role TEXT,
          input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER, session TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS worker_stops(
          session TEXT, started INTEGER, at INTEGER, ws TEXT, provider TEXT, interrupted INTEGER,
          PRIMARY KEY(session,started)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS request_time ON requests(at);
        CREATE TABLE IF NOT EXISTS observations(
          bucket INTEGER, ws TEXT, provider TEXT, role TEXT, at INTEGER,
          PRIMARY KEY(bucket,ws,provider,role)
        ) STRICT;
      `);
      this.insert = db.prepare("INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)");
      this.observe = db.prepare("INSERT OR IGNORE INTO observations VALUES(?,?,?,?,?)");
    } catch (e) { db.close(); throw e; }
  }

  private feed(a:AgentView, role:string, id:string):Feed|undefined {
    if (a.kind==="agy") {
      if (a.source==="agy-app" && a.app?.id) return "agy-app";
      if (a.source==="herdr") return "agy-cli";
    }
    if (role==="worker" && a.kind==="codex" && a.source==="herdr" &&
        this.native?.second(a.id,id.slice(6))) return "second";
  }

  async scanNative(clock=Date.now) {
    const files=this.files;
    if (!files || this.reading) return;
    this.reading=true;
    try {
      const keep=new Set<string>();
      for (const [key,b] of this.bindings) {
        if (!b.feed) continue;
        const id=key.slice(key.indexOf(":")+1);
        keep.add(b.feed+":"+id);
        const rows=await files.rows(b.feed,id,b.since);
        const owner=this.bindings.get(key);
        const now=clock();
        if (!owner || owner.feed!==b.feed || owner.agent!==b.agent || owner.ws!==b.ws ||
            owner.role!==b.role || owner.since!==b.since || now<this.lastPoll || now-this.lastPoll>GAP ||
            (owner.until!==undefined && now-owner.until>GAP)) continue;
        for (const row of rows) {
          const m=b.feed==="second" ? measurement("codex",id,row) : agyMeasurement(id,row);
          if (m && m.at<=now) this.save(owner,m);
        }
      }
      files.retain(keep);
    } finally { this.reading=false; }
  }

  private stop(id: string, b: Binding, at: number) {
    // Store the boundary even if no request has been indexed yet. A warm
    // session can span several assignments, only the last one was stopped.
    this.db.prepare("INSERT OR IGNORE INTO worker_stops VALUES(?,?,?,?,?,?)")
      .run(hash(id),b.runStart,at,b.ws,channel(id.split(":")[0]!,b.feed),Number(b.active));
    this.bindings.set(id,{...b,until:at});
  }

  beginPoll() { return ++this.order; }

  assigned(agent: AgentView, ws: string, now: number, agents: AgentView[], idea?: string) {
    if (now < this.latest || agent.source !== "herdr" || !agent.herdr?.paneId || agent.stopped ||
        !agent.id || !["codex","claude","agy"].includes(agent.kind)) return;
    this.applied = ++this.order;
    this.latest = now;
    this.pending.delete(agent.id);
    const id = identity(agent);
    if (!id && !agent.session && !agent.herdr.agentSession) {
      this.pending.set(agent.id,{ws,idea,pane:agent.herdr.paneId,provider:agent.kind,since:now});
      return;
    }
    if (!id || !consistent(agent,id) ||
        agents.some(other => other.key !== agent.key && identity(other) === id)) return;
    const feed=this.feed(agent,"worker",id);
    const prior = this.bindings.get(id);
    const reuse = prior?.ws===ws && prior.role==="worker" && prior.until===undefined &&
      prior.feed===feed && prior.agent===agent.id && prior.pane===agent.herdr.paneId && now-this.lastPoll<=GAP;
    this.bindings.set(id,{ws,role:"worker",feed,since:reuse ? prior.since : now,
      agent:agent.id,pane:agent.herdr.paneId,runStart:now,active:true});
  }

  refresh(s: Snapshot, order = this.beginPoll()) {
    const now = s.generatedAt;
    if (order <= this.applied || now < this.latest) return;
    this.applied = order;
    this.latest = now;
    const bucket = Math.floor(now/60_000);
    if (bucket !== Math.floor(this.lastPoll/60_000)) this.seen.clear();
    const previous = this.bindings;
    this.bindings = new Map();
    if (!s.health.some(h=>h.source==="registry" && h.ok)) {
      this.pending.clear();
      this.early = [];
      return;
    }
    const places = placeIndex(s.agents,s.workstreams ?? [],s.ideas ?? []);
    const claims = new Map<string,number>();
    const exits = new Map<string,AgentView|null>();
    for (const a of s.agents) {
      if (a.source==="herdr" && a.stopped?.agentSession && !a.key.startsWith("machine:")) {
        const key = a.kind+":"+a.stopped.agentSession;
        exits.set(key,exits.has(key) ? null : a);
      }
      const id = identity(a);
      if (id) claims.set(id,(claims.get(id) ?? 0)+1);
    }
    // A first request can precede session discovery. Only join it after
    // corroborating the same assignment, including an exit between polls.
    for (const [agent,p] of [...this.pending]) {
      const a = s.agents.find(v=>v.id===agent);
      this.pending.delete(agent);
      if (!a || a.source!=="herdr" || a.kind!==p.provider || now-p.since>GAP ||
          (a.stopped?.paneId ?? a.herdr?.paneId)!==p.pane ||
          (p.idea && a.ideaId!==p.idea) || s.health.some(h=>h.source==="herdr" && !h.ok)) continue;
      const place = places.of(a);
      if (place.kind!=="worker" || place.ws.id!==p.ws) continue;
      const raw = a.stopped?.agentSession ?? a.herdr?.agentSession;
      const id = a.stopped && raw ? a.kind+":"+raw : identity(a);
      if (!id && !a.stopped && !a.session && !raw) {
        this.pending.set(agent,p);
        continue;
      }
      const until = a.stopped?.stoppedAt;
      if (!id || !consistent(a,id) || (claims.get(id) ?? 0)!==(a.stopped ? 0 : 1) ||
          (until!==undefined && (until<p.since || until>now)) ||
          s.agents.some(v=>v!==a && (v.stopped?.agentSession===raw && !!raw ||
            (!a.stopped && v.herdr?.paneId===p.pane)))) continue;
      const b = {ws:p.ws,role:"worker",feed:this.feed(a,"worker",id),since:p.since,agent,pane:p.pane,runStart:p.since,
        active:until!==undefined || activeWorker(a)};
      if (until!==undefined) this.stop(id,b,until);
      else this.bindings.set(id,b);
    }
    for (const [id,b] of previous) {
      if (claims.has(id) || this.bindings.has(id)) continue;
      if (b.until!==undefined) {
        if (now-b.until<=GAP) this.bindings.set(id,b);
        continue;
      }
      const a = exits.get(id);
      if (b.role!=="worker" || !b.pane || !a?.stopped || a.id!==b.agent ||
          a.stopped.paneId!==b.pane || !consistent(a,id) || now-this.lastPoll>GAP ||
          s.health.some(h=>h.source==="herdr" && !h.ok)) continue;
      const at = a.stopped.stoppedAt;
      if (count(at) && at>=b.runStart && at<=now && now-at<=GAP) this.stop(id,b,at);
    }
    for (const a of s.agents) {
      if (a.stopped || a.status === "stopped" || a.key.startsWith("machine:")) continue;
      const place = places.of(a);
      if (place.kind !== "main" && place.kind !== "idea" && place.kind !== "worker") continue;
      const ws = place.ws.id;
      const role = place.kind === "idea" && !a.ideaId ? "thread" : place.kind;
      const provider = a.kind;
      if (!["codex","claude","agy"].includes(provider)) continue;
      const id = identity(a);
      const feed=id ? this.feed(a,role,id) : undefined;
      const source=channel(provider,feed);
      const group = JSON.stringify([ws,source,role]);
      if (!this.seen.has(group)) {
        this.observe.run(bucket,ws,source,role,now);
        this.seen.add(group);
      }
      if (!id || claims.get(id) !== 1 || a.sessionUnknown || !id.startsWith(provider + ":")) continue;
      if (a.source === "herdr" && !consistent(a,id)) continue;
      if (this.bindings.has(id)) continue;
      const old = previous.get(id);
      const same = old?.ws === ws && old.role === role && old.until === undefined && now-this.lastPoll <= GAP;
      const pane = a.herdr?.paneId;
      const continuous = same && old.feed===feed && old.agent===a.id && old.pane===pane;
      const active = activeWorker(a);
      this.bindings.set(id,{ws,role,feed,since:continuous ? old.since : now,agent:a.id,pane,active,
        runStart:continuous ? old.runStart : now});
    }
    this.early = this.early.filter(({id,sample})=>{
      const owner = this.bindings.get(id);
      if (owner && !owner.feed) this.save(owner,sample);
      return !owner && this.pending.size>0 && now-sample.at<=GAP;
    });
    this.lastPoll = now;
    if (now - this.lastCleanup >= DAY) {
      this.db.prepare("DELETE FROM worker_stops WHERE at < ?").run(now-90*DAY);
      this.db.prepare("DELETE FROM requests WHERE at < ?").run(now-90*DAY);
      this.db.prepare("DELETE FROM observations WHERE bucket < ?").run(bucket-90*1440);
      this.lastCleanup = now;
    }
  }

  record(provider: TranscriptProvider,id: string,record: Record<string,unknown>,now: number) {
    if (now < this.lastPoll || now-this.lastPoll > GAP) return;
    const key = provider + ":" + id;
    const owner = this.bindings.get(key);
    if (owner?.feed || (!owner && !this.pending.size)) return;
    const m = measurement(provider,id,record);
    if (!m || m.at > now) return;
    if (owner && (owner.until===undefined || now-owner.until<=GAP)) this.save(owner,m);
    else if (!owner && now-m.at<=GAP && this.early.length<256) this.early.push({id:key,sample:m});
  }

  private save(owner: Binding, m: Sample) {
    if (m.at < owner.since || (owner.until!==undefined && m.at>owner.until)) return;
    this.insert.run(m.key,m.at,owner.ws,channel(m.provider,owner.feed),owner.role,m.input,m.cacheRead,m.write,m.output,m.session);
  }

  close() { this.bindings.clear(); this.db.close(); }
}

// A row without a sample is unknown, even if the session was visible throughout.
export function usageReport(db: DatabaseSync, from: number, until: number) {
  if (!count(from) || !count(until) || until<=from) throw Error("Invalid usage interval");
  return db.prepare(`
    WITH source AS (
      SELECT ws,provider,role,1 AS samples,0 AS polls,0 AS interrupted,input,cache_read,cache_write,output
        FROM requests WHERE at>=? AND at<?
      UNION ALL
      SELECT ws,provider,role,0,1,0,NULL,NULL,NULL,NULL FROM observations WHERE at>=? AND at<?
      UNION ALL
      SELECT ws,provider,'worker',0,0,interrupted,NULL,NULL,NULL,NULL FROM worker_stops WHERE at>=? AND at<?
    )
    SELECT ws,CASE WHEN provider='codex-second' THEN 'codex' ELSE provider END AS provider,
           CASE provider WHEN 'codex-second' THEN 'second' WHEN 'codex' THEN 'primary' END AS account,
           role,sum(interrupted) AS interrupted_runs,sum(polls) AS observed_minutes, nullif(sum(samples),0) AS requests,
           sum(input) AS input, sum(cache_read) AS cache_read,
           CASE WHEN provider='claude' THEN sum(cache_write) END AS cache_write,
           sum(output) AS output, sum(input+cache_write+output) AS excluding_cache_reads
    FROM source GROUP BY ws,source.provider,role ORDER BY ws,source.provider,role
  `).all(from,until,from,until,from,until);
}
