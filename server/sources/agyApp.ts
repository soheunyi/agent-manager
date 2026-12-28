// Reads Antigravity desktop app conversations from its summary database.
// The schema is private; keep all knowledge of it in this file.
// ~/.gemini/antigravity/conversation_summaries.db, table conversation_summaries.
// Rows with source CORTEX_TRAJECTORY_SOURCE_CLI come from the agy CLI, not the app; they are excluded
// (agy CLI agents that run in herdr already appear through herdr).
// Child conversations have parent_conversation_id and nesting_depth > 0.

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { AgentStatus, AgentView } from "../../shared/types.ts";
import { ACTIVE_WINDOW_MS } from "./status.ts";
import { VIEW_DEFAULTS } from "../snapshot.ts";
import { sqliteFingerprint } from "./sqliteFreshness.ts";

export const AGY_SUMMARIES_DB = path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db");

export interface AgyRow {
  conversation_id: string;
  title: string;
  status: string;
  source: string;
  workspace_uris: string;
  last_modified_time: string;
  killed: number;
  parent_conversation_id?: string;
  agent_name?: string;
  /** Antigravity project containing the conversation’s sidebar link. */
  project_id?: string | null;
}

/** Maps Antigravity run states (for example CASCADE_RUN_STATUS_IDLE) to manager states. */
export function agyStatus(raw: string): AgentStatus {
  const s = raw.replace(/^CASCADE_RUN_STATUS_/, "");
  if (s === "IDLE") return "idle";
  if (s === "RUNNING") return "working";
  if (s.includes("WAITING") || s.includes("BLOCKED")) return "blocked";
  return "unknown";
}

export function parseWorkspaceUris(json: string): string[] {
  try {
    const uris = JSON.parse(json) as unknown;
    if (!Array.isArray(uris)) return [];
    return uris
      .filter((u): u is string => typeof u === "string" && u.startsWith("file://"))
      .map((u) => fileURLToPath(u));
  } catch {
    return [];
  }
}

export function agyRowToView(row: AgyRow, now: number): AgentView {
  const last = Date.parse(row.last_modified_time);
  const raw = agyStatus(row.status);
  // An idle conversation is only "live" while recent, the same rule as the other app sources.
  const status = raw === "idle" && !Number.isNaN(last) && now - last > ACTIVE_WINDOW_MS ? "recent" : raw;
  const parent = row.parent_conversation_id || null;
  return {
    ...VIEW_DEFAULTS,
    key: `agy-app:${row.conversation_id}`,
    session: { product: "agy-app", id: row.conversation_id },
    source: "agy-app",
    kind: "agy",
    title: row.title || row.agent_name || "(untitled)",
    status,
    projects: parseWorkspaceUris(row.workspace_uris),
    lastActivityAt: Number.isNaN(last) ? null : last,
    parentKey: parent ? `agy-app:${parent}` : null,
    parentSource: parent ? "agy-parent" : null,
    app: { id: row.conversation_id, model: null, ...(row.project_id ? { projectId: row.project_id } : {}) },
  };
}

/**
 * Opens the summaries file read only. The app writes new and changed chats to the -wal file first and copies
 * them into the main file only at a checkpoint, so only a plain open sees them (a fork made a minute ago, for
 * example). A plain read-only open fails with SQLITE_CANTOPEN when the -shm file is missing (it cannot create
 * it); then immutable=1, which skips locking and ignores the -wal file, is the fallback. A read during an app
 * write can fail, and the next scan retries.
 */
export function openSummariesReadOnly(dbPath: string): DatabaseSync {
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true });
  }
}

const MAX_AGY_CACHE_ENTRIES = 16;

interface CachedAgyRows {
  fp: string;
  keepKey: string;
  rows: AgyRow[];
}

const agyRowsCache = new Map<string, CachedAgyRows>();

function filterAgyRows(rows: readonly AgyRow[], now: number, maxAgeMs: number, keep: ReadonlySet<string>): AgentView[] {
  const views = rows.map((row) => agyRowToView(row, now));
  const byKey = new Map(views.map((v) => [v.key, v]));
  // Top-level conversations: inside the age window. Children: shown when their top-level
  // ancestor is shown and they are running or inside the age window.
  const followed = (v: AgentView) => keep.has(v.app!.id);
  const fresh = (v: AgentView) => followed(v) || (v.lastActivityAt !== null && now - v.lastActivityAt <= maxAgeMs);
  const rootOf = (v: AgentView): AgentView => {
    const seen = new Set<string>();
    let cur = v;
    while (cur.parentKey && byKey.has(cur.parentKey) && !seen.has(cur.key)) {
      seen.add(cur.key);
      cur = byKey.get(cur.parentKey)!;
    }
    return cur;
  };
  return views.filter((v) => {
    if (followed(v)) return true;
    if (!v.parentKey) return fresh(v);
    const root = rootOf(v);
    return fresh(root) && (fresh(v) || v.status === "working" || v.status === "blocked");
  });
}

