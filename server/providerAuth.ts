import { placeIndex } from "../shared/places.ts";
import type { ProviderUsage, Snapshot, TranscriptProvider } from "../shared/types.ts";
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
  pane: string;
  wsId: string;
  name: string;
  since: number;
  lastOutcomeAt: number;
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

export class WorkerAuthEvidence {
  private failures = new Map<string, RuntimeFailure>();
  private sources = new Map<string, WorkerOrigin>();

  observe(provider: TranscriptProvider, id: string, record: Record<string, unknown>, now: number): void {
    const session = provider + ":" + id;
    const source = this.sources.get(session);
    if (!source || record.isSidechain === true || record.isMeta === true) return;
    if (provider === "claude" && record.sessionId !== id) return;
    // An index backfill, replay, or reused pane cannot report a failure for a
    // session that was not observed in this workstream at the event timestamp.
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
    if (!Number.isFinite(at) || at < source.since || at > now || at < source.lastOutcomeAt) return;
    const reason = runtimeFailure(provider, record);
    if (reason) {
      if (source.lastOutcomeAt === at) return;
      source.lastOutcomeAt = at;
      this.failures.set(session, { provider, at, reason, origin: source });
    } else if (successfulProviderMessage(provider, record)) {
      source.lastOutcomeAt = at;
      this.failures.delete(session);
    }
  }

  usage(s: PlacesSnapshot, readings: ProviderUsage[], now: number): ProviderUsage[] {
    const places = placeIndex(s.agents, s.workstreams ?? [], s.ideas ?? [], s.boardSeats ?? []);
    const sources = new Map<string, WorkerOrigin>();
    const seen = new Set<string>();
    for (const agent of s.agents) {
      const pane = livePaneOf(agent);
      if (agent.source !== "herdr" || !pane || !agent.herdr?.agentSession) continue;
      const key = agent.kind + ":" + agent.herdr.agentSession;
      if (seen.has(key)) {
        sources.delete(key);
        continue;
      }
      seen.add(key);
      const place = places.of(agent);
      if (place.kind !== "worker") continue;
      const previous = this.sources.get(key);
      sources.set(key, previous?.pane === pane && previous.wsId === place.ws.id ? previous : {
        pane, wsId: place.ws.id, name: place.ws.name, since: now, lastOutcomeAt: -1,
      });
    }
    this.sources = sources;
    if (!this.failures.size) return readings;
    const newest = new Map<string, RuntimeFailure>();
    for (const [session, failure] of this.failures) {
      const reading = readings.find(u => u.provider === failure.provider);
      if (reading && !reading.authError && reading.windows.length && (reading.updatedAt ?? 0) > failure.at) {
        this.failures.delete(session);
        continue;
      }
      if ((newest.get(failure.provider)?.at ?? 0) <= failure.at) newest.set(failure.provider, failure);
    }
    return readings.map(u => {
      const failure = newest.get(u.provider);
      if (!failure) return u;
      const { pane, name } = failure.origin;
      return { ...u, authError: `${u.provider}: ${failure.reason} (source: pane ${pane}, workstream ${name})` };
    });
  }

  forWorker(s: Snapshot, wsId: string, pane: string): { provider: string; reason: string } | null {
    const agent = s.agents.find(a => !a.stopped && livePaneOf(a) === pane);
    if (!agent) return null;
    const key = agent.kind + ":" + agent.herdr?.agentSession;
    const failure = this.failures.get(key);
    if (!failure || failure.origin !== this.sources.get(key) || failure.origin.wsId !== wsId) return null;
    return { provider: failure.provider, reason: `${failure.reason} (workstream ${failure.origin.name})` };
  }
}
