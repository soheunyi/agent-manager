import { placeIndex } from "../shared/places.ts";
import type { AgentView, ProviderUsage, Snapshot, TranscriptProvider } from "../shared/types.ts";
import { livePaneOf } from "./snapshot.ts";
import { AgyUsageCache, authErrorOf, ClaudeUsageCache, claudeUsage, CODEX_SESSIONS_DIR, readAgyUsage, readCodexUsage, runAgyUsage, runClaudeUsage } from "./usage.ts";

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function usageCommandAuthError(provider: string, stdout: string): string | null {
  let result: unknown;
  try {
    result = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!object(result)) return null;
  const error = result.error;
  if (object(error) && (error.type === "authentication_error" || error.code === "unauthorized" || error.status === 401)) {
    return `${provider}: usage request rejected authentication`;
  }
  const message = object(error) ? error.message : error;
  if (typeof message === "string") {
    const reason = authErrorOf(provider, message);
    if (reason) return reason;
  }
  if (result.is_error !== true && result.type !== "error") return null;
  return authErrorOf(provider, typeof result.result === "string" ? result.result : "");
}

// Keep the authenticated command outcome with its own reason. An unparseable
// successful reading may affect quota display but cannot exclude a provider.
export function createVerifiedUsageReader(claude = runClaudeUsage, agy = runAgyUsage) {
  const errors = new Map<string, string | null>();
  function command(provider: string, run: () => Promise<string>) {
    return async () => {
      try {
        const stdout = await run();
        errors.set(provider, usageCommandAuthError(provider, stdout));
        return stdout;
      } catch (err) {
        // A channel-aware runner supplies its decision on a rejected command.
        const reason = err instanceof Error && "authError" in err
          ? (typeof err.authError === "string" ? err.authError : null)
          : authErrorOf(provider, err instanceof Error ? err.message : String(err));
        errors.set(provider, reason);
        throw err;
      }
    };
  }
  const claudeCache = new ClaudeUsageCache(command("claude", claude));
  const agyCache = new AgyUsageCache(command("agy", agy));
  return (now: number): ProviderUsage[] => [
    claudeUsage(now, claudeCache), readCodexUsage(CODEX_SESSIONS_DIR, now), readAgyUsage(now, agyCache),
  ].map(u => {
    const reason = errors.get(u.provider);
    return { ...u, authError: reason ? `${reason} (source: ${u.provider} /usage command)` : null };
  });
}

interface WorkerOrigin {
  agentId: string;
  pane: string;
  wsId: string;
  name: string;
  since: number;
  until: number;
}

interface RuntimeFailure {
  provider: TranscriptProvider;
  at: number;
  reason: string;
  origin: WorkerOrigin;
}

function runtimeFailure(provider: TranscriptProvider, record: Record<string, unknown>): string | null {
  if (provider === "claude") {
    if (record.type !== "assistant" || record.isApiErrorMessage !== true) return null;
    if (record.error === "authentication_failed") return "Claude CLI rejected authentication";
    if (object(record.apiError) && record.apiError.status === 401) return "Claude API returned HTTP 401";
    return null;
  }
  const p = record.payload;
  if (record.type !== "event_msg" || !object(p) || p.type !== "error") return null;
  const info = p.codex_error_info ?? p.codexErrorInfo;
  if (info === "unauthorized") return "Codex reported an unauthorized request";
  if (object(info)) {
    for (const [kind, detail] of Object.entries(info)) {
      if (/^(httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|responseTooManyFailedAttempts)$/i.test(kind.replaceAll("_", "")) &&
          object(detail) && (detail.httpStatusCode ?? detail.http_status_code) === 401) return "Codex API returned HTTP 401";
    }
  }
  return null;
}

function successfulProviderMessage(provider: TranscriptProvider, record: Record<string, unknown>): boolean {
  if (provider === "claude") {
    const message = record.message;
    return record.type === "assistant" && !record.isApiErrorMessage && object(message) &&
      message.type === "message" && typeof message.model === "string" && message.model !== "<synthetic>";
  }
  const payload = record.payload;
  if (record.type !== "event_msg" || !object(payload)) return false;
  return payload.type === "agent_message" || (payload.type === "item_completed" && object(payload.item) &&
    String(payload.item.type).toLowerCase() === "agentmessage");
}

type PlacesSnapshot = Pick<Snapshot, "agents" | "workstreams" | "ideas" | "boardSeats">;

// Only registry-finalized worker identities can own transcript outcomes. A Codex
// pane's raw daemon hook may carry a different pane's thread ID.
function sessionKey(agent: AgentView): string | null {
  const session = agent.session;
  return agent.source === "herdr" && agent.id && !agent.sessionUnknown && session?.product === agent.kind && session.id
    ? session.product + ":" + session.id : null;
}

interface Outcome {
  session: string;
  provider: TranscriptProvider;
  at: number;
  reason: string | null;
}

export class WorkerAuthEvidence {
  private failures = new Map<string, RuntimeFailure>();
  private healthyReadingAt = new Map<string, number>();
  private recoveredAt = new Map<string, number>();
  private sources = new Map<string, WorkerOrigin>();
  // Includes unassigned panes. A null owner marks a collision.
  private owners = new Map<string, string | null>();
  private pending = new Map<string, Outcome>();
  private lastRefreshAt: number;

  constructor(startedAt = Date.now()) {
    this.lastRefreshAt = startedAt;
  }

