// Advisory board storage (SQLite) and migrations.
// Owns boards, seats, topics, board_rounds, board_requests, board_messages, and thoughts.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  BOARD_FLOW_STATES,
  BOARD_MESSAGE_KINDS,
  BOARD_PRESET_ROLES,
  BOARD_REQUEST_STATUSES,
  BOARD_ROUND_STATUSES,
  BOARD_SEAT_KINDS,
  BOARD_STANCES,
  BOARD_TOPIC_MODES,
  type AgentView,
  type BoardEnsureRequest,
  type BoardFlowState,
  type BoardMessageKind,
  type BoardMessageView,
  type BoardReadView,
  type BoardRequestStatus,
  type BoardRequestView,
  type BoardRoundStatus,
  type BoardRoundView,
  type BoardSeatInput,
  type BoardSeatKind,
  type BoardSeatPatch,
  type BoardSeatRuntimeState,
  type BoardSeatView,
  type BoardStance,
  type BoardThoughtView,
  type BoardTopicCreateRequest,
  type BoardTopicDetailView,
  type BoardTopicMode,
  type BoardTopicPatch,
  type BoardTopicView,
  type BoardView,
  type Snapshot,
} from "../shared/types.ts";
import type { HerdrAgent } from "./herdr.ts";
import { RegistryError, type Registry } from "./registry.ts";

export const MAX_SEAT_NAME = 32;
export const MAX_SEAT_LABEL = 64;
export const MAX_SEAT_ROLE = 4000;
export const MAX_SEAT_MODEL = 120;
export const MAX_TOPIC_TITLE = 160;
export const MAX_BOARD_MESSAGE = 20_000;
export const MAX_THOUGHT = 2000;
export const MAX_STARTUP_ERROR = 1000;

const SEAT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

function normalizeStartupError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  const clean = raw.replace(/\s+/g, " ").trim();
  return (clean || "Seat failed to start.").slice(0, MAX_STARTUP_ERROR);
}

/** Context passed by server/main.ts to W2's flow runner helpers in server/boardFlow.ts. */
export interface BoardFlowContext {
  registry: Registry;
  store: BoardStore;
  snapshot: Snapshot;
  herdrSocket: string;
  promptAgent: (paneId: string, text: string) => Promise<void>;
  readAgent: (paneId: string, lines: number) => Promise<string>;
  listAgents: () => Promise<HerdrAgent[]>;
  startAgent: (paneId: string, name: string, kind: string, args: string[]) => Promise<void>;
  refresh: () => Promise<void>;
  scheduleRefresh: () => void;
  now: () => number;
}

export interface BoardFlowStartResult {
  seat: BoardSeatView;
  paneId: string;
  agentId: string | null;
  message: string;
}

export interface BoardRow {
  id: string;
  workstream_id: string;
  created_at: number;
  updated_at: number;
}

