// Process-local measurements only. A dispatch is an assignment, not evidence that a prompt
// arrived. Measure the first observed working interval independently of coordinator delivery.
import type { AgentView, Snapshot, TranscriptProvider } from "../shared/types.ts";
import { tokenMatches } from "./auth.ts";
import { herdrProduct, livePaneOf } from "./snapshot.ts";

const LIMIT = 256;
const MAX_GAP_MS = 30_000;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

interface Sample {
  at: number;
  inputIncludingCache: number;
  cacheRead: number | null;
  output: number;
}

/** The latest request sample in the observed session. Never sum cumulative or replayed events. */
export function requestSample(provider: TranscriptProvider, id: string, record: Record<string, unknown>): Sample | null {
  if (typeof record.timestamp !== "string" || record.isSidechain || record.isMeta || record.isApiErrorMessage) return null;
  const at = Date.parse(record.timestamp);
  if (!count(at)) return null;
  if (provider === "codex") {
    const p = record.payload;
    if (record.type !== "event_msg" || !object(p) || p.type !== "token_count" || !object(p.info)) return null;
    const u = p.info.last_token_usage;
    if (!object(u) || !count(u.input_tokens) || !count(u.output_tokens)) return null;
    const cache = u.cached_input_tokens;
    if (cache !== undefined && (!count(cache) || cache > u.input_tokens)) return null;
    return { at, inputIncludingCache: u.input_tokens, cacheRead: cache ?? null, output: u.output_tokens };
  }
  const m = record.message;
  if (record.type !== "assistant" || record.sessionId !== id || !object(m) || m.model === "<synthetic>") return null;
  const u = m.usage;
  if (!object(u) || !count(u.input_tokens) || !count(u.output_tokens)) return null;
  const read = u.cache_read_input_tokens;
  const write = u.cache_creation_input_tokens;
  if (!count(read) || !count(write)) return null;
  const input = u.input_tokens + read + write;
  return count(input) ? { at, inputIncludingCache: input, cacheRead: read, output: u.output_tokens } : null;
}

type State = "waiting" | "working" | "quiet" | "blocked" | "stopped" | "superseded" | "unverified" | "gap";
interface Observation {
  sequence: number;
  agentId: string;
  workstreamId: string;
  provider: string;
  assignedAt: number;
  lastSeen: number;
  firstWorkingAt: number | null;
  observedWorkingMs: number | null;
  state: State;
  sessionSample: Sample | null;
}
interface Binding {
  observation: Observation;
  pane: string;
  session: string | null;
  order: number;
  idea: string;
}

function session(a: AgentView) {
  const id = a.session?.id;
  const raw = a.stopped?.agentSession ?? a.herdr?.agentSession;
  return a.source === "herdr" && !a.sessionUnknown && id && a.session?.product === herdrProduct(a.kind) &&
    (id === raw || (a.kind === "codex" && raw == null)) ? a.kind + ":" + id : null;
}

function unbound(a: AgentView) {
  return a.source === "herdr" && !a.session && a.herdr?.agentSession == null && !a.stopped;
}

export class WorkerMetrics {
  private order = 0;

  /** Capture before async collection. Delivery order and wall-clock order are independent. */
  beginPoll() { return ++this.order; }

  private readonly rows: Observation[] = [];
  private readonly active = new Map<string, Binding>();
  private readonly sessions = new Map<string, Binding>();
  private sequence = 0;
  private readonly startedAt = Date.now();

  private close(b: Binding, state: State): void {
    b.observation.state = state;
    if (state === "gap" || state === "unverified") b.observation.sessionSample = null;
    this.active.delete(b.observation.agentId);
    if (b.session && this.sessions.get(b.session) === b) this.sessions.delete(b.session);
  }

  assigned(a: AgentView, workstreamId: string, idea: string, now: number): void {
    const prior = this.active.get(a.id);
    if (prior) this.close(prior, "superseded");
    const observation: Observation = { sequence: ++this.sequence, agentId: a.id, workstreamId,
      provider: a.kind, assignedAt: now, lastSeen: now, firstWorkingAt: null, observedWorkingMs: null,
      state: "waiting", sessionSample: null };
    this.rows.push(observation);
    if (this.rows.length > LIMIT) {
      const oldest = this.rows.shift()!;
      const evicted = this.active.get(oldest.agentId);
      if (evicted?.observation === oldest) this.close(evicted, "gap");
    }
    const pane = livePaneOf(a);
    const sid = session(a);
    if (!a.id || !pane || (!sid && !unbound(a))) { observation.state = "unverified"; return; }
    const other = sid && this.sessions.get(sid);
    if (other) {
      this.close(other, "unverified");
      observation.state = "unverified";
      return;
    }
    const binding = { observation, pane, session: sid, idea, order: ++this.order };
    this.active.set(a.id, binding);
    if (sid) this.sessions.set(sid, binding);
  }

