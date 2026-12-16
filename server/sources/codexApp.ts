// Reads ChatGPT desktop app (Codex) threads from Codex's local state database.
// The schema is private; keep all knowledge of it in this file.
// The app writes ~/.codex/state_5.sqlite; app threads have originator "Codex Desktop"
// (or "codex_work_desktop") and thread_source "user". Guardian reviews are excluded.
// Subagent threads are linked to their parent in thread_spawn_edges (status "open" or "closed").

import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentView } from "../../shared/types.ts";
import { appStatus } from "./status.ts";
import { VIEW_DEFAULTS } from "../snapshot.ts";

export const CODEX_STATE_DB = path.join(os.homedir(), ".codex", "state_5.sqlite");

export const CODEX_APP_ORIGINATORS = ["Codex Desktop", "codex_work_desktop"] as const;

/** Child threads below this depth are not read (guards against bad data). */
const MAX_DEPTH = 6;

export interface CodexThreadRow {
  id: string;
  cwd: string;
  title: string;
  name: string | null;
  model: string | null;
  updated_at_ms: number | null;
  updated_at: number;
  agent_nickname?: string | null;
  source?: string | null;
}

export interface CodexChildRow extends CodexThreadRow {
  parent_thread_id: string;
  edge_status: string;
}

function lastActivity(row: CodexThreadRow): number {
  // updated_at is in seconds; updated_at_ms is newer and can be null on old rows.
  return row.updated_at_ms ?? row.updated_at * 1000;
}

export function codexRowToView(row: CodexThreadRow, now: number): AgentView {
  const last = lastActivity(row);
  return {
    ...VIEW_DEFAULTS,
    key: `codex-app:${row.id}`,
    session: { product: "codex-app", id: row.id },
    source: "codex-app",
    kind: "codex",
    title: row.name || row.title || "(untitled)",
    status: appStatus(last, now),
    projects: row.cwd ? [row.cwd] : [],
    lastActivityAt: last,
    app: { id: row.id, model: row.model },
  };
}

/** Reads agent_role from the subagent source JSON: {"subagent":{"thread_spawn":{"agent_role":...}}}. */
export function codexNativeRole(source: string | null | undefined): string | null {
  if (!source) return null;
  try {
    const parsed = JSON.parse(source) as { subagent?: { thread_spawn?: { agent_role?: unknown } } };
    const role = parsed.subagent?.thread_spawn?.agent_role;
    return typeof role === "string" ? role : null;
  } catch {
    return null;
  }
}

export function codexChildToView(row: CodexChildRow, now: number): AgentView {
  const base = codexRowToView(row, now);
  const open = row.edge_status === "open";
  return {
    ...base,
    title: row.agent_nickname ? `${row.agent_nickname} · ${base.title}` : base.title,
    // A closed edge means the subagent finished. An open one is active or waiting.
    status: open ? appStatus(base.lastActivityAt, now) : "done",
    parentKey: `codex-app:${row.parent_thread_id}`,
    parentSource: "codex-spawn",
    nativeRole: codexNativeRole(row.source),
  };
}

const THREAD_COLUMNS = "t.id, t.cwd, t.title, t.name, t.model, t.updated_at_ms, t.updated_at, t.agent_nickname, t.source";

/**
 * Reads `thread_read_receipts` from Codex's SQLite DB (read-only).
 * A receipt with null/empty `first_unread_turn` marks the latest assistant turn seen (`true`);
 * a non-empty value does not (`false`). Missing table or missing row -> omitted.
 */
export function readCodexReadReceiptsFromDb(db: DatabaseSync): Map<string, boolean> {
  const out = new Map<string, boolean>();
  try {
    const rows = db
      .prepare("select thread_id, first_unread_turn from thread_read_receipts")
      .all() as unknown as Array<{ thread_id: string; first_unread_turn: string | null }>;
    for (const r of rows) {
      if (!r.thread_id) continue;
      const seen = r.first_unread_turn === null || r.first_unread_turn.trim() === "";
      out.set(r.thread_id, seen);
    }
  } catch {
    // Older Codex DBs or minimal test fixtures may lack thread_read_receipts.
  }
  return out;
}

export function readCodexReadReceipts(dbPath = CODEX_STATE_DB): Map<string, boolean> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return readCodexReadReceiptsFromDb(db);
  } finally {
    db.close();
  }
}

const relayThread = "t.thread_source = 'agent_created_thread' AND t.source = 'vscode' AND t.agent_nickname IS NULL";
const topLevel = "NOT EXISTS (SELECT 1 FROM thread_spawn_edges e WHERE e.child_thread_id = t.id)";
const desktopOrigin = `t.originator IN (${CODEX_APP_ORIGINATORS.map(() => "?").join(",")})`;

