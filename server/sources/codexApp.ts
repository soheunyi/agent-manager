// Reads ChatGPT desktop app (Codex) threads from Codex's local state database.
// The schema is private; keep all knowledge of it in this file.
// The app writes ~/.codex/state_5.sqlite; app threads have originator "Codex Desktop"
// (or "codex_work_desktop") and thread_source "user". Guardian reviews and subagents are excluded.

import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentView } from "../../shared/types.ts";
import { appStatus } from "./status.ts";

export const CODEX_STATE_DB = path.join(os.homedir(), ".codex", "state_5.sqlite");

export const CODEX_APP_ORIGINATORS = ["Codex Desktop", "codex_work_desktop"] as const;

export interface CodexThreadRow {
  id: string;
  cwd: string;
  title: string;
  name: string | null;
  model: string | null;
  updated_at_ms: number | null;
  updated_at: number;
}

export function codexRowToView(row: CodexThreadRow, now: number): AgentView {
  // updated_at is in seconds; updated_at_ms is newer and can be null on old rows.
  const last = row.updated_at_ms ?? row.updated_at * 1000;
  return {
    key: `codex-app:${row.id}`,
    source: "codex-app",
    kind: "codex",
    title: row.name || row.title || "(untitled)",
    status: appStatus(last, now),
    projects: row.cwd ? [row.cwd] : [],
    lastActivityAt: last,
    app: { id: row.id, model: row.model },
  };
}

export function readCodexAppThreads(now: number, maxAgeMs: number, dbPath = CODEX_STATE_DB): AgentView[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const placeholders = CODEX_APP_ORIGINATORS.map(() => "?").join(",");
    const rows = db
      .prepare(
        `select id, cwd, title, name, model, updated_at_ms, updated_at
           from threads
          where archived = 0
            and thread_source = 'user'
            and originator in (${placeholders})
            and coalesce(updated_at_ms, updated_at * 1000) >= ?
          order by coalesce(updated_at_ms, updated_at * 1000) desc`,
      )
      .all(...CODEX_APP_ORIGINATORS, now - maxAgeMs) as unknown as CodexThreadRow[];
    return rows.map((row) => codexRowToView(row, now));
  } finally {
    db.close();
  }
}
