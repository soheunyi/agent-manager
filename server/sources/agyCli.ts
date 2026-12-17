// Reads Antigravity CLI conversation summaries from ~/.gemini/antigravity-cli/conversation_summaries.db.
// Read-only: never writes to the database. A plain read-only open uses the CLI's existing -wal and -shm files.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { AgentView } from "../../shared/types.ts";
import type { RegistryRow } from "../registry.ts";
import { parseWorkspaceUris } from "./agyApp.ts";
import { sqliteFingerprint } from "./sqliteFreshness.ts";

export const AGY_CLI_SUMMARIES_DB = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversation_summaries.db");
export const AGY_CLI_CACHE_TTL_MS = 5000;
const MIN_REAL_TIME = Date.UTC(2020, 0, 1);

export interface AgyCliSummary {
  title: string | null;
  lastActivityAt: number | null;
  workspaceUris?: string[];
  lastUserInputTime?: number | null;
  lastUserInputStepIndex?: number | null;
}

export type AgySessionVerdict = "verified" | "rejected" | "unverified";

export interface AgySessionCheckInput {
  candidateSession: string;
  currentRow: Pick<RegistryRow, "agent_session" | "created_at"> | null;
  paneCwd: string | null;
}

interface RawSummaryRow {
  conversation_id?: unknown;
  title?: unknown;
  last_modified_time?: unknown;
  workspace_uris?: unknown;
  last_user_input_time?: unknown;
  last_user_input_step_index?: unknown;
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

function canonicalPath(p: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

function hasAgyCliAnnotation(conversationId: string, annotationsDir: string): boolean {
  if (!conversationId || path.basename(conversationId) !== conversationId || conversationId.includes("\0")) return false;
  try {
    return fs.existsSync(path.join(annotationsDir, `${conversationId}.pbtxt`));
  } catch {
    return false;
  }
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

/** Reads all conversation summaries from `dbPath` in read-only mode. Throws on DB/schema failure. */
export function readAgyCliSummariesFromDb(dbPath = AGY_CLI_SUMMARIES_DB): Map<string, AgyCliSummary> {
  const db = openReadOnly(dbPath);
  try {
    const cols = new Set(
      (db.prepare("pragma table_info(conversation_summaries)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has("conversation_id")) throw new Error("conversation_summaries table missing conversation_id");
    const titleCol = cols.has("title") ? ", title" : "";
    const timeCol = cols.has("last_modified_time") ? ", last_modified_time" : "";
    const urisCol = cols.has("workspace_uris") ? ", workspace_uris" : "";
    const luiTimeCol = cols.has("last_user_input_time") ? ", last_user_input_time" : "";
    const luiStepCol = cols.has("last_user_input_step_index") ? ", last_user_input_step_index" : "";
    const rows = db
      .prepare(`select conversation_id${titleCol}${timeCol}${urisCol}${luiTimeCol}${luiStepCol} from conversation_summaries`)
      .all() as unknown as RawSummaryRow[];

    const out = new Map<string, AgyCliSummary>();
    for (const r of rows) {
      if (typeof r.conversation_id !== "string" || !r.conversation_id) continue;
      const title = typeof r.title === "string" && r.title.trim() !== "" ? r.title.trim() : null;
      const lastActivityAt = parseAgyCliTimestamp(r.last_modified_time);
      const workspaceUris = cols.has("workspace_uris")
        ? typeof r.workspace_uris === "string"
          ? parseWorkspaceUris(r.workspace_uris)
          : []
        : undefined;
      const lastUserInputTime = cols.has("last_user_input_time") ? parseAgyCliTimestamp(r.last_user_input_time) : undefined;
      const lastUserInputStepIndex = cols.has("last_user_input_step_index")
        ? typeof r.last_user_input_step_index === "number" && Number.isFinite(r.last_user_input_step_index)
          ? r.last_user_input_step_index
          : null
        : undefined;
      out.set(r.conversation_id, {
        title,
        lastActivityAt,
        ...(workspaceUris !== undefined ? { workspaceUris } : {}),
        ...(lastUserInputTime !== undefined ? { lastUserInputTime } : {}),
        ...(lastUserInputStepIndex !== undefined ? { lastUserInputStepIndex } : {}),
      });
    }
    return out;
  } finally {
    db.close();
  }
}

export interface AgyCliSummaryReader {
  read: (ids: readonly string[], now: number) => Map<string, AgyCliSummary>;
  verify: (input: AgySessionCheckInput, now: number) => AgySessionVerdict;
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
  annotationsDir = path.join(path.dirname(dbPath), "annotations"),
): AgyCliSummaryReader {
  let lastAttemptAt: number | null = null;
  let lastFingerprint: string | null = null;
  let cached = new Map<string, AgyCliSummary>();
  let lastReadOk = false;
  let lastLoggedError: string | null = null;

  function refreshCache(now: number): void {
    if (lastAttemptAt !== null && now - lastAttemptAt < ttlMs) return;
    lastAttemptAt = now;
    const fpBefore = sqliteFingerprint(dbPath);
    if (lastReadOk && fpBefore !== null && fpBefore === lastFingerprint) return;
    try {
      cached = readAgyCliSummariesFromDb(dbPath);
      lastReadOk = true;
      lastLoggedError = null;
      const fpAfter = fpBefore !== null ? sqliteFingerprint(dbPath) : null;
      lastFingerprint = fpBefore !== null && fpBefore === fpAfter ? fpAfter : null;
    } catch (err) {
      cached = new Map();
      lastReadOk = false;
      lastFingerprint = null;
      const msg = `agy-cli summaries unavailable (${dbPath}): ${err instanceof Error ? err.message : String(err)}`;
      if (lastLoggedError !== msg) {
        lastLoggedError = msg;
        logError(msg);
      }
    }
  }

  return {
    read(ids: readonly string[], now: number): Map<string, AgyCliSummary> {
      const wanted = ids.filter(Boolean);
      if (wanted.length === 0) return new Map();

      refreshCache(now);

      const out = new Map<string, AgyCliSummary>();
      for (const id of wanted) {
        const hit = cached.get(id);
        if (hit) out.set(id, hit);
      }
      return out;
    },

    verify(input: AgySessionCheckInput, now: number): AgySessionVerdict {
      if (!input.candidateSession) return "unverified";
      refreshCache(now);
      if (!lastReadOk) return "unverified";
      const summary = cached.get(input.candidateSession);
      if (!summary) return "unverified";

      const hasPaneCwd = typeof input.paneCwd === "string" && input.paneCwd.trim() !== "";
      if (summary.workspaceUris !== undefined) {
        if (hasPaneCwd) {
          if (summary.workspaceUris.length === 0) return "rejected";
          const target = canonicalPath(input.paneCwd!);
          if (!summary.workspaceUris.some((u) => canonicalPath(u) === target)) return "rejected";
        } else if (input.currentRow?.agent_session) {
          return "rejected";
        }
      }

      const hasTitle = summary.title !== null && summary.title.trim() !== "";
      const hasAnnotation = hasAgyCliAnnotation(input.candidateSession, annotationsDir);
      const hasInteractiveInput = typeof summary.lastUserInputStepIndex === "number" && summary.lastUserInputStepIndex >= 0;
      const isInteractive = hasTitle || hasAnnotation || hasInteractiveInput;
      const candTime = Math.max(summary.lastActivityAt ?? 0, summary.lastUserInputTime ?? 0);

      if (input.currentRow?.agent_session) {
        if (!hasPaneCwd || summary.workspaceUris === undefined) return "unverified";
        if (!isInteractive) return "rejected";
        if (candTime <= 0) return "unverified";
        const cur = cached.get(input.currentRow.agent_session);
        const curTime = cur ? Math.max(cur.lastActivityAt ?? 0, cur.lastUserInputTime ?? 0) : 0;
        const baseline = Math.max(input.currentRow.created_at, curTime);
        return candTime > baseline ? "verified" : "rejected";
      }

      if (isInteractive) return candTime > 0 ? "verified" : "unverified";
      if (candTime > 0) return "rejected";
      return "unverified";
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
    const row = rows.get(a.key);
    if (row) return row.agent_session;
    return a.session?.id ?? a.herdr.agentSession ?? null;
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
