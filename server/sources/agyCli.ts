// Reads Antigravity CLI conversation summaries from ~/.gemini/antigravity-cli/conversation_summaries.db.
// Read-only: never writes to the database. A plain read-only open uses the CLI's existing -wal and -shm files.

import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { AgentView } from "../../shared/types.ts";
import type { RegistryRow } from "../registry.ts";

export const AGY_CLI_SUMMARIES_DB = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db");
export const AGY_CLI_CACHE_TTL_MS = 5000;
const MIN_REAL_TIME = Date.UTC(2020, 0, 1);

export interface AgyCliSummary {
  title: string | null;
  lastActivityAt: number | null;
}

interface RawSummaryRow {
  conversation_id?: unknown;
  title?: unknown;
  last_modified_time?: unknown;
}

/** Parses `last_modified_time` defensively (ISO/SQLite datetime string or finite epoch ms). */
export function parseAgyCliTimestamp(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  // An empty chat has the placeholder "0001-01-01 ...", which Date.parse reads as 2001. Treat old times as unknown.
  return Number.isFinite(ms) && ms >= MIN_REAL_TIME ? ms : null;
}

/**
 * Opens the file read only. A plain read-only open sees the newest chats, which the CLI may still hold in the
 * -wal file. immutable=1 ignores the -wal file, so it is only the fallback for when the plain open fails
 * (as it does for the Antigravity app's file, see agyApp.ts).
 */
function openReadOnly(dbPath: string): DatabaseSync {
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true });
  }
}

/** Reads all conversation summaries from `dbPath` in immutable read-only mode. Throws on DB/schema failure. */
export function readAgyCliSummariesFromDb(dbPath = AGY_CLI_SUMMARIES_DB): Map<string, AgyCliSummary> {
  const db = openReadOnly(dbPath);
  try {
    const cols = new Set(
      (db.prepare("pragma table_info(conversation_summaries)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has("conversation_id")) throw new Error("conversation_summaries table missing conversation_id");
    const titleCol = cols.has("title") ? ", title" : "";
    const timeCol = cols.has("last_modified_time") ? ", last_modified_time" : "";
    const rows = db
      .prepare(`select conversation_id${titleCol}${timeCol} from conversation_summaries`)
      .all() as unknown as RawSummaryRow[];

    const out = new Map<string, AgyCliSummary>();
    for (const r of rows) {
      if (typeof r.conversation_id !== "string" || !r.conversation_id) continue;
      const title = typeof r.title === "string" && r.title.trim() !== "" ? r.title.trim() : null;
      const lastActivityAt = parseAgyCliTimestamp(r.last_modified_time);
      out.set(r.conversation_id, { title, lastActivityAt });
    }
    return out;
  } finally {
    db.close();
  }
}

export interface AgyCliSummaryReader {
  read: (ids: readonly string[], now: number) => Map<string, AgyCliSummary>;
}

/**
 * Cached reader for `conversation_summaries.db`.
 * Both successes and failures are cached for `ttlMs` (default 5s) so DB reads occur at most once per 5s.
 * On failure, logs the diagnostic once per error episode and returns an empty map.
 */
export function createAgyCliReader(
  dbPath = AGY_CLI_SUMMARIES_DB,
  ttlMs = AGY_CLI_CACHE_TTL_MS,
  logError: (msg: string) => void = (msg) => console.error(msg),
): AgyCliSummaryReader {
  let lastAttemptAt: number | null = null;
  let cached = new Map<string, AgyCliSummary>();
  let lastLoggedError: string | null = null;

  return {
    read(ids: readonly string[], now: number): Map<string, AgyCliSummary> {
      const wanted = ids.filter(Boolean);
      if (wanted.length === 0) return new Map();

      if (lastAttemptAt === null || now - lastAttemptAt >= ttlMs) {
        lastAttemptAt = now;
        try {
          cached = readAgyCliSummariesFromDb(dbPath);
          lastLoggedError = null;
        } catch (err) {
          cached = new Map();
          const msg = `agy-cli summaries unavailable (${dbPath}): ${err instanceof Error ? err.message : String(err)}`;
          if (lastLoggedError !== msg) {
            lastLoggedError = msg;
            logError(msg);
          }
        }
      }

      const out = new Map<string, AgyCliSummary>();
      for (const id of wanted) {
        const hit = cached.get(id);
        if (hit) out.set(id, hit);
      }
      return out;
    },
  };
}

/**
 * Enriches live `herdr` `agy` views with conversation `title` and `lastActivityAt`
 * using the session retained by `matchHerdr` (`rows.get(a.key)?.agent_session`).
 */
export function enrichAgyCliViews(
  agents: readonly AgentView[],
  rows: ReadonlyMap<string, Pick<RegistryRow, "agent_session">>,
  readSummaries: (ids: readonly string[]) => Map<string, AgyCliSummary>,
): AgentView[] {
  const sessionOf = (a: AgentView): string | null => {
    if (a.source !== "herdr" || a.kind !== "agy" || !a.herdr || a.stopped) return null;
    return rows.get(a.key)?.agent_session ?? a.herdr.agentSession ?? null;
  };

  const ids = [...new Set(agents.map(sessionOf).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return [...agents];

  const summaries = readSummaries(ids);
  if (summaries.size === 0) return [...agents];

  return agents.map((a) => {
    const sid = sessionOf(a);
    if (!sid) return a;
    const summary = summaries.get(sid);
    if (!summary) return a;
    return {
      ...a,
      ...(summary.title !== null ? { title: summary.title } : {}),
      ...(summary.lastActivityAt !== null ? { lastActivityAt: summary.lastActivityAt } : {}),
    };
  });
}
