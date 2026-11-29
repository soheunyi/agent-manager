// Registry: the manager's own record of agents, roles and declared parents (SQLite).
// herdr and the apps do not store roles, and herdr stores no parent links, so this is the source of truth.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROLES, type AgentPatch, type AgentView, type Role } from "../shared/types.ts";

export const REGISTRY_FILE = path.join(os.homedir(), ".config", "agent-manager", "registry.db");

export interface RegistryRow {
  id: string;
  source: string;
  external_id: string | null;
  agent_session: string | null;
  pane_id: string | null;
  kind: string | null;
  role: Role;
  role_note: string;
  parent_id: string | null;
  created_at: number;
  last_seen_at: number;
  ended_at: number | null;
}

export interface MessageRow {
  id: number;
  from_agent_id: string | null;
  to_agent_id: string;
  text: string;
  sent_at: number;
  /** "web" (the web UI) or "am" (the am CLI / am-mcp, milestone 4). */
  via: "web" | "am";
  /** "submitted": herdr accepted the text. "error": it did not; see error. */
  outcome: "submitted" | "error";
  error: string | null;
}

export class RegistryError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Status rows older than this are deleted. */
export const STATUS_KEEP_MS = 30 * 24 * 3600 * 1000;
const PRUNE_EVERY_MS = 3600 * 1000;

export interface StatusEventRow {
  agent_id: string;
  status: string;
  at: number;
}

export class Registry {
  private readonly db: DatabaseSync;
  /** Agent id -> last recorded status. Loaded lazily from status_events. */
  private lastStatus: Map<string, string> | null = null;
  private lastPruneAt = 0;

