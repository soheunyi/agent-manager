// Local observation only. Keep role attribution separate from dispatch and billing.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { placeIndex } from "../shared/places.ts";
import { resolveExplicitTranscriptSession } from "../shared/triage.ts";
import type { AgentView, Snapshot, TranscriptProvider } from "../shared/types.ts";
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
  return { at,key,cacheRead,write,input:inputIncludingCache-cacheRead-write,output };
}

function identity(a: AgentView) {
  if (a.stopped || a.status === "stopped" || a.key.startsWith("machine:")) return null;
  if (a.source === "herdr" && a.kind === "codex" && !a.herdr?.agentSession &&
      a.session?.product === "codex" && a.session.id) return "codex:" + a.session.id;
  return resolveExplicitTranscriptSession(a).sessionId;
}

type Binding = { ws: string; role: string; since: number };

export class TokenUsage {
  private db: DatabaseSync;
  private bindings = new Map<string, Binding>();
  private lastPoll = 0;
  private lastCleanup = 0;
  private seen = new Set<string>();
  private insert;
  private observe;
  constructor(file: string) {
    const db = this.db = new DatabaseSync(file);
    try {
      db.exec(`
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS requests(
          key TEXT PRIMARY KEY, at INTEGER, ws TEXT, provider TEXT, role TEXT,
          input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS request_time ON requests(at);
        CREATE TABLE IF NOT EXISTS observations(
          bucket INTEGER, ws TEXT, provider TEXT, role TEXT, at INTEGER,
          PRIMARY KEY(bucket,ws,provider,role)
        ) STRICT;
      `);
      this.insert = db.prepare("INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?,?,?,?,?)");
      this.observe = db.prepare("INSERT OR IGNORE INTO observations VALUES(?,?,?,?,?)");
    } catch (e) { db.close(); throw e; }
  }

  // A short worker can finish before the first post-dispatch snapshot.
  assigned(agent: AgentView, ws: string, now: number, agents: AgentView[]) {
    const id = identity(agent);
    if (!id || agent.source !== "herdr" || agent.sessionUnknown || !agent.id ||
        agents.some(other => other.key !== agent.key && identity(other) === id)) return;
    this.bindings.set(id,{ws,role:"worker",since:now});
  }

  refresh(s: Snapshot) {
    const now = s.generatedAt;
    const bucket = Math.floor(now/60_000);
    if (bucket !== Math.floor(this.lastPoll/60_000)) this.seen.clear();
    const previous = this.bindings;
    this.bindings = new Map();
    if (!s.health.some(h=>h.source==="registry" && h.ok)) return;
    const places = placeIndex(s.agents,s.workstreams ?? [],s.ideas ?? []);
    const claims = new Map<string,number>();
    for (const a of s.agents) {
      const id = identity(a);
      if (id) claims.set(id,(claims.get(id) ?? 0)+1);
    }
    for (const a of s.agents) {
      if (a.stopped || a.status === "stopped" || a.key.startsWith("machine:")) continue;
      const place = places.of(a);
      if (place.kind !== "main" && place.kind !== "idea" && place.kind !== "worker") continue;
      const ws = place.ws.id;
      const role = place.kind === "idea" && !a.ideaId ? "thread" : place.kind;
      const provider = a.kind;
      if (!["codex","claude","agy"].includes(provider)) continue;
      const group = JSON.stringify([ws,provider,role]);
      if (!this.seen.has(group)) {
        this.observe.run(bucket,ws,provider,role,now);
        this.seen.add(group);
      }
      const id = identity(a);
      if (!id || claims.get(id) !== 1 || a.sessionUnknown || !id.startsWith(provider + ":")) continue;
      if (a.source === "herdr" && a.session && id !== provider + ":" + a.session.id) continue;
      const old = previous.get(id);
      const same = old?.ws === ws && old.role === role && now-this.lastPoll <= 30_000;
      this.bindings.set(id,{ws,role,since:same ? old.since : now});
    }
    this.lastPoll = now;
    if (now - this.lastCleanup >= DAY) {
      this.db.prepare("DELETE FROM requests WHERE at < ?").run(now-90*DAY);
      this.db.prepare("DELETE FROM observations WHERE bucket < ?").run(bucket-90*1440);
      this.lastCleanup = now;
    }
  }

  record(provider: TranscriptProvider,id: string,record: Record<string,unknown>,now: number) {
    const owner = this.bindings.get(provider + ":" + id);
    if (!owner || now-this.lastPoll > 30_000) return;
    const m = measurement(provider,id,record);
    if (!m || m.at < owner.since || m.at > now) return;
    this.insert.run(m.key,m.at,owner.ws,provider,owner.role,m.input,m.cacheRead,m.write,m.output);
  }

  close() { this.db.close(); }
}

// A row without a sample is unknown, even if the session was visible throughout.
export function usageReport(db: DatabaseSync, from: number, until: number) {
  if (!count(from) || !count(until) || until<=from) throw Error("Invalid usage interval");
  return db.prepare(`
    WITH source AS (
      SELECT ws,provider,role,1 AS samples,0 AS polls,input,cache_read,cache_write,output
        FROM requests WHERE at>=? AND at<?
      UNION ALL
      SELECT ws,provider,role,0,1,NULL,NULL,NULL,NULL FROM observations WHERE at>=? AND at<?
    )
    SELECT ws,provider,role,sum(polls) AS observed_minutes, nullif(sum(samples),0) AS requests,
           sum(input) AS input, sum(cache_read) AS cache_read,
           CASE WHEN provider='claude' THEN sum(cache_write) END AS cache_write,
           sum(output) AS output, sum(input+cache_write+output) AS excluding_cache_reads
    FROM source GROUP BY ws,provider,role ORDER BY ws,provider,role
  `).all(from,until,from,until);
}
