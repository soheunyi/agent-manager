// Registry: the manager's own record of agents, roles and declared parents (SQLite).
// herdr and the apps do not store roles, and herdr stores no parent links, so this is the source of truth.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IDEA_STATUSES, ROLES, type AgentPatch, type AgentView, type IdeaPending, type IdeaStatus, type Role } from "../shared/types.ts";
import {
  ExperimentLogStore,
  deleteWorkstreamExperimentLogs,
  detachIdeaExperimentLogs,
  migrateExperimentLogTables,
} from "./experimentLogs.ts";
import { IdeaLinkStore, deleteIdeaLinksForIdea, deleteWorkstreamIdeaLinks, migrateIdeaLinkTables } from "./ideaLinks.ts";
import { PeerMailboxStore, deleteWorkstreamPeerMailbox, migratePeerMailboxTables } from "./peerMailbox.ts";
import { NotificationStore, migrateNotificationTables } from "./notificationStore.ts";
import { TodoStore, deleteIdeaTodos, deleteWorkstreamTodos, migrateTodoTables } from "./todoStore.ts";
import {
  TranscriptStore,
  defaultTranscriptsDbPath,
  type TranscriptStoreOptions,
} from "./transcriptStore.ts";
import { PhoneCredentialStore, migratePhoneCredentialTables } from "./phoneCredentials.ts";
import { codexPaneSession, codexThreadNames, titleName, type CodexPaneSessionMatch } from "./codexThreads.ts";
import { herdrProduct } from "./snapshot.ts";
import type { AgySessionCheckInput, AgySessionVerdict } from "./sources/agyCli.ts";

export const REGISTRY_FILE = path.join(os.homedir(), ".config", "agent-manager", "registry.db");

export interface RegistryRow {
  id: string;
  source: string;
  external_id: string | null;
  agent_session: string | null;
  pane_id: string | null;
  kind: string | null;
  product?: string | null;
  session_unknown?: number;
  role: Role;
  role_note: string;
  parent_id: string | null;
  created_at: number;
  last_seen_at: number;
  ended_at: number | null;
  /** herdr agents: last title, native terminal title and folder seen, so a stopped agent can still be shown and verified. */
  title?: string | null;
  cwd?: string | null;
  terminal_title?: string | null;
}

export interface ReconcileOptions {
  verifyAgySession?: (input: AgySessionCheckInput) => AgySessionVerdict;
  codexNames?: ReadonlyMap<string, string>;
}

/** Optional schema capabilities for moving agent links across older registry.db schemas. */
export interface AgentLinkSchemaCaps {
  hasParentChanges?: boolean;
  hasDispatchWorkers?: boolean;
  coordinatorColumn?: "coordinator_id" | "orchestrator_id" | null;
  hasIdeaLabel?: boolean;
  hasThreadTitle?: boolean;
}

export interface MessageRow {
  id: number;
  from_agent_id: string | null;
  to_agent_id: string;
  text: string;
  sent_at: number;
  /** "web" (the web UI), "am" (the am CLI / am-mcp, milestone 4), or "peer-mailbox" (M5b passive peer mailbox). */
  via: "web" | "am" | "peer-mailbox";
  /**
   * "submitted": herdr accepted the text. "error": it did not; see error. "queued": waiting for a desktop-app
   * thread to pick it up (its prompt hook or the skill's inbox call; read_at is then set).
   */
  outcome: "submitted" | "error" | "queued";
  error: string | null;
  /** When a queued message was picked up by its recipient. */
  read_at?: number | null;
}

/** A workstream thread with what is needed to find it again. */
export interface ThreadRow {
  id: string;
  /** Null when the thread row points at an agent the registry no longer has. */
  source: string | null;
  kind: string | null;
  external_id: string | null;
  ended_at: number | null;
  title: string | null;
}

/** Who changed a parent and how. kind "reassign": web UI; "token": herdr pane token; "handoff": agent action. */
export interface ParentChange {
  actor: string;
  kind: "reassign" | "token" | "handoff";
  messageId?: number | null;
}

export interface ParentChangeRow {
  id: number;
  agent_id: string;
  old_parent_id: string | null;
  new_parent_id: string | null;
  /** "user" for the web UI, else the acting agent's manager ID (or "herdr-token"). */
  actor: string;
  kind: ParentChange["kind"];
  at: number;
  /** "applied": the tree changed. "rejected" / "delivery_failed": it did not; see error. */
  outcome: "applied" | "rejected" | "delivery_failed";
  error: string | null;
  /** The handoff message in the messages table, if one was sent. */
  message_id: number | null;
}

export interface WorkstreamRow {
  id: string;
  name: string;
  main_agent_id: string | null;
  created_at: number;
  /** The workstream's one coordinator (4.15). */
  coordinator_id?: string | null;
}

export interface TaskRow {
  agent_id: string;
  task: string;
  at: number;
  /** Manager ID of the agent that wrote it, or "user". */
  by: string;
}

/** One idea of a workstream's idea map (4.14). parent_id null: a child of the workstream root. */
export interface IdeaRow {
  id: string;
  workstream_id: string;
  parent_id: string | null;
  name: string;
  description: string;
  status: IdeaStatus;
  /** A change the coordinator proposed that waits for the user: "new", "done" or "dropped". */
  pending: IdeaPending | null;
  proposed_by: string | null;
  created_at: number;
  updated_at: number;
  /** Why the coordinator proposed it (a new idea), and its detailed plan (markdown). Null for the user's ideas. */
  rationale?: string | null;
  plan?: string | null;
  /** Why the pending "done" or "dropped" was proposed. */
  pending_reason?: string | null;
  proposed_at?: number | null;
}

export interface FindingRow {
  id: number;
  /** An idea ID, or a workstream ID for the root idea. */
  idea_id: string;
  text: string;
  by: string;
  at: number;
}

export const MAX_IDEA_NAME = 120;
export const MAX_FINDING = 500;
export const MAX_RATIONALE = 2000;
export const MAX_PLAN = 20000;

/** Longest workstream name and task text. */
export const MAX_WORKSTREAM_NAME = 80;
export const MAX_TASK = 300;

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

export type WorkerRunDeliveryStatus = "pending" | "delivered" | "failed" | "uncertain";
export type WorkerRunEndKind = "finished" | "blocked" | "stopped" | "failed" | "unresolved";

export interface WorkerRunRow {
  id: number;
  agent_id: string;
  workstream_id: string;
  idea_id: string | null;
  label: string | null;
  task: string | null;
  dispatched_at: number;
  delivery_status: WorkerRunDeliveryStatus;
  end_kind: WorkerRunEndKind | null;
  ended_at: number | null;
}

export interface DispatchWorkerRow {
  agent_id: string;
  workstream_id: string;
  task: string | null;
  label: string | null;
  started_at: number;
  last_task_at: number;
  closed_at: number | null;
}

const rowRegistry = new WeakMap<RegistryRow, Registry>();

export class Registry {
  private readonly db: DatabaseSync;
  readonly ideaLinks: IdeaLinkStore;
  readonly peerMailbox: PeerMailboxStore;
  readonly todos: TodoStore;
  readonly transcripts: TranscriptStore;
  readonly phoneCredentials: PhoneCredentialStore;
  readonly experimentLogs: ExperimentLogStore;
  readonly notifications: NotificationStore;
  /** Agent id -> last recorded status. Loaded lazily from status_events. */
  private lastStatus: Map<string, string> | null = null;
  private lastPruneAt = 0;