  constructor(file = REGISTRY_FILE) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      pragma journal_mode = wal;
      create table if not exists agents (
        id            text primary key,
        source        text not null,
        external_id   text,
        agent_session text,
        pane_id       text,
        kind          text,
        role          text not null default 'unassigned',
        role_note     text not null default '',
        parent_id     text references agents(id) on delete set null,
        created_at    integer not null,
        last_seen_at  integer not null,
        ended_at      integer
      );
      create table if not exists messages (
        id            integer primary key autoincrement,
        from_agent_id text,
        to_agent_id   text not null,
        text          text not null,
        sent_at       integer not null,
        via           text not null,
        outcome       text not null,
        error         text
      );
      create index if not exists messages_to on messages(to_agent_id, sent_at);
      create table if not exists status_events (
        agent_id      text not null,
        status        text not null,
        at            integer not null
      );
      create index if not exists status_events_agent on status_events(agent_id, at);
      create unique index if not exists agents_external on agents(source, external_id) where external_id is not null;
      create index if not exists agents_session on agents(source, agent_session);
      create index if not exists agents_pane on agents(source, pane_id) where ended_at is null;
    `);
  }

  close(): void {
    this.db.close();
  }

  /** Records a message. fromAgentId is null when the user sent it from the web UI. */
  logMessage(msg: Omit<MessageRow, "id">): MessageRow {
    const result = this.db
      .prepare(
        "insert into messages (from_agent_id, to_agent_id, text, sent_at, via, outcome, error) values (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(msg.from_agent_id, msg.to_agent_id, msg.text, msg.sent_at, msg.via, msg.outcome, msg.error);
    return { ...msg, id: Number(result.lastInsertRowid) };
  }

  /** Newest messages to an agent, newest first. */
  messagesTo(agentId: string, limit = 20): MessageRow[] {
    return this.db
      .prepare("select * from messages where to_agent_id = ? order by sent_at desc, id desc limit ?")
      .all(agentId, limit) as unknown as MessageRow[];
  }

  /**
   * Adds a status_events row for every agent whose status differs from its last recorded one.
   * Views without a registry id are skipped. Old rows are pruned about once an hour.
   * Returns the number of rows added.
   */
  recordStatuses(views: Pick<AgentView, "id" | "status">[], now: number): number {
    if (!this.lastStatus) {
      // SQLite returns the status of the row that has max(at) for a bare column next to max().
      const rows = this.db
        .prepare("select agent_id, status, max(at) as at from status_events group by agent_id")
        .all() as unknown as StatusEventRow[];
      this.lastStatus = new Map(rows.map((r) => [r.agent_id, r.status]));
    }
    const insert = this.db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)");
    let added = 0;
    this.db.exec("begin");
    try {
      for (const v of views) {
        if (!v.id || this.lastStatus.get(v.id) === v.status) continue;
        insert.run(v.id, v.status, now);
        this.lastStatus.set(v.id, v.status);
        added++;
      }
      if (now - this.lastPruneAt >= PRUNE_EVERY_MS) {
        this.db.prepare("delete from status_events where at < ?").run(now - STATUS_KEEP_MS);
        this.lastPruneAt = now;
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return added;
  }

  /**
   * Status rows of the given agents in the window: every row at or after `since`, plus each agent's
   * last row before `since` (its status when the window starts). Grouped by agent, oldest first.
   */
  statusEventsSince(agentIds: string[], since: number): Map<string, StatusEventRow[]> {
    const wanted = new Set(agentIds);
    const rows = this.db
      .prepare(
        `select agent_id, status, max(at) as at from status_events where at < ? group by agent_id
         union all
         select agent_id, status, at from status_events where at >= ?
         order by agent_id, at`,
      )
      .all(since, since) as unknown as StatusEventRow[];
    const out = new Map<string, StatusEventRow[]>();
    for (const r of rows) {
      if (!wanted.has(r.agent_id)) continue;
      const list = out.get(r.agent_id) ?? [];
      list.push(r);
      out.set(r.agent_id, list);
    }
    return out;
  }

  /** Status rows of one agent at or after `since`, oldest first. */
  statusHistory(agentId: string, since = 0): StatusEventRow[] {
    return this.db
      .prepare("select agent_id, status, at from status_events where agent_id = ? and at >= ? order by at, rowid")
      .all(agentId, since) as unknown as StatusEventRow[];
  }

  get(id: string): RegistryRow | undefined {
    return this.db.prepare("select * from agents where id = ?").get(id) as RegistryRow | undefined;
  }

  /**
   * Matches every view to a registry row, inserting rows for new agents.
   * herdr agents match by agent session first, then by live pane ID with the same kind
   * (pane IDs change after a pane move; a different kind in the same pane is a new agent).
   * When herdrOk is true, live herdr rows that were not seen get ended_at.
   * Returns view key -> row.
   */
  reconcile(views: AgentView[], now: number, herdrOk: boolean): Map<string, RegistryRow> {
    const out = new Map<string, RegistryRow>();
    const seenHerdr = new Set<string>();
    this.db.exec("begin");
    try {
      for (const v of views) {
        const row = v.source === "herdr" ? this.matchHerdr(v, now) : this.matchExternal(v, now);
        out.set(v.key, row);
        if (v.source === "herdr") seenHerdr.add(row.id);
      }
      if (herdrOk) {
        const live = this.db
          .prepare("select id from agents where source = 'herdr' and ended_at is null")
          .all() as { id: string }[];
        const end = this.db.prepare("update agents set ended_at = ? where id = ?");
        for (const { id } of live) if (!seenHerdr.has(id)) end.run(now, id);
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return out;
  }

  private insert(v: AgentView, now: number, externalId: string | null, agentSession: string | null, paneId: string | null): RegistryRow {
    const row: RegistryRow = {
      id: crypto.randomUUID(),
      source: v.source,
      external_id: externalId,
      agent_session: agentSession,
      pane_id: paneId,
      kind: v.kind,
      // Native children (subagents) default to executor; everything else waits for the user.
      role: v.parentSource ? "executor" : "unassigned",
      role_note: "",
      parent_id: null,
      created_at: now,
      last_seen_at: now,
      ended_at: null,
    };
    this.db
      .prepare(
        `insert into agents (id, source, external_id, agent_session, pane_id, kind, role, role_note, parent_id, created_at, last_seen_at, ended_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.source, externalId, agentSession, paneId, row.kind, row.role, "", null, now, now, null);
    return row;
  }

  private matchExternal(v: AgentView, now: number): RegistryRow {
    const externalId = v.key.slice(v.source.length + 1);
    const found = this.db
      .prepare("select * from agents where source = ? and external_id = ?")
      .get(v.source, externalId) as RegistryRow | undefined;
    if (!found) return this.insert(v, now, externalId, null, null);
    this.db.prepare("update agents set last_seen_at = ? where id = ?").run(now, found.id);
    return { ...found, last_seen_at: now };
  }

  private matchHerdr(v: AgentView, now: number): RegistryRow {
    const h = v.herdr!;
    let found: RegistryRow | undefined;
    if (h.agentSession) {
      found = this.db
        .prepare("select * from agents where source = 'herdr' and agent_session = ? order by created_at desc limit 1")
        .get(h.agentSession) as RegistryRow | undefined;
    }
    if (!found) {
      const candidate = this.db
        .prepare("select * from agents where source = 'herdr' and ended_at is null and pane_id = ? and kind = ? order by created_at desc limit 1")
        .get(h.paneId, v.kind) as RegistryRow | undefined;
      // A row with a different known session in this pane belongs to an earlier agent.
      if (candidate && !(candidate.agent_session && h.agentSession && candidate.agent_session !== h.agentSession)) {
        found = candidate;
      }
    }
    if (!found) return this.insert(v, now, null, h.agentSession, h.paneId);
    const session = h.agentSession ?? found.agent_session;
    this.db
      .prepare("update agents set pane_id = ?, agent_session = ?, last_seen_at = ?, ended_at = null where id = ?")
      .run(h.paneId, session, now, found.id);
    return { ...found, pane_id: h.paneId, agent_session: session, last_seen_at: now, ended_at: null };
  }

  /**
   * Applies a patch. parentOf maps agent id -> effective parent id in the current snapshot
   * (declared or native); it is used to reject cycles.
   */
  update(id: string, patch: AgentPatch, parentOf: Map<string, string | null>): RegistryRow {
    const row = this.get(id);
    if (!row) throw new RegistryError(404, "unknown agent");
    if (patch.role !== undefined && !(ROLES as readonly string[]).includes(patch.role)) {
      throw new RegistryError(400, `role must be one of: ${ROLES.join(", ")}`);
    }
    if (patch.roleNote !== undefined && (typeof patch.roleNote !== "string" || patch.roleNote.length > 200)) {
      throw new RegistryError(400, "roleNote must be a string of at most 200 characters");
    }
    if (patch.parentId !== undefined && patch.parentId !== null) {
      if (patch.parentId === id) throw new RegistryError(400, "an agent cannot be its own parent");
      if (!this.get(patch.parentId)) throw new RegistryError(400, "unknown parent agent");
      // Walk up from the new parent; reaching this agent means a cycle.
      const seen = new Set<string>();
      for (let cur: string | null | undefined = patch.parentId; cur; cur = parentOf.get(cur)) {
        if (cur === id) throw new RegistryError(400, "this parent would create a cycle");
        if (seen.has(cur)) break;
        seen.add(cur);
      }
    }
    const next: RegistryRow = {
      ...row,
      role: patch.role ?? row.role,
      role_note: patch.roleNote ?? row.role_note,
      parent_id: patch.parentId === undefined ? row.parent_id : patch.parentId,
    };
    this.db
      .prepare("update agents set role = ?, role_note = ?, parent_id = ? where id = ?")
      .run(next.role, next.role_note, next.parent_id, id);
    return next;
  }
}

/**
 * Copies registry data into the views: id, role, note, and the declared parent.
 * A declared parent wins over a native one. A parent that is not in the snapshot is dropped,
 * so the agent shows at the top level.
 */
export function applyRegistry(views: AgentView[], rows: Map<string, RegistryRow>): AgentView[] {
  const keyById = new Map<string, string>();
  for (const v of views) {
    const row = rows.get(v.key);
    if (row) keyById.set(row.id, v.key);
  }
  const keys = new Set(views.map((v) => v.key));
  return views.map((v) => {
    const row = rows.get(v.key);
    if (!row) return v;
    const declared = row.parent_id ? keyById.get(row.parent_id) : undefined;
    const out: AgentView = { ...v, id: row.id, role: row.role, roleNote: row.role_note };
    if (declared) {
      out.parentKey = declared;
      out.parentSource = "declared";
    } else if (v.parentKey && !keys.has(v.parentKey)) {
      out.parentKey = null;
      out.parentSource = null;
    }
    return out;
  });
}
