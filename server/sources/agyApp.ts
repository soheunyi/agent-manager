// Reads Antigravity desktop app conversations from its summary database.
// The schema is private; keep all knowledge of it in this file.
// ~/.gemini/antigravity/conversation_summaries.db, table conversation_summaries.
// Rows with source CORTEX_TRAJECTORY_SOURCE_CLI come from the agy CLI, not the app; they are excluded
// (agy CLI agents that run in herdr already appear through herdr).

import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { AgentStatus, AgentView } from "../../shared/types.ts";
import { ACTIVE_WINDOW_MS } from "./status.ts";

export const AGY_SUMMARIES_DB = path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db");

export interface AgyRow {
  conversation_id: string;
  title: string;
  status: string;
  source: string;
  workspace_uris: string;
  last_modified_time: string;
  killed: number;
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
  return {
    key: `agy-app:${row.conversation_id}`,
    source: "agy-app",
    kind: "agy",
    title: row.title || "(untitled)",
    status,
    projects: parseWorkspaceUris(row.workspace_uris),
    lastActivityAt: Number.isNaN(last) ? null : last,
    app: { id: row.conversation_id, model: null },
  };
}

export function readAgyAppConversations(now: number, maxAgeMs: number, dbPath = AGY_SUMMARIES_DB): AgentView[] {
  // A plain read-only open fails with SQLITE_CANTOPEN on this file. immutable=1 skips locking;
  // a read during an app write can fail, and the next scan retries.
  const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `select conversation_id, title, status, source, workspace_uris, last_modified_time, killed
           from conversation_summaries
          where source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
            and killed = 0
            and nesting_depth = 0
          order by last_modified_time desc
          limit 200`,
      )
      .all() as unknown as AgyRow[];
    return rows
      .map((row) => agyRowToView(row, now))
      .filter((v) => v.lastActivityAt !== null && now - v.lastActivityAt <= maxAgeMs);
  } finally {
    db.close();
  }
}