  constructor(file = REGISTRY_FILE, transcriptOpts: TranscriptStoreOptions = {}) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      pragma journal_mode = wal;
      pragma busy_timeout = 5000;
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
      create table if not exists workstreams (
        id            text primary key,
        name          text not null,
        main_agent_id text,
        created_at    integer not null
      );
      create table if not exists workstream_threads (
        agent_id      text primary key,
        workstream_id text not null,
        added_at      integer not null,
        title         text
      );
      create table if not exists agent_tasks (
        id            integer primary key autoincrement,
        agent_id      text not null,
        task          text not null,
        at            integer not null,
        by            text not null
      );
      create index if not exists agent_tasks_agent on agent_tasks(agent_id, at);
      create table if not exists ideas (
        id            text primary key,
        workstream_id text not null,
        parent_id     text,
        name          text not null,
        description   text not null default '',
        status        text not null default 'open',
        pending       text,
        proposed_by   text,
        created_at    integer not null,
        updated_at    integer not null
      );
      create index if not exists ideas_ws on ideas(workstream_id);
      create table if not exists idea_findings (
        id            integer primary key autoincrement,
        idea_id       text not null,
        text          text not null,
        by            text not null,
        at            integer not null
      );
      create index if not exists idea_findings_idea on idea_findings(idea_id, at);
      create table if not exists agent_ideas (
        agent_id      text primary key,
        idea_id       text not null,
        by            text not null,
        at            integer not null
      );
      create table if not exists parent_changes (
        id            integer primary key autoincrement,
        agent_id      text not null,
        old_parent_id text,
        new_parent_id text,
        actor         text not null,
        kind          text not null,
        at            integer not null,
        outcome       text not null,
        error         text,
        message_id    integer
      );
      create index if not exists parent_changes_agent on parent_changes(agent_id, at);
      create unique index if not exists agents_external on agents(source, external_id) where external_id is not null;
      create index if not exists agents_session on agents(source, agent_session);
      create index if not exists agents_pane on agents(source, pane_id) where ended_at is null;
      create table if not exists dispatch_workers (
        agent_id      text primary key,
        workstream_id text not null,
        task          text,
        label         text,
        started_at    integer not null,
        last_task_at  integer not null,
        closed_at     integer
      );
      create table if not exists dispatch_profiles (
        agent_id text primary key,
        args text not null
      );
      create index if not exists dispatch_workers_ws on dispatch_workers(workstream_id, closed_at);
      create table if not exists worker_runs (
        id              integer primary key autoincrement,
        agent_id        text not null,
        workstream_id   text not null,
        idea_id         text,
        label           text,
        task            text,
        dispatched_at   integer not null,
        delivery_status text not null default 'delivered',
        end_kind        text,
        ended_at        integer
      );
      create index if not exists worker_runs_agent on worker_runs(agent_id, dispatched_at);
      create index if not exists worker_runs_ws on worker_runs(workstream_id, dispatched_at);
      create index if not exists worker_runs_label on worker_runs(label, dispatched_at);
      create index if not exists worker_runs_active on worker_runs(agent_id, dispatched_at desc, id desc) where end_kind is null;
    `);
    this.ensureWorkerRunColumns();
    this.ensureThreadTitle();
    this.ensureAgentColumns();
    this.db.exec(`
      create unique index if not exists agents_product_session
        on agents(product, agent_session)
        where product is not null and agent_session is not null;
      create index if not exists agents_legacy_session
        on agents(source, kind, agent_session)
        where agent_session is not null;
    `);
    this.ensureIdeaColumns();
    this.ensurePlaceColumns();
    const msgCols = (this.db.prepare("pragma table_info(messages)").all() as { name: string }[]).map((c) => c.name);
    if (!msgCols.includes("read_at")) this.db.exec("alter table messages add column read_at integer");
    migrateIdeaLinkTables(this.db);
    this.ideaLinks = new IdeaLinkStore(this.db);
    migratePeerMailboxTables(this.db);
    this.peerMailbox = new PeerMailboxStore(this.db);
    migrateTodoTables(this.db);
    this.todos = new TodoStore(this.db);
    // TranscriptStore stores durable human_read_cursors in registry.db and disposable search cache
    // in a separate mode-0600 transcripts.db next to registry.db.
    this.transcripts = new TranscriptStore(this.db, {
      cacheFile: defaultTranscriptsDbPath(file),
      registryFile: file,
      ...transcriptOpts,
    });
    migratePhoneCredentialTables(this.db);
    this.phoneCredentials = new PhoneCredentialStore(this.db);
    migrateExperimentLogTables(this.db);
    this.experimentLogs = new ExperimentLogStore(this.db);
    migrateNotificationTables(this.db);
    this.notifications = new NotificationStore(this.db);
    if (file !== ":memory:") {
      for (const p of [file, `${file}-wal`, `${file}-shm`]) {
        try {
          fs.chmodSync(p, 0o600);
        } catch {
          // WAL/SHM may not exist yet; ignore missing files.
        }
      }
    }
  }

  /** Underlying SQLite handle (shared with stores and migrations). */
  getDatabase(): DatabaseSync {
    return this.db;
  }

  /** Queued messages a desktop-app thread has not picked up yet, oldest first. */
  inbox(agentId: string): MessageRow[] {
    return this.db
      .prepare("select * from messages where to_agent_id = ? and outcome = 'queued' and read_at is null order by sent_at, id")
      .all(agentId) as unknown as MessageRow[];
  }

  /** Marks queued messages as picked up. */
  markRead(ids: number[], now = Date.now()): void {
    const set = this.db.prepare("update messages set read_at = ? where id = ? and read_at is null");
    for (const id of ids) set.run(now, id);
  }

  /** Unread queued messages per recipient. */
  inboxCounts(): Map<string, number> {
    const rows = this.db
      .prepare("select to_agent_id, count(*) as n from messages where outcome = 'queued' and read_at is null group by to_agent_id")
      .all() as { to_agent_id: string; n: number }[];
    return new Map(rows.map((r) => [r.to_agent_id, r.n]));
  }

  /** Agent id -> sent_at of its oldest unread wakeable queued message (excludes passive M5b peer-mailbox rows). */
  oldestQueued(): Map<string, number> {
    const rows = this.db
      .prepare("select to_agent_id, min(sent_at) as at from messages where outcome = 'queued' and read_at is null and via != 'peer-mailbox' group by to_agent_id")
      .all() as { to_agent_id: string; at: number }[];
    return new Map(rows.map((r) => [r.to_agent_id, r.at]));
  }

  /** Messages with outcome "error" since `since` that were sent by or to one of `ids`, newest first. */
  messageErrors(ids: string[], since: number, limit = 20): MessageRow[] {
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(",");
    return this.db
      .prepare(
        `select * from messages where outcome = 'error' and sent_at >= ? and (from_agent_id in (${marks}) or to_agent_id in (${marks}))
         order by sent_at desc, id desc limit ?`,
      )
      .all(since, ...ids, ...ids, limit) as unknown as MessageRow[];
  }

  /** Places (4.15): the workstream's coordinator and a worker's label. Migrates legacy orchestrator_id/role cleanly. */
  private ensurePlaceColumns(): void {
    const has = (table: string, col: string) =>
      (this.db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
    this.db.exec("begin immediate");
    try {
      const legacy = has("workstreams", "orchestrator_id");
      const current = has("workstreams", "coordinator_id");
      if (legacy && current) {
        const conflict = this.db.prepare(`select id from workstreams where coordinator_id is not null
          and orchestrator_id is not null and coordinator_id != orchestrator_id limit 1`).get();
        if (conflict) throw new Error(`Conflicting coordinator bindings for workstream ${conflict.id}`);
        this.db.exec("update workstreams set coordinator_id = orchestrator_id where coordinator_id is null");
        this.db.exec("alter table workstreams drop column orchestrator_id");
      } else if (legacy) {
        this.db.exec("alter table workstreams rename column orchestrator_id to coordinator_id");
      } else if (!current) {
        this.db.exec("alter table workstreams add column coordinator_id text");
      }
      if (!has("agent_ideas", "label")) this.db.exec("alter table agent_ideas add column label text");
      this.db.exec("update agents set role = 'coordinator' where role = 'orchestrator'");
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  /**
   * Sets (or with null clears) a workstream's one coordinator. An agent coordinates at most one
   * workstream, and Main or an idea's thread cannot be the coordinator.
   */
  setCoordinator(wsId: string, agentId: string | null): void {
    if (!this.getWorkstream(wsId)) throw new RegistryError(404, "unknown workstream");
    if (agentId !== null) {
      if (!this.get(agentId)) throw new RegistryError(404, "unknown agent");
      if (this.workstreamOf(agentId) !== null) throw new RegistryError(409, "Main or an idea's thread cannot be the coordinator");
      const other = this.db.prepare("select id, name from workstreams where coordinator_id = ? and id != ?").get(agentId, wsId) as
        | { id: string; name: string }
        | undefined;
      if (other) throw new RegistryError(409, `this agent already coordinates the workstream "${other.name}"`);
    }
    this.db.prepare("update workstreams set coordinator_id = ? where id = ?").run(agentId, wsId);
  }

  /** Adds the proposal columns to an ideas table created before they existed. No row changes. */
  private ensureIdeaColumns(): void {
    const cols = new Set((this.db.prepare("pragma table_info(ideas)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of [["rationale", "text"], ["plan", "text"], ["pending_reason", "text"], ["proposed_at", "integer"]]) {
      if (!cols.has(name!)) this.db.exec(`alter table ideas add column ${name} ${type}`);
    }
  }

  /** Adds worker_runs.delivery_status to older databases created before delivery tracking existed. */
  private ensureWorkerRunColumns(): void {
    const cols = new Set((this.db.prepare("pragma table_info(worker_runs)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("delivery_status")) {
      this.db.exec("alter table worker_runs add column delivery_status text not null default 'delivered'");
    }
  }

  /** Adds agents.title, agents.cwd, agents.product, agents.session_unknown and agents.terminal_title to older tables. No row changes. */
  private ensureAgentColumns(): void {
    const cols = new Set((this.db.prepare("pragma table_info(agents)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("title")) this.db.exec("alter table agents add column title text");
    if (!cols.has("cwd")) this.db.exec("alter table agents add column cwd text");
    if (!cols.has("product")) this.db.exec("alter table agents add column product text");
    if (!cols.has("session_unknown")) this.db.exec("alter table agents add column session_unknown integer not null default 0");
    if (!cols.has("terminal_title")) this.db.exec("alter table agents add column terminal_title text");
  }

  /** Adds workstream_threads.title (last known title) to a table created before it existed. No row changes. */
  private ensureThreadTitle(): void {
    const cols = this.db.prepare("pragma table_info(workstream_threads)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "title")) this.db.exec("alter table workstream_threads add column title text");
  }

  close(): void {
    this.transcripts.close();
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

  /** One message by ID. Read only: it never marks a queued message as picked up. */
  message(id: number): MessageRow | undefined {
    return this.db.prepare("select * from messages where id = ?").get(id) as unknown as MessageRow | undefined;
  }

  /** Newest messages to an agent, newest first. */
  messagesTo(agentId: string, limit = 20): MessageRow[] {
    return this.db
      .prepare("select * from messages where to_agent_id = ? order by sent_at desc, id desc limit ?")
      .all(agentId, limit) as unknown as MessageRow[];
  }

  /** True when the messages table already holds a message with exact `text` to `toAgentId` at or after `since`. */
  hasRecentMessage(toAgentId: string, text: string, since: number): boolean {
    return Boolean(
      this.db
        .prepare("select 1 from messages where to_agent_id = ? and sent_at >= ? and text = ? limit 1")
        .get(toAgentId, since, text),
    );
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

  private track(row: RegistryRow): RegistryRow {
    rowRegistry.set(row, this);
    return row;
  }

  private trackAll(rows: RegistryRow[]): RegistryRow[] {
    for (const r of rows) rowRegistry.set(r, this);
    return rows;
  }

  get(id: string): RegistryRow | undefined {
    const row = this.db.prepare("select * from agents where id = ?").get(id) as RegistryRow | undefined;
    return row ? this.track(row) : undefined;
  }

  /** Finds the current live herdr agent row whose location is `paneId` (excluding transient unknown-kind placeholders). */
  liveByPane(paneId: string): RegistryRow | undefined {
    const row = this.db
      .prepare(
        "select * from agents where source = 'herdr' and ended_at is null and pane_id = ? and coalesce(kind, 'unknown') != 'unknown' order by created_at desc, rowid desc limit 1",
      )
      .get(paneId) as RegistryRow | undefined;
    return row ? this.track(row) : undefined;
  }

  /** Dispatch observed the old CLI exit before starting its replacement in the same pane. */
  recordPaneExit(agentId: string, paneId: string, now: number): void {
    this.db.prepare("update agents set ended_at = ? where id = ? and pane_id = ? and source = 'herdr' and ended_at is null")
      .run(now, agentId, paneId);
  }

  /** Lists all live herdr agent rows currently in `paneId` (excluding transient unknown-kind placeholders). */
  liveRowsInPane(paneId: string): RegistryRow[] {
    const rows = this.db
      .prepare(
        "select * from agents where source = 'herdr' and ended_at is null and pane_id = ? and coalesce(kind, 'unknown') != 'unknown' order by created_at desc, rowid desc",
      )
      .all(paneId) as unknown as RegistryRow[];
    return this.trackAll(rows);
  }

  /**
   * Detects incompatible uniqueness or role-exclusivity conflicts between `fromId` and `toId`
   * before any links are moved. Returns human-readable conflict reasons (empty when safe to merge).
   */
  static agentLinkConflicts(db: DatabaseSync, fromId: string, toId: string, caps: AgentLinkSchemaCaps = {}): string[] {
    if (fromId === toId) return [];
    const hasDispatchWorkers = caps.hasDispatchWorkers ?? true;
    const { coordinatorColumn = "coordinator_id" } = caps;
    const hasIdeaLabel = caps.hasIdeaLabel ?? true;

    const conflicts: string[] = [];

    const fromIdea = db
      .prepare(`select idea_id, ${hasIdeaLabel ? "label" : "null as label"} from agent_ideas where agent_id = ?`)
      .get(fromId) as { idea_id: string; label: string | null } | undefined;
    const toIdea = db
      .prepare(`select idea_id, ${hasIdeaLabel ? "label" : "null as label"} from agent_ideas where agent_id = ?`)
      .get(toId) as { idea_id: string; label: string | null } | undefined;
    if (fromIdea && toIdea) {
      if (fromIdea.idea_id !== toIdea.idea_id) {
        conflicts.push(`conflicting agent_ideas: ${toIdea.idea_id}, ${fromIdea.idea_id}`);
      }
      const fromLabel = fromIdea.label?.trim() || null;
      const toLabel = toIdea.label?.trim() || null;
      if (fromLabel && toLabel && fromLabel !== toLabel) {
        conflicts.push(`conflicting idea labels: ${toLabel}, ${fromLabel}`);
      }
    }

    const fromThread = db
      .prepare("select workstream_id from workstream_threads where agent_id = ?")
      .get(fromId) as { workstream_id: string } | undefined;
    const toThread = db
      .prepare("select workstream_id from workstream_threads where agent_id = ?")
      .get(toId) as { workstream_id: string } | undefined;
    if (fromThread && toThread && fromThread.workstream_id !== toThread.workstream_id) {
      conflicts.push(`conflicting workstream_threads: ${toThread.workstream_id}, ${fromThread.workstream_id}`);
    }

    const mainWs = db
      .prepare("select id from workstreams where main_agent_id in (?, ?)")
      .all(fromId, toId) as { id: string }[];
    const distinctMainWs = new Set(mainWs.map((w) => w.id));
    if (distinctMainWs.size > 1) {
      conflicts.push(`conflicting workstream main roles: ${[...distinctMainWs].join(", ")}`);
    }
    const threadWs = toThread?.workstream_id ?? fromThread?.workstream_id ?? null;
    if (threadWs && distinctMainWs.size === 1 && !distinctMainWs.has(threadWs)) {
      conflicts.push(`workstream main role (${[...distinctMainWs][0]}) conflicts with workstream_threads (${threadWs})`);
    }

    const orchWs = coordinatorColumn
      ? (db.prepare(`select id from workstreams where ${coordinatorColumn} in (?, ?)`).all(fromId, toId) as { id: string }[])
      : [];
    const distinctOrchWs = new Set(orchWs.map((w) => w.id));
    if (distinctOrchWs.size > 1) {
      conflicts.push(`conflicting workstream coordinator roles: ${[...distinctOrchWs].join(", ")}`);
    }

    const fromDispatch = hasDispatchWorkers
      ? (db
          .prepare("select workstream_id, label, task, closed_at from dispatch_workers where agent_id = ?")
          .get(fromId) as
          | { workstream_id: string; label: string | null; task: string | null; closed_at: number | null }
          | undefined)
      : undefined;
    const toDispatch = hasDispatchWorkers
      ? (db
          .prepare("select workstream_id, label, task, closed_at from dispatch_workers where agent_id = ?")
          .get(toId) as
          | { workstream_id: string; label: string | null; task: string | null; closed_at: number | null }
          | undefined)
      : undefined;
    if (fromDispatch && toDispatch) {
      if (fromDispatch.workstream_id !== toDispatch.workstream_id) {
        conflicts.push(`conflicting dispatch_workers workstreams: ${toDispatch.workstream_id}, ${fromDispatch.workstream_id}`);
      }
      const fromDLabel = fromDispatch.label?.trim() || null;
      const toDLabel = toDispatch.label?.trim() || null;
      if (fromDLabel && toDLabel && fromDLabel !== toDLabel) {
        conflicts.push(`conflicting dispatch_workers labels: ${toDLabel}, ${fromDLabel}`);
      }
      const fromTask = fromDispatch.task?.trim() || null;
      const toTask = toDispatch.task?.trim() || null;
      if (fromDispatch.closed_at === null && toDispatch.closed_at === null && fromTask && toTask && fromTask !== toTask) {
        conflicts.push(`conflicting active dispatch_workers tasks`);
      }
    }

    const hasOrch = orchWs.length > 0;
    const hasThreadOrMain = Boolean(fromThread || toThread || mainWs.length > 0);
    const hasActiveDispatch = Boolean(
      (fromDispatch && fromDispatch.closed_at === null) || (toDispatch && toDispatch.closed_at === null),
    );

    if (hasOrch && hasThreadOrMain) {
      conflicts.push("cannot combine workstream coordinator role with workstream_threads or main role");
    }
    if (hasOrch && hasActiveDispatch) {
      conflicts.push("cannot combine workstream coordinator role with active dispatch worker");
    }
    if (hasThreadOrMain && hasActiveDispatch) {
      conflicts.push("cannot combine workstream_threads or main role with active dispatch worker");
    }

    const ideaRow = toIdea ?? fromIdea;
    if (ideaRow) {
      if (hasOrch) conflicts.push("cannot combine workstream coordinator role with agent_ideas link");
      const ideaWsRow = db.prepare("select workstream_id from ideas where id = ?").get(ideaRow.idea_id) as
        | { workstream_id: string }
        | undefined;
      const ideaWs =
        ideaWsRow?.workstream_id ??
        (db.prepare("select id from workstreams where id = ?").get(ideaRow.idea_id) as { id: string } | undefined)?.id ??
        null;
      if (ideaWs) {
        if (threadWs && threadWs !== ideaWs) {
          conflicts.push(`agent_ideas workstream (${ideaWs}) conflicts with workstream_threads (${threadWs})`);
        }
        if (distinctMainWs.size === 1 && !distinctMainWs.has(ideaWs)) {
          conflicts.push(`agent_ideas workstream (${ideaWs}) conflicts with workstream main role (${[...distinctMainWs][0]})`);
        }
        const activeDispatchWs =
          toDispatch?.closed_at === null
            ? toDispatch.workstream_id
            : fromDispatch?.closed_at === null
              ? fromDispatch.workstream_id
              : null;
        if (activeDispatchWs && activeDispatchWs !== ideaWs) {
          conflicts.push(`agent_ideas workstream (${ideaWs}) conflicts with active dispatch worker (${activeDispatchWs})`);
        }
      }
    }

    return conflicts;
  }

  /**
   * Moves all relational references from `fromId` to `toId` inside the caller's transaction.
   * For 1:1 unique links (`agent_ideas`, `workstream_threads`, `dispatch_workers`), collapses only
   * equivalent/compatible links; throws `RegistryError(409)` before any writes on conflict.
   */
  static moveAgentLinks(db: DatabaseSync, fromId: string, toId: string, caps: AgentLinkSchemaCaps = {}): void {
    if (fromId === toId) return;
    const conflicts = Registry.agentLinkConflicts(db, fromId, toId, caps);
    if (conflicts.length > 0) {
      throw new RegistryError(409, `cannot merge agent links (${fromId} -> ${toId}): ${conflicts.join("; ")}`);
    }
    const hasParentChanges = caps.hasParentChanges ?? true;
    const hasDispatchWorkers = caps.hasDispatchWorkers ?? true;
    const { coordinatorColumn = "coordinator_id" } = caps;
    const hasIdeaLabel = caps.hasIdeaLabel ?? true;
    const hasThreadTitle = caps.hasThreadTitle ?? true;

    // 1. agent_ideas (1:1 primary key on agent_id)
    const fromIdea = db
      .prepare(`select ${hasIdeaLabel ? "label" : "null as label"} from agent_ideas where agent_id = ?`)
      .get(fromId) as { label: string | null } | undefined;
    if (fromIdea) {
      const toIdea = db.prepare("select agent_id from agent_ideas where agent_id = ?").get(toId);
      if (!toIdea) {
        db.prepare("update agent_ideas set agent_id = ? where agent_id = ?").run(toId, fromId);
      } else {
        if (hasIdeaLabel && fromIdea.label) {
          db.prepare("update agent_ideas set label = ? where agent_id = ? and (label is null or label = '')").run(
            fromIdea.label,
            toId,
          );
        }
        db.prepare("delete from agent_ideas where agent_id = ?").run(fromId);
      }
    }

    // 2. workstream_threads (1:1 primary key on agent_id)
    const fromThread = db
      .prepare(`select added_at, ${hasThreadTitle ? "title" : "null as title"} from workstream_threads where agent_id = ?`)
      .get(fromId) as { added_at: number; title: string | null } | undefined;
    if (fromThread) {
      const toThread = db.prepare("select agent_id from workstream_threads where agent_id = ?").get(toId);
      if (!toThread) {
        db.prepare("update workstream_threads set agent_id = ? where agent_id = ?").run(toId, fromId);
      } else {
        if (hasThreadTitle && fromThread.title) {
          db.prepare("update workstream_threads set title = ? where agent_id = ? and (title is null or title = '')").run(
            fromThread.title,
            toId,
          );
        }
        db.prepare("update workstream_threads set added_at = min(added_at, ?) where agent_id = ?").run(
          fromThread.added_at,
          toId,
        );
        db.prepare("delete from workstream_threads where agent_id = ?").run(fromId);
      }
    }

    // 3. messages (both directions)
    db.prepare("update messages set to_agent_id = ? where to_agent_id = ?").run(toId, fromId);
    db.prepare("update messages set from_agent_id = ? where from_agent_id = ?").run(toId, fromId);

    // 4. agent_tasks
    db.prepare("update agent_tasks set agent_id = ? where agent_id = ?").run(toId, fromId);

    // 5. status_events
    db.prepare("update status_events set agent_id = ? where agent_id = ?").run(toId, fromId);

    // 7. dispatch_workers (1:1 primary key on agent_id)
    if (hasDispatchWorkers) {
      const fromDispatch = db
        .prepare("select task, label, started_at, last_task_at, closed_at from dispatch_workers where agent_id = ?")
        .get(fromId) as
        | { task: string | null; label: string | null; started_at: number; last_task_at: number; closed_at: number | null }
        | undefined;
      if (fromDispatch) {
        const toDispatch = db
          .prepare("select closed_at from dispatch_workers where agent_id = ?")
          .get(toId) as { closed_at: number | null } | undefined;
        // Keep the profile belonging to the surviving dispatch row. Offline tools may
        // be reconciling an older registry without a profile table.
        if (db.prepare("select 1 from sqlite_master where type='table' and name='dispatch_profiles'").get()) {
          if (!toDispatch || (fromDispatch.closed_at === null && toDispatch.closed_at !== null)) {
            db.prepare("delete from dispatch_profiles where agent_id = ?").run(toId);
            db.prepare("update dispatch_profiles set agent_id = ? where agent_id = ?").run(toId, fromId);
          } else {
            db.prepare("delete from dispatch_profiles where agent_id = ?").run(fromId);
          }
        }
        if (!toDispatch) {
          db.prepare("update dispatch_workers set agent_id = ? where agent_id = ?").run(toId, fromId);
        } else if (fromDispatch.closed_at === null && toDispatch.closed_at !== null) {
          db.prepare("delete from dispatch_workers where agent_id = ?").run(toId);
          db.prepare("update dispatch_workers set agent_id = ? where agent_id = ?").run(toId, fromId);
        } else {
          db.prepare(
            `update dispatch_workers
                set started_at = min(started_at, ?),
                    last_task_at = max(last_task_at, ?),
                    task = coalesce(nullif(task, ''), ?),
                    label = coalesce(nullif(label, ''), ?)
              where agent_id = ?`,
          ).run(fromDispatch.started_at, fromDispatch.last_task_at, fromDispatch.task, fromDispatch.label, toId);
          db.prepare("delete from dispatch_workers where agent_id = ?").run(fromId);
        }
      }
    }
    if (db.prepare("select 1 from sqlite_master where type='table' and name='worker_runs'").get()) {
      db.prepare("update worker_runs set agent_id = ? where agent_id = ? and end_kind is null").run(toId, fromId);
    }

    // 8. children (agents.parent_id) without introducing a self-loop
    db.prepare("update agents set parent_id = ? where parent_id = ? and id != ?").run(toId, fromId, toId);
    db.prepare("update agents set parent_id = null where id = ? and parent_id = ?").run(toId, fromId);

    // 9. workstream main & coordinator roles
    db.prepare("update workstreams set main_agent_id = ? where main_agent_id = ?").run(toId, fromId);
    if (coordinatorColumn) {
      db.prepare(`update workstreams set ${coordinatorColumn} = ? where ${coordinatorColumn} = ?`).run(toId, fromId);
    }

    // 10. parent_changes audit log
    if (hasParentChanges) {
      db.prepare("update parent_changes set agent_id = ? where agent_id = ?").run(toId, fromId);
      db.prepare("update parent_changes set old_parent_id = ? where old_parent_id = ?").run(toId, fromId);
      db.prepare("update parent_changes set new_parent_id = ? where new_parent_id = ?").run(toId, fromId);
    }
  }

  /** Moves all relational references from `fromId` to `toId` on this registry's database. */
  moveAgentLinks(fromId: string, toId: string): void {
    Registry.moveAgentLinks(this.db, fromId, toId);
    this.lastStatus = null;
  }

  /**
   * Matches every view to a registry row, inserting rows for new agents.
   * Rules 1-4:
   * 1. Non-agy-cli with session: match `(product, session)` across panes (subject to Pass 0 uniqueness).
   * 2. agy-cli with session: retain pane's first session; accept a new/resumed session only when verified
   *    against the agy-cli store (or optimistically on an unverified temporary `pane:<id>` row per D2).
   * 3. No session (or conflict/flicker fallback): retain live pane row of same product, else create temporary row.
   * 4. Replaced or unseen herdr rows (when herdrOk is true, excluding panes with transient `unknown` kind per D6)
   *    get `ended_at`.
   * Returns INPUT view key -> row (D1).
   */
  reconcile(views: AgentView[], now: number, herdrOk: boolean, options: ReconcileOptions = {}): Map<string, RegistryRow> {
    const out = new Map<string, RegistryRow>();
    const seenHerdr = new Set<string>();
    const unknownPanes = new Set<string>();
    // Reconciliation reads before writing. Reserve the writer before a concurrent inbox
    // insert can invalidate the WAL snapshot and make the write upgrade fail.
    this.db.exec("begin immediate");
    try {
      for (const v of views) {
        if (v.source !== "herdr") out.set(v.key, this.track(this.matchExternal(v, now)));
      }

      const findLivePaneRow = (paneId: string): RegistryRow | undefined => this.liveByPane(paneId);

      const findLiveUnknownRow = (paneId: string): RegistryRow | undefined =>
        this.db
          .prepare(
            "select * from agents where source = 'herdr' and ended_at is null and pane_id = ? and coalesce(kind, 'unknown') = 'unknown' order by created_at desc, rowid desc limit 1",
          )
          .get(paneId) as RegistryRow | undefined;

      const findByProductSession = (product: string, kind: string, session: string): RegistryRow | undefined =>
        this.db
          .prepare(
            `select * from agents
              where (product = ? or (product is null and source = 'herdr' and kind = ?))
                and agent_session = ?
              order by (product is not null) desc, (ended_at is null) desc, created_at asc, id asc
              limit 1`,
          )
          .get(product, kind, session) as RegistryRow | undefined;

      const safeProductFor = (rowId: string, product: string | null, agentSession: string | null): string | null => {
        if (!product) return null;
        if (!agentSession) return product;
        const conflict = this.db
          .prepare("select id from agents where product = ? and agent_session = ? and id != ? limit 1")
          .get(product, agentSession, rowId);
        return conflict ? null : product;
      };

      const endRow = (id: string): void => {
        this.db.prepare("update agents set ended_at = ? where id = ?").run(now, id);
      };

      const adoptRowInto = (fromRow: RegistryRow, toRow: RegistryRow): RegistryRow => {
        this.moveAgentLinks(fromRow.id, toRow.id);
        const role = toRow.role === "unassigned" && fromRow.role !== "unassigned" ? fromRow.role : toRow.role;
        const role_note = !toRow.role_note && fromRow.role_note ? fromRow.role_note : toRow.role_note;
        let parent_id = !toRow.parent_id && fromRow.parent_id && fromRow.parent_id !== toRow.id ? fromRow.parent_id : toRow.parent_id;
        if (parent_id === fromRow.id) parent_id = null;
        if (role !== toRow.role || role_note !== toRow.role_note || parent_id !== toRow.parent_id) {
          this.db.prepare("update agents set role = ?, role_note = ?, parent_id = ? where id = ?").run(role, role_note, parent_id, toRow.id);
          return { ...toRow, role, role_note, parent_id };
        }
        return toRow;
      };

      const hasUnknownSession = (r: RegistryRow): boolean => !r.agent_session || (r.session_unknown ?? 0) === 1;

      const adoptionConflicts = (fromRow: RegistryRow, toRow: RegistryRow): string[] => {
        const conflicts = Registry.agentLinkConflicts(this.db, fromRow.id, toRow.id);
        if (fromRow.role !== "unassigned" && toRow.role !== "unassigned" && fromRow.role !== toRow.role) {
          conflicts.push(`conflicting roles: ${toRow.role}, ${fromRow.role}`);
        }
        const fromParent = fromRow.parent_id && fromRow.parent_id !== toRow.id ? fromRow.parent_id : null;
        const toParent = toRow.parent_id && toRow.parent_id !== fromRow.id ? toRow.parent_id : null;
        if (fromParent && toParent && fromParent !== toParent) {
          conflicts.push(`conflicting parent_id values: ${toParent}, ${fromParent}`);
        }
        return conflicts;
      };

      // Pass 0: resolve cross-pane claims for `(product, reportedSession)` deterministically.
      const codexNames = options.codexNames ?? codexThreadNames();
      const codexMatches = new Map<number, CodexPaneSessionMatch>();
      const getCodexMatch = (idx: number, view: AgentView): CodexPaneSessionMatch => {
        let m = codexMatches.get(idx);
        if (!m) {
          m = codexPaneSession(view, views, codexNames);
          codexMatches.set(idx, m);
        }
        return m;
      };

      interface Claim {
        idx: number;
        paneId: string;
        product: string;
        session: string;
        rank: number;
      }
      const claimsByKey = new Map<string, Claim[]>();
      const viewClaims = new Map<number, { claimKey: string; session: string; rank: number }>();

      for (let i = 0; i < views.length; i++) {
        const v = views[i]!;
        if (v.source !== "herdr" || !v.herdr) continue;
        const product = herdrProduct(v.kind);
        if (!product) continue;

        let reportedSession = v.herdr.agentSession || null;
        if (product === "codex") {
          const cm = getCodexMatch(i, v);
          if (cm.status === "matched") reportedSession = cm.sessionId;
          else if (cm.status === "ambiguous" || cm.status === "mismatch") reportedSession = null;
        }
        if (!reportedSession) continue;

        const paneId = v.herdr.paneId;
        const paneCwd = v.projects[0] ?? null;
        const livePaneRow = findLivePaneRow(paneId);
        const sameProduct = livePaneRow ? herdrProduct(livePaneRow.kind) === product : false;

        let rank = 0;
        if (livePaneRow && sameProduct && livePaneRow.agent_session === reportedSession) {
          rank = 3;
        } else if (product === "agy-cli") {
          const verdict: AgySessionVerdict = options.verifyAgySession
            ? options.verifyAgySession({ candidateSession: reportedSession, currentRow: livePaneRow ?? null, paneCwd })
            : livePaneRow?.agent_session
              ? "rejected"
              : "unverified";
          if (verdict !== "rejected") {
            if (!livePaneRow || !sameProduct || livePaneRow.agent_session === null) {
              rank = verdict === "verified" ? 2.5 : 2;
            } else if (verdict === "verified") {
              rank = 1;
            }
          }
        } else {
          rank = !livePaneRow || !sameProduct || livePaneRow.agent_session === null ? 2 : 1;
        }

        if (rank > 0) {
          const claimKey = `${product}\0${reportedSession}`;
          viewClaims.set(i, { claimKey, session: reportedSession, rank });
          const list = claimsByKey.get(claimKey) ?? [];
          list.push({ idx: i, paneId, product, session: reportedSession, rank });
          claimsByKey.set(claimKey, list);
        }
      }

      const winners = new Map<string, number>();
      for (const [claimKey, list] of claimsByKey) {
        const maxRank = Math.max(...list.map((c) => c.rank));
        const top = list.filter((c) => c.rank === maxRank);
        if (top.length === 1) {
          winners.set(claimKey, top[0]!.idx);
        } else if (top[0]!.product === "agy-cli" && maxRank === 1) {
          // Ambiguous competing existing agy panes: neither switches.
          continue;
        } else {
          top.sort((a, b) => a.paneId.localeCompare(b.paneId) || a.idx - b.idx);
          winners.set(claimKey, top[0]!.idx);
        }
      }

      // Pass 1: process winners (highest rank first), then losers/session-less (Rule 3), then unknown-kind (D6).
      const winnerIdx: number[] = [];
      const fallbackIdx: number[] = [];
      const unknownIdx: number[] = [];
      for (let i = 0; i < views.length; i++) {
        const v = views[i]!;
        if (v.source !== "herdr" || !v.herdr) continue;
        const product = herdrProduct(v.kind);
        if (!product) {
          unknownIdx.push(i);
          unknownPanes.add(v.herdr.paneId);
        } else {
          const claim = viewClaims.get(i);
          if (claim && winners.get(claim.claimKey) === i) winnerIdx.push(i);
          else fallbackIdx.push(i);
        }
      }
      winnerIdx.sort((a, b) => viewClaims.get(b)!.rank - viewClaims.get(a)!.rank || a - b);

      const finishHerdrView = (v: AgentView, row: RegistryRow): RegistryRow => {
        seenHerdr.add(row.id);
        const cwd = v.projects[0] ?? null;
        const rawTerminalTitle = v.herdr?.terminalTitle?.trim() ? v.herdr.terminalTitle : null;
        const isPlaceholderTerminalTitle =
          !rawTerminalTitle ||
          rawTerminalTitle.trim() === v.herdr?.paneId ||
          rawTerminalTitle.trim() === `herdr:${v.herdr?.paneId}`;
        const terminalTitle = (!isPlaceholderTerminalTitle ? rawTerminalTitle : null) ?? row.terminal_title ?? null;
        if (row.title !== v.title || row.cwd !== cwd || (row.terminal_title ?? null) !== terminalTitle) {
          this.db
            .prepare("update agents set title = ?, cwd = ?, terminal_title = ? where id = ?")
            .run(v.title, cwd, terminalTitle, row.id);
          row = { ...row, title: v.title, cwd, terminal_title: terminalTitle };
        }
        out.set(v.key, this.track(row));
        return row;
      };

      for (const i of winnerIdx) {
        const v = views[i]!;
        const h = v.herdr!;
        const product = herdrProduct(v.kind)!;
        const reportedSession = viewClaims.get(i)!.session;
        const livePaneRow = findLivePaneRow(h.paneId);
        const bySession = findByProductSession(product, v.kind, reportedSession);

        let row: RegistryRow;
        if (bySession) {
          const sourceToAdopt =
            livePaneRow && livePaneRow.id !== bySession.id && herdrProduct(livePaneRow.kind) === product && hasUnknownSession(livePaneRow)
              ? livePaneRow
              : !livePaneRow
                ? (() => {
                    const unk = findLiveUnknownRow(h.paneId);
                    return unk && unk.id !== bySession.id ? unk : null;
                  })()
                : null;

          if (sourceToAdopt && adoptionConflicts(sourceToAdopt, bySession).length > 0) {
            // Incompatible uniqueness/exclusivity conflict: defer adoption, keep L live and leave R untouched.
            const sessionUnknown = sourceToAdopt.agent_session ? (sourceToAdopt.session_unknown ?? 0) : 1;
            const nextProduct =
              sourceToAdopt.kind === "unknown"
                ? null
                : (sourceToAdopt.product ?? safeProductFor(sourceToAdopt.id, product, sourceToAdopt.agent_session));
            this.db
              .prepare("update agents set product = ?, last_seen_at = ?, ended_at = null, session_unknown = ? where id = ?")
              .run(nextProduct, now, sessionUnknown, sourceToAdopt.id);
            row = { ...sourceToAdopt, product: nextProduct, last_seen_at: now, ended_at: null, session_unknown: sessionUnknown };
          } else {
            const nextProduct = bySession.product ?? safeProductFor(bySession.id, product, reportedSession);
            this.db
              .prepare("update agents set pane_id = ?, kind = ?, product = ?, last_seen_at = ?, ended_at = null, session_unknown = 0 where id = ?")
              .run(h.paneId, v.kind, nextProduct, now, bySession.id);
            row = { ...bySession, pane_id: h.paneId, kind: v.kind, product: nextProduct, last_seen_at: now, ended_at: null, session_unknown: 0 };
            if (sourceToAdopt) {
              row = adoptRowInto(sourceToAdopt, row);
              endRow(sourceToAdopt.id);
            } else if (livePaneRow && livePaneRow.id !== bySession.id) {
              // Rule 4 / D4: superseded row with its own known session or different product ends; never move links.
              endRow(livePaneRow.id);
            }
          }
        } else if (livePaneRow && herdrProduct(livePaneRow.kind) === product && livePaneRow.agent_session === null) {
          // Q5: re-key live temporary pane row in-place while retaining agents.id and all links.
          const nextProduct = livePaneRow.product ?? safeProductFor(livePaneRow.id, product, reportedSession);
          this.db
            .prepare("update agents set agent_session = ?, product = ?, last_seen_at = ?, ended_at = null, session_unknown = 0 where id = ?")
            .run(reportedSession, nextProduct, now, livePaneRow.id);
          row = { ...livePaneRow, agent_session: reportedSession, product: nextProduct, last_seen_at: now, ended_at: null, session_unknown: 0 };
        } else {
          row = this.insert(v, now, null, reportedSession, h.paneId, product, 0);
          if (livePaneRow) {
            if (herdrProduct(livePaneRow.kind) === product && hasUnknownSession(livePaneRow)) {
              row = adoptRowInto(livePaneRow, row);
            }
            endRow(livePaneRow.id);
          } else {
            const liveUnknown = findLiveUnknownRow(h.paneId);
            if (liveUnknown) {
              row = adoptRowInto(liveUnknown, row);
              endRow(liveUnknown.id);
            }
          }
        }
        finishHerdrView(v, row);
      }

      for (const i of fallbackIdx) {
        const v = views[i]!;
        const h = v.herdr!;
        const product = herdrProduct(v.kind)!;
        const livePaneRow = findLivePaneRow(h.paneId);
        const codexContradicted = (() => {
          if (product !== "codex" || !livePaneRow?.agent_session) return false;
          // Named panes display the herdr alias even when Codex publishes a different chat title.
          // An alias alone gives no evidence that the retained session changed.
          if (!h.terminalTitle && v.title === h.name) return false;
          const paneTitle = titleName(h.terminalTitle || v.title).trim();
          if (!paneTitle || paneTitle === h.paneId || paneTitle === `herdr:${h.paneId}`) return false;
          const knownName = codexNames.get(livePaneRow.agent_session);
          return knownName !== undefined && knownName.trim() !== paneTitle;
        })();
        let row: RegistryRow;
        if (livePaneRow && herdrProduct(livePaneRow.kind) === product && !codexContradicted) {
          // Rule 3 / flicker rejection / conflict fallback: keep pane's existing row and retained session.
          const sessionUnknown = livePaneRow.agent_session ? 0 : 1;
          const nextProduct = livePaneRow.product ?? safeProductFor(livePaneRow.id, product, livePaneRow.agent_session);
          this.db
            .prepare("update agents set product = ?, last_seen_at = ?, ended_at = null, session_unknown = ? where id = ?")
            .run(nextProduct, now, sessionUnknown, livePaneRow.id);
          row = { ...livePaneRow, product: nextProduct, last_seen_at: now, ended_at: null, session_unknown: sessionUnknown };
        } else {
          row = this.insert(v, now, null, null, h.paneId, product, 1);
          if (livePaneRow) {
            endRow(livePaneRow.id);
          } else {
            const liveUnknown = findLiveUnknownRow(h.paneId);
            if (liveUnknown) {
              row = adoptRowInto(liveUnknown, row);
              endRow(liveUnknown.id);
            }
          }
        }
        finishHerdrView(v, row);
      }

      for (const i of unknownIdx) {
        const v = views[i]!;
        const h = v.herdr!;
        // D6: unknown-kind views must never end or replace an existing live pane row that scan.
        const liveUnknown = findLiveUnknownRow(h.paneId);
        let row: RegistryRow;
        if (liveUnknown) {
          this.db.prepare("update agents set last_seen_at = ?, ended_at = null, session_unknown = 1 where id = ?").run(now, liveUnknown.id);
          row = { ...liveUnknown, last_seen_at: now, ended_at: null, session_unknown: 1 };
        } else {
          row = this.insert(v, now, null, null, h.paneId, null, 1);
        }
        finishHerdrView(v, row);
      }

      if (herdrOk) {
        const live = this.db
          .prepare("select id, pane_id, kind from agents where source = 'herdr' and ended_at is null")
          .all() as { id: string; pane_id: string | null; kind: string | null }[];
        for (const r of live) {
          if (seenHerdr.has(r.id)) continue;
          if (r.pane_id && unknownPanes.has(r.pane_id) && r.kind !== "unknown") continue;
          endRow(r.id);
        }
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return out;
  }

  /** herdr agents that stopped at or after `since`, newest first. They are shown as stopped rows. */
  recentlyStoppedHerdr(since: number): RegistryRow[] {
    const rows = this.db
      // kind "unknown": herdr lists a pane briefly before it detects the agent kind (for example while an
      // agent starts). Such records are not real agents to show.
      .prepare(
        "select * from agents where source = 'herdr' and ended_at is not null and ended_at >= ? and coalesce(kind, 'unknown') != 'unknown' order by ended_at desc limit 100",
      )
      .all(since) as unknown as RegistryRow[];
    return this.trackAll(rows);
  }

  /**
   * Stopped herdr rows to retain in the snapshot: recent exits (within `since` and the 100-row cap)
   * plus every stopped herdr row still pinned as a workstream thread or bound workstream coordinator,
   * so aged-out bound coordinators keep their provider and last pane in the UI and Start coordinator.
   */
  retainedStoppedHerdr(since: number, liveIds?: ReadonlySet<string>): RegistryRow[] {
    const stoppedRows = new Map<string, RegistryRow>();
    for (const r of this.recentlyStoppedHerdr(since)) {
      if (!liveIds?.has(r.id)) stoppedRows.set(r.id, r);
    }
    const pinnedIds = new Set<string>(this.threadRows().map((r) => r.id));
    for (const ws of this.listWorkstreams()) {
      if (ws.coordinator_id) pinnedIds.add(ws.coordinator_id);
    }
    for (const id of pinnedIds) {
      if (liveIds?.has(id)) continue;
      const r = this.get(id);
      if (r && r.source === "herdr" && r.ended_at !== null) stoppedRows.set(r.id, r);
    }
    return [...stoppedRows.values()];
  }

  private insert(
    v: AgentView,
    now: number,
    externalId: string | null,
    agentSession: string | null,
    paneId: string | null,
    product: string | null = null,
    sessionUnknown = 0,
  ): RegistryRow {
    const row: RegistryRow = {
      id: crypto.randomUUID(),
      source: v.source,
      external_id: externalId,
      agent_session: agentSession,
      pane_id: paneId,
      kind: v.kind,
      product,
      session_unknown: sessionUnknown,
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
        `insert into agents (id, source, external_id, agent_session, pane_id, kind, product, session_unknown, role, role_note, parent_id, created_at, last_seen_at, ended_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.source, externalId, agentSession, paneId, row.kind, product, sessionUnknown, row.role, "", null, now, now, null);
    return row;
  }

  private matchExternal(v: AgentView, now: number): RegistryRow {
    const externalId = v.key.slice(v.source.length + 1);
    const found = this.db
      .prepare("select * from agents where source = ? and external_id = ?")
      .get(v.source, externalId) as RegistryRow | undefined;
    if (!found) return this.insert(v, now, externalId, null, null, v.source, 0);
    const product = found.product ?? v.source;
    this.db.prepare("update agents set product = ?, last_seen_at = ? where id = ?").run(product, now, found.id);
    return { ...found, product, last_seen_at: now };
  }

  /**
   * Applies a patch. parentOf maps agent id -> effective parent id in the current snapshot
   * (declared or native); it is used to reject cycles.
   */
  update(
    id: string,
    patch: AgentPatch,
    parentOf: Map<string, string | null>,
    change: ParentChange = { actor: "user", kind: "reassign" },
    now = Date.now(),
  ): RegistryRow {
    const row = this.get(id);
    if (!row) throw new RegistryError(404, "unknown agent");
    if (patch.role !== undefined && !(ROLES as readonly string[]).includes(patch.role)) {
      throw new RegistryError(400, `role must be one of: ${ROLES.join(", ")}`);
    }
    // Checked before any write, so a refused link changes nothing else in this patch.
    if (patch.ideaId !== undefined && patch.ideaId !== null) this.checkUserIdeaLink(id, patch.ideaId);
    if (patch.task !== undefined && (typeof patch.task !== "string" || patch.task.trim().length > MAX_TASK)) {
      throw new RegistryError(400, `task must be a string of at most ${MAX_TASK} characters`);
    }
    if (patch.roleNote !== undefined && (typeof patch.roleNote !== "string" || patch.roleNote.length > 200)) {
      throw new RegistryError(400, "roleNote must be a string of at most 200 characters");
    }
    if (patch.parentId !== undefined && patch.parentId !== null) this.checkParent(id, patch.parentId, parentOf);
    const next: RegistryRow = {
      ...row,
      role: patch.role ?? row.role,
      role_note: patch.roleNote ?? row.role_note,
      parent_id: patch.parentId === undefined ? row.parent_id : patch.parentId,
    };
    this.db
      .prepare("update agents set role = ?, role_note = ?, parent_id = ? where id = ?")
      .run(next.role, next.role_note, next.parent_id, id);
    if (patch.task !== undefined) this.setTask(id, patch.task, "user", now);
    if (patch.ideaId !== undefined) this.setAgentIdea(id, patch.ideaId, "user", now);
    // Old parent: the effective one the user saw (declared or native), else the stored declared one.
    const oldParent = parentOf.has(id) ? (parentOf.get(id) ?? null) : row.parent_id;
    if (patch.parentId !== undefined && patch.parentId !== oldParent) {
      this.recordParentChange({
        agent_id: id,
        old_parent_id: oldParent,
        new_parent_id: patch.parentId,
        actor: change.actor,
        kind: change.kind,
        at: now,
        outcome: "applied",
        error: null,
        message_id: change.messageId ?? null,
      });
    }
    return next;
  }

  /** Throws when parentId cannot be the parent of id: itself, unknown, or a cycle through parentOf. */
  checkParent(id: string, parentId: string, parentOf: Map<string, string | null>): void {
    if (parentId === id) throw new RegistryError(400, "an agent cannot be its own parent");
    if (!this.get(parentId)) throw new RegistryError(400, "unknown parent agent");
    // Walk up from the new parent; reaching this agent means a cycle.
    const seen = new Set<string>();
    for (let cur: string | null | undefined = parentId; cur; cur = parentOf.get(cur)) {
      if (cur === id) throw new RegistryError(400, "this parent would create a cycle");
      if (seen.has(cur)) break;
      seen.add(cur);
    }
  }

  recordParentChange(c: Omit<ParentChangeRow, "id">): ParentChangeRow {
    const r = this.db
      .prepare(
        `insert into parent_changes (agent_id, old_parent_id, new_parent_id, actor, kind, at, outcome, error, message_id)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(c.agent_id, c.old_parent_id, c.new_parent_id, c.actor, c.kind, c.at, c.outcome, c.error, c.message_id);
    return { ...c, id: Number(r.lastInsertRowid) };
  }

  /** Parent changes of one agent (applied or not), newest first. */
  parentChanges(agentId: string, limit = 20): ParentChangeRow[] {
    return this.db
      .prepare("select * from parent_changes where agent_id = ? order by at desc, id desc limit ?")
      .all(agentId, limit) as unknown as ParentChangeRow[];
  }

  // Tasks: what an agent is doing now. Kept as history; the latest row is the current task.

  setTask(agentId: string, task: string, by: string, now = Date.now()): TaskRow {
    if (!this.get(agentId)) throw new RegistryError(404, "unknown agent");
    const text = typeof task === "string" ? task.trim() : "";
    if (text.length > MAX_TASK) throw new RegistryError(400, `task must be at most ${MAX_TASK} characters`);
    this.db.prepare("insert into agent_tasks (agent_id, task, at, by) values (?, ?, ?, ?)").run(agentId, text, now, by);
    return { agent_id: agentId, task: text, at: now, by };
  }

  /** Latest task per agent. An empty latest task means the agent cleared it, so it is left out. */
  latestTasks(): Map<string, TaskRow> {
    const rows = this.db
      .prepare(
        `select t.agent_id, t.task, t.at, t.by from agent_tasks t
          where t.id = (select id from agent_tasks u where u.agent_id = t.agent_id order by at desc, id desc limit 1)`,
      )
      .all() as unknown as TaskRow[];
    return new Map(rows.filter((r) => r.task !== "").map((r) => [r.agent_id, r]));
  }

  // Workstreams: a stable name the user chooses, several top-level threads, one Main.

  private workstreamName(name: unknown): string {
    const text = typeof name === "string" ? name.trim() : "";
    if (!text || text.length > MAX_WORKSTREAM_NAME) {
      throw new RegistryError(400, `name must be 1 to ${MAX_WORKSTREAM_NAME} characters`);
    }
    return text;
  }

  getWorkstream(id: string): WorkstreamRow | undefined {
    return this.db.prepare("select * from workstreams where id = ?").get(id) as WorkstreamRow | undefined;
  }

  /** Creates a workstream. With mainAgentId, that thread joins it and becomes Main. */
  createWorkstream(name: unknown, mainAgentId: string | null = null, now = Date.now()): WorkstreamRow {
    const row: WorkstreamRow = { id: crypto.randomUUID(), name: this.workstreamName(name), main_agent_id: null, created_at: now };
    this.db.prepare("insert into workstreams (id, name, main_agent_id, created_at) values (?, ?, ?, ?)").run(row.id, row.name, null, now);
    if (mainAgentId) {
      this.addThread(row.id, mainAgentId, now);
      return this.updateWorkstream(row.id, { mainAgentId });
    }
    return row;
  }

  /** Renames a workstream or changes its Main. Main must be one of its threads. */
  updateWorkstream(id: string, patch: { name?: unknown; mainAgentId?: string | null }): WorkstreamRow {
    const row = this.getWorkstream(id);
    if (!row) throw new RegistryError(404, "unknown workstream");
    const name = patch.name === undefined ? row.name : this.workstreamName(patch.name);
    let main = row.main_agent_id;
    if (patch.mainAgentId !== undefined) {
      if (patch.mainAgentId !== null && this.workstreamOf(patch.mainAgentId) !== id) {
        throw new RegistryError(400, "Main must be a thread of this workstream");
      }
      main = patch.mainAgentId;
    }
    this.db.prepare("update workstreams set name = ?, main_agent_id = ? where id = ?").run(name, main, id);
    return { ...row, name, main_agent_id: main };
  }

  deleteWorkstream(id: string): void {
    if (!this.getWorkstream(id)) throw new RegistryError(404, "unknown workstream");
    // Its idea map goes with it (ideas, their findings, agents' links to them, root findings). All or nothing.
    this.db.exec("begin");
    try {
      const ideaIds = (this.db.prepare("select id from ideas where workstream_id = ?").all(id) as { id: string }[]).map((r) => r.id);
      for (const ideaId of [...ideaIds, id]) {
        this.db.prepare("delete from idea_findings where idea_id = ?").run(ideaId);
        this.db.prepare("delete from agent_ideas where idea_id = ?").run(ideaId);
      }
      this.db.prepare("delete from ideas where workstream_id = ?").run(id);
      deleteWorkstreamIdeaLinks(this.db, id);
      deleteWorkstreamPeerMailbox(this.db, id);
      deleteWorkstreamTodos(this.db, id);
      deleteWorkstreamExperimentLogs(this.db, id);
      this.db.prepare("delete from workstream_threads where workstream_id = ?").run(id);
      this.db.prepare("delete from workstreams where id = ?").run(id);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  /** Adds a top-level thread. A thread is in at most one workstream, so this moves it from another one. */
  addThread(workstreamId: string, agentId: string, now = Date.now()): void {
    if (!this.getWorkstream(workstreamId)) throw new RegistryError(404, "unknown workstream");
    if (!this.get(agentId)) throw new RegistryError(404, "unknown agent");
    if (this.db.prepare("select id from workstreams where coordinator_id = ?").get(agentId)) {
      throw new RegistryError(409, "a coordinator cannot be Main or an idea's thread");
    }
    if (this.db.prepare("select 1 from dispatch_workers where agent_id = ? and closed_at is null").get(agentId)) {
      throw new RegistryError(409, "a dispatched worker cannot be Main or an idea's thread");
    }
    const before = this.workstreamOf(agentId);
    if (before === workstreamId) return;
    if (before) this.removeThread(before, agentId);
    this.db.prepare("insert into workstream_threads (agent_id, workstream_id, added_at) values (?, ?, ?)").run(agentId, workstreamId, now);
    // The first thread of a workstream becomes its Main.
    const ws = this.getWorkstream(workstreamId)!;
    if (!ws.main_agent_id) this.db.prepare("update workstreams set main_agent_id = ? where id = ?").run(agentId, workstreamId);
  }

  /** Removes a thread. When it was Main, the earliest remaining thread becomes Main. */
  removeThread(workstreamId: string, agentId: string): void {
    const ws = this.getWorkstream(workstreamId);
    if (!ws) throw new RegistryError(404, "unknown workstream");
    this.db.prepare("delete from workstream_threads where agent_id = ? and workstream_id = ?").run(agentId, workstreamId);
    if (ws.main_agent_id === agentId) {
      const next = this.db
        .prepare("select agent_id from workstream_threads where workstream_id = ? order by added_at, agent_id limit 1")
        .get(workstreamId) as { agent_id: string } | undefined;
      this.db.prepare("update workstreams set main_agent_id = ? where id = ?").run(next?.agent_id ?? null, workstreamId);
    }
  }

  workstreamOf(agentId: string): string | null {
    const r = this.db.prepare("select workstream_id from workstream_threads where agent_id = ?").get(agentId) as
      | { workstream_id: string }
      | undefined;
    return r?.workstream_id ?? null;
  }

  // Idea map (4.14). A "node" is an idea ID, or a workstream ID for the workstream's root idea.

  getIdea(id: string): IdeaRow | undefined {
    return this.db.prepare("select * from ideas where id = ?").get(id) as IdeaRow | undefined;
  }

  listIdeas(): IdeaRow[] {
    return this.db.prepare("select * from ideas order by created_at, id").all() as unknown as IdeaRow[];
  }

  /** The workstream a node belongs to, or throws 404. */
  nodeWorkstream(nodeId: string): string {
    if (this.getWorkstream(nodeId)) return nodeId;
    const idea = this.getIdea(nodeId);
    if (!idea) throw new RegistryError(404, "unknown idea");
    return idea.workstream_id;
  }

  private ideaName(name: unknown): string {
    const text = typeof name === "string" ? name.trim() : "";
    if (!text || text.length > MAX_IDEA_NAME) throw new RegistryError(400, `name must be 1 to ${MAX_IDEA_NAME} characters`);
    return text;
  }

  /**
   * Adds an idea under `parent` (an idea ID or the workstream ID for the root). A proposal by an agent
   * stays pending ("new") until the user accepts it; the user's own ideas count at once.
   */
  addIdea(
    parent: string,
    name: unknown,
    description: unknown,
    by: string,
    proposal: boolean,
    now = Date.now(),
    why: { rationale?: unknown; plan?: unknown } = {},
  ): IdeaRow {
    const rationale = typeof why.rationale === "string" ? why.rationale.trim() : "";
    const plan = typeof why.plan === "string" ? why.plan.trim() : "";
    if (rationale.length > MAX_RATIONALE) throw new RegistryError(400, `why must be at most ${MAX_RATIONALE} characters`);
    if (plan.length > MAX_PLAN) throw new RegistryError(400, `plan must be at most ${MAX_PLAN} characters`);
    const ws = this.nodeWorkstream(parent);
    if (parent !== ws && this.getIdea(parent)?.pending === "new") {
      throw new RegistryError(409, "the parent idea is still waiting for the user's approval");
    }
    const row: IdeaRow = {
      id: crypto.randomUUID(),
      workstream_id: ws,
      parent_id: parent === ws ? null : parent,
      name: this.ideaName(name),
      description: typeof description === "string" ? description.trim().slice(0, 4000) : "",
      status: "open",
      pending: proposal ? "new" : null,
      proposed_by: proposal ? by : null,
      created_at: now,
      updated_at: now,
      rationale: rationale || null,
      plan: plan || null,
      pending_reason: null,
      proposed_at: proposal ? now : null,
    };
    this.db
      .prepare(
        `insert into ideas (id, workstream_id, parent_id, name, description, status, pending, proposed_by, created_at, updated_at, rationale, plan, proposed_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.workstream_id, row.parent_id, row.name, row.description, row.status, row.pending, row.proposed_by, now, now, row.rationale ?? null, row.plan ?? null, row.proposed_at ?? null);
    return row;
  }

  /** The user's direct change: name, description or status. Clears a pending change it overrides. */
  updateIdea(id: string, patch: { name?: unknown; description?: unknown; status?: unknown }, now = Date.now()): IdeaRow {
    const row = this.getIdea(id);
    if (!row) throw new RegistryError(404, "unknown idea");
    if (patch.status !== undefined && !(IDEA_STATUSES as readonly unknown[]).includes(patch.status)) {
      throw new RegistryError(400, `status must be one of: ${IDEA_STATUSES.join(", ")}`);
    }
    const next: IdeaRow = {
      ...row,
      name: patch.name === undefined ? row.name : this.ideaName(patch.name),
      description: typeof patch.description === "string" ? patch.description.trim().slice(0, 4000) : row.description,
      status: (patch.status as IdeaStatus | undefined) ?? row.status,
      pending: patch.status !== undefined && row.pending !== "new" ? null : row.pending,
      updated_at: now,
    };
    this.db
      .prepare("update ideas set name = ?, description = ?, status = ?, pending = ?, updated_at = ? where id = ?")
      .run(next.name, next.description, next.status, next.pending, now, id);
    return next;
  }

  /** An agent proposes "done" or "dropped"; it waits for the user. */
  proposeIdeaStatus(id: string, status: unknown, by: string, now = Date.now(), reason: unknown = ""): IdeaRow {
    const row = this.getIdea(id);
    if (!row) throw new RegistryError(404, "unknown idea");
    if (status === "active" || status === "open") {
      // Starting or reopening work needs no approval.
      return this.updateIdea(id, { status }, now);
    }
    if (status !== "done" && status !== "dropped") throw new RegistryError(400, "status must be open, active, done or dropped");
    if (row.pending === "new") throw new RegistryError(409, "this idea is still waiting for the user's approval");
    const why = typeof reason === "string" ? reason.trim().slice(0, MAX_RATIONALE) : "";
    this.db
      .prepare("update ideas set pending = ?, proposed_by = ?, pending_reason = ?, proposed_at = ?, updated_at = ? where id = ?")
      .run(status, by, why || null, now, now, id);
    return { ...row, pending: status, proposed_by: by, pending_reason: why || null, proposed_at: now, updated_at: now };
  }

  /**
   * The user accepts or rejects a pending change. Accepting "new" makes the idea count; rejecting it
   * deletes the idea (it has no children yet, since sub-ideas of a pending idea are refused).
   */
  resolveIdea(id: string, accept: boolean, now = Date.now(), expected?: string): IdeaRow | null {
    const row = this.getIdea(id);
    if (!row) throw new RegistryError(404, "unknown idea");
    if (!row.pending) throw new RegistryError(409, "nothing is pending on this idea");
    // The user decides on what the page showed; a proposal that changed since then is not decided.
    if (expected !== undefined && row.pending !== expected) {
      throw new RegistryError(409, `the proposal changed to "${row.pending}" since the page showed it; look again`);
    }
    if (row.pending === "new" && !accept) {
      this.deleteIdea(id);
      return null;
    }
    const status = accept && row.pending !== "new" ? row.pending : row.status;
    this.db.prepare("update ideas set status = ?, pending = null, updated_at = ? where id = ?").run(status, now, id);
    return { ...row, status, pending: null, updated_at: now };
  }

  /** Sets the reason and plan of an idea (for a proposal made without them). Empty values leave a field as it is. */
  explainIdea(id: string, why: unknown, plan: unknown, now = Date.now()): IdeaRow {
    const row = this.getIdea(id);
    if (!row) throw new RegistryError(404, "unknown idea");
    const w = typeof why === "string" ? why.trim() : "";
    const p = typeof plan === "string" ? plan.trim() : "";
    if (w.length > MAX_RATIONALE) throw new RegistryError(400, `why must be at most ${MAX_RATIONALE} characters`);
    if (p.length > MAX_PLAN) throw new RegistryError(400, `plan must be at most ${MAX_PLAN} characters`);
    if (!w && !p) throw new RegistryError(400, "give why, plan or both");
    // A pending done/dropped keeps its own reason; otherwise the reason is the idea's rationale.
    const pendingStatus = row.pending === "done" || row.pending === "dropped";
    const next = {
      rationale: !pendingStatus && w ? w : (row.rationale ?? null),
      pending_reason: pendingStatus && w ? w : (row.pending_reason ?? null),
      plan: p || (row.plan ?? null),
    };
    this.db
      .prepare("update ideas set rationale = ?, pending_reason = ?, plan = ?, updated_at = ? where id = ?")
      .run(next.rationale, next.pending_reason, next.plan, now, id);
    return { ...row, ...next, updated_at: now };
  }

  /** Deletes an idea with no sub-ideas, with its findings, collab links, agent links, and bound to-dos (atomically). */
  deleteIdea(id: string): void {
    if (!this.getIdea(id)) throw new RegistryError(404, "unknown idea");
    const kids = this.db.prepare("select count(*) as n from ideas where parent_id = ?").get(id) as { n: number };
    if (kids.n > 0) throw new RegistryError(409, "delete or move its sub-ideas first");
    this.db.exec("begin");
    try {
      this.db.prepare("delete from idea_findings where idea_id = ?").run(id);
      this.db.prepare("delete from agent_ideas where idea_id = ?").run(id);
      deleteIdeaLinksForIdea(this.db, id);
      deleteIdeaTodos(this.db, id);
      detachIdeaExperimentLogs(this.db, id);
      this.db.prepare("delete from ideas where id = ?").run(id);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  addFinding(nodeId: string, text: unknown, by: string, now = Date.now()): FindingRow {
    this.nodeWorkstream(nodeId);
    const t = typeof text === "string" ? text.trim() : "";
    if (!t || t.length > MAX_FINDING) throw new RegistryError(400, `text must be 1 to ${MAX_FINDING} characters`);
    const r = this.db.prepare("insert into idea_findings (idea_id, text, by, at) values (?, ?, ?, ?)").run(nodeId, t, by, now);
    return { id: Number(r.lastInsertRowid), idea_id: nodeId, text: t, by, at: now };
  }

  /** Findings of one node, newest first. */
  findings(nodeId: string, limit = 50): FindingRow[] {
    return this.db
      .prepare("select * from idea_findings where idea_id = ? order by at desc, id desc limit ?")
      .all(nodeId, limit) as unknown as FindingRow[];
  }

  /** Latest finding per node. */
  latestFindings(): Map<string, FindingRow> {
    const rows = this.db
      .prepare(
        `select f.* from idea_findings f
          where f.id = (select id from idea_findings g where g.idea_id = f.idea_id order by at desc, id desc limit 1)`,
      )
      .all() as unknown as FindingRow[];
    return new Map(rows.map((r) => [r.idea_id, r]));
  }

  /**
   * Sets (or with null clears) the node an agent works on. When the user links an agent (by "user"),
   * it becomes the idea's one agent: other user-linked agents of that idea are unlinked, and the agent
   * joins the idea's workstream as a thread if it is in no workstream yet. The root is not linked this
   * way; its agent is the workstream's Main.
   */
  /** Throws when the user may not link this agent to this node (root, or a thread of another workstream). */
  checkUserIdeaLink(agentId: string, nodeId: string): string {
    const ws = this.nodeWorkstream(nodeId);
    if (nodeId === ws) throw new RegistryError(400, "the root's agent is the workstream's Main; make the thread Main instead");
    const other = this.workstreamOf(agentId);
    if (other !== null && other !== ws) {
      throw new RegistryError(409, `this thread belongs to the workstream "${this.getWorkstream(other)?.name ?? other}"; remove it there first`);
    }
    return ws;
  }

  setAgentIdea(agentId: string, nodeId: string | null, by: string, now = Date.now(), label: string | null = null): void {
    if (!this.get(agentId)) throw new RegistryError(404, "unknown agent");
    if (nodeId === null) {
      this.db.prepare("delete from agent_ideas where agent_id = ?").run(agentId);
      // Unlinked by the user: the thread leaves its workstream too (there is no thread list any more), unless it is Main.
      if (by === "user") this.leaveWorkstreamUnlessMain(agentId);
      return;
    }
    const ws = by === "user" ? this.checkUserIdeaLink(agentId, nodeId) : this.nodeWorkstream(nodeId);
    if (by === "user") {
      const replaced = (
        this.db.prepare("select agent_id from agent_ideas where idea_id = ? and by = 'user' and agent_id != ?").all(nodeId, agentId) as { agent_id: string }[]
      ).map((r) => r.agent_id);
      this.db.prepare("delete from agent_ideas where idea_id = ? and by = 'user' and agent_id != ?").run(nodeId, agentId);
      for (const old of replaced) this.leaveWorkstreamUnlessMain(old);
      if (this.workstreamOf(agentId) === null) this.addThread(ws, agentId, now);
    }
    this.db
      .prepare(
        "insert into agent_ideas (agent_id, idea_id, by, at, label) values (?, ?, ?, ?, ?) on conflict(agent_id) do update set idea_id = excluded.idea_id, by = excluded.by, at = excluded.at, label = excluded.label",
      )
      .run(agentId, nodeId, by, now, label ? label.trim().slice(0, 40) : null);
  }

  /** Takes a thread out of its workstream, unless it is that workstream's Main. */
  private leaveWorkstreamUnlessMain(agentId: string): void {
    const ws = this.workstreamOf(agentId);
    if (ws && this.getWorkstream(ws)?.main_agent_id !== agentId) this.removeThread(ws, agentId);
  }

  /** Workers' labels from the coordinator, by agent ID. */
  agentIdeaLabels(): Map<string, string> {
    const rows = this.db.prepare("select agent_id, label from agent_ideas where label is not null").all() as { agent_id: string; label: string }[];
    return new Map(rows.map((r) => [r.agent_id, r.label]));
  }

  agentIdeas(): Map<string, string> {
    const rows = this.db.prepare("select agent_id, idea_id from agent_ideas").all() as { agent_id: string; idea_id: string }[];
    return new Map(rows.map((r) => [r.agent_id, r.idea_id]));
  }

  /** Workstream threads with what is needed to find them again: source, native ID, end time, last title. */
  threadRows(): ThreadRow[] {
    return this.db
      .prepare(
        `select t.agent_id as id, a.source, a.kind, a.external_id, a.ended_at, t.title
           from workstream_threads t left join agents a on a.id = t.agent_id
          order by t.added_at, t.agent_id`,
      )
      .all() as unknown as ThreadRow[];
  }

  /** Native IDs of workstream threads per source, for the readers' keep sets (read past the age limit). */
  threadExternalIds(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const r of this.threadRows()) {
      if (!r.source || !r.external_id) continue;
      const set = out.get(r.source) ?? new Set<string>();
      set.add(r.external_id);
      out.set(r.source, set);
    }
    return out;
  }

  /** Stores the current title of workstream threads that are in the snapshot. Writes only on change. */
  rememberThreadTitles(views: Pick<AgentView, "id" | "title">[]): void {
    const set = this.db.prepare("update workstream_threads set title = ? where agent_id = ? and title is not ?");
    for (const v of views) if (v.id) set.run(v.title, v.id, v.title);
  }

  /** Records or refreshes a server-dispatched worker row, keeping original started_at while active on the same workstream. */
  markDispatched(
    agentId: string,
    workstreamId: string,
    label: string | null,
    task: string | null,
    now = Date.now(),
  ): DispatchWorkerRow {
    const cleanLabel = typeof label === "string" ? (label.trim() || null) : null;
    const cleanTask = typeof task === "string" ? (task.trim() || null) : null;
    this.db
      .prepare(
        `insert into dispatch_workers (agent_id, workstream_id, task, label, started_at, last_task_at, closed_at)
         values (?, ?, ?, ?, ?, ?, null)
         on conflict(agent_id) do update set
           workstream_id = excluded.workstream_id,
           task = excluded.task,
           label = excluded.label,
           started_at = case
             when dispatch_workers.closed_at is not null or dispatch_workers.workstream_id != excluded.workstream_id
               then excluded.started_at
             else dispatch_workers.started_at
           end,
           last_task_at = excluded.last_task_at,
           closed_at = null`,
      )
      .run(agentId, workstreamId, cleanTask, cleanLabel, now, now);
    return this.db.prepare("select * from dispatch_workers where agent_id = ?").get(agentId) as unknown as DispatchWorkerRow;
  }

  /** Only server-generated model, effort, and mode arguments belong here, never a resume selector. */
  saveWorkerProfile(agentId: string, args: readonly string[]): void {
    this.db.prepare("insert or replace into dispatch_profiles (agent_id, args) values (?, ?)").run(agentId, JSON.stringify(args));
  }

  workerProfile(agentId: string): string[] | undefined {
    const row = this.db.prepare("select args from dispatch_profiles where agent_id = ?").get(agentId);
    if (!row) return undefined;
    return JSON.parse(String(row.args)) as string[];
  }

  /** Lists active server-dispatched worker rows (closed_at is null), optionally filtered by workstreamId. */
  dispatchedWorkers(workstreamId?: string, includeClosed = false): DispatchWorkerRow[] {
    if (workstreamId !== undefined) {
      const sql = includeClosed
        ? "select * from dispatch_workers where workstream_id = ? order by started_at asc, agent_id asc"
        : "select * from dispatch_workers where workstream_id = ? and closed_at is null order by started_at asc, agent_id asc";
      return this.db.prepare(sql).all(workstreamId) as unknown as DispatchWorkerRow[];
    }
    const sql = includeClosed
      ? "select * from dispatch_workers order by started_at asc, agent_id asc"
      : "select * from dispatch_workers where closed_at is null order by started_at asc, agent_id asc";
    return this.db.prepare(sql).all() as unknown as DispatchWorkerRow[];
  }

  /** Closes an active dispatched-worker record at `now` (idempotent if already closed or absent). */
  closeDispatched(agentId: string, now = Date.now()): void {
    this.db.prepare("update dispatch_workers set closed_at = ? where agent_id = ? and closed_at is null").run(now, agentId);
  }

  /** Appends one worker run row at dispatch time, closing any prior open run on that agent explicitly by id. */
  recordWorkerRun(input: {
    agentId: string;
    workstreamId: string;
    ideaId?: string | null;
    label?: string | null;
    task?: string | null;
    dispatchedAt?: number;
    deliveryStatus?: WorkerRunDeliveryStatus;
  }): WorkerRunRow {
    const dispatchedAt = input.dispatchedAt ?? Date.now();
    const cleanIdea = typeof input.ideaId === "string" ? (input.ideaId.trim() || null) : null;
    const cleanLabel = typeof input.label === "string" ? (input.label.trim() || null) : null;
    const cleanTask = typeof input.task === "string" ? (input.task.trim() || null) : null;
    const deliveryStatus: WorkerRunDeliveryStatus = input.deliveryStatus ?? "delivered";
    for (const prior of this.openWorkerRuns(input.agentId)) {
      if (prior.delivery_status === "delivered") {
        this.closeWorkerRun(input.agentId, "finished", dispatchedAt >= prior.dispatched_at ? dispatchedAt : null, prior.id);
      } else {
        this.closeWorkerRun(input.agentId, "unresolved", null, prior.id);
      }
    }
    const res = this.db
      .prepare(
        `insert into worker_runs (agent_id, workstream_id, idea_id, label, task, dispatched_at, delivery_status, end_kind, ended_at)
         values (?, ?, ?, ?, ?, ?, ?, null, null)`,
      )
      .run(input.agentId, input.workstreamId, cleanIdea, cleanLabel, cleanTask, dispatchedAt, deliveryStatus);
    return this.db.prepare("select * from worker_runs where id = ?").get(Number(res.lastInsertRowid)) as unknown as WorkerRunRow;
  }

  /** Open worker runs (not yet closed with an end_kind), newest first, optionally scoped to one agent. */
  openWorkerRuns(agentId?: string): WorkerRunRow[] {
    if (agentId !== undefined) {
      return this.db
        .prepare("select * from worker_runs where agent_id = ? and end_kind is null order by dispatched_at desc, id desc")
        .all(agentId) as unknown as WorkerRunRow[];
    }
    return this.db
      .prepare("select * from worker_runs where end_kind is null order by dispatched_at desc, id desc")
      .all() as unknown as WorkerRunRow[];
  }

  /**
   * Updates the delivery outcome of a specific dispatch attempt `runId`.
   * `"failed"` closes that exact attempt immediately (`end_kind = 'failed'`);
   * `"uncertain"` retains the open attempt with `delivery_status = 'uncertain'`.
   */
  markWorkerRunDelivery(runId: number, status: Exclude<WorkerRunDeliveryStatus, "pending">, endedAt: number | null = Date.now()): boolean {
    if (!Number.isInteger(runId) || runId <= 0) return false;
    if (status === "delivered") {
      return (
        this.db.prepare("update worker_runs set delivery_status = 'delivered' where id = ? and end_kind is null").run(runId).changes > 0
      );
    }
    if (status === "uncertain") {
      return (
        this.db
          .prepare("update worker_runs set delivery_status = 'uncertain' where id = ? and end_kind is null and delivery_status = 'pending'")
          .run(runId).changes > 0
      );
    }
    const res =
      endedAt === null
        ? this.db
            .prepare("update worker_runs set delivery_status = 'failed', end_kind = 'failed', ended_at = null where id = ? and end_kind is null")
            .run(runId)
        : this.db
            .prepare(
              "update worker_runs set delivery_status = 'failed', end_kind = 'failed', ended_at = max(dispatched_at, ?) where id = ? and end_kind is null",
            )
            .run(endedAt, runId);
    return res.changes > 0;
  }

  /**
   * Closes one explicit worker run identified by `runId` (never falling back to "latest open run").
   * Pass `endedAt = null` when the exact end time is unknown (e.g. unresolved or recovered across restart).
   */
  closeWorkerRun(agentId: string, endKind: WorkerRunEndKind, endedAt: number | null, runId: number): boolean {
    if (!Number.isInteger(runId) || runId <= 0) return false;
    if (endedAt === null) {
      return (
        this.db
          .prepare("update worker_runs set end_kind = ?, ended_at = null where id = ? and agent_id = ? and end_kind is null")
          .run(endKind, runId, agentId).changes > 0
      );
    }
    return (
      this.db
        .prepare(
          "update worker_runs set end_kind = ?, ended_at = ? where id = ? and agent_id = ? and end_kind is null and dispatched_at <= ?",
        )
        .run(endKind, endedAt, runId, agentId, endedAt).changes > 0
    );
  }

  /** Lists worker runs newest-first, optionally filtered by workstream, agent, label, PR number, or keyset cursor. */
  listWorkerRuns(filters: {
    workstreamId?: string;
    agentId?: string;
    label?: string;
    pr?: number;
    beforeId?: number;
    limit?: number;
  } = {}): WorkerRunRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filters.workstreamId) {
      where.push("workstream_id = ?");
      args.push(filters.workstreamId);
    }
    if (filters.agentId) {
      where.push("agent_id = ?");
      args.push(filters.agentId);
    }
    if (filters.label) {
      where.push("label = ?");
      args.push(filters.label);
    }
    if (typeof filters.beforeId === "number" && Number.isInteger(filters.beforeId) && filters.beforeId > 0) {
      const anchor = this.db
        .prepare("select id, dispatched_at from worker_runs where id = ?")
        .get(filters.beforeId) as { id: number; dispatched_at: number } | undefined;
      if (!anchor) return [];
      where.push("(dispatched_at < ? or (dispatched_at = ? and id < ?))");
      args.push(anchor.dispatched_at, anchor.dispatched_at, anchor.id);
    }
    const pr = typeof filters.pr === "number" && Number.isInteger(filters.pr) && filters.pr > 0 ? filters.pr : null;
    if (pr !== null) {
      where.push("(label = ? or label like ? or label = ? or label like ? or task like ?)");
      args.push(`review-pr-${pr}`, `review-pr-${pr}-%`, `fix-pr-${pr}`, `fix-pr-${pr}-%`, `%PR #${pr}%`);
    }
    const limit = Math.min(Math.max(Math.trunc(filters.limit ?? 200), 1), 2000);
    const clause = where.length > 0 ? `where ${where.join(" and ")}` : "";
    if (pr === null) {
      return this.db
        .prepare(`select * from worker_runs ${clause} order by dispatched_at desc, id desc limit ?`)
        .all(...args, limit) as unknown as WorkerRunRow[];
    }
    const rows = this.db
      .prepare(`select * from worker_runs ${clause} order by dispatched_at desc, id desc`)
      .all(...args) as unknown as WorkerRunRow[];
    const taskBoundary = new RegExp(`\\bPR #${pr}(?!\\d)`);
    return rows
      .filter((r) => {
        const lbl = r.label ?? "";
        if (
          lbl === `review-pr-${pr}` ||
          lbl.startsWith(`review-pr-${pr}-`) ||
          lbl === `fix-pr-${pr}` ||
          lbl.startsWith(`fix-pr-${pr}-`)
        ) {
          return true;
        }
        return taskBoundary.test(r.task ?? "");
      })
      .slice(0, limit);
  }

  /** Monotonic sequence summary for workstream wake change detection (messages including outgoing errors, runs, dispatches, member status events). */
  workstreamActivitySeq(wsId: string, memberIds: readonly string[]): string {
    const placeholders = memberIds.map(() => "?").join(",");
    const msgMax = memberIds.length
      ? (this.db
          .prepare(
            `select coalesce(max(id), 0) as m,
                    coalesce(max(read_at), 0) as r,
                    coalesce(sum(case when outcome = 'error' and from_agent_id in (${placeholders}) then 1 else 0 end), 0) as out_err
             from messages
             where to_agent_id in (${placeholders}) or (from_agent_id in (${placeholders}) and outcome = 'error')`,
          )
          .get(...memberIds, ...memberIds, ...memberIds) as { m: number; r: number; out_err: number })
      : { m: 0, r: 0, out_err: 0 };
    const statusRow = memberIds.length
      ? (this.db
          .prepare(`select coalesce(max(rowid), 0) as r, coalesce(max(at), 0) as a from status_events where agent_id in (${placeholders})`)
          .get(...memberIds) as { r: number; a: number })
      : { r: 0, a: 0 };
    const runRow = this.db
      .prepare(
        `select coalesce(max(id), 0) as max_id,
                coalesce(max(ended_at), 0) as max_end,
                coalesce(sum(case when end_kind is not null then 1 else 0 end), 0) as closed_n,
                coalesce(sum(case when delivery_status = 'delivered' then 3 when delivery_status = 'failed' then 2 when delivery_status = 'uncertain' then 1 else 0 end), 0) as deliv_sig
         from worker_runs where workstream_id = ?`,
      )
      .get(wsId) as { max_id: number; max_end: number; closed_n: number; deliv_sig: number };
    const dispRow = this.db
      .prepare("select coalesce(max(last_task_at), 0) as t, coalesce(max(closed_at), 0) as c from dispatch_workers where workstream_id = ?")
      .get(wsId) as { t: number; c: number };
    return `${msgMax.m}:${msgMax.r}:${msgMax.out_err}:${runRow.max_id}:${runRow.max_end}:${runRow.closed_n}:${runRow.deliv_sig}:${dispRow.t}:${dispRow.c}:${statusRow.r}:${statusRow.a}`;
  }

  /** All workstreams with their thread IDs (oldest first), by creation time. */
  listWorkstreams(): (WorkstreamRow & { thread_ids: string[] })[] {
    const ws = this.db.prepare("select * from workstreams order by created_at, id").all() as unknown as WorkstreamRow[];
    const members = this.db
      .prepare("select agent_id, workstream_id from workstream_threads order by added_at, agent_id")
      .all() as { agent_id: string; workstream_id: string }[];
    return ws.map((w) => ({ ...w, thread_ids: members.filter((m) => m.workstream_id === w.id).map((m) => m.agent_id) }));
  }
}