export function readAgyAppConversations(
  now: number,
  maxAgeMs: number,
  dbPath = AGY_SUMMARIES_DB,
  /** Native IDs of workstream threads. They are read even when older than maxAgeMs. Killed conversations stay hidden. */
  keep: ReadonlySet<string> = new Set(),
): AgentView[] {
  const keepKey = keep.size > 0 ? [...keep].sort().join("\0") : "";
  const fpBefore = sqliteFingerprint(dbPath);
  if (fpBefore !== null) {
    const hit = agyRowsCache.get(dbPath);
    if (hit && hit.fp === fpBefore && hit.keepKey === keepKey) {
      return filterAgyRows(hit.rows, now, maxAgeMs, keep);
    }
  }

  let rows: AgyRow[];
  const db = openSummariesReadOnly(dbPath);
  try {
    // project_id is missing in older Antigravity versions; select it only when the column exists.
    const cols = db.prepare("pragma table_info(conversation_summaries)").all() as { name: string }[];
    const projectCol = cols.some((c) => c.name === "project_id") ? ", project_id" : "";
    rows = db
      .prepare(
        `select conversation_id, title, status, source, workspace_uris, last_modified_time, killed,
                parent_conversation_id, agent_name${projectCol}
           from conversation_summaries
          where source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
            and killed = 0
          order by last_modified_time desc
          limit 400`,
      )
      .all() as unknown as AgyRow[];
    // Workstream conversations beyond the 400 newest rows: looked up by ID.
    const listed = new Set(rows.map((r) => r.conversation_id));
    const extra = [...keep].filter((id) => !listed.has(id));
    if (extra.length > 0) {
      rows.push(
        ...(db
          .prepare(
            `select conversation_id, title, status, source, workspace_uris, last_modified_time, killed,
                    parent_conversation_id, agent_name${projectCol}
               from conversation_summaries
              where source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
                and killed = 0
                and conversation_id in (${extra.map(() => "?").join(",")})`,
          )
          .all(...extra) as unknown as AgyRow[]),
      );
    }
  } finally {
    db.close();
  }

  const fpAfter = fpBefore !== null ? sqliteFingerprint(dbPath) : null;
  if (fpBefore !== null && fpBefore === fpAfter) {
    if (agyRowsCache.has(dbPath)) agyRowsCache.delete(dbPath);
    agyRowsCache.set(dbPath, { fp: fpAfter, keepKey, rows });
    if (agyRowsCache.size > MAX_AGY_CACHE_ENTRIES) {
      const oldest = agyRowsCache.keys().next().value;
      if (oldest !== undefined) agyRowsCache.delete(oldest);
    }
  }
  return filterAgyRows(rows, now, maxAgeMs, keep);
}

export type AgyWakeEligibility =
  | { eligible: true }
  /** `turnEnded`: only work in the background, such as a long command, keeps the chat from being fully idle. */
  | { eligible: false; reason: string; turnEnded?: true };

/**
 * Checks fresh DB state for whether `conversationId` is an idle, primary, non-killed Desktop chat.
 * Uses a plain read-only open. The immutable fallback of openSummariesReadOnly ignores the -wal file, so a
 * chat that just started a turn could still look idle.
 */
export function checkAgyConversationIdle(conversationId: string, dbPath = AGY_SUMMARIES_DB): AgyWakeEligibility {
  if (!conversationId) return { eligible: false, reason: "missing conversation ID" };
  let db: DatabaseSync;
  try {
    if (realpathSync(dbPath) !== dbPath) return { eligible: false, reason: "conversation database path is not canonical" };
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return { eligible: false, reason: "conversation database unavailable" };
  }
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    const rows = db
      .prepare(
        `select conversation_id, status, source, app_data_dir, not_fully_idle, killed, nesting_depth, parent_conversation_id
           from conversation_summaries
          where conversation_id = ?
          limit 2`,
      )
      .all(conversationId) as unknown as Array<{
        conversation_id: string;
        status: string;
        source: string;
        app_data_dir: string;
        not_fully_idle: number;
        killed: number;
        nesting_depth: number;
        parent_conversation_id: string | null;
      }>;
    const row = rows[0];
    if (rows.length !== 1 || !row || row.conversation_id !== conversationId) {
      return { eligible: false, reason: "conversation not found or ambiguous" };
    }
    if (row.source !== "" || row.app_data_dir !== "antigravity") {
      return { eligible: false, reason: "not a Desktop conversation" };
    }
    if (row.killed !== 0) {
      return { eligible: false, reason: "conversation is killed" };
    }
    if (row.nesting_depth !== 0 || (row.parent_conversation_id !== "" && row.parent_conversation_id !== null)) {
      return { eligible: false, reason: "not a primary conversation" };
    }
    if (row.status !== "CASCADE_RUN_STATUS_IDLE") return { eligible: false, reason: "conversation is not idle" };
    if (row.not_fully_idle !== 0) return { eligible: false, reason: "background work still runs", turnEnded: true };
    return { eligible: true };
  } catch {
    return { eligible: false, reason: "cannot read conversation state" };
  } finally {
    db.close();
  }
}