  observe(provider: TranscriptProvider, id: string, record: Record<string, unknown>, now: number): void {
    if (record.isSidechain === true || record.isMeta === true || (provider === "claude" && record.sessionId !== id)) return;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    if (!Number.isFinite(at) || at > now) return;
    const session = provider + ":" + id;
    const source = this.sources.get(session);
    if (at < (source?.since ?? this.lastRefreshAt)) return;
    const reason = runtimeFailure(provider, record);
    if (!reason && !successfulProviderMessage(provider, record)) return;
    const outcome = { session, provider, at, reason };
    if (source) {
      this.apply(outcome, source);
    } else {
      // The indexer advances its cursor independently of worker discovery.
      // Keep at most the latest rejection and success per session for this poll.
      const key = (reason ? "failure:" : "success:") + session;
      if ((this.pending.get(key)?.at ?? -1) <= at) this.pending.set(key, outcome);
    }
  }

  private apply(outcome: Outcome, source: WorkerOrigin) {
    const { session, provider, at, reason } = outcome;
    if (at < source.since || at > source.until || at <= (this.recoveredAt.get(provider) ?? -1)) return;
    if (reason) {
      if (at >= (this.healthyReadingAt.get(provider) ?? 0) && at > (this.failures.get(session)?.at ?? -1)) {
        this.failures.set(session, { provider, at, reason, origin: source });
      }
    } else {
      this.recoveredAt.set(provider, at);
      for (const [key, failure] of this.failures) {
        if (failure.provider === provider && failure.at <= at) this.failures.delete(key);
      }
    }
  }

  usage(s: PlacesSnapshot, readings: ProviderUsage[], now: number): ProviderUsage[] {
    const places = placeIndex(s.agents, s.workstreams ?? [], s.ideas ?? [], s.boardSeats ?? []);
    const sources = new Map<string, WorkerOrigin>();
    const owners = new Map<string, string | null>();
    for (const agent of s.agents) {
      const key = sessionKey(agent);
      if (!key) continue;
      const previous = this.sources.get(key);
      if (owners.has(key)) {
        owners.set(key, null);
        sources.delete(key);
        continue;
      }
      owners.set(key, agent.id);
      const place = places.of(agent);
      const pane = livePaneOf(agent) ?? agent.stopped?.paneId;
      if (!pane || place.kind !== "worker") continue;
      if (previous && previous.agentId === agent.id && previous.wsId === place.ws.id && previous.pane === pane) {
        previous.until = agent.stopped?.stoppedAt ?? Infinity;
        sources.set(key, previous);
      } else if (!agent.stopped || agent.stopped.stoppedAt >= this.lastRefreshAt) {
        // A newly discovered session can have started since the previous poll.
        // Never extend an ambiguous binding or a different owner's interval backwards.
        const dispatchedAt = agent.dispatch?.at;
        let since = now;
        if (!this.owners.has(key)) {
          since = Math.max(this.lastRefreshAt, dispatchedAt ?? 0);
        } else if (this.owners.get(key) === agent.id && dispatchedAt !== undefined && dispatchedAt >= this.lastRefreshAt) {
          // Dispatch refreshes the unassigned pane, records its assignment,
          // then prompts it. The registry timestamp bounds the first response.
          since = dispatchedAt;
        }
        sources.set(key, { agentId: agent.id, pane, wsId: place.ws.id, name: place.ws.name, since, until: agent.stopped?.stoppedAt ?? Infinity });
      }
    }
    this.sources = sources;
    this.owners = owners;
    this.lastRefreshAt = now;
    for (const [key, outcome] of this.pending) {
      const source = sources.get(outcome.session);
      if (source) this.apply(outcome, source);
      // A record indexed while this snapshot was being collected can belong
      // to a worker that will first appear in the next snapshot.
      if (source || outcome.at < now) this.pending.delete(key);
    }

    for (const reading of readings) {
      if (!reading.authError && reading.windows.length && reading.updatedAt != null) {
        this.healthyReadingAt.set(reading.provider, Math.max(reading.updatedAt, this.healthyReadingAt.get(reading.provider) ?? 0));
      }
    }
    const newest = new Map<string, RuntimeFailure>();
    for (const [session, failure] of this.failures) {
      if ((this.healthyReadingAt.get(failure.provider) ?? 0) > failure.at) {
        this.failures.delete(session);
        continue;
      }
      if ((newest.get(failure.provider)?.at ?? 0) <= failure.at) newest.set(failure.provider, failure);
    }
    if (!newest.size) return readings;
    return readings.map(u => {
      const failure = newest.get(u.provider);
      if (!failure) return u;
      const { pane, name } = failure.origin;
      return { ...u, authError: `${u.provider}: ${failure.reason} (source: pane ${pane}, workstream ${name})` };
    });
  }

  forWorker(s: Snapshot, wsId: string, ref: string, stoppedAgentId?: string): { provider: string; reason: string } | null {
    let failure: RuntimeFailure | undefined;
    if (stoppedAgentId) {
      failure = [...this.failures.values()].find(f => f.origin.agentId === stoppedAgentId && f.origin.wsId === wsId);
    } else {
      const live = s.agents.find(a => livePaneOf(a) === ref);
      const key = live && sessionKey(live);
      if (!key) return null;
      failure = this.failures.get(key);
      if (!failure || failure.origin !== this.sources.get(key) || failure.origin.agentId !== live.id || failure.origin.pane !== ref) return null;
    }
    if (!failure || failure.origin.wsId !== wsId) return null;
    return { provider: failure.provider, reason: `${failure.reason} (pane ${failure.origin.pane}, workstream ${failure.origin.name})` };
  }
}