function resolveDispatchMap(
  rows: Map<string, RegistryRow>,
  dispatched?: Registry | ReadonlyMap<string, DispatchWorkerRow> | readonly DispatchWorkerRow[],
): { hasSource: boolean; active: Map<string, DispatchWorkerRow> } {
  const active = new Map<string, DispatchWorkerRow>();
  const add = (list: Iterable<DispatchWorkerRow>) => {
    for (const d of list) if (d.closed_at === null) active.set(d.agent_id, d);
  };
  if (dispatched instanceof Registry) {
    add(dispatched.dispatchedWorkers());
    return { hasSource: true, active };
  }
  if (dispatched instanceof Map) {
    add((dispatched as ReadonlyMap<string, DispatchWorkerRow>).values());
    return { hasSource: true, active };
  }
  if (Array.isArray(dispatched)) {
    add(dispatched);
    return { hasSource: true, active };
  }
  for (const row of rows.values()) {
    const owner = rowRegistry.get(row);
    if (owner) {
      add(owner.dispatchedWorkers());
      return { hasSource: true, active };
    }
  }
  return { hasSource: false, active };
}

/**
 * Copies registry data into the views: id, role, note, declared parent, and active dispatch provenance.
 * A declared parent wins over a native one. A parent that is not in the snapshot is dropped,
 * so the agent shows at the top level.
 */
export function applyRegistry(
  views: AgentView[],
  rows: Map<string, RegistryRow>,
  dispatched?: Registry | ReadonlyMap<string, DispatchWorkerRow> | readonly DispatchWorkerRow[],
): AgentView[] {
  const keyById = new Map<string, string>();
  for (const v of views) {
    const row = rows.get(v.key);
    if (row) keyById.set(row.id, v.key);
  }
  const { hasSource: hasDispatchSource, active: dispatchById } = resolveDispatchMap(rows, dispatched);
  const keys = new Set(views.map((v) => v.key));
  return views.map((v) => {
    const row = rows.get(v.key);
    if (!row) return v;
    const declared = row.parent_id ? keyById.get(row.parent_id) : undefined;
    const activeDispatch = dispatchById.get(row.id);
    const out: AgentView = {
      ...v,
      id: row.id,
      role: row.role,
      roleNote: row.role_note,
      firstSeenAt: row.created_at,
    };
    if (activeDispatch) {
      out.dispatch = {
        by: "server",
        at: activeDispatch.started_at,
        ...(activeDispatch.task !== null ? { task: activeDispatch.task } : {}),
      };
    } else if (hasDispatchSource) {
      delete out.dispatch;
    }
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