export function isCodexRelayThread(id: string, dbPath = CODEX_STATE_DB) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT 1 FROM threads t WHERE t.id = ? AND t.archived = 0
      AND ${desktopOrigin} AND ${relayThread} AND ${topLevel} LIMIT 2`).all(id, ...CODEX_APP_ORIGINATORS).length === 1;
  } finally { db.close(); }
}

// The device reporter needs top-level desktop threads only. Keep the same
// origin and archive restrictions even when looking up a waiting chat by ID.
export function readCodexReportThreads(
  now: number, age: number, lookup: ReadonlySet<string>, relay: ReadonlySet<string> = new Set(),
) {
  const db = new DatabaseSync(CODEX_STATE_DB, { readOnly: true });
  try {
    const receipts = readCodexReadReceiptsFromDb(db);
    const wanted = lookup.size ? ` OR t.id IN (${[...lookup].map(() => "?").join(",")})` : "";
    const pinned = relay.size ? ` OR (${relayThread} AND t.id IN (${[...relay].map(() => "?").join(",")}))` : "";
    const rows = db.prepare(`
      SELECT ${THREAD_COLUMNS} FROM threads t
      WHERE t.archived = 0
        AND ${desktopOrigin}
        AND ((t.thread_source = 'user' AND (coalesce(t.updated_at_ms, t.updated_at * 1000) >= ?${wanted}))${pinned})
        AND ${topLevel}
    `).all(...CODEX_APP_ORIGINATORS, now - age, ...lookup, ...relay) as unknown as CodexThreadRow[];
    return rows.map(row => {
      const view = codexRowToView(row, now);
      const seen = receipts.get(row.id);
      if (seen !== undefined) view.app!.codexReadReceiptSeen = seen;
      return view;
    });
  } finally { db.close(); }
}

export function readCodexAppThreads(
  now: number,
  maxAgeMs: number,
  dbPath = CODEX_STATE_DB,
  /** Native IDs of workstream threads. They are read even when older than maxAgeMs. Archived threads stay hidden. */
  keep: ReadonlySet<string> = new Set(),
): AgentView[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const receipts = readCodexReadReceiptsFromDb(db);
    const placeholders = CODEX_APP_ORIGINATORS.map(() => "?").join(",");
    const roots = db
      .prepare(
        `select ${THREAD_COLUMNS}
           from threads t
          where t.archived = 0
            and t.thread_source = 'user'
            and t.originator in (${placeholders})
            and coalesce(t.updated_at_ms, t.updated_at * 1000) >= ?
          order by coalesce(t.updated_at_ms, t.updated_at * 1000) desc`,
      )
      .all(...CODEX_APP_ORIGINATORS, now - maxAgeMs) as unknown as CodexThreadRow[];
    const views = roots.map((row) => codexRowToView(row, now));
    const shown = new Set(roots.map((r) => r.id));

    // Workstream threads outside the age window: looked up by ID (a short list, so the scan stays cheap).
    // A subagent thread in a workstream keeps its parent link when it has one.
    const extra = [...keep].filter((id) => !shown.has(id));
    if (extra.length > 0) {
      const rows = db
        .prepare(
          `select ${THREAD_COLUMNS}, e.parent_thread_id, e.status as edge_status
             from threads t
             left join thread_spawn_edges e on e.child_thread_id = t.id
            where t.archived = 0
              and t.id in (${extra.map(() => "?").join(",")})`,
        )
        .all(...extra) as unknown as (CodexThreadRow & Partial<CodexChildRow>)[];
      for (const row of rows) {
        if (shown.has(row.id)) continue;
        shown.add(row.id);
        views.push(row.parent_thread_id ? codexChildToView(row as CodexChildRow, now) : codexRowToView(row, now));
        roots.push(row);
      }
    }

    // Children of shown threads: open ones always, finished ones only inside the age window.
    const childQuery = db.prepare(
      `select ${THREAD_COLUMNS}, e.parent_thread_id, e.status as edge_status
         from thread_spawn_edges e
         join threads t on t.id = e.child_thread_id
        where e.parent_thread_id = ?
          and coalesce(t.thread_source, '') != 'guardian_review'
          and (e.status = 'open' or coalesce(t.updated_at_ms, t.updated_at * 1000) >= ?)`,
    );
    let frontier = roots.map((r) => r.id);
    const seen = new Set(frontier);
    const minUpdated = now - maxAgeMs;
    for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const parentId of frontier) {
        for (const row of childQuery.all(parentId, minUpdated) as unknown as CodexChildRow[]) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          views.push(codexChildToView(row, now));
          next.push(row.id);
        }
      }
      frontier = next;
    }
    for (const v of views) {
      if (v.app) {
        const receiptSeen = receipts.get(v.app.id);
        if (receiptSeen !== undefined) {
          v.app.codexReadReceiptSeen = receiptSeen;
        }
      }
    }
    return views;
  } finally {
    db.close();
  }
}