const run = promisify(execFile);
/** The process of the desktop app that holds its timers. The agy CLI has its own, outside this path. */
const AGY_SERVER = "/Antigravity.app/Contents/Resources/bin/language_server";

/** When the running desktop app started, from `ps -o lstart=,comm=`. Null when it does not run. */
export function agyStartIn(ps: string): number | null {
  const starts = ps.split("\n").flatMap((line) => {
    const [, start, command] = /^\s*(\w{3} +\w{3} +\d+ [\d:]{8} \d{4}) +(.+?)\s*$/.exec(line) ?? [];
    const at = command?.endsWith(AGY_SERVER) ? Date.parse(start!) : NaN;
    return Number.isNaN(at) ? [] : [at];
  });
  // An older process that was left behind holds no timer of the app that runs now.
  return starts.length > 0 ? Math.max(...starts) : null;
}

async function agyStart(): Promise<number | null> {
  const { stdout } = await run("/bin/ps", ["-axww", "-o", "lstart=,comm="], { env: { LC_ALL: "C" }, timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
  return agyStartIn(stdout);
}

/** The value of a field in a protobuf message: bytes, or a number. Undefined when it is missing or the message cannot be read. */
function protoField(message: Uint8Array | undefined, wanted: number): Uint8Array | number | undefined {
  if (!message) return undefined;
  let i = 0;
  const varint = (): number => {
    let value = 0;
    for (let scale = 1; i < message.length; scale *= 128) {
      const byte = message[i++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
    return NaN;
  };
  while (i < message.length) {
    const key = varint();
    const [field, type] = [Math.floor(key / 8), key % 8];
    let value: Uint8Array | number;
    if (type === 0) value = varint();
    else {
      const size = type === 2 ? varint() : type === 1 ? 8 : type === 5 ? 4 : NaN;
      // False for NaN too.
      if (!(i + size <= message.length)) return undefined;
      value = message.subarray(i, (i += size));
    }
    if (field === wanted) return value;
  }
  return undefined;
}
const bytes = (value: Uint8Array | number | undefined): Uint8Array | undefined => (typeof value === "number" ? undefined : value);

/** Step state of a background task that has not ended. A timer that fired or was cancelled has another one. */
const STEP_RUNNING = 2;

/**
 * Whether a timer or a repeating schedule that the app started since `appStart` is pending in a chat. Reads only the
 * tool name and the start time of its open steps, never what they say.
 */
function timerPending(chatDb: string, appStart: number): boolean {
  let db: DatabaseSync | undefined;
  try {
    // A plain open only. The immutable fallback of openSummariesReadOnly would miss that a timer has just ended.
    db = new DatabaseSync(chatDb, { readOnly: true });
    const steps = db.prepare("select metadata from steps where status = ? order by idx desc limit 100").all(STEP_RUNNING) as { metadata: Uint8Array | null }[];
    return steps.some(({ metadata }) => {
      const step = metadata ?? undefined;
      const tool = bytes(protoField(bytes(protoField(step, 4)), 2));
      const started = protoField(bytes(protoField(step, 1)), 1);
      return tool !== undefined && Buffer.from(tool).toString() === "schedule" && typeof started === "number" && started * 1000 >= appStart;
    });
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * Marks the idle chats that a timer will wake. `not_fully_idle` alone also covers commands that run in the background.
 * A timer lives in the app's process, so one from before the app started, or while it does not run, wakes nobody.
 * Anything that cannot be read leaves a chat as it was.
 */
export async function markAgyTimers(
  views: AgentView[],
  dbPath = AGY_SUMMARIES_DB,
  appStart: () => Promise<number | null> = agyStart,
): Promise<AgentView[]> {
  const idle = new Set(views.filter((v) => v.app && (v.status === "idle" || v.status === "recent")).map((v) => v.app!.id));
  if (idle.size === 0) return views;
  const waiting = new Set<string>();
  try {
    let open: string[];
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      open = (db.prepare("select conversation_id from conversation_summaries where status = 'CASCADE_RUN_STATUS_IDLE' and not_fully_idle != 0 and killed = 0")
        .all() as { conversation_id: string }[]).map((r) => r.conversation_id).filter((id) => idle.has(id) && /^[\w-]+$/.test(id));
    } finally {
      db.close();
    }
    const start = open.length > 0 ? await appStart() : null;
    if (start === null) return views;
    for (const id of open) if (timerPending(path.join(path.dirname(dbPath), "conversations", `${id}.db`), start)) waiting.add(id);
  } catch {
    return views;
  }
  return waiting.size === 0 ? views : views.map((v) => (v.app && waiting.has(v.app.id) ? { ...v, app: { ...v.app, waitsForTimer: true } } : v));
}