  interrupt(order = this.beginPoll()): void {
    for (const b of this.active.values()) if (order >= b.order) this.close(b, "gap");
  }

  refresh(s: Snapshot, order = this.beginPoll()): void {
    if (!this.active.size) return;
    const now = s.generatedAt;
    const healthy = ["herdr", "registry"].every(source => s.health.some(h => h.source === source && h.ok));
    const byId = new Map(s.agents.map(a => [a.id, a]));
    const owners = new Map<string, number>();
    for (const a of s.agents) {
      if (a.source !== "herdr") continue;
      const raw = a.stopped?.agentSession ?? a.herdr?.agentSession;
      for (const id of new Set([raw, a.session?.id])) {
        if (!id) continue;
        const key = a.kind + ":" + id;
        owners.set(key, (owners.get(key) ?? 0) + 1);
      }
    }
    for (const b of this.active.values()) {
      if (order <= b.order) continue;
      b.order = order;
      const r = b.observation;
      const a = byId.get(r.agentId);
      if (!healthy || now < r.lastSeen || now - r.lastSeen > MAX_GAP_MS) {
        this.close(b, "gap");
        continue;
      }
      if (!a || a.kind !== r.provider || (a.stopped?.paneId ?? livePaneOf(a)) !== b.pane || a.ideaId !== b.idea ||
          (!a.stopped && s.agents.some(other => other !== a && livePaneOf(other) === b.pane))) {
        this.close(b, "unverified");
        continue;
      }
      const sid = session(a);
      // A worker can exit before the CLI acquires its first session. After the
      // stable ID, pane, provider and idea checks, the stopped row is sufficient.
      if (!b.session && a.stopped && !a.session && a.stopped.agentSession == null &&
          a.stopped.stoppedAt >= r.assignedAt && a.stopped.stoppedAt <= now) {
        r.lastSeen = now;
        this.close(b, "stopped");
        continue;
      }
      if (!b.session && unbound(a) && a.dispatch) {
        r.lastSeen = now;
        if (a.status === "blocked" || a.status === "stopped") this.close(b, a.status);
        else if (now - r.assignedAt >= MAX_GAP_MS) this.close(b, "unverified");
        continue;
      }
      if (!sid || owners.get(sid) !== 1 || (b.session && sid !== b.session) ||
          (this.sessions.has(sid) && this.sessions.get(sid) !== b) ||
          (!b.session && now - r.assignedAt >= MAX_GAP_MS)) {
        this.close(b, "unverified");
        continue;
      }
      if (!b.session) {
        b.session = sid;
        this.sessions.set(sid, b);
      }
      r.lastSeen = now;
      if (a.stopped || a.status === "stopped") this.close(b, "stopped");
      else if (!a.dispatch) this.close(b, "unverified");
      else if (a.status === "blocked") this.close(b, "blocked");
      else if (a.status === "working") {
        r.firstWorkingAt ??= now;
        r.state = "working";
      } else if (a.status === "idle" || a.status === "done") {
        if (r.firstWorkingAt !== null) {
          r.observedWorkingMs = now - r.firstWorkingAt;
          this.close(b, "quiet");
        } else if (now - r.assignedAt >= MAX_GAP_MS) this.close(b, "unverified");
      } else this.close(b, "unverified");
    }
  }

  record(provider: TranscriptProvider, id: string, record: Record<string, unknown>, now: number): void {
    if (!this.sessions.size) return;
    const r = this.sessions.get(provider + ":" + id)?.observation;
    if (!r || r.firstWorkingAt === null || now < r.lastSeen) return;
    const usage = requestSample(provider, id, record);
    if (!usage || usage.at < r.firstWorkingAt || usage.at > now || now - r.lastSeen > MAX_GAP_MS) return;
    if (!r.sessionSample || usage.at > r.sessionSample.at) r.sessionSample = usage;
  }

  report() {
    return { startedAt: this.startedAt, capacity: LIMIT, assignments: this.sequence,
      rows: this.rows.slice().reverse() };
  }
}

// Local desktop only. Do not accept an EventSource query token or send this in a phone snapshot.
export function workerMetricsRoute(metrics: WorkerMetrics, url: URL, method: string,
                                   authorization: string | undefined, token: string) {
  if (url.pathname !== "/api/worker-runs") return null;
  if (!authorization?.startsWith("Bearer ") || !tokenMatches(token, authorization.slice(7).trim())) {
    return { status: 401, body: { error: "unauthorized" } };
  }
  if (method !== "GET") return { status: 405, body: { error: "method not allowed" } };
  return { status: 200, body: metrics.report() };
}