export interface BoardSeatRow {
  id: string;
  board_id: string;
  workstream_id: string;
  name: string;
  label: string;
  role_text: string;
  kind: BoardSeatKind;
  model: string | null;
  pane_id: string | null;
  agent_id: string | null;
  position: number;
  active: number;
  startup_state?: "starting" | "failed" | null;
  startup_error?: string | null;
  startup_at?: number | null;
  last_seen_message_id: string | null;
  last_replied_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface BoardTopicRow {
  id: string;
  board_id: string;
  workstream_id: string;
  title: string;
  mode: BoardTopicMode;
  flow_state: BoardFlowState;
  active_round_id: string | null;
  active_seat_id: string | null;
  chain_count: number;
  archived: number;
  created_at: number;
  updated_at: number;
}

interface BoardRoundRow {
  id: string;
  board_id: string;
  topic_id: string;
  mode: BoardTopicMode;
  trigger_message_id: string | null;
  status: BoardRoundStatus;
  turn_count: number;
  created_at: number;
  completed_at: number | null;
}

interface BoardRequestRow {
  id: string;
  board_id: string;
  topic_id: string;
  round_id: string;
  seat_id: string;
  seat_name: string;
  mode: BoardTopicMode;
  prompt_message_id: string | null;
  status: BoardRequestStatus;
  reply_message_id: string | null;
  prompted_at: number;
  late_at?: number | null;
  expires_at: number | null;
  closed_at: number | null;
  error?: string | null;
}

interface BoardMessageRow {
  id: string;
  board_id: string;
  topic_id: string;
  round_id: string | null;
  request_id: string | null;
  speaker_type: "user" | "seat" | "system";
  seat_id: string | null;
  seat_name: string | null;
  seat_label: string | null;
  text: string;
  kind: BoardMessageKind;
  stance: BoardStance | null;
  reply_to_message_id: string | null;
  asked_seat_ids: string;
  created_at: number;
}

interface BoardThoughtRow {
  id: string;
  board_id: string;
  topic_id: string;
  round_id: string | null;
  after_message_id: string | null;
  seat_id: string;
  seat_name: string;
  seat_label: string;
  thought: string;
  urge: number;
  selected: number;
  created_at: number;
}

const BOARD_TABLES_DDL = `
  create table if not exists schema_migrations (
    version    integer primary key,
    name       text not null,
    applied_at integer not null
  );
  create table if not exists boards (
    id            text primary key,
    workstream_id text not null unique,
    created_at    integer not null,
    updated_at    integer not null
  );
  create table if not exists seats (
    id                   text primary key,
    board_id             text not null references boards(id) on delete cascade,
    name                 text not null,
    label                text not null,
    role_text            text not null default '',
    kind                 text not null,
    model                text,
    pane_id              text,
    agent_id             text,
    position             integer not null default 0,
    active               integer not null default 1,
    startup_state        text,
    startup_error        text,
    startup_at           integer,
    last_seen_message_id text,
    last_replied_at      integer,
    created_at           integer not null,
    updated_at           integer not null
  );
  create table if not exists topics (
    id              text primary key,
    board_id        text not null references boards(id) on delete cascade,
    title           text not null,
    mode            text not null default 'open',
    flow_state      text not null default 'waiting_user',
    active_round_id text,
    active_seat_id  text,
    chain_count     integer not null default 0,
    archived        integer not null default 0,
    created_at      integer not null,
    updated_at      integer not null
  );
  create table if not exists board_rounds (
    id                 text primary key,
    board_id           text not null references boards(id) on delete cascade,
    topic_id           text not null references topics(id) on delete cascade,
    mode               text not null,
    trigger_message_id text,
    status             text not null default 'open',
    turn_count         integer not null default 0,
    created_at         integer not null,
    completed_at       integer
  );
  create table if not exists board_requests (
    id                text primary key,
    board_id          text not null references boards(id) on delete cascade,
    topic_id          text not null references topics(id) on delete cascade,
    round_id          text not null references board_rounds(id) on delete cascade,
    seat_id           text not null references seats(id) on delete cascade,
    mode              text not null,
    prompt_message_id text,
    status            text not null default 'open',
    reply_message_id  text,
    prompted_at       integer not null,
    late_at           integer,
    expires_at        integer,
    closed_at         integer,
    error             text
  );
  create table if not exists board_messages (
    id                  text primary key,
    board_id            text not null references boards(id) on delete cascade,
    topic_id            text not null references topics(id) on delete cascade,
    round_id            text,
    request_id          text,
    speaker_type        text not null,
    seat_id             text,
    text                text not null,
    kind                text not null,
    stance              text,
    reply_to_message_id text,
    asked_seat_ids      text not null default '[]',
    created_at          integer not null
  );
  create table if not exists thoughts (
    id               text primary key,
    board_id         text not null references boards(id) on delete cascade,
    topic_id         text not null references topics(id) on delete cascade,
    round_id         text,
    after_message_id text,
    seat_id          text not null references seats(id) on delete cascade,
    thought          text not null,
    urge             integer not null,
    selected         integer not null default 0,
    created_at       integer not null
  );
  create table if not exists board_outbox_receipts (
    board_id     text not null references boards(id) on delete cascade,
    filename     text not null,
    kind         text not null,
    message_id   text not null,
    processed_at integer not null,
    primary key (board_id, filename)
  );
`;

const BOARD_INDEXES_DDL = `
  create unique index if not exists seats_board_name on seats(board_id, name);
  create index if not exists seats_agent on seats(agent_id) where agent_id is not null;
  create index if not exists seats_pane on seats(pane_id) where pane_id is not null;
  create index if not exists topics_board on topics(board_id, created_at);
  create index if not exists board_rounds_topic on board_rounds(topic_id, created_at);
  create index if not exists board_requests_topic_status on board_requests(topic_id, status);
  create index if not exists board_requests_round on board_requests(round_id);
  create unique index if not exists board_messages_request on board_messages(request_id) where request_id is not null;
  create index if not exists board_messages_topic on board_messages(topic_id, created_at);
  create index if not exists thoughts_topic on thoughts(topic_id, created_at);
  create index if not exists thoughts_message on thoughts(after_message_id);
`;

/** Creates and migrates all advisory-board SQLite tables idempotently. */
export function migrateBoardTables(db: DatabaseSync, now = Date.now()): void {
  db.exec(BOARD_TABLES_DDL);
  ensureColumns(db, "seats", [
    ["label", "text not null default ''"],
    ["role_text", "text not null default ''"],
    ["model", "text"],
    ["pane_id", "text"],
    ["agent_id", "text"],
    ["position", "integer not null default 0"],
    ["active", "integer not null default 1"],
    ["startup_state", "text"],
    ["startup_error", "text"],
    ["startup_at", "integer"],
    ["last_seen_message_id", "text"],
    ["last_replied_at", "integer"],
  ]);
  ensureColumns(db, "topics", [
    ["mode", "text not null default 'open'"],
    ["flow_state", "text not null default 'waiting_user'"],
    ["active_round_id", "text"],
    ["active_seat_id", "text"],
    ["chain_count", "integer not null default 0"],
    ["archived", "integer not null default 0"],
  ]);
  ensureColumns(db, "board_requests", [
    ["late_at", "integer"],
    ["error", "text"],
  ]);
  db.exec(BOARD_INDEXES_DDL);
  const openIdx = db
    .prepare("select sql from sqlite_master where type = 'index' and name = 'board_requests_one_open_per_seat'")
    .get() as { sql: string | null } | undefined;
  if (!openIdx) {
    db.exec("create unique index board_requests_one_open_per_seat on board_requests(seat_id) where status in ('open', 'late')");
  } else if (openIdx.sql && !openIdx.sql.toLowerCase().includes("'late'")) {
    db.exec("drop index if exists board_requests_one_open_per_seat");
    db.exec("create unique index board_requests_one_open_per_seat on board_requests(seat_id) where status in ('open', 'late')");
  }
  const existingV1 = db.prepare("select version from schema_migrations where version = 1").get() as { version: number } | undefined;
  if (!existingV1) {
    db.prepare("insert into schema_migrations (version, name, applied_at) values (?, ?, ?)").run(1, "advisory_board_v1", now);
  }
}

function ensureColumns(db: DatabaseSync, table: string, cols: [string, string][]): void {
  const present = new Set((db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  for (const [name, ddl] of cols) {
    if (!present.has(name)) db.exec(`alter table ${table} add column ${name} ${ddl}`);
  }
}

/** Deletes all advisory board records belonging to a workstream (call inside deleteWorkstream transaction). */
export function deleteWorkstreamBoards(db: DatabaseSync, workstreamId: string): void {
  const boardIds = (db.prepare("select id from boards where workstream_id = ?").all(workstreamId) as { id: string }[]).map((r) => r.id);
  for (const boardId of boardIds) {
    db.prepare("delete from board_outbox_receipts where board_id = ?").run(boardId);
    db.prepare("delete from thoughts where board_id = ?").run(boardId);
    db.prepare("delete from board_messages where board_id = ?").run(boardId);
    db.prepare("delete from board_requests where board_id = ?").run(boardId);
    db.prepare("delete from board_rounds where board_id = ?").run(boardId);
    db.prepare("delete from topics where board_id = ?").run(boardId);
    db.prepare("delete from seats where board_id = ?").run(boardId);
    db.prepare("delete from boards where id = ?").run(boardId);
  }
}

/** Extracts active seat IDs addressed via `@name` or `@ask name` in text, preserving order. */
export function extractAskedSeatIds(
  text: string,
  seats: Pick<BoardSeatRow, "id" | "name" | "active">[],
  excludeSeatId?: string | null,
): string[] {
  const byName = new Map(seats.filter((s) => s.active !== 0).map((s) => [s.name.toLowerCase(), s.id]));
  const re = /(?:^|[\s([{"'.,;!?])@(?:ask\s+@?)?([a-z][a-z0-9-]{0,31})(?=$|[\s)\]}"'.,:;!?])/gi;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(re)) {
    const id = byName.get(m[1]!.toLowerCase());
    if (!id || id === excludeSeatId || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Derives display runtime state for a seat from startup state, snapshot agents, open requests, and topic flow state. */
export function deriveSeatState(
  seat: Pick<BoardSeatRow, "id" | "agent_id" | "pane_id"> & { startup_state?: "starting" | "failed" | null },
  agents: AgentView[],
  openRequests: Array<Pick<BoardRequestView, "seatId"> & { status?: BoardRequestStatus }>,
  scoringTopic: boolean,
): BoardSeatRuntimeState {
  if (seat.startup_state === "starting") return "starting";
  if (seat.startup_state === "failed") return "failed";
  const agent =
    (seat.agent_id ? agents.find((a) => a.id === seat.agent_id) : undefined) ??
    (seat.pane_id ? agents.find((a) => a.herdr?.paneId === seat.pane_id) : undefined);
  if (!agent) return seat.pane_id || seat.agent_id ? "stopped" : "unstarted";
  if (agent.stopped || agent.status === "stopped") return "stopped";
  if (agent.status === "blocked") return "blocked";
  if (openRequests.some((r) => r.seatId === seat.id && r.status !== "late") || agent.status === "working") return "speaking";
  if (scoringTopic) return "thinking";
  return "idle";
}

function defaultLabel(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((p) => p.slice(0, 1).toUpperCase() + p.slice(1))
    .join(" ");
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export class BoardStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private workstreamExists(workstreamId: string): boolean {
    return !!this.db.prepare("select 1 from workstreams where id = ?").get(workstreamId);
  }

  private agentExists(agentId: string): boolean {
    return !!this.db.prepare("select 1 from agents where id = ?").get(agentId);
  }

  private normalizeSeatName(raw: unknown): string {
    const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!SEAT_NAME_RE.test(name)) {
      throw new RegistryError(400, `seat name must match ${SEAT_NAME_RE.source} (1 to ${MAX_SEAT_NAME} lowercase letters, digits, hyphens)`);
    }
    return name;
  }

  private normalizeSeatKind(raw: unknown): BoardSeatKind {
    if (!(BOARD_SEAT_KINDS as readonly unknown[]).includes(raw)) {
      throw new RegistryError(400, `kind must be one of: ${BOARD_SEAT_KINDS.join(", ")}`);
    }
    return raw as BoardSeatKind;
  }

  private normalizeTopicMode(raw: unknown): BoardTopicMode {
    if (!(BOARD_TOPIC_MODES as readonly unknown[]).includes(raw)) {
      throw new RegistryError(400, `mode must be one of: ${BOARD_TOPIC_MODES.join(", ")}`);
    }
    return raw as BoardTopicMode;
  }

  private toBoardView(row: BoardRow): BoardView {
    return { id: row.id, workstreamId: row.workstream_id, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  private toSeatView(
    row: BoardSeatRow,
    agents: AgentView[],
    openRequests: Array<Pick<BoardRequestView, "seatId"> & { status?: BoardRequestStatus }>,
    scoringTopic: boolean,
  ): BoardSeatView {
    return {
      id: row.id,
      boardId: row.board_id,
      workstreamId: row.workstream_id,
      name: row.name,
      label: row.label,
      roleText: row.role_text,
      kind: row.kind,
      model: row.model,
      paneId: row.pane_id,
      agentId: row.agent_id,
      position: row.position,
      active: row.active !== 0,
      state: deriveSeatState(row, agents, openRequests, scoringTopic),
      startupError: row.startup_state === "failed" ? (row.startup_error ?? "Seat failed to start.") : null,
      startupAt: row.startup_at ?? null,
      lastSeenMessageId: row.last_seen_message_id,
      lastRepliedAt: row.last_replied_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private toTopicView(row: BoardTopicRow): BoardTopicView {
    const stats = this.db
      .prepare("select count(*) as cnt, max(created_at) as last_at from board_messages where topic_id = ?")
      .get(row.id) as { cnt: number; last_at: number | null };
    return {
      id: row.id,
      boardId: row.board_id,
      workstreamId: row.workstream_id,
      title: row.title,
      mode: row.mode,
      flowState: row.flow_state,
      activeRoundId: row.active_round_id,
      activeSeatId: row.active_seat_id,
      chainCount: row.chain_count,
      archived: row.archived !== 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastMessageAt: stats.last_at ?? null,
      messageCount: stats.cnt ?? 0,
    };
  }

  private toRoundView(row: BoardRoundRow): BoardRoundView {
    return {
      id: row.id,
      boardId: row.board_id,
      topicId: row.topic_id,
      mode: row.mode,
      triggerMessageId: row.trigger_message_id,
      status: row.status,
      turnCount: row.turn_count,
      createdAt: row.created_at,
      completedAt: row.completed_at,
    };
  }

  private toRequestView(row: BoardRequestRow): BoardRequestView {
    return {
      id: row.id,
      boardId: row.board_id,
      topicId: row.topic_id,
      roundId: row.round_id,
      seatId: row.seat_id,
      seatName: row.seat_name,
      mode: row.mode,
      promptMessageId: row.prompt_message_id,
      status: row.status,
      replyMessageId: row.reply_message_id,
      promptedAt: row.prompted_at,
      lateAt: row.late_at ?? null,
      expiresAt: row.expires_at,
      closedAt: row.closed_at,
      error: row.error ?? null,
    };
  }

  private toThoughtView(row: BoardThoughtRow): BoardThoughtView {
    return {
      id: row.id,
      boardId: row.board_id,
      topicId: row.topic_id,
      roundId: row.round_id,
      afterMessageId: row.after_message_id,
      seatId: row.seat_id,
      seatName: row.seat_name,
      seatLabel: row.seat_label,
      thought: row.thought,
      urge: row.urge,
      selected: row.selected !== 0,
      createdAt: row.created_at,
    };
  }

  private toMessageView(row: BoardMessageRow, thoughts?: BoardThoughtView[]): BoardMessageView {
    return {
      id: row.id,
      boardId: row.board_id,
      topicId: row.topic_id,
      roundId: row.round_id,
      requestId: row.request_id,
      speakerType: row.speaker_type,
      seatId: row.seat_id,
      seatName: row.seat_name,
      seatLabel: row.seat_label,
      text: row.text,
      kind: row.kind,
      stance: row.stance,
      replyToMessageId: row.reply_to_message_id,
      askedSeatIds: parseJsonArray(row.asked_seat_ids),
      ...(thoughts ? { thoughts } : {}),
      createdAt: row.created_at,
    };
  }

  // --- Boards ---

  getBoard(boardId: string): BoardView | undefined {
    const row = this.db.prepare("select * from boards where id = ?").get(boardId) as BoardRow | undefined;
    return row ? this.toBoardView(row) : undefined;
  }

  getBoardByWorkstream(workstreamId: string): BoardView | undefined {
    const row = this.db.prepare("select * from boards where workstream_id = ?").get(workstreamId) as BoardRow | undefined;
    return row ? this.toBoardView(row) : undefined;
  }

  listBoards(): BoardView[] {
    const rows = this.db.prepare("select * from boards order by created_at, id").all() as unknown as BoardRow[];
    return rows.map((r) => this.toBoardView(r));
  }

  /** Creates the workstream's standing board if missing (optionally seeding preset or custom seats). */
  ensureBoard(
    workstreamId: string,
    opts: BoardEnsureRequest & { now?: number } = {},
  ): { board: BoardView; created: boolean } {
    if (!this.workstreamExists(workstreamId)) throw new RegistryError(404, "unknown workstream");
    const existing = this.getBoardByWorkstream(workstreamId);
    if (existing) return { board: existing, created: false };

    const now = opts.now ?? Date.now();
    const id = crypto.randomUUID();
    this.db.exec("begin");
    try {
      this.db
        .prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)")
        .run(id, workstreamId, now, now);

      const initialSeats: BoardSeatInput[] = opts.seats
        ? opts.seats
        : opts.seedPresets !== false
          ? BOARD_PRESET_ROLES.map((p, i) => ({
              name: p.name,
              label: p.label,
              roleText: p.roleText,
              kind: p.defaultKind,
              position: i,
            }))
          : [];
      for (let i = 0; i < initialSeats.length; i++) {
        this.insertSeat(id, { position: i, ...initialSeats[i]! }, now);
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return { board: this.getBoard(id)!, created: true };
  }

  // --- Seats ---

  listSeats(boardId: string, opts: { includeInactive?: boolean } = {}): BoardSeatRow[] {
    const filter = opts.includeInactive ? "" : "and s.active = 1";
    return this.db
      .prepare(
        `select s.*, b.workstream_id
           from seats s join boards b on b.id = s.board_id
          where s.board_id = ? ${filter}
          order by s.position asc, s.created_at asc, s.id asc`,
      )
      .all(boardId) as unknown as BoardSeatRow[];
  }

  listAllSeats(opts: { includeInactive?: boolean } = {}): BoardSeatRow[] {
    const filter = opts.includeInactive ? "" : "where s.active = 1";
    return this.db
      .prepare(
        `select s.*, b.workstream_id
           from seats s join boards b on b.id = s.board_id
          ${filter}
          order by s.board_id, s.position asc, s.created_at asc`,
      )
      .all() as unknown as BoardSeatRow[];
  }

  listSeatViews(boardId: string, agents: AgentView[] = [], opts: { includeInactive?: boolean } = {}): BoardSeatView[] {
    const openReqs = this.listOpenRequestsForBoard(boardId);
    const scoring = !!this.db
      .prepare("select 1 from topics where board_id = ? and archived = 0 and flow_state = 'scoring' limit 1")
      .get(boardId);
    return this.listSeats(boardId, opts).map((r) => this.toSeatView(r, agents, openReqs, scoring));
  }

  listAllSeatViews(agents: AgentView[] = []): BoardSeatView[] {
    const openReqs = this.listOpenRequests();
    const scoringBoards = new Set(
      (this.db.prepare("select distinct board_id from topics where archived = 0 and flow_state = 'scoring'").all() as { board_id: string }[]).map(
        (r) => r.board_id,
      ),
    );
    return this.listAllSeats().map((r) => this.toSeatView(r, agents, openReqs, scoringBoards.has(r.board_id)));
  }

  getSeat(seatId: string): BoardSeatRow | undefined {
    return this.db
      .prepare("select s.*, b.workstream_id from seats s join boards b on b.id = s.board_id where s.id = ?")
      .get(seatId) as BoardSeatRow | undefined;
  }

  getSeatByName(boardId: string, name: string): BoardSeatRow | undefined {
    return this.db
      .prepare("select s.*, b.workstream_id from seats s join boards b on b.id = s.board_id where s.board_id = ? and s.name = ?")
      .get(boardId, name.trim().toLowerCase()) as BoardSeatRow | undefined;
  }

  findSeatByAgentId(agentId: string): BoardSeatRow | undefined {
    return this.db
      .prepare("select s.*, b.workstream_id from seats s join boards b on b.id = s.board_id where s.agent_id = ? and s.active = 1")
      .get(agentId) as BoardSeatRow | undefined;
  }

  findSeatByPaneId(paneId: string): BoardSeatRow | undefined {
    return this.db
      .prepare("select s.*, b.workstream_id from seats s join boards b on b.id = s.board_id where s.pane_id = ? and s.active = 1")
      .get(paneId) as BoardSeatRow | undefined;
  }

  private checkAgentSeatBinding(agentId: string, ignoreSeatId?: string): void {
    if (!this.agentExists(agentId)) throw new RegistryError(404, "unknown agent");
    const other = this.db
      .prepare("select id, name from seats where agent_id = ? and active = 1 and id != ?")
      .get(agentId, ignoreSeatId ?? "") as { id: string; name: string } | undefined;
    if (other) throw new RegistryError(409, `agent is already assigned to seat "${other.name}"`);
    const wsThread = this.db.prepare("select workstream_id from workstream_threads where agent_id = ?").get(agentId) as
      | { workstream_id: string }
      | undefined;
    if (wsThread) throw new RegistryError(409, "Main or an idea thread cannot be an advisory board seat");
    const orch = this.db.prepare("select name from workstreams where orchestrator_id = ?").get(agentId) as { name: string } | undefined;
    if (orch) throw new RegistryError(409, `an orchestrator ("${orch.name}") cannot be an advisory board seat`);
  }

  private insertSeat(boardId: string, input: BoardSeatInput, now: number): BoardSeatRow {
    const name = this.normalizeSeatName(input.name);
    const kind = this.normalizeSeatKind(input.kind);
    const dup = this.getSeatByName(boardId, name);
    if (dup) throw new RegistryError(409, `a seat named "${name}" already exists on this board`);

    const label = (typeof input.label === "string" ? input.label.trim() : "") || defaultLabel(name);
    if (label.length > MAX_SEAT_LABEL) throw new RegistryError(400, `label must be at most ${MAX_SEAT_LABEL} characters`);
    const roleText = typeof input.roleText === "string" ? input.roleText.trim() : "";
    if (roleText.length > MAX_SEAT_ROLE) throw new RegistryError(400, `roleText must be at most ${MAX_SEAT_ROLE} characters`);
    const model = input.model === undefined || input.model === null ? null : String(input.model).trim() || null;
    if (model && model.length > MAX_SEAT_MODEL) throw new RegistryError(400, `model must be at most ${MAX_SEAT_MODEL} characters`);
    const paneId = input.paneId ? String(input.paneId).trim() || null : null;
    const agentId = input.agentId ? String(input.agentId).trim() || null : null;
    if (agentId) this.checkAgentSeatBinding(agentId);

    const maxPos = this.db.prepare("select coalesce(max(position), -1) as m from seats where board_id = ?").get(boardId) as { m: number };
    const position = typeof input.position === "number" && Number.isFinite(input.position) ? Math.trunc(input.position) : maxPos.m + 1;
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into seats (id, board_id, name, label, role_text, kind, model, pane_id, agent_id, position, active, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(id, boardId, name, label, roleText, kind, model, paneId, agentId, position, now, now);
    this.db.prepare("update boards set updated_at = ? where id = ?").run(now, boardId);
    return this.getSeat(id)!;
  }

  addSeat(boardId: string, input: BoardSeatInput, now = Date.now()): BoardSeatRow {
    if (!this.getBoard(boardId)) throw new RegistryError(404, "unknown board");
    return this.insertSeat(boardId, input, now);
  }

  updateSeat(seatId: string, patch: BoardSeatPatch, now = Date.now()): BoardSeatRow {
    const row = this.getSeat(seatId);
    if (!row) throw new RegistryError(404, "unknown seat");

    const name = patch.name === undefined ? row.name : this.normalizeSeatName(patch.name);
    if (name !== row.name) {
      const dup = this.getSeatByName(row.board_id, name);
      if (dup && dup.id !== seatId) throw new RegistryError(409, `a seat named "${name}" already exists on this board`);
    }
    const kind = patch.kind === undefined ? row.kind : this.normalizeSeatKind(patch.kind);
    const label =
      patch.label === undefined
        ? row.label
        : (typeof patch.label === "string" ? patch.label.trim() : "") || defaultLabel(name);
    if (label.length > MAX_SEAT_LABEL) throw new RegistryError(400, `label must be at most ${MAX_SEAT_LABEL} characters`);
    const roleText =
      patch.roleText === undefined ? row.role_text : typeof patch.roleText === "string" ? patch.roleText.trim() : row.role_text;
    if (roleText.length > MAX_SEAT_ROLE) throw new RegistryError(400, `roleText must be at most ${MAX_SEAT_ROLE} characters`);
    const model =
      patch.model === undefined ? row.model : patch.model === null ? null : String(patch.model).trim() || null;
    if (model && model.length > MAX_SEAT_MODEL) throw new RegistryError(400, `model must be at most ${MAX_SEAT_MODEL} characters`);
    const paneId = patch.paneId === undefined ? row.pane_id : patch.paneId ? String(patch.paneId).trim() || null : null;
    const agentId = patch.agentId === undefined ? row.agent_id : patch.agentId ? String(patch.agentId).trim() || null : null;
    if (agentId && agentId !== row.agent_id) this.checkAgentSeatBinding(agentId, seatId);
    const position =
      patch.position === undefined
        ? row.position
        : typeof patch.position === "number" && Number.isFinite(patch.position)
          ? Math.trunc(patch.position)
          : row.position;
    const active = patch.active === undefined ? row.active : patch.active ? 1 : 0;

    this.db
      .prepare(
        `update seats
            set name = ?, label = ?, role_text = ?, kind = ?, model = ?, pane_id = ?, agent_id = ?, position = ?, active = ?, updated_at = ?
          where id = ?`,
      )
      .run(name, label, roleText, kind, model, paneId, agentId, position, active, now, seatId);
    this.db.prepare("update boards set updated_at = ? where id = ?").run(now, row.board_id);
    return this.getSeat(seatId)!;
  }

  removeSeat(seatId: string, now = Date.now()): { id: string; deleted: boolean; active: boolean } {
    const row = this.getSeat(seatId);
    if (!row) throw new RegistryError(404, "unknown seat");

    this.db.exec("begin");
    try {
      const openReq = this.getOpenRequestForSeat(seatId);
      if (openReq) this.closeRequestInTx(openReq.id, "cancelled", now);
      this.db.prepare("update topics set active_seat_id = null, updated_at = ? where active_seat_id = ?").run(now, seatId);

      const hasMsgs = !!this.db.prepare("select 1 from board_messages where seat_id = ? limit 1").get(seatId);
      const hasThoughts = !!this.db.prepare("select 1 from thoughts where seat_id = ? limit 1").get(seatId);
      if (hasMsgs || hasThoughts) {
        this.db
          .prepare(
            "update seats set active = 0, pane_id = null, agent_id = null, startup_state = null, startup_error = null, updated_at = ? where id = ?",
          )
          .run(now, seatId);
        this.db.exec("commit");
        return { id: seatId, deleted: false, active: false };
      }
      this.db.prepare("delete from board_requests where seat_id = ?").run(seatId);
      this.db.prepare("delete from seats where id = ?").run(seatId);
      this.db.exec("commit");
      return { id: seatId, deleted: true, active: false };
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  bindSeatAgent(seatId: string, agentId: string | null, paneId: string | null, now = Date.now()): BoardSeatRow {
    return this.updateSeat(seatId, { agentId, paneId }, now);
  }

  /** Marks an active seat as currently starting up so UI cards surface `starting`. */
  markSeatStarting(seatId: string, now = Date.now()): BoardSeatRow {
    const row = this.getSeat(seatId);
    if (!row || row.active === 0) throw new RegistryError(404, "unknown or inactive seat");
    this.db
      .prepare("update seats set startup_state = 'starting', startup_error = null, startup_at = ?, updated_at = ? where id = ?")
      .run(now, now, seatId);
    return this.getSeat(seatId)!;
  }

  /** Clears seat startup state/error and optionally binds the spawned agent/pane after startup succeeds. */
  markSeatStartupSucceeded(
    seatId: string,
    binding?: { agentId?: string | null; paneId?: string | null },
    now = Date.now(),
  ): BoardSeatRow {
    const row = this.getSeat(seatId);
    if (!row) throw new RegistryError(404, "unknown seat");
    const agentId = binding?.agentId === undefined ? row.agent_id : binding.agentId ? String(binding.agentId).trim() || null : null;
    const paneId = binding?.paneId === undefined ? row.pane_id : binding.paneId ? String(binding.paneId).trim() || null : null;
    if (agentId && agentId !== row.agent_id) this.checkAgentSeatBinding(agentId, seatId);
    this.db
      .prepare(
        "update seats set agent_id = ?, pane_id = ?, startup_state = null, startup_error = null, startup_at = ?, updated_at = ? where id = ?",
      )
      .run(agentId, paneId, now, now, seatId);
    return this.getSeat(seatId)!;
  }

  /** Persists a concrete seat startup failure so UI cards and round entries can surface it. */
  markSeatStartupFailed(seatId: string, error: unknown, now = Date.now()): BoardSeatRow {
    const row = this.getSeat(seatId);
    if (!row) throw new RegistryError(404, "unknown seat");
    const msg = normalizeStartupError(error);
    this.db
      .prepare("update seats set startup_state = 'failed', startup_error = ?, startup_at = ?, updated_at = ? where id = ?")
      .run(msg, now, now, seatId);
    return this.getSeat(seatId)!;
  }

  markSeatSeenMessage(seatId: string, messageId: string, now = Date.now()): void {
    const row = this.getSeat(seatId);
    if (!row) throw new RegistryError(404, "unknown seat");
    this.db.prepare("update seats set last_seen_message_id = ?, updated_at = ? where id = ?").run(messageId, now, seatId);
  }

  /** Keeps active seats synchronized with reconciled snapshot herdr agents (pane moves, freshly spawned seats). */
  reconcileSeatAgents(agents: AgentView[], now = Date.now()): void {
    const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
    const takenAgents = new Set<string>();
    const activeSeats = this.listAllSeats();
    for (const s of activeSeats) if (s.agent_id) takenAgents.add(s.agent_id);

    for (const s of activeSeats) {
      if (s.agent_id) {
        const a = byId.get(s.agent_id);
        if (a?.herdr && !a.stopped && a.herdr.paneId !== s.pane_id) {
          this.db.prepare("update seats set pane_id = ?, updated_at = ? where id = ?").run(a.herdr.paneId, now, s.id);
        }
        continue;
      }
      if (!s.pane_id) continue;
      const candidate = agents.find(
        (a) =>
          a.id &&
          a.source === "herdr" &&
          !a.stopped &&
          a.herdr?.paneId === s.pane_id &&
          a.kind === s.kind &&
          !takenAgents.has(a.id),
      );
      if (candidate) {
        const wsThread = this.db.prepare("select 1 from workstream_threads where agent_id = ?").get(candidate.id);
        const orch = this.db.prepare("select 1 from workstreams where orchestrator_id = ?").get(candidate.id);
        if (!wsThread && !orch) {
          this.db.prepare("update seats set agent_id = ?, updated_at = ? where id = ?").run(candidate.id, now, s.id);
          takenAgents.add(candidate.id);
        }
      }
    }
  }

  // --- Topics ---

  getTopic(topicId: string): BoardTopicRow | undefined {
    return this.db
      .prepare("select t.*, b.workstream_id from topics t join boards b on b.id = t.board_id where t.id = ?")
      .get(topicId) as BoardTopicRow | undefined;
  }

  getTopicView(topicId: string): BoardTopicView | undefined {
    const row = this.getTopic(topicId);
    return row ? this.toTopicView(row) : undefined;
  }

  listTopics(boardId: string, opts: { includeArchived?: boolean } = {}): BoardTopicView[] {
    const filter = opts.includeArchived ? "" : "and t.archived = 0";
    const rows = this.db
      .prepare(
        `select t.*, b.workstream_id
           from topics t join boards b on b.id = t.board_id
          where t.board_id = ? ${filter}
          order by t.updated_at desc, t.created_at desc, t.id desc`,
      )
      .all(boardId) as unknown as BoardTopicRow[];
    return rows.map((r) => this.toTopicView(r));
  }

  listAllTopics(opts: { includeArchived?: boolean } = {}): BoardTopicView[] {
    const filter = opts.includeArchived ? "" : "where t.archived = 0";
    const rows = this.db
      .prepare(
        `select t.*, b.workstream_id
           from topics t join boards b on b.id = t.board_id
          ${filter}
          order by t.updated_at desc, t.created_at desc`,
      )
      .all() as unknown as BoardTopicRow[];
    return rows.map((r) => this.toTopicView(r));
  }

  createTopic(boardId: string, input: BoardTopicCreateRequest, now = Date.now()): BoardTopicView {
    if (!this.getBoard(boardId)) throw new RegistryError(404, "unknown board");
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title || title.length > MAX_TOPIC_TITLE) {
      throw new RegistryError(400, `title must be 1 to ${MAX_TOPIC_TITLE} characters`);
    }
    const mode = input.mode === undefined ? "open" : this.normalizeTopicMode(input.mode);
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into topics (id, board_id, title, mode, flow_state, active_round_id, active_seat_id, chain_count, archived, created_at, updated_at)
         values (?, ?, ?, ?, 'waiting_user', null, null, 0, 0, ?, ?)`,
      )
      .run(id, boardId, title, mode, now, now);
    this.db.prepare("update boards set updated_at = ? where id = ?").run(now, boardId);
    return this.getTopicView(id)!;
  }

  updateTopic(topicId: string, patch: BoardTopicPatch, now = Date.now()): BoardTopicView {
    const row = this.getTopic(topicId);
    if (!row) throw new RegistryError(404, "unknown topic");
    const title = patch.title === undefined ? row.title : typeof patch.title === "string" ? patch.title.trim() : "";
    if (!title || title.length > MAX_TOPIC_TITLE) {
      throw new RegistryError(400, `title must be 1 to ${MAX_TOPIC_TITLE} characters`);
    }
    const mode = patch.mode === undefined ? row.mode : this.normalizeTopicMode(patch.mode);
    const archived = patch.archived === undefined ? row.archived : patch.archived ? 1 : 0;
    this.db
      .prepare("update topics set title = ?, mode = ?, archived = ?, updated_at = ? where id = ?")
      .run(title, mode, archived, now, topicId);
    return this.getTopicView(topicId)!;
  }

  setTopicFlowState(
    topicId: string,
    state: { flowState: BoardFlowState; activeRoundId?: string | null; activeSeatId?: string | null; chainCount?: number },
    now = Date.now(),
  ): BoardTopicView {
    const row = this.getTopic(topicId);
    if (!row) throw new RegistryError(404, "unknown topic");
    if (!(BOARD_FLOW_STATES as readonly unknown[]).includes(state.flowState)) {
      throw new RegistryError(400, `flowState must be one of: ${BOARD_FLOW_STATES.join(", ")}`);
    }
    const activeRoundId = state.activeRoundId === undefined ? row.active_round_id : state.activeRoundId;
    const activeSeatId = state.activeSeatId === undefined ? row.active_seat_id : state.activeSeatId;
    const chainCount = state.chainCount === undefined ? row.chain_count : Math.max(0, Math.trunc(state.chainCount));
    this.db
      .prepare(
        "update topics set flow_state = ?, active_round_id = ?, active_seat_id = ?, chain_count = ?, updated_at = ? where id = ?",
      )
      .run(state.flowState, activeRoundId, activeSeatId, chainCount, now, topicId);
    return this.getTopicView(topicId)!;
  }

  // --- Rounds & Requests ---

  createRound(input: {
    boardId: string;
    topicId: string;
    mode: BoardTopicMode;
    triggerMessageId: string | null;
    now?: number;
  }): BoardRoundView {
    const topic = this.getTopic(input.topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    if (topic.board_id !== input.boardId) throw new RegistryError(409, "topic does not belong to board");
    const mode = this.normalizeTopicMode(input.mode);
    const now = input.now ?? Date.now();
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into board_rounds (id, board_id, topic_id, mode, trigger_message_id, status, turn_count, created_at, completed_at)
         values (?, ?, ?, ?, ?, 'open', 0, ?, null)`,
      )
      .run(id, input.boardId, input.topicId, mode, input.triggerMessageId, now);
    return this.getRound(id)!;
  }

  getRound(roundId: string): BoardRoundView | undefined {
    const row = this.db.prepare("select * from board_rounds where id = ?").get(roundId) as BoardRoundRow | undefined;
    return row ? this.toRoundView(row) : undefined;
  }

  listRounds(topicId: string): BoardRoundView[] {
    const rows = this.db
      .prepare("select * from board_rounds where topic_id = ? order by created_at asc, rowid asc")
      .all(topicId) as unknown as BoardRoundRow[];
    return rows.map((r) => this.toRoundView(r));
  }

  completeRound(roundId: string, status: Exclude<BoardRoundStatus, "open">, now = Date.now()): BoardRoundView {
    const rawStatus: unknown = status;
    if (!(BOARD_ROUND_STATUSES as readonly unknown[]).includes(rawStatus) || rawStatus === "open") {
      throw new RegistryError(400, "invalid completed round status");
    }
    const row = this.getRound(roundId);
    if (!row) throw new RegistryError(404, "unknown round");
    this.db.exec("begin");
    try {
      this.db
        .prepare("update board_requests set status = 'cancelled', closed_at = ? where round_id = ? and status in ('open', 'late')")
        .run(now, roundId);
      this.db
        .prepare("update board_rounds set status = ?, completed_at = ? where id = ?")
        .run(status, now, roundId);
      this.db
        .prepare(
          "update topics set flow_state = 'waiting_user', active_round_id = null, active_seat_id = null, updated_at = ? where id = ? and active_round_id = ?",
        )
        .run(now, row.topicId, roundId);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return this.getRound(roundId)!;
  }

  openRequest(input: {
    boardId: string;
    topicId: string;
    roundId: string;
    seatId: string;
    mode: BoardTopicMode;
    promptMessageId: string | null;
    expiresAt?: number | null;
    now?: number;
  }): BoardRequestView {
    const seat = this.getSeat(input.seatId);
    if (!seat || seat.active === 0) throw new RegistryError(404, "unknown or inactive seat");
    if (seat.board_id !== input.boardId) throw new RegistryError(409, "seat belongs to another board");
    const topic = this.getTopic(input.topicId);
    if (!topic || topic.board_id !== input.boardId) throw new RegistryError(409, "topic belongs to another board");
    const round = this.getRound(input.roundId);
    if (!round || round.topicId !== input.topicId || round.status !== "open") {
      throw new RegistryError(409, "round is not open for this topic");
    }
    const existingOpen = this.getOpenRequestForSeat(input.seatId);
    if (existingOpen) {
      throw new RegistryError(409, `seat "${seat.name}" already has an open reply request`);
    }
    const now = input.now ?? Date.now();
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into board_requests (id, board_id, topic_id, round_id, seat_id, mode, prompt_message_id, status, reply_message_id, prompted_at, expires_at, closed_at)
         values (?, ?, ?, ?, ?, ?, ?, 'open', null, ?, ?, null)`,
      )
      .run(id, input.boardId, input.topicId, input.roundId, input.seatId, input.mode, input.promptMessageId, now, input.expiresAt ?? null);
    return this.getRequest(id)!;
  }

  getRequest(requestId: string): BoardRequestView | undefined {
    const row = this.db
      .prepare(
        `select r.*, s.name as seat_name
           from board_requests r join seats s on s.id = r.seat_id
          where r.id = ?`,
      )
      .get(requestId) as BoardRequestRow | undefined;
    return row ? this.toRequestView(row) : undefined;
  }

  getOpenRequestForSeat(seatId: string): BoardRequestView | undefined {
    const row = this.db
      .prepare(
        `select r.*, s.name as seat_name
           from board_requests r join seats s on s.id = r.seat_id
          where r.seat_id = ? and r.status in ('open', 'late')`,
      )
      .get(seatId) as BoardRequestRow | undefined;
    return row ? this.toRequestView(row) : undefined;
  }

  listOpenRequests(topicId?: string): BoardRequestView[] {
    const rows = (
      topicId
        ? this.db
            .prepare(
              `select r.*, s.name as seat_name
                 from board_requests r join seats s on s.id = r.seat_id
                where r.topic_id = ? and r.status in ('open', 'late')
                order by r.prompted_at asc, r.rowid asc`,
            )
            .all(topicId)
        : this.db
            .prepare(
              `select r.*, s.name as seat_name
                 from board_requests r join seats s on s.id = r.seat_id
                where r.status in ('open', 'late')
                order by r.prompted_at asc, r.rowid asc`,
            )
            .all()
    ) as unknown as BoardRequestRow[];
    return rows.map((r) => this.toRequestView(r));
  }

  private listOpenRequestsForBoard(boardId: string): BoardRequestView[] {
    const rows = this.db
      .prepare(
        `select r.*, s.name as seat_name
           from board_requests r join seats s on s.id = r.seat_id
          where r.board_id = ? and r.status in ('open', 'late')
          order by r.prompted_at asc, r.rowid asc`,
      )
      .all(boardId) as unknown as BoardRequestRow[];
    return rows.map((r) => this.toRequestView(r));
  }

  /** True while a round still has any reply-eligible (`open` or `late`) request. */
  hasOutstandingRequests(roundId: string): boolean {
    return !!this.db
      .prepare("select 1 from board_requests where round_id = ? and status in ('open', 'late') limit 1")
      .get(roundId);
  }

  /**
   * Idempotently marks an open request as `late` (no answer yet) while keeping it
   * outstanding and reply-eligible until the original round deadline (`expiresAt`).
   */
  markRequestLate(requestId: string, now = Date.now()): BoardRequestView | null {
    const req = this.getRequest(requestId);
    if (!req) return null;
    if (req.status === "late") return req;
    if (req.status !== "open") return null;
    if (req.expiresAt !== null && now >= req.expiresAt) return null;

    this.db.exec("begin");
    try {
      const res = this.db
        .prepare("update board_requests set status = 'late', late_at = coalesce(late_at, ?) where id = ? and status = 'open'")
        .run(now, requestId);
      if (res.changes > 0) {
        this.db.prepare("update topics set updated_at = ? where id = ?").run(now, req.topicId);
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    const updated = this.getRequest(requestId);
    return updated && (updated.status === "late" || updated.status === "open") ? updated : null;
  }

  listRoundRequests(roundId: string): BoardRequestView[] {
    const rows = this.db
      .prepare(
        `select r.*, s.name as seat_name
           from board_requests r join seats s on s.id = r.seat_id
          where r.round_id = ?
          order by r.prompted_at asc, r.rowid asc`,
      )
      .all(roundId) as unknown as BoardRequestRow[];
    return rows.map((r) => this.toRequestView(r));
  }

  listTopicRequests(topicId: string): BoardRequestView[] {
    const rows = this.db
      .prepare(
        `select r.*, s.name as seat_name
           from board_requests r join seats s on s.id = r.seat_id
          where r.topic_id = ?
          order by r.prompted_at asc, r.rowid asc`,
      )
      .all(topicId) as unknown as BoardRequestRow[];
    return rows.map((r) => this.toRequestView(r));
  }

  /** Transitions an open or late request to `start_failed` with a concrete error message. */
  markRequestStartFailed(requestId: string, error: unknown, now = Date.now()): BoardRequestView | null {
    const req = this.getRequest(requestId);
    if (!req) return null;
    const msg = normalizeStartupError(error);
    if (req.status === "start_failed") return req;
    if (req.status !== "open" && req.status !== "late") return null;

    this.db.exec("begin");
    try {
      const res = this.db
        .prepare("update board_requests set status = 'start_failed', error = ?, closed_at = ? where id = ? and status in ('open', 'late')")
        .run(msg, now, requestId);
      if (res.changes > 0) {
        this.db.prepare("update topics set updated_at = ? where id = ?").run(now, req.topicId);
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    const updated = this.getRequest(requestId);
    return updated?.status === "start_failed" ? updated : null;
  }

  /** Persists a concrete `start_failed` entry on a round even when startup failed before openRequest. */
  recordRequestStartFailed(input: {
    boardId: string;
    topicId: string;
    roundId: string;
    seatId: string;
    mode: BoardTopicMode;
    promptMessageId: string | null;
    error: unknown;
    now?: number;
  }): BoardRequestView {
    const seat = this.getSeat(input.seatId);
    if (!seat || seat.active === 0) throw new RegistryError(404, "unknown or inactive seat");
    if (seat.board_id !== input.boardId) throw new RegistryError(409, "seat belongs to another board");
    const topic = this.getTopic(input.topicId);
    if (!topic || topic.board_id !== input.boardId) throw new RegistryError(409, "topic belongs to another board");
    const round = this.getRound(input.roundId);
    if (!round || round.topicId !== input.topicId) {
      throw new RegistryError(409, "round does not belong to this topic");
    }

    const now = input.now ?? Date.now();
    const msg = normalizeStartupError(input.error);
    const existingOpen = this.getOpenRequestForSeat(input.seatId);
    if (existingOpen) {
      if (existingOpen.roundId === input.roundId) {
        return this.markRequestStartFailed(existingOpen.id, msg, now)!;
      }
      throw new RegistryError(409, `seat "${seat.name}" already has an open reply request`);
    }

    const existingForRound = this.db
      .prepare(
        `select r.*, s.name as seat_name
           from board_requests r join seats s on s.id = r.seat_id
          where r.round_id = ? and r.seat_id = ?
          order by r.rowid desc limit 1`,
      )
      .get(input.roundId, input.seatId) as BoardRequestRow | undefined;
    if (existingForRound?.status === "start_failed") {
      this.db.prepare("update board_requests set error = ?, closed_at = ? where id = ?").run(msg, now, existingForRound.id);
      return this.getRequest(existingForRound.id)!;
    }

    const id = crypto.randomUUID();
    this.db.exec("begin");
    try {
      this.db
        .prepare(
          `insert into board_requests (id, board_id, topic_id, round_id, seat_id, mode, prompt_message_id, status, reply_message_id, prompted_at, late_at, expires_at, closed_at, error)
           values (?, ?, ?, ?, ?, ?, ?, 'start_failed', null, ?, null, null, ?, ?)`,
        )
        .run(id, input.boardId, input.topicId, input.roundId, input.seatId, input.mode, input.promptMessageId, now, now, msg);
      this.db.prepare("update topics set updated_at = ? where id = ?").run(now, input.topicId);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return this.getRequest(id)!;
  }

  private closeRequestInTx(requestId: string, status: "no_answer" | "timed_out" | "cancelled", now: number): BoardRequestView | null {
    const res = this.db
      .prepare("update board_requests set status = ?, closed_at = ? where id = ? and status in ('open', 'late')")
      .run(status, now, requestId);
    if (res.changes === 0) return null;
    return this.getRequest(requestId) ?? null;
  }

  closeRequest(requestId: string, status: "no_answer" | "timed_out" | "cancelled", now = Date.now()): BoardRequestView | null {
    const rawStatus: unknown = status;
    if (
      !(BOARD_REQUEST_STATUSES as readonly unknown[]).includes(rawStatus) ||
      rawStatus === "open" ||
      rawStatus === "late" ||
      rawStatus === "answered" ||
      rawStatus === "start_failed"
    ) {
      throw new RegistryError(400, "invalid close status");
    }
    return this.closeRequestInTx(requestId, status, now);
  }

  cancelTopicOpenState(topicId: string, now = Date.now()): BoardTopicView {
    const topic = this.getTopic(topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    this.db.exec("begin");
    try {
      this.cancelTopicOpenStateInTx(topicId, now);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return this.getTopicView(topicId)!;
  }

  private cancelTopicOpenStateInTx(topicId: string, now: number): void {
    this.db
      .prepare("update board_requests set status = 'cancelled', closed_at = ? where topic_id = ? and status in ('open', 'late')")
      .run(now, topicId);
    this.db
      .prepare("update board_rounds set status = 'cancelled', completed_at = ? where topic_id = ? and status = 'open'")
      .run(now, topicId);
    this.db
      .prepare("update topics set flow_state = 'waiting_user', active_round_id = null, active_seat_id = null, updated_at = ? where id = ?")
      .run(now, topicId);
  }

  // --- Messages & Thoughts ---

  private validateMessageText(raw: unknown): string {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text || text.length > MAX_BOARD_MESSAGE) {
      throw new RegistryError(400, `text must be 1 to ${MAX_BOARD_MESSAGE} characters`);
    }
    return text;
  }

  private checkReplyToInTopic(replyToMessageId: string | null | undefined, topicId: string): string | null {
    if (!replyToMessageId) return null;
    const target = this.db.prepare("select topic_id from board_messages where id = ?").get(replyToMessageId) as
      | { topic_id: string }
      | undefined;
    if (!target) throw new RegistryError(404, "unknown replyToMessageId");
    if (target.topic_id !== topicId) {
      throw new RegistryError(409, "cross-topic reply rejected: replyToMessageId belongs to another topic");
    }
    return replyToMessageId;
  }

  postUserMessage(
    topicId: string,
    input: { text: unknown; mode?: BoardTopicMode; replyToMessageId?: string | null },
    now = Date.now(),
  ): { message: BoardMessageView; topic: BoardTopicView } {
    const topic = this.getTopic(topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    if (topic.archived) throw new RegistryError(409, "topic is archived");
    const text = this.validateMessageText(input.text);
    const mode = input.mode === undefined ? "open" : this.normalizeTopicMode(input.mode);
    const replyTo = this.checkReplyToInTopic(input.replyToMessageId, topicId);
    const seats = this.listSeats(topic.board_id);
    const askedIds = extractAskedSeatIds(text, seats);
    const msgId = crypto.randomUUID();
    const kind: BoardMessageKind = mode === "around" ? "around" : "say";

    this.db.exec("begin");
    try {
      this.cancelTopicOpenStateInTx(topicId, now);
      this.db
        .prepare(
          `insert into board_messages
             (id, board_id, topic_id, round_id, request_id, speaker_type, seat_id, text, kind, stance, reply_to_message_id, asked_seat_ids, created_at)
           values (?, ?, ?, null, null, 'user', null, ?, ?, null, ?, ?, ?)`,
        )
        .run(msgId, topic.board_id, topicId, text, kind, replyTo, JSON.stringify(askedIds), now);
      this.db
        .prepare(
          "update topics set mode = ?, flow_state = 'waiting_user', active_round_id = null, active_seat_id = null, chain_count = 0, updated_at = ? where id = ?",
        )
        .run(mode, now, topicId);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return { message: this.getMessage(msgId)!, topic: this.getTopicView(topicId)! };
  }

  postSystemMessage(
    topicId: string,
    input: {
      text: unknown;
      kind: BoardMessageKind;
      speakerType?: "seat" | "system";
      seatId?: string | null;
      roundId?: string | null;
      requestId?: string | null;
      replyToMessageId?: string | null;
    },
    now = Date.now(),
  ): BoardMessageView {
    const topic = this.getTopic(topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    if (!(BOARD_MESSAGE_KINDS as readonly unknown[]).includes(input.kind)) {
      throw new RegistryError(400, `kind must be one of: ${BOARD_MESSAGE_KINDS.join(", ")}`);
    }
    const text = this.validateMessageText(input.text);
    const replyTo = this.checkReplyToInTopic(input.replyToMessageId, topicId);
    const speakerType: "seat" | "system" =
      input.speakerType ?? (input.kind === "no-answer" || input.kind === "synthesis" || !input.seatId ? "system" : "seat");
    if (input.seatId) {
      const seat = this.getSeat(input.seatId);
      if (!seat || seat.board_id !== topic.board_id) throw new RegistryError(409, "seat does not belong to topic board");
    }
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `insert into board_messages
           (id, board_id, topic_id, round_id, request_id, speaker_type, seat_id, text, kind, stance, reply_to_message_id, asked_seat_ids, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, '[]', ?)`,
      )
      .run(id, topic.board_id, topicId, input.roundId ?? null, input.requestId ?? null, speakerType, input.seatId ?? null, text, input.kind, replyTo, now);
    this.db.prepare("update topics set updated_at = ? where id = ?").run(now, topicId);
    return this.getMessage(id)!;
  }

  getOutboxReceipt(
    boardId: string,
    filename: string,
  ): { board_id: string; filename: string; kind: string; message_id: string; processed_at: number } | undefined {
    return this.db
      .prepare("select * from board_outbox_receipts where board_id = ? and filename = ?")
      .get(boardId, filename) as
      | { board_id: string; filename: string; kind: string; message_id: string; processed_at: number }
      | undefined;
  }

  /**
   * Atomically validates an open seat request, prevents duplicate or cross-topic replies,
   * records the seat's reply message, and updates durable round & topic state.
   */
  submitSeatReply(
    input: {
      seatId: string;
      topicId?: string | null;
      requestId?: string | null;
      text: unknown;
      stance?: unknown;
      replyToMessageId?: string | null;
      outboxFilename?: string | null;
    },
    now = Date.now(),
  ): { message: BoardMessageView; request: BoardRequestView; topic: BoardTopicView; roundCompleted: boolean } {
    const seat = this.getSeat(input.seatId);
    if (!seat || seat.active === 0) throw new RegistryError(404, "unknown or inactive seat");

    const text = this.validateMessageText(input.text);
    let stance: BoardStance | null = null;
    if (input.stance !== undefined && input.stance !== null && input.stance !== "") {
      if (!(BOARD_STANCES as readonly unknown[]).includes(input.stance)) {
        throw new RegistryError(400, `stance must be one of: ${BOARD_STANCES.join(", ")}`);
      }
      stance = input.stance as BoardStance;
    } else {
      const m = text.match(/(?:^|\n)\s*stance\s*:\s*(held|refined|changed)\s*\.?\s*$/i);
      if (m) stance = m[1]!.toLowerCase() as BoardStance;
    }

    let req: BoardRequestView | undefined;
    if (input.requestId) {
      req = this.getRequest(input.requestId);
      if (!req) throw new RegistryError(404, "unknown board request");
      if (req.seatId !== seat.id) throw new RegistryError(403, "this board request belongs to another seat");
      if (input.topicId && req.topicId !== input.topicId) {
        throw new RegistryError(409, `cross-topic reply rejected: request belongs to topic ${req.topicId}`);
      }
      if (req.status === "answered") {
        throw new RegistryError(409, "duplicate reply rejected: this request has already been answered");
      }
      if (req.status !== "open" && req.status !== "late") {
        throw new RegistryError(409, `board request is closed (${req.status})`);
      }
    } else {
      req = this.getOpenRequestForSeat(seat.id);
      if (!req) {
        if (input.topicId) {
          const recentAnswered = this.db
            .prepare("select 1 from board_requests where seat_id = ? and topic_id = ? and status = 'answered' limit 1")
            .get(seat.id, input.topicId);
          if (recentAnswered) {
            throw new RegistryError(409, `no open reply request for seat "${seat.name}" (previous request already answered)`);
          }
        }
        throw new RegistryError(409, `no open reply request for seat "${seat.name}"`);
      }
      if (input.topicId && req.topicId !== input.topicId) {
        throw new RegistryError(409, `cross-topic reply rejected: open request belongs to topic ${req.topicId}`);
      }
    }

    if (req.expiresAt !== null && now > req.expiresAt) {
      throw new RegistryError(409, "board request timed out");
    }

    const topic = this.getTopic(req.topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    if (topic.archived) throw new RegistryError(409, "topic is archived");

    const replyTo = this.checkReplyToInTopic(input.replyToMessageId, req.topicId) ?? req.promptMessageId ?? null;
    const seats = this.listSeats(seat.board_id);
    const askedIds = extractAskedSeatIds(text, seats, seat.id);
    const msgId = crypto.randomUUID();
    const kind: BoardMessageKind = req.mode === "around" ? "around" : "say";
    let roundCompleted = false;

    this.db.exec("begin immediate");
    try {
      if (input.outboxFilename) {
        const dupReceipt = this.getOutboxReceipt(seat.board_id, input.outboxFilename);
        if (dupReceipt) {
          throw new RegistryError(409, "duplicate outbox reply rejected: file already processed");
        }
      }
      const closed = this.db
        .prepare("update board_requests set status = 'answered', reply_message_id = ?, closed_at = ? where id = ? and status in ('open', 'late')")
        .run(msgId, now, req.id);
      if (closed.changes === 0) {
        throw new RegistryError(409, "duplicate reply rejected: request is no longer open");
      }

      this.db
        .prepare(
          `insert into board_messages
             (id, board_id, topic_id, round_id, request_id, speaker_type, seat_id, text, kind, stance, reply_to_message_id, asked_seat_ids, created_at)
           values (?, ?, ?, ?, ?, 'seat', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(msgId, seat.board_id, req.topicId, req.roundId, req.id, seat.id, text, kind, stance, replyTo, JSON.stringify(askedIds), now);

      if (input.outboxFilename) {
        this.db
          .prepare(
            "insert into board_outbox_receipts (board_id, filename, kind, message_id, processed_at) values (?, ?, 'reply', ?, ?)",
          )
          .run(seat.board_id, input.outboxFilename, msgId, now);
      }

      this.db
        .prepare("update seats set last_seen_message_id = ?, last_replied_at = ?, updated_at = ? where id = ?")
        .run(msgId, now, now, seat.id);

      this.db.prepare("update board_rounds set turn_count = turn_count + 1 where id = ?").run(req.roundId);

      this.db
        .prepare(
          `update topics
              set updated_at = ?,
                  active_seat_id = case when active_seat_id = ? then null else active_seat_id end,
                  chain_count = case when ? = 'open' then chain_count + 1 else chain_count end
            where id = ?`,
        )
        .run(now, seat.id, req.mode, req.topicId);

      if (req.mode === "around") {
        const remaining = this.db
          .prepare("select count(*) as n from board_requests where round_id = ? and status in ('open', 'late')")
          .get(req.roundId) as { n: number };
        if (remaining.n === 0) {
          this.db
            .prepare("update board_rounds set status = 'completed', completed_at = ? where id = ? and status = 'open'")
            .run(now, req.roundId);
          this.db
            .prepare(
              "update topics set flow_state = 'waiting_user', active_round_id = null, active_seat_id = null, updated_at = ? where id = ? and active_round_id = ?",
            )
            .run(now, req.topicId, req.roundId);
          roundCompleted = true;
        }
      }

      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }

    return {
      message: this.getMessage(msgId)!,
      request: this.getRequest(req.id)!,
      topic: this.getTopicView(req.topicId)!,
      roundCompleted,
    };
  }

  /** Records a side-chat summary posted by a seat on user request (does not require an open floor request). */
  submitSeatSummary(
    input: { seatId: string; topicId: string; text: unknown; replyToMessageId?: string | null; outboxFilename?: string | null },
    now = Date.now(),
  ): { message: BoardMessageView; topic: BoardTopicView } {
    const seat = this.getSeat(input.seatId);
    if (!seat || seat.active === 0) throw new RegistryError(404, "unknown or inactive seat");
    const topic = this.getTopic(input.topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    if (topic.board_id !== seat.board_id) {
      throw new RegistryError(403, "cross-board summary rejected: topic belongs to another board");
    }
    if (topic.archived) throw new RegistryError(409, "topic is archived");
    const text = this.validateMessageText(input.text);
    const replyTo = this.checkReplyToInTopic(input.replyToMessageId, input.topicId);
    const seats = this.listSeats(seat.board_id);
    const askedIds = extractAskedSeatIds(text, seats, seat.id);
    const msgId = crypto.randomUUID();

    this.db.exec("begin immediate");
    try {
      if (input.outboxFilename) {
        const dupReceipt = this.getOutboxReceipt(seat.board_id, input.outboxFilename);
        if (dupReceipt) {
          throw new RegistryError(409, "duplicate outbox summary rejected: file already processed");
        }
      }
      this.db
        .prepare(
          `insert into board_messages
             (id, board_id, topic_id, round_id, request_id, speaker_type, seat_id, text, kind, stance, reply_to_message_id, asked_seat_ids, created_at)
           values (?, ?, ?, null, null, 'seat', ?, ?, 'summary', null, ?, ?, ?)`,
        )
        .run(msgId, seat.board_id, input.topicId, seat.id, text, replyTo, JSON.stringify(askedIds), now);
      if (input.outboxFilename) {
        this.db
          .prepare(
            "insert into board_outbox_receipts (board_id, filename, kind, message_id, processed_at) values (?, ?, 'summary', ?, ?)",
          )
          .run(seat.board_id, input.outboxFilename, msgId, now);
      }
      this.db.prepare("update seats set last_seen_message_id = ?, updated_at = ? where id = ?").run(msgId, now, seat.id);
      this.db.prepare("update topics set updated_at = ? where id = ?").run(now, input.topicId);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    return { message: this.getMessage(msgId)!, topic: this.getTopicView(input.topicId)! };
  }

  getMessage(messageId: string): BoardMessageView | undefined {
    const row = this.db
      .prepare(
        `select m.*, s.name as seat_name, s.label as seat_label
           from board_messages m left join seats s on s.id = m.seat_id
          where m.id = ?`,
      )
      .get(messageId) as BoardMessageRow | undefined;
    if (!row) return undefined;
    const thoughts = this.listThoughts(row.topic_id, { afterMessageId: row.id });
    return this.toMessageView(row, thoughts.length ? thoughts : undefined);
  }

  listMessages(topicId: string, opts: { afterMessageId?: string | null; limit?: number } = {}): BoardMessageView[] {
    let rows: BoardMessageRow[];
    if (opts.afterMessageId) {
      const anchor = this.db.prepare("select rowid from board_messages where id = ? and topic_id = ?").get(opts.afterMessageId, topicId) as
        | { rowid: number }
        | undefined;
      if (anchor) {
        rows = this.db
          .prepare(
            `select m.*, s.name as seat_name, s.label as seat_label
               from board_messages m left join seats s on s.id = m.seat_id
              where m.topic_id = ? and m.rowid > ?
              order by m.created_at asc, m.rowid asc`,
          )
          .all(topicId, anchor.rowid) as unknown as BoardMessageRow[];
      } else {
        rows = [];
      }
    } else {
      rows = this.db
        .prepare(
          `select m.*, s.name as seat_name, s.label as seat_label
             from board_messages m left join seats s on s.id = m.seat_id
            where m.topic_id = ?
            order by m.created_at asc, m.rowid asc`,
        )
        .all(topicId) as unknown as BoardMessageRow[];
    }
    if (opts.limit && opts.limit > 0 && rows.length > opts.limit) rows = rows.slice(-opts.limit);

    const thoughtsByMsg = new Map<string, BoardThoughtView[]>();
    for (const t of this.listThoughts(topicId)) {
      if (!t.afterMessageId) continue;
      const arr = thoughtsByMsg.get(t.afterMessageId) ?? [];
      arr.push(t);
      thoughtsByMsg.set(t.afterMessageId, arr);
    }
    return rows.map((r) => this.toMessageView(r, thoughtsByMsg.get(r.id)));
  }

  listMessagesSince(topicId: string, afterMessageId: string | null): BoardMessageView[] {
    return this.listMessages(topicId, { afterMessageId });
  }

  recordThoughts(
    items: Array<{
      boardId: string;
      topicId: string;
      roundId?: string | null;
      afterMessageId?: string | null;
      seatId: string;
      thought: string;
      urge: number;
      selected?: boolean;
    }>,
    now = Date.now(),
  ): BoardThoughtView[] {
    if (!items.length) return [];
    const insert = this.db.prepare(
      `insert into thoughts (id, board_id, topic_id, round_id, after_message_id, seat_id, thought, urge, selected, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ids: string[] = [];
    this.db.exec("begin");
    try {
      for (const item of items) {
        const text = typeof item.thought === "string" ? item.thought.trim().slice(0, MAX_THOUGHT) : "";
        const urge = Math.min(5, Math.max(1, Math.round(Number(item.urge) || 1)));
        const id = crypto.randomUUID();
        insert.run(
          id,
          item.boardId,
          item.topicId,
          item.roundId ?? null,
          item.afterMessageId ?? null,
          item.seatId,
          text,
          urge,
          item.selected ? 1 : 0,
          now,
        );
        ids.push(id);
      }
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `select t.*, s.name as seat_name, s.label as seat_label
           from thoughts t join seats s on s.id = t.seat_id
          where t.id in (${placeholders})
          order by t.rowid asc`,
      )
      .all(...ids) as unknown as BoardThoughtRow[];
    return rows.map((r) => this.toThoughtView(r));
  }

  listThoughts(topicId: string, opts: { afterMessageId?: string | null } = {}): BoardThoughtView[] {
    const rows = (
      opts.afterMessageId
        ? this.db
            .prepare(
              `select t.*, s.name as seat_name, s.label as seat_label
                 from thoughts t join seats s on s.id = t.seat_id
                where t.topic_id = ? and t.after_message_id = ?
                order by t.created_at asc, t.rowid asc`,
            )
            .all(topicId, opts.afterMessageId)
        : this.db
            .prepare(
              `select t.*, s.name as seat_name, s.label as seat_label
                 from thoughts t join seats s on s.id = t.seat_id
                where t.topic_id = ?
                order by t.created_at asc, t.rowid asc`,
            )
            .all(topicId)
    ) as unknown as BoardThoughtRow[];
    return rows.map((r) => this.toThoughtView(r));
  }

  // --- Read Views ---

  getBoardReadView(boardId: string, topicId?: string | null, agents: AgentView[] = []): BoardReadView {
    const board = this.getBoard(boardId);
    if (!board) throw new RegistryError(404, "unknown board");
    return this.buildReadView(board, board.workstreamId, topicId ?? null, agents);
  }

  getWorkstreamBoardReadView(workstreamId: string, topicId?: string | null, agents: AgentView[] = []): BoardReadView {
    if (!this.workstreamExists(workstreamId)) throw new RegistryError(404, "unknown workstream");
    const board = this.getBoardByWorkstream(workstreamId);
    if (!board) {
      return {
        board: null,
        workstreamId,
        presets: BOARD_PRESET_ROLES,
        seats: [],
        topics: [],
        activeTopic: null,
        messages: [],
        thoughts: [],
        activeRound: null,
        openRequests: [],
        roundRequests: [],
      };
    }
    return this.buildReadView(board, workstreamId, topicId ?? null, agents);
  }

  private buildReadView(board: BoardView, workstreamId: string, requestedTopicId: string | null, agents: AgentView[]): BoardReadView {
    const seats = this.listSeatViews(board.id, agents);
    const topics = this.listTopics(board.id);
    const activeTopic = requestedTopicId
      ? (this.getTopicView(requestedTopicId) ?? null)
      : (topics[0] ?? this.listTopics(board.id, { includeArchived: true })[0] ?? null);
    if (activeTopic && activeTopic.boardId !== board.id) {
      throw new RegistryError(404, "topic does not belong to this board");
    }
    const messages = activeTopic ? this.listMessages(activeTopic.id) : [];
    const thoughts = activeTopic ? this.listThoughts(activeTopic.id) : [];
    const activeRound = activeTopic?.activeRoundId ? (this.getRound(activeTopic.activeRoundId) ?? null) : null;
    const openRequests = activeTopic ? this.listOpenRequests(activeTopic.id) : [];
    const roundRequests = activeTopic ? this.listTopicRequests(activeTopic.id) : [];
    return {
      board,
      workstreamId,
      presets: BOARD_PRESET_ROLES,
      seats,
      topics,
      activeTopic,
      messages,
      thoughts,
      activeRound,
      openRequests,
      roundRequests,
    };
  }

  getTopicDetail(topicId: string, agents: AgentView[] = []): BoardTopicDetailView {
    const topic = this.getTopicView(topicId);
    if (!topic) throw new RegistryError(404, "unknown topic");
    const board = this.getBoard(topic.boardId)!;
    const seats = this.listSeatViews(board.id, agents);
    const messages = this.listMessages(topicId);
    const thoughts = this.listThoughts(topicId);
    const activeRound = topic.activeRoundId ? (this.getRound(topic.activeRoundId) ?? null) : null;
    const openRequests = this.listOpenRequests(topicId);
    const roundRequests = this.listTopicRequests(topicId);
    const rounds = this.listRounds(topicId);
    return { board, topic, seats, messages, thoughts, activeRound, openRequests, roundRequests, rounds };
  }
}
