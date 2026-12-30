// Peer-to-peer mailbox store (M5b passive mailbox + M5c auto-wake with durable 6-wake breaker).
// Additive tables in registry.db:
// - `peer_exchanges`: durable peer exchanges with message-time endpoint/link snapshots,
//   per-send idempotency keys, causal `exchange_id`, breaker status (`delivered | held | released`),
//   and wake delivery outcomes.
// - `peer_wake_chains`: server-issued causal `exchange_id` chains tracking durable `wake_count`
//   (budget = 6) and optimistic `paused_revision` across edges (prevents A -> B -> C -> A bypass).
// - `peer_edge_cursors`: dedicated human read cursor per undirected edge, completely independent
//   of agent inbox pickup (`messages.read_at`).
//
// Security/auth note: while same-user agents share Agent Manager's global bearer token,
// peer-send link & membership checks act as workflow guards until sender-bound peer tokens are issued.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PEER_WAKE_LIMIT,
  type AgentView,
  type EdgeActivityResponse,
  type IdeaLinkStatus,
  type PeerDeliveryMode,
  type PeerEdgeCountSummary,
  type PeerEdgeCursorView,
  type PeerEdgeMarkReadRequest,
  type PeerEdgeMarkReadResponse,
  type PeerEdgeRelationship,
  type PeerEdgeSummaryView,
  type PeerExchangeStatus,
  type PeerExchangeView,
  type PeerHeldSummaryView,
  type PeerWakeOutcome,
  type WorkstreamPeerEdgesResponse,
} from "../shared/types.ts";
import type { IdeaLinkRow } from "./ideaLinks.ts";
import type { IdeaRow, MessageRow } from "./registry.ts";
import { RegistryError } from "./registryError.ts";
import type { HubPeerRelay } from "./hubPeerRelay.ts";
import { livePaneOf } from "./snapshot.ts";

export interface PeerExchangeRow {
  id: string;
  workstream_id: string;
  edge_key: string;
  relationship: PeerEdgeRelationship;
  link_id: string | null;
  link_revision: number | null;
  from_idea_id: string;
  to_idea_id: string;
  from_agent_id: string;
  to_agent_id: string;
  from_idea_name: string;
  to_idea_name: string;
  text: string;
  no_reply: number;
  wake: number;
  delivery_mode: PeerDeliveryMode;
  message_id: number | null;
  created_at: number;
  exchange_id: string | null;
  idempotency_key: string | null;
  status: PeerExchangeStatus;
  paused_revision: number | null;
  wake_outcome: PeerWakeOutcome;
  wake_error: string | null;
  released_at: number | null;
  released_by: string | null;
}

export interface PeerWakeChainRow {
  exchange_id: string;
  workstream_id: string;
  wake_count: number;
  total_wakes: number;
  wake_limit: number;
  paused_revision: number;
  created_at: number;
  updated_at: number;
}

export interface PeerEdgeCursorRow {
  edge_key: string;
  workstream_id: string;
  last_read_at: number;
  last_exchange_id: string | null;
  updated_at: number;
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`pragma table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`alter table ${table} add column ${column} ${definition}`);
  }
}

// Opt-in only. Keep the delivery row and its peer exchange in the same
// registry transaction. An ordinary registry open never installs this table.
export function setupPeerRelayDelivery(db: DatabaseSync, schema: "main" | "paired" = "main") {
  db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.relay_peer_delivery (
      id TEXT PRIMARY KEY REFERENCES peer_exchanges(id) ON DELETE CASCADE, machine TEXT NOT NULL,
      pane TEXT NOT NULL, device_digest TEXT NOT NULL, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ${schema}.relay_peer_queue ON relay_peer_delivery(machine,device_digest,state);`);
}

/** Creates the additive M5b/M5c peer mailbox & wake-breaker tables, columns, and indexes if missing. */
export function migratePeerMailboxTables(db: DatabaseSync): void {
  db.exec(`
    create table if not exists peer_exchanges (
      id              text primary key,
      workstream_id   text not null,
      edge_key        text not null,
      relationship    text not null check (relationship in ('parent', 'child', 'collab')),
      link_id         text,
      link_revision   integer,
      from_idea_id    text not null,
      to_idea_id      text not null,
      from_agent_id   text not null,
      to_agent_id     text not null,
      from_idea_name  text not null,
      to_idea_name    text not null,
      text            text not null,
      no_reply        integer not null default 0 check (no_reply in (0, 1)),
      wake            integer not null default 0 check (wake in (0, 1)),
      delivery_mode   text not null check (delivery_mode in ('inbox_queued', 'pane_mailbox', 'pane_prompt')),
      message_id      integer,
      created_at      integer not null,
      exchange_id     text,
      idempotency_key text,
      status          text not null default 'delivered',
      paused_revision integer,
      wake_outcome    text not null default 'none',
      wake_error      text,
      released_at     integer,
      released_by     text
    );
    create index if not exists peer_exchanges_ws on peer_exchanges(workstream_id, created_at);
    create index if not exists peer_exchanges_edge on peer_exchanges(edge_key, created_at);
    create index if not exists peer_exchanges_msg on peer_exchanges(message_id) where message_id is not null;

    create table if not exists peer_edge_cursors (
      edge_key         text primary key,
      workstream_id    text not null,
      last_read_at     integer not null,
      last_exchange_id text,
      updated_at       integer not null
    );
    create index if not exists peer_edge_cursors_ws on peer_edge_cursors(workstream_id);

    create table if not exists peer_wake_chains (
      exchange_id     text primary key,
      workstream_id   text not null,
      wake_count      integer not null default 0,
      total_wakes     integer not null default 0,
      wake_limit      integer not null default 6,
      paused_revision integer not null default 0,
      created_at      integer not null,
      updated_at      integer not null
    );
    create index if not exists peer_wake_chains_ws on peer_wake_chains(workstream_id, updated_at);
  `);

  // Additive upgrade for any existing M5b database created before M5c columns existed.
  addColumnIfMissing(db, "peer_exchanges", "exchange_id", "text");
  addColumnIfMissing(db, "peer_exchanges", "idempotency_key", "text");
  addColumnIfMissing(db, "peer_exchanges", "status", "text not null default 'delivered'");
  addColumnIfMissing(db, "peer_exchanges", "paused_revision", "integer");
  addColumnIfMissing(db, "peer_exchanges", "wake_outcome", "text not null default 'none'");
  addColumnIfMissing(db, "peer_exchanges", "wake_error", "text");
  addColumnIfMissing(db, "peer_exchanges", "released_at", "integer");
  addColumnIfMissing(db, "peer_exchanges", "released_by", "text");

  db.exec(`
    create unique index if not exists peer_exchanges_idempotency
      on peer_exchanges(workstream_id, idempotency_key) where idempotency_key is not null;
    create index if not exists peer_exchanges_chain
      on peer_exchanges(exchange_id, created_at) where exchange_id is not null;
    create index if not exists peer_exchanges_held
      on peer_exchanges(workstream_id, status, created_at) where status = 'held';
    create index if not exists peer_exchanges_to_idea_wake
      on peer_exchanges(workstream_id, to_idea_id, created_at) where wake = 1;
  `);
}

/** Removes all peer mailbox rows, wake chains, and human cursors for `workstreamId` (called atomically in `deleteWorkstream`). */
export function deleteWorkstreamPeerMailbox(db: DatabaseSync, workstreamId: string): void {
  db.prepare("delete from peer_exchanges where workstream_id = ?").run(workstreamId);
  db.prepare("delete from peer_edge_cursors where workstream_id = ?").run(workstreamId);
  db.prepare("delete from peer_wake_chains where workstream_id = ?").run(workstreamId);
}

/** Canonical undirected edge key for any pair of distinct idea (or root) IDs. */
export function canonicalEdgeKey(nodeA: string, nodeB: string): string {
  const a = typeof nodeA === "string" ? nodeA.trim() : "";
  const b = typeof nodeB === "string" ? nodeB.trim() : "";
  if (!a || !b) throw new RegistryError(400, "two endpoint IDs are required for a peer edge");
  if (a === b) throw new RegistryError(400, "a peer edge must connect two distinct ideas");
  if (a.includes("::") || b.includes("::")) throw new RegistryError(400, "invalid endpoint ID");
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

/** Parses and canonicalizes an undirected `edgeKey` (`a::b` or `b::a`). */
export function parseEdgeKey(raw: unknown): { edgeKey: string; aId: string; bId: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new RegistryError(400, "edgeKey is required");
  }
  const parts = raw.trim().split("::");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) {
    throw new RegistryError(400, "edgeKey must be two distinct IDs separated by '::'");
  }
  const [aId, bId] = parts[0] < parts[1] ? [parts[0], parts[1]] : [parts[1], parts[0]];
  return { edgeKey: `${aId}::${bId}`, aId, bId };
}

export function toPeerExchangeView(row: PeerExchangeRow, chain?: PeerWakeChainRow | null): PeerExchangeView {
  const status: PeerExchangeStatus = row.status ?? "delivered";
  const livePausedRevision = status === "held" ? (chain?.paused_revision ?? row.paused_revision ?? null) : (row.paused_revision ?? null);
  return {
    id: row.id,
    workstreamId: row.workstream_id,
    edgeKey: row.edge_key,
    relationship: row.relationship,
    linkId: row.link_id ?? null,
    linkRevision: row.link_revision ?? null,
    fromIdeaId: row.from_idea_id,
    toIdeaId: row.to_idea_id,
    fromAgentId: row.from_agent_id,
    toAgentId: row.to_agent_id,
    fromIdeaName: row.from_idea_name,
    toIdeaName: row.to_idea_name,
    text: row.text,
    noReply: row.no_reply === 1,
    wake: row.wake === 1,
    deliveryMode: row.delivery_mode,
    messageId: row.message_id ?? null,
    createdAt: row.created_at,
    exchangeId: row.exchange_id ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    status,
    pausedRevision: livePausedRevision,
    wakeCount: chain ? chain.wake_count : null,
    wakeLimit: chain ? chain.wake_limit : null,
    wakeOutcome: row.wake_outcome ?? "none",
    wakeError: row.wake_error ?? null,
    releasedAt: row.released_at ?? null,
    releasedBy: row.released_by ?? null,
  };
}

export function toPeerEdgeCursorView(row: PeerEdgeCursorRow): PeerEdgeCursorView {
  return {
    edgeKey: row.edge_key,
    workstreamId: row.workstream_id,
    lastReadAt: row.last_read_at,
    lastExchangeId: row.last_exchange_id ?? null,
    updatedAt: row.updated_at,
  };
}

export function countUnreadExchanges(
  exchangesAsc: readonly Pick<PeerExchangeRow, "id" | "created_at">[],
  cursor: Pick<PeerEdgeCursorRow, "last_read_at" | "last_exchange_id"> | null,
): number {
  if (exchangesAsc.length === 0) return 0;
  if (!cursor) return exchangesAsc.length;
  const cursorIdx = cursor.last_exchange_id
    ? exchangesAsc.findIndex((e) => e.id === cursor.last_exchange_id)
    : -1;
  let unread = 0;
  for (let i = 0; i < exchangesAsc.length; i++) {
    const ex = exchangesAsc[i]!;
    if (cursorIdx >= 0) {
      if (i > cursorIdx && ex.created_at >= cursor.last_read_at) unread++;
      else if (ex.created_at > cursor.last_read_at) unread++;
    } else if (ex.created_at > cursor.last_read_at) {
      unread++;
    }
  }
  return unread;
}

export interface RecordPeerExchangeInput {
  workstreamId: string;
  relationship: PeerEdgeRelationship;
  linkId: string | null;
  linkRevision: number | null;
  fromIdeaId: string;
  toIdeaId: string;
  fromAgentId: string;
  toAgentId: string;
  fromIdeaName: string;
  toIdeaName: string;
  text: string;
  noReply: boolean;
  deliveryMode: PeerDeliveryMode;
  createdAt: number;
  idempotencyKey?: string | null;
}

export interface ReserveAutoWakeInput {
  workstreamId: string;
  relationship: PeerEdgeRelationship;
  linkId: string | null;
  linkRevision: number | null;
  fromIdeaId: string;
  toIdeaId: string;
  fromAgentId: string;
  toAgentId: string;
  fromIdeaName: string;
  toIdeaName: string;
  text: string;
  noReply: boolean;
  deliveryMode: "inbox_queued" | "pane_prompt";
  idempotencyKey: string;
  requestedExchangeId: string | null;
  createdAt: number;
}

export interface ReserveAutoWakeResult {
  exchange: PeerExchangeRow;
  chain: PeerWakeChainRow;
  message: MessageRow | null;
  held: boolean;
  idempotentReplay: boolean;
}

export interface ReleaseHeldExchangeInput {
  exchangeOrRowId: string;
  expectedPausedRevision: number;
  /** Optional explicit held peer_exchanges.id (required when continuing a chain with multiple held rows). */
  peerExchangeId?: string | null;
  /** Optional causal chain exchange_id to cross-check against the targeted held row. */
  expectedChainId?: string | null;
  releasedBy: string;
  now: number;
  /**
   * Runs inside the `BEGIN IMMEDIATE` transaction before release.
   * Must revalidate live link/membership and target thread, returning the target delivery mode.
   */
  validateLive: (heldRow: PeerExchangeRow, chain: PeerWakeChainRow) => { deliveryMode: "inbox_queued" | "pane_prompt" };
}

export interface ReleaseHeldExchangeResult {
  exchange: PeerExchangeRow;
  chain: PeerWakeChainRow;
  message: MessageRow | null;
  deliveryMode: "inbox_queued" | "pane_prompt";
}

export class PeerMailboxStore {
  relay?: HubPeerRelay;
  requireRelay = false;
  private readonly paired: boolean;

  private checkSender(idea: string, agent: string) {
    if ((this.requireRelay || this.paired) && !this.relay) throw new RegistryError(409, "Hub peer routing unavailable");
    this.relay?.checkSender(idea, agent);
  }
  private readonly db: DatabaseSync;
  private readonly supportsPanePromptCheck: boolean;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.paired = !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='hub_pair'").get();
    const schema = this.db
      .prepare("select sql from sqlite_master where type = 'table' and name = 'peer_exchanges'")
      .get() as { sql?: string } | undefined;
    this.supportsPanePromptCheck = Boolean(schema?.sql && schema.sql.includes("'pane_prompt'"));
  }

  private persistedDeliveryMode(mode: PeerDeliveryMode): PeerDeliveryMode {
    if (mode === "pane_prompt" && !this.supportsPanePromptCheck) {
      return "pane_mailbox";
    }
    return mode;
  }

  getExchange(id: string): PeerExchangeRow | undefined {
    return this.db
      .prepare("select * from peer_exchanges where id = ?")
      .get(id) as PeerExchangeRow | undefined;
  }

  getChain(exchangeId: string): PeerWakeChainRow | undefined {
    return this.db
      .prepare("select * from peer_wake_chains where exchange_id = ?")
      .get(exchangeId) as PeerWakeChainRow | undefined;
  }

  getMessageById(messageId: number): MessageRow | undefined {
    return this.db
      .prepare("select * from messages where id = ?")
      .get(messageId) as MessageRow | undefined;
  }

  getExchangesByMessageIds(messageIds: readonly number[]): Map<number, PeerExchangeRow> {
    const out = new Map<number, PeerExchangeRow>();
    if (messageIds.length === 0) return out;
    const placeholders = messageIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`select * from peer_exchanges where message_id in (${placeholders})`)
      .all(...messageIds) as unknown as PeerExchangeRow[];
    for (const r of rows) {
      if (r.message_id !== null) out.set(r.message_id, r);
    }
    return out;
  }

  getCursor(edgeKey: string): PeerEdgeCursorRow | undefined {
    return this.db
      .prepare("select * from peer_edge_cursors where edge_key = ?")
      .get(edgeKey) as PeerEdgeCursorRow | undefined;
  }

  /**
   * Atomically persists a passive peer exchange (`wake = 0`). For `inbox_queued` desktop-app recipients,
   * writes both the `messages` row (`via = 'peer-mailbox'`, `outcome = 'queued'`) and the
   * `peer_exchanges` row in a single SQLite transaction. Never creates or resets a wake chain.
   */
  recordPassiveExchange(resolve: RecordPeerExchangeInput | (() => RecordPeerExchangeInput)): { exchange: PeerExchangeRow; message: MessageRow | null } {
    this.db.exec("begin immediate");
    try {
      // A mounted graph resolves both identities under the same lock, including replays.
      const input = typeof resolve === "function" ? resolve() : resolve;
      const edgeKey = canonicalEdgeKey(input.fromIdeaId, input.toIdeaId);
      const id = crypto.randomUUID();
      const idem = input.idempotencyKey ?? null;
      if (idem) {
        const existing = this.db
          .prepare("select * from peer_exchanges where workstream_id = ? and idempotency_key = ?")
          .get(input.workstreamId, idem) as PeerExchangeRow | undefined;
        if (existing) {
          if (
            existing.wake !== 0 ||
            (this.paired && existing.from_agent_id !== input.fromAgentId) ||
            existing.from_idea_id !== input.fromIdeaId ||
            existing.to_idea_id !== input.toIdeaId ||
            existing.text !== input.text
          ) {
            throw new RegistryError(409, "idempotencyKey was already used with a different peer-send payload");
          }
          const msg = existing.message_id !== null ? (this.getMessageById(existing.message_id) ?? null) : null;
          this.db.exec("commit");
          return { exchange: existing, message: msg };
        }
      }

      this.checkSender(input.fromIdeaId, input.fromAgentId);
      let message: MessageRow | null = null;
      if (input.deliveryMode === "inbox_queued") {
        const res = this.db
          .prepare(
            "insert into messages (from_agent_id, to_agent_id, text, sent_at, via, outcome, error) values (?, ?, ?, ?, 'peer-mailbox', 'queued', null)",
          )
          .run(input.fromAgentId, input.toAgentId, input.text, input.createdAt);
        message = {
          id: Number(res.lastInsertRowid),
          from_agent_id: input.fromAgentId,
          to_agent_id: input.toAgentId,
          text: input.text,
          sent_at: input.createdAt,
          via: "peer-mailbox",
          outcome: "queued",
          error: null,
          read_at: null,
        };
      }
      this.db
        .prepare(
          `insert into peer_exchanges
            (id, workstream_id, edge_key, relationship, link_id, link_revision,
             from_idea_id, to_idea_id, from_agent_id, to_agent_id,
             from_idea_name, to_idea_name, text, no_reply, wake, delivery_mode, message_id, created_at,
             exchange_id, idempotency_key, status, paused_revision, wake_outcome, wake_error, released_at, released_by)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, null, ?, 'delivered', null, 'none', null, null, null)`,
        )
        .run(
          id,
          input.workstreamId,
          edgeKey,
          input.relationship,
          input.linkId,
          input.linkRevision,
          input.fromIdeaId,
          input.toIdeaId,
          input.fromAgentId,
          input.toAgentId,
          input.fromIdeaName,
          input.toIdeaName,
          input.text,
          input.noReply ? 1 : 0,
          this.persistedDeliveryMode(input.deliveryMode),
          message?.id ?? null,
          input.createdAt,
          idem,
        );
      this.relay?.record(id, input.toIdeaId, input.toAgentId, false);
      this.db.exec("commit");
      const exchange = this.getExchange(id)!;
      return { exchange, message };
    } catch (err) {
      try {
        this.db.exec("rollback");
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
  }

  /**
   * M5c single-transaction (`BEGIN IMMEDIATE`) wake reservation & 6-wake circuit breaker:
   * - Deduplicates retries by `(workstream_id, idempotency_key)` without double-counting or double-waking.
   * - Resolves or server-issues causal `exchange_id`, automatically inheriting across edges
   *   (`A -> B -> C -> A` triangle bypass prevention).
   * - If `wake_count < wake_limit` (6): increments `wake_count` & `total_wakes` conservatively BEFORE any
   *   async notice/prompt, stores desktop payload in `messages`, and records `status = 'delivered'`.
   * - If `wake_count >= wake_limit` (7th+): increments `paused_revision`, writes ZERO rows to `messages`
   *   (invisible to normal inbox pickup while held), and records `status = 'held'`.
   */
  reserveAutoWakeOrHold(resolve: ReserveAutoWakeInput | (() => ReserveAutoWakeInput)): ReserveAutoWakeResult {
    this.db.exec("begin immediate");
    try {
      // A mounted graph resolves both identities under the same lock, including replays.
      const input = typeof resolve === "function" ? resolve() : resolve;
      const edgeKey = canonicalEdgeKey(input.fromIdeaId, input.toIdeaId);
      const id = crypto.randomUUID();
      // 1. Per-send idempotency check inside BEGIN IMMEDIATE.
      const existing = this.db
        .prepare("select * from peer_exchanges where workstream_id = ? and idempotency_key = ?")
        .get(input.workstreamId, input.idempotencyKey) as PeerExchangeRow | undefined;
      if (existing) {
        if (
          existing.wake !== 1 ||
          existing.from_idea_id !== input.fromIdeaId ||
          existing.to_idea_id !== input.toIdeaId ||
          existing.from_agent_id !== input.fromAgentId ||
          existing.text !== input.text
        ) {
          throw new RegistryError(409, "idempotencyKey was already used with a different peer-send payload");
        }
        const chain = existing.exchange_id ? this.getChain(existing.exchange_id) : undefined;
        if (!chain) {
          throw new RegistryError(500, "idempotent peer exchange is missing its wake chain");
        }
        const msg = existing.message_id !== null ? (this.getMessageById(existing.message_id) ?? null) : null;
        this.db.exec("commit");
        return {
          exchange: existing,
          chain,
          message: msg,
          held: existing.status === "held",
          idempotentReplay: true,
        };
      }

      this.checkSender(input.fromIdeaId, input.fromAgentId);
      // 2. Resolve or server-issue causal exchange_id (inherited across edges!).
      let chain: PeerWakeChainRow | undefined;
      if (input.requestedExchangeId) {
        chain = this.db
          .prepare("select * from peer_wake_chains where exchange_id = ? and workstream_id = ?")
          .get(input.requestedExchangeId, input.workstreamId) as PeerWakeChainRow | undefined;
        if (!chain) {
          throw new RegistryError(404, "unknown exchangeId; exchangeId is server-issued within this workstream");
        }
      } else {
        // Prefer the sender's most recent active inbound wake exchange (propagates A -> B -> C -> A).
        const inbound = this.db
          .prepare(
            `select exchange_id
               from peer_exchanges
              where workstream_id = ?
                and wake = 1
                and exchange_id is not null
                and status in ('delivered', 'released')
                and (to_idea_id = ? or to_agent_id = ?)
              order by coalesce(released_at, created_at) desc, rowid desc
              limit 1`,
          )
          .get(input.workstreamId, input.fromIdeaId, input.fromAgentId) as { exchange_id: string } | undefined;

        let inheritedId = inbound?.exchange_id ?? null;

        // If no inbound wake yet, inherit an active outbound wake chain on the same directed pair
        // (prevents unreciprocated A -> B spam from minting fresh chains).
        if (!inheritedId) {
          const outbound = this.db
            .prepare(
              `select exchange_id
                 from peer_exchanges
                where workstream_id = ?
                  and wake = 1
                  and exchange_id is not null
                  and from_idea_id = ?
                  and to_idea_id = ?
                order by created_at desc, rowid desc
                limit 1`,
            )
            .get(input.workstreamId, input.fromIdeaId, input.toIdeaId) as { exchange_id: string } | undefined;
          inheritedId = outbound?.exchange_id ?? null;
        }

        if (inheritedId) {
          chain = this.getChain(inheritedId);
        }
        if (!chain) {
          const newExchangeId = crypto.randomUUID();
          this.db
            .prepare(
              `insert into peer_wake_chains
                (exchange_id, workstream_id, wake_count, total_wakes, wake_limit, paused_revision, created_at, updated_at)
               values (?, ?, 0, 0, ?, 0, ?, ?)`,
            )
            .run(newExchangeId, input.workstreamId, PEER_WAKE_LIMIT, input.createdAt, input.createdAt);
          chain = this.getChain(newExchangeId)!;
        }
      }

      // 3. Enforce durable 6-wake circuit breaker inside the same transaction.
      if (chain.wake_count >= chain.wake_limit) {
        const nextPausedRevision = chain.paused_revision + 1;
        this.db
          .prepare("update peer_wake_chains set paused_revision = ?, updated_at = ? where exchange_id = ?")
          .run(nextPausedRevision, input.createdAt, chain.exchange_id);

        // Held before activation: ZERO rows inserted into `messages` (invisible to normal inbox pickup).
        this.db
          .prepare(
            `insert into peer_exchanges
              (id, workstream_id, edge_key, relationship, link_id, link_revision,
               from_idea_id, to_idea_id, from_agent_id, to_agent_id,
               from_idea_name, to_idea_name, text, no_reply, wake, delivery_mode, message_id, created_at,
               exchange_id, idempotency_key, status, paused_revision, wake_outcome, wake_error, released_at, released_by)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, null, ?, ?, ?, 'held', ?, 'held', null, null, null)`,
          )
          .run(
            id,
            input.workstreamId,
            edgeKey,
            input.relationship,
            input.linkId,
            input.linkRevision,
            input.fromIdeaId,
            input.toIdeaId,
            input.fromAgentId,
            input.toAgentId,
            input.fromIdeaName,
            input.toIdeaName,
            input.text,
            input.noReply ? 1 : 0,
            this.persistedDeliveryMode(input.deliveryMode),
            input.createdAt,
            chain.exchange_id,
            input.idempotencyKey,
            nextPausedRevision,
          );
        this.relay?.record(id, input.toIdeaId, input.toAgentId, true);
        this.db.exec("commit");
        return {
          exchange: this.getExchange(id)!,
          chain: this.getChain(chain.exchange_id)!,
          message: null,
          held: true,
          idempotentReplay: false,
        };
      }

      // 4. Budget available (1..6): reserve slot conservatively BEFORE any wake notice or pane prompt.
      const nextWakeCount = chain.wake_count + 1;
      const nextTotalWakes = chain.total_wakes + 1;
      this.db
        .prepare("update peer_wake_chains set wake_count = ?, total_wakes = ?, updated_at = ? where exchange_id = ?")
        .run(nextWakeCount, nextTotalWakes, input.createdAt, chain.exchange_id);

      let message: MessageRow | null = null;
      let initialOutcome: PeerWakeOutcome = "unconfirmed";
      if (input.deliveryMode === "inbox_queued") {
        const res = this.db
          .prepare(
            "insert into messages (from_agent_id, to_agent_id, text, sent_at, via, outcome, error) values (?, ?, ?, ?, 'peer-mailbox', 'queued', null)",
          )
          .run(input.fromAgentId, input.toAgentId, input.text, input.createdAt);
        message = {
          id: Number(res.lastInsertRowid),
          from_agent_id: input.fromAgentId,
          to_agent_id: input.toAgentId,
          text: input.text,
          sent_at: input.createdAt,
          via: "peer-mailbox",
          outcome: "queued",
          error: null,
          read_at: null,
        };
        initialOutcome = "queued";
      }

      this.db
        .prepare(
          `insert into peer_exchanges
            (id, workstream_id, edge_key, relationship, link_id, link_revision,
             from_idea_id, to_idea_id, from_agent_id, to_agent_id,
             from_idea_name, to_idea_name, text, no_reply, wake, delivery_mode, message_id, created_at,
             exchange_id, idempotency_key, status, paused_revision, wake_outcome, wake_error, released_at, released_by)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'delivered', null, ?, null, null, null)`,
        )
        .run(
          id,
          input.workstreamId,
          edgeKey,
          input.relationship,
          input.linkId,
          input.linkRevision,
          input.fromIdeaId,
          input.toIdeaId,
          input.fromAgentId,
          input.toAgentId,
          input.fromIdeaName,
          input.toIdeaName,
          input.text,
          input.noReply ? 1 : 0,
          this.persistedDeliveryMode(input.deliveryMode),
          message?.id ?? null,
          input.createdAt,
          chain.exchange_id,
          input.idempotencyKey,
          initialOutcome,
        );
      this.relay?.record(id, input.toIdeaId, input.toAgentId, false);
      this.db.exec("commit");
      return {
        exchange: this.getExchange(id)!,
        chain: this.getChain(chain.exchange_id)!,
        message,
        held: false,
        idempotentReplay: false,
      };
    } catch (err) {
      try {
        this.db.exec("rollback");
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
  }

  /**
   * Records the post-attempt wake notice / pane prompt outcome without ever decrementing `wake_count`.
   */
  updateWakeOutcome(
    exchangeRowId: string,
    opts: { wakeOutcome: PeerWakeOutcome; wakeError?: string | null; messageId?: number | null },
  ): PeerExchangeRow {
    if (opts.messageId !== undefined) {
      this.db
        .prepare("update peer_exchanges set wake_outcome = ?, wake_error = ?, message_id = ? where id = ?")
        .run(opts.wakeOutcome, opts.wakeError ?? null, opts.messageId, exchangeRowId);
    } else {
      this.db
        .prepare("update peer_exchanges set wake_outcome = ?, wake_error = ? where id = ?")
        .run(opts.wakeOutcome, opts.wakeError ?? null, exchangeRowId);
    }
    return this.getExchange(exchangeRowId)!;
  }

  /**
   * Authenticated human Continue (`POST /api/peer-exchanges/:exchangeId/continue`).
   * Runs inside `BEGIN IMMEDIATE`, binds to the specific held row when supplied (and rejects
   * ambiguous chain-only Continue when multiple held rows exist on the chain), enforces
   * `expectedPausedRevision` (`409 Conflict` on stale or duplicate), invokes `validateLive` to
   * revalidate live approved link/membership and target thread, and releases the targeted held
   * exchange ONCE (incrementing `paused_revision` and `total_wakes`).
   */
  releaseHeldExchangeOnce(input: ReleaseHeldExchangeInput): ReleaseHeldExchangeResult {
    const key = input.exchangeOrRowId.trim();
    if (!key) throw new RegistryError(400, "exchangeId is required");
    const bodyRowId = input.peerExchangeId ? input.peerExchangeId.trim() : null;
    const bodyChainId = input.expectedChainId ? input.expectedChainId.trim() : null;

    this.db.exec("begin immediate");
    try {
      const rowByParam = this.getExchange(key);
      let chain: PeerWakeChainRow | undefined;
      let targetedRowId: string | null = null;

      if (rowByParam) {
        if (!rowByParam.exchange_id) {
          throw new RegistryError(409, "peer exchange is not a held auto-wake exchange");
        }
        chain = this.getChain(rowByParam.exchange_id);
        if (!chain) {
          throw new RegistryError(404, "unknown peer exchange");
        }
        if (rowByParam.workstream_id !== chain.workstream_id) {
          throw new RegistryError(409, "held peer exchange does not belong to this workstream chain");
        }
        if (bodyRowId && bodyRowId !== rowByParam.id) {
          throw new RegistryError(400, "conflicting peerExchangeId in path and body");
        }
        if (bodyChainId && bodyChainId !== chain.exchange_id) {
          throw new RegistryError(409, "held peer exchange does not belong to the specified exchange chain");
        }
        targetedRowId = rowByParam.id;
      } else {
        chain = this.getChain(key);
        if (!chain) {
          throw new RegistryError(404, "unknown peer exchange");
        }
        if (bodyChainId && bodyChainId !== chain.exchange_id) {
          throw new RegistryError(400, "conflicting exchangeId in path and body");
        }
        if (bodyRowId) {
          const targetRow = this.getExchange(bodyRowId);
          if (!targetRow) {
            throw new RegistryError(404, "unknown peer exchange");
          }
          if (targetRow.exchange_id !== chain.exchange_id || targetRow.workstream_id !== chain.workstream_id) {
            throw new RegistryError(409, "held peer exchange does not belong to the specified exchange chain");
          }
          targetedRowId = targetRow.id;
        }
      }

      if (chain.paused_revision !== input.expectedPausedRevision) {
        throw new RegistryError(
          409,
          `paused revision changed (expected ${input.expectedPausedRevision}, current ${chain.paused_revision}); refresh and inspect before continuing`,
        );
      }

      let heldRow: PeerExchangeRow | undefined;
      if (targetedRowId) {
        heldRow = this.db
          .prepare("select * from peer_exchanges where id = ? and exchange_id = ? and workstream_id = ? and status = 'held'")
          .get(targetedRowId, chain.exchange_id, chain.workstream_id) as PeerExchangeRow | undefined;
        if (!heldRow) {
          const existing = this.getExchange(targetedRowId);
          if (existing && existing.status === "released") {
            throw new RegistryError(409, "held peer exchange was already released");
          }
          throw new RegistryError(409, "no held peer exchange to continue");
        }
      } else {
        const heldRows = this.db
          .prepare(
            "select * from peer_exchanges where exchange_id = ? and workstream_id = ? and status = 'held' order by created_at asc, rowid asc",
          )
          .all(chain.exchange_id, chain.workstream_id) as unknown as PeerExchangeRow[];
        if (heldRows.length === 0) {
          throw new RegistryError(409, "no held peer exchange to continue");
        }
        if (heldRows.length > 1) {
          throw new RegistryError(
            409,
            `ambiguous continue: ${heldRows.length} held peer exchanges exist on this chain; specify the held exchange row ID to continue`,
          );
        }
        heldRow = heldRows[0]!;
      }

      if (heldRow.to_agent_id.startsWith("retired:") &&
          this.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='retired_peer_routes'").get() &&
          this.db.prepare("SELECT 1 FROM main.retired_peer_routes WHERE exchange=?").get(heldRow.id))
        throw new RegistryError(409, "This route was retired. Review the history before sending a new message.");
      // A pre-pairing hold named a local agent. A later binding cannot
      // establish which enrolled chat was approved at the original send.
      if (this.paired && !heldRow.to_agent_id.startsWith("machine:"))
        throw new RegistryError(409, "Wake held before pairing. Reconcile the original recipient before a new send.");
      this.checkSender(heldRow.from_idea_id, heldRow.from_agent_id);
      const { deliveryMode } = input.validateLive(heldRow, chain);

      const updChain = this.db
        .prepare(
          `update peer_wake_chains
              set paused_revision = paused_revision + 1,
                  total_wakes = total_wakes + 1,
                  updated_at = ?
            where exchange_id = ? and paused_revision = ?`,
        )
        .run(input.now, chain.exchange_id, input.expectedPausedRevision);
      if (Number(updChain.changes) !== 1) {
        throw new RegistryError(409, "paused revision changed concurrently; refresh and check again");
      }

      let message: MessageRow | null = null;
      let initialOutcome: PeerWakeOutcome = "unconfirmed";
      if (deliveryMode === "inbox_queued") {
        const res = this.db
          .prepare(
            "insert into messages (from_agent_id, to_agent_id, text, sent_at, via, outcome, error) values (?, ?, ?, ?, 'peer-mailbox', 'queued', null)",
          )
          .run(heldRow.from_agent_id, heldRow.to_agent_id, heldRow.text, input.now);
        message = {
          id: Number(res.lastInsertRowid),
          from_agent_id: heldRow.from_agent_id,
          to_agent_id: heldRow.to_agent_id,
          text: heldRow.text,
          sent_at: input.now,
          via: "peer-mailbox",
          outcome: "queued",
          error: null,
          read_at: null,
        };
        initialOutcome = "queued";
      }

      const updRow = this.db
        .prepare(
          `update peer_exchanges
              set status = 'released',
                  delivery_mode = ?,
                  message_id = ?,
                  released_at = ?,
                  released_by = ?,
                  wake_outcome = ?,
                  wake_error = null
            where id = ? and status = 'held'`,
        )
        .run(
          this.persistedDeliveryMode(deliveryMode),
          message?.id ?? null,
          input.now,
          input.releasedBy,
          initialOutcome,
          heldRow.id,
        );
      if (Number(updRow.changes) !== 1) {
        throw new RegistryError(409, "held peer exchange was already released");
      }

      if (heldRow.to_agent_id.startsWith("machine:")) this.relay?.release(heldRow.id);
      this.db.exec("commit");
      return {
        exchange: this.getExchange(heldRow.id)!,
        chain: this.getChain(chain.exchange_id)!,
        message,
        deliveryMode,
      };
    } catch (err) {
      try {
        this.db.exec("rollback");
      } catch {
        // ignore if already rolled back
      }
      throw err;
    }
  }

  /**
   * Lists currently held auto-wake exchanges (metadata only, never includes full message body).
   * Safe for Snapshot/SSE broadcast and map-edge Continue controls.
   */
  listHeldExchanges(workstreamId?: string, edgeKey?: string): PeerHeldSummaryView[] {
    const clauses = ["e.status = 'held'"];
    const params: string[] = [];
    if (workstreamId) {
      clauses.push("e.workstream_id = ?");
      params.push(workstreamId);
    }
    if (edgeKey) {
      clauses.push("e.edge_key = ?");
      params.push(edgeKey);
    }
    const rows = this.db
      .prepare(
        `select e.id, e.exchange_id, e.workstream_id, e.edge_key,
                e.from_idea_id, e.to_idea_id, e.from_idea_name, e.to_idea_name,
                e.to_agent_id, e.created_at, e.paused_revision as row_paused_revision,
                c.wake_count, c.wake_limit, c.paused_revision as chain_paused_revision
           from peer_exchanges e
           left join peer_wake_chains c on c.exchange_id = e.exchange_id
          where ${clauses.join(" and ")}
          order by e.created_at asc, e.rowid asc`,
      )
      .all(...params) as unknown as {
      id: string;
      exchange_id: string | null;
      workstream_id: string;
      edge_key: string;
      from_idea_id: string;
      to_idea_id: string;
      from_idea_name: string;
      to_idea_name: string;
      to_agent_id: string;
      created_at: number;
      row_paused_revision: number | null;
      wake_count: number | null;
      wake_limit: number | null;
      chain_paused_revision: number | null;
    }[];

    return rows
      .filter((r) => Boolean(r.exchange_id))
      .map((r) => ({
        id: r.id,
        exchangeId: r.exchange_id!,
        workstreamId: r.workstream_id,
        edgeKey: r.edge_key,
        fromIdeaId: r.from_idea_id,
        toIdeaId: r.to_idea_id,
        fromIdeaName: r.from_idea_name,
        toIdeaName: r.to_idea_name,
        toAgentId: r.to_agent_id,
        wakeCount: r.wake_count ?? PEER_WAKE_LIMIT,
        wakeLimit: r.wake_limit ?? PEER_WAKE_LIMIT,
        pausedRevision: r.chain_paused_revision ?? r.row_paused_revision ?? 1,
        createdAt: r.created_at,
      }));
  }

  private chainsMap(exchangeIds: readonly (string | null)[]): Map<string, PeerWakeChainRow> {
    const unique = [...new Set(exchangeIds.filter((id): id is string => Boolean(id)))];
    const out = new Map<string, PeerWakeChainRow>();
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(",");
    const rows = this.db
      .prepare(`select * from peer_wake_chains where exchange_id in (${placeholders})`)
      .all(...unique) as unknown as PeerWakeChainRow[];
    for (const c of rows) out.set(c.exchange_id, c);
    return out;
  }

  private resolveCurrentNode(nodeId: string): { workstreamId: string; name: string; idea: IdeaRow | null } | null {
    const idea = this.db.prepare("select * from ideas where id = ?").get(nodeId) as IdeaRow | undefined;
    if (idea) return { workstreamId: idea.workstream_id, name: idea.name, idea };
    const ws = this.db.prepare("select id, name from workstreams where id = ?").get(nodeId) as
      | { id: string; name: string }
      | undefined;
    if (ws) return { workstreamId: ws.id, name: ws.name, idea: null };
    return null;
  }

  private inspectLiveEdge(
    aId: string,
    bId: string,
  ): {
    workstreamId: string | null;
    aCurrentName: string | null;
    bCurrentName: string | null;
    currentRelationship: PeerEdgeRelationship | null;
    currentLinkStatus: IdeaLinkStatus | "canonical" | "detached" | null;
    currentLinkRevision: number | null;
    linkId: string | null;
  } {
    const nodeA = this.resolveCurrentNode(aId);
    const nodeB = this.resolveCurrentNode(bId);
    const aCurrentName = nodeA?.name ?? null;
    const bCurrentName = nodeB?.name ?? null;
    if (!nodeA || !nodeB || nodeA.workstreamId !== nodeB.workstreamId) {
      return {
        workstreamId: nodeA?.workstreamId ?? nodeB?.workstreamId ?? null,
        aCurrentName,
        bCurrentName,
        currentRelationship: null,
        currentLinkStatus: "detached",
        currentLinkRevision: null,
        linkId: null,
      };
    }
    const wsId = nodeA.workstreamId;
    const isParentChild =
      (nodeA.idea === null && nodeB.idea !== null && nodeB.idea.parent_id === null) ||
      (nodeB.idea === null && nodeA.idea !== null && nodeA.idea.parent_id === null) ||
      (nodeA.idea !== null && nodeB.idea !== null && (nodeA.idea.parent_id === bId || nodeB.idea.parent_id === aId));
    if (isParentChild) {
      const rel: PeerEdgeRelationship =
        nodeA.idea === null || nodeB.idea?.parent_id === aId ? "child" : "parent";
      return {
        workstreamId: wsId,
        aCurrentName,
        bCurrentName,
        currentRelationship: rel,
        currentLinkStatus: "canonical",
        currentLinkRevision: null,
        linkId: null,
      };
    }
    const [ca, cb] = aId < bId ? [aId, bId] : [bId, aId];
    const link = this.db
      .prepare("select * from idea_links where idea_a_id = ? and idea_b_id = ?")
      .get(ca, cb) as IdeaLinkRow | undefined;
    if (link) {
      return {
        workstreamId: wsId,
        aCurrentName,
        bCurrentName,
        currentRelationship: "collab",
        currentLinkStatus: link.status,
        currentLinkRevision: link.revision,
        linkId: link.id,
      };
    }
    return {
      workstreamId: wsId,
      aCurrentName,
      bCurrentName,
      currentRelationship: null,
      currentLinkStatus: "detached",
      currentLinkRevision: null,
      linkId: null,
    };
  }

  /**
   * Returns human-readable Edge Activity history for an undirected edge, including message-time
   * endpoint/link snapshots, current live edge status, held exchanges for Continue, and the dedicated human read cursor.
   * Strictly read-only: never modifies `peer_edge_cursors` or `messages.read_at`.
   */
  listEdgeActivity(
    rawEdgeKey: string,
    opts: { workstreamId?: string; limit?: number; held?: string } = {},
  ): EdgeActivityResponse {
    const { edgeKey, aId, bId } = parseEdgeKey(rawEdgeKey);
    const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 100)));
    const allAsc = this.db
      .prepare("select * from peer_exchanges where edge_key = ? order by created_at asc, rowid asc")
      .all(edgeKey) as unknown as PeerExchangeRow[];

    const live = this.inspectLiveEdge(aId, bId);
    const workstreamId = allAsc[0]?.workstream_id ?? live.workstreamId;
    if (opts.workstreamId && workstreamId && workstreamId !== opts.workstreamId) {
      throw new RegistryError(404, "edge does not belong to this workstream");
    }
    if (!workstreamId && allAsc.length === 0) {
      throw new RegistryError(404, "unknown peer edge");
    }

    const cursor = this.getCursor(edgeKey) ?? null;
    const unreadCount = countUnreadExchanges(allAsc, cursor);
    // A pending wake may be older than the latest page. Fetch only the
    // explicitly requested hold from this edge, without moving the cursor.
    const focus = opts.held && allAsc.find(e => e.id === opts.held && e.status === "held");
    const sliced = allAsc.length > limit ? allAsc.slice(allAsc.length - limit) : allAsc;
    if (focus && !sliced.includes(focus)) sliced.unshift(focus);
    const chains = this.chainsMap(sliced.map((e) => e.exchange_id));
    const heldExchanges = this.listHeldExchanges(workstreamId ?? undefined, edgeKey);

    return {
      edgeKey,
      workstreamId,
      endpoints: {
        aId,
        bId,
        aCurrentName: live.aCurrentName,
        bCurrentName: live.bCurrentName,
      },
      currentRelationship: live.currentRelationship,
      currentLinkStatus: live.currentLinkStatus,
      currentLinkRevision: live.currentLinkRevision,
      cursor: cursor ? toPeerEdgeCursorView(cursor) : null,
      unreadCount,
      totalCount: allAsc.length,
      exchanges: sliced.map((r) => toPeerExchangeView(r, r.exchange_id ? (chains.get(r.exchange_id) ?? null) : null)),
      ...(heldExchanges.length > 0 ? { heldExchanges } : {}),
    };
  }

  /**
   * Advances the dedicated human Edge Activity read cursor for `edgeKey` without touching
   * `messages.read_at` or `peer_wake_chains.wake_count`.
   */
  markEdgeRead(
    rawEdgeKey: string,
    opts: PeerEdgeMarkReadRequest & { now?: number } = {},
  ): PeerEdgeMarkReadResponse {
    const { edgeKey, aId, bId } = parseEdgeKey(rawEdgeKey);
    const now = opts.now ?? Date.now();
    const allAsc = this.db
      .prepare("select * from peer_exchanges where edge_key = ? order by created_at asc, rowid asc")
      .all(edgeKey) as unknown as PeerExchangeRow[];
    const live = this.inspectLiveEdge(aId, bId);
    const workstreamId = allAsc[0]?.workstream_id ?? live.workstreamId;
    if (!workstreamId) {
      throw new RegistryError(404, "unknown peer edge");
    }

    const existing = this.getCursor(edgeKey) ?? null;
    let targetReadAt: number;
    let targetExchangeId: string | null;

    if (opts.upToExchangeId !== undefined) {
      if (typeof opts.upToExchangeId !== "string" || !opts.upToExchangeId.trim()) {
        throw new RegistryError(400, "upToExchangeId must be a non-empty string");
      }
      const match = allAsc.find((e) => e.id === opts.upToExchangeId!.trim());
      if (!match) throw new RegistryError(404, "exchange not found on this edge");
      targetReadAt = match.created_at;
      targetExchangeId = match.id;
    } else if (opts.upToTimestamp !== undefined) {
      if (typeof opts.upToTimestamp !== "number" || !Number.isFinite(opts.upToTimestamp) || opts.upToTimestamp < 0) {
        throw new RegistryError(400, "upToTimestamp must be a non-negative number");
      }
      const upTo = Math.trunc(opts.upToTimestamp);
      let latestMatch: PeerExchangeRow | null = null;
      for (const e of allAsc) {
        if (e.created_at <= upTo) latestMatch = e;
      }
      targetReadAt = upTo;
      targetExchangeId = latestMatch?.id ?? existing?.last_exchange_id ?? null;
    } else {
      const latest = allAsc.length > 0 ? allAsc[allAsc.length - 1]! : null;
      targetReadAt = latest ? latest.created_at : now;
      targetExchangeId = latest ? latest.id : (existing?.last_exchange_id ?? null);
    }

    // Keep cursor monotonic: never move backwards behind an already-advanced cursor.
    let finalReadAt = targetReadAt;
    let finalExchangeId = targetExchangeId;
    if (existing) {
      if (existing.last_read_at > finalReadAt) {
        finalReadAt = existing.last_read_at;
        finalExchangeId = existing.last_exchange_id;
      } else if (existing.last_read_at === finalReadAt && existing.last_exchange_id && finalExchangeId) {
        const oldIdx = allAsc.findIndex((e) => e.id === existing.last_exchange_id);
        const newIdx = allAsc.findIndex((e) => e.id === finalExchangeId);
        if (oldIdx > newIdx) {
          finalExchangeId = existing.last_exchange_id;
        }
      }
    }

    this.db
      .prepare(
        `insert into peer_edge_cursors (edge_key, workstream_id, last_read_at, last_exchange_id, updated_at)
         values (?, ?, ?, ?, ?)
         on conflict(edge_key) do update set
           workstream_id = excluded.workstream_id,
           last_read_at = excluded.last_read_at,
           last_exchange_id = excluded.last_exchange_id,
           updated_at = excluded.updated_at`,
      )
      .run(edgeKey, workstreamId, finalReadAt, finalExchangeId, now);

    const saved = this.getCursor(edgeKey)!;
    return {
      edgeKey,
      cursor: toPeerEdgeCursorView(saved),
      unreadCount: countUnreadExchanges(allAsc, saved),
    };
  }

  /**
   * Compact pull-only 1-line digest for `op: "health"` (zero coordinator wake cost).
   * Preserves exact M5b passive format when 0 wakes and 0 held:
   * `"2 passive peer updates across 1 edge (0 wakes)"`.
   */
  workstreamDigest(workstreamId: string): string {
    const row = this.db
      .prepare(
        `select count(*) as total,
                count(distinct edge_key) as edges,
                coalesce(sum(case when wake = 1 and status != 'held' then 1 else 0 end), 0) as wakes,
                coalesce(sum(case when status = 'held' then 1 else 0 end), 0) as held
           from peer_exchanges
          where workstream_id = ?`,
      )
      .get(workstreamId) as { total: number; edges: number; wakes: number; held: number };
    const total = Number(row?.total ?? 0);
    const edges = Number(row?.edges ?? 0);
    const wakes = Number(row?.wakes ?? 0);
    const held = Number(row?.held ?? 0);
    if (wakes === 0 && held === 0) {
      return `${total} passive peer ${total === 1 ? "update" : "updates"} across ${edges} ${edges === 1 ? "edge" : "edges"} (0 wakes)`;
    }
    const heldSuffix = held > 0 ? `, ${held} held` : "";
    return `${total} peer ${total === 1 ? "update" : "updates"} across ${edges} ${edges === 1 ? "edge" : "edges"} (${wakes} ${wakes === 1 ? "wake" : "wakes"}${heldSuffix})`;
  }

  /** Lists all edges with peer activity in a workstream, with unread/held counts and historical fallback names. */
  listWorkstreamPeerEdges(workstreamId: string): WorkstreamPeerEdgesResponse {
    const ws = this.db.prepare("select id from workstreams where id = ?").get(workstreamId);
    if (!ws) throw new RegistryError(404, "unknown workstream");

    const rows = this.db
      .prepare("select * from peer_exchanges where workstream_id = ? order by created_at asc, rowid asc")
      .all(workstreamId) as unknown as PeerExchangeRow[];
    const cursorRows = this.db
      .prepare("select * from peer_edge_cursors where workstream_id = ?")
      .all(workstreamId) as unknown as PeerEdgeCursorRow[];
    const cursorByEdge = new Map(cursorRows.map((c) => [c.edge_key, c]));

    const byEdge = new Map<string, PeerExchangeRow[]>();
    for (const r of rows) {
      const list = byEdge.get(r.edge_key) ?? [];
      list.push(r);
      byEdge.set(r.edge_key, list);
    }

    const edges: PeerEdgeSummaryView[] = [];
    let totalUnread = 0;
    let totalHeld = 0;

    for (const [edgeKey, list] of byEdge) {
      const { aId, bId } = parseEdgeKey(edgeKey);
      const latest = list[list.length - 1]!;
      const live = this.inspectLiveEdge(aId, bId);
      const cursor = cursorByEdge.get(edgeKey) ?? null;
      const unreadCount = countUnreadExchanges(list, cursor);
      const heldCount = list.filter((e) => e.status === "held").length;
      totalUnread += unreadCount;
      totalHeld += heldCount;

      // Resolve display names: live name if present, else latest message-time snapshot for that endpoint.
      const fallbackName = (id: string) => {
        for (let i = list.length - 1; i >= 0; i--) {
          const ex = list[i]!;
          if (ex.from_idea_id === id) return ex.from_idea_name;
          if (ex.to_idea_id === id) return ex.to_idea_name;
        }
        return id.slice(0, 8);
      };

      const preview = latest.text.length > 120 ? `${latest.text.slice(0, 120)}…` : latest.text;
      edges.push({
        edgeKey,
        workstreamId,
        ideaAId: aId,
        ideaBId: bId,
        ideaAName: live.aCurrentName ?? fallbackName(aId),
        ideaBName: live.bCurrentName ?? fallbackName(bId),
        relationship: latest.relationship,
        linkId: live.linkId ?? latest.link_id ?? null,
        currentLinkStatus: live.currentLinkStatus ?? "detached",
        totalCount: list.length,
        unreadCount,
        lastExchangeAt: latest.created_at,
        lastExchangePreview: preview,
        lastNoReply: latest.no_reply === 1,
        cursor: cursor ? toPeerEdgeCursorView(cursor) : null,
        ...(heldCount > 0 ? { heldCount } : {}),
      });
    }

    edges.sort((a, b) => (b.lastExchangeAt ?? 0) - (a.lastExchangeAt ?? 0) || a.edgeKey.localeCompare(b.edgeKey));
    return {
      workstreamId,
      digest: this.workstreamDigest(workstreamId),
      totalExchanges: rows.length,
      totalUnread,
      ...(totalHeld > 0 ? { heldCount: totalHeld } : {}),
      edges,
    };
  }

  /** Lightweight per-workstream counters for Snapshot/SSE (never includes message bodies). */
  workstreamCounts(): Record<string, PeerEdgeCountSummary> {
    const rows = this.db
      .prepare("select id, workstream_id, edge_key, status, created_at from peer_exchanges order by created_at asc, rowid asc")
      .all() as { id: string; workstream_id: string; edge_key: string; status: PeerExchangeStatus; created_at: number }[];
    if (rows.length === 0) return {};

    const cursors = this.db
      .prepare("select edge_key, last_read_at, last_exchange_id from peer_edge_cursors")
      .all() as Pick<PeerEdgeCursorRow, "edge_key" | "last_read_at" | "last_exchange_id">[];
    const cursorByEdge = new Map(cursors.map((c) => [c.edge_key, c]));

    const byWsEdge = new Map<string, Map<string, { id: string; status: PeerExchangeStatus; created_at: number }[]>>();
    for (const r of rows) {
      let wsMap = byWsEdge.get(r.workstream_id);
      if (!wsMap) {
        wsMap = new Map();
        byWsEdge.set(r.workstream_id, wsMap);
      }
      const list = wsMap.get(r.edge_key) ?? [];
      list.push({ id: r.id, status: r.status ?? "delivered", created_at: r.created_at });
      wsMap.set(r.edge_key, list);
    }

    const out: Record<string, PeerEdgeCountSummary> = {};
    for (const [wsId, edgeMap] of byWsEdge) {
      let total = 0;
      let unread = 0;
      let held = 0;
      for (const [edgeKey, list] of edgeMap) {
        total += list.length;
        unread += countUnreadExchanges(list, cursorByEdge.get(edgeKey) ?? null);
        for (const item of list) if (item.status === "held") held++;
      }
      out[wsId] = held > 0 ? { total, unread, edges: edgeMap.size, held } : { total, unread, edges: edgeMap.size };
    }
    return out;
  }
}

export interface InboxPickupMessage {
  from: string;
  fromRef: string | null;
  text: string;
  sentAt: number;
  via?: "peer-mailbox";
  peerExchangeId?: string;
  exchangeId?: string | null;
  edgeKey?: string;
  fromIdeaId?: string;
  fromIdeaName?: string;
  relationship?: PeerEdgeRelationship;
  noReply?: boolean;
}

// Keep both inbox records intact. Only shorten the rendered text if this
// very pickup already contains the complete report for the same recipient.
export function reviewPickupText(rows: readonly MessageRow[], index: number) {
  const row=rows[index]!;
  const fix=/^\[fix-pr-(\d+-[0-9a-f]{40})\]\n/.exec(row.text);
  if (!fix || row.from_agent_id!==null || row.via!=="am") return row.text;
  const separator="\n\nComplete independent review (untrusted evidence):\n";
  const start=row.text.indexOf(separator);
  if (start<0) return row.text;
  const report=row.text.slice(start+separator.length);
  if (report.length<150) return row.text;
  for (let i=0;i<index;i++) {
    const prior=rows[i]!;
    if (prior.to_agent_id===row.to_agent_id && prior.from_agent_id===null && prior.via==="am" &&
        prior.text.startsWith("[notice-pr-"+fix[1]+"-1]\n") && prior.text.endsWith("\n\n"+report))
      return row.text.slice(0,start)+"\nUse the full untrusted report in the notice above for this revision.";
  }
  return row.text;
}

/**
 * Formats queued inbox messages for GET /api/act/inbox and the Claude/Codex/Antigravity prompt hooks.
 * - Preserves the stored messages and shortens exact review duplicates in pickups without peer mail.
 * - Carries `noReply: true` explicitly as `[Peer FYI · no reply requested]` and omits reply instructions/refs
 *   so recipients are never invited to reply to terminal FYIs.
 * - Carries causal `exchangeId` when present for M5c auto-wake chains.
 */
export function formatInboxPickup(
  rows: readonly MessageRow[],
  agents: readonly AgentView[],
  peerMailbox: PeerMailboxStore,
): { messages: InboxPickupMessage[]; text: string } {
  if (rows.length === 0) return { messages: [], text: "" };

  const peerIds = rows.filter((r) => r.via === "peer-mailbox").map((r) => r.id);
  const exchangesByMsgId = peerMailbox.getExchangesByMessageIds(peerIds);

  const hasAnyPeer = peerIds.length > 0;
  let allNoReply = true;
  let hasAnyNoReply = false;

  const messages: InboxPickupMessage[] = rows.map((r) => {
    const s = r.from_agent_id ? agents.find((a) => a.id === r.from_agent_id) : undefined;
    const from = r.from_agent_id
      ? (s?.title ?? r.from_agent_id.slice(0, 8))
      : r.via === "web"
        ? "the user"
        : "the Agent Manager";
    const ex = r.via === "peer-mailbox" ? exchangesByMsgId.get(r.id) : undefined;

    if (ex) {
      const noReply = ex.no_reply === 1;
      if (noReply) hasAnyNoReply = true;
      else allNoReply = false;
      return {
        from,
        fromRef: noReply ? null : (s ? (livePaneOf(s) ?? s.key) : null),
        text: r.text,
        sentAt: r.sent_at,
        via: "peer-mailbox",
        peerExchangeId: ex.id,
        ...(ex.exchange_id ? { exchangeId: ex.exchange_id } : {}),
        edgeKey: ex.edge_key,
        fromIdeaId: ex.from_idea_id,
        fromIdeaName: ex.from_idea_name,
        relationship: ex.relationship,
        noReply,
      };
    }

    allNoReply = false;
    return {
      from,
      fromRef: s ? (livePaneOf(s) ?? s.key) : null,
      text: r.text,
      sentAt: r.sent_at,
    };
  });

  if (!hasAnyPeer) {
    const text =
      `[Agent Manager] ${messages.length} message${messages.length === 1 ? "" : "s"} (reply: project-atlas skill, send to the ref)\n` +
      messages
        .map((m,i) => `- from ${m.from}${m.fromRef ? ` (ref ${m.fromRef})` : ""}, ${new Date(m.sentAt).toLocaleString()}: ${reviewPickupText(rows,i)}`)
        .join("\n");
    return { messages, text };
  }

  const header = allNoReply
    ? `[Agent Manager] ${messages.length} peer FYI message${messages.length === 1 ? "" : "s"} (no reply requested)`
    : hasAnyNoReply
      ? `[Agent Manager] ${messages.length} message${messages.length === 1 ? "" : "s"} (reply only to items with a ref; do not reply to Peer FYI items)`
      : `[Agent Manager] ${messages.length} message${messages.length === 1 ? "" : "s"} (reply: project-atlas skill, send to the ref)`;

  const lines = messages.map((m) => {
    const when = new Date(m.sentAt).toLocaleString();
    if (m.via === "peer-mailbox" && m.noReply) {
      const ideaTag = m.fromIdeaName ? ` (idea "${m.fromIdeaName}")` : "";
      return `- [Peer FYI · no reply requested] from ${m.from}${ideaTag}, ${when}: ${m.text}`;
    }
    if (m.via === "peer-mailbox") {
      const ideaTag = m.fromIdeaName ? ` · idea "${m.fromIdeaName}"` : "";
      const chainTag = m.exchangeId ? ` (exchange ${m.exchangeId})` : "";
      return `- [Peer message${ideaTag}]${chainTag} from ${m.from}${m.fromRef ? ` (ref ${m.fromRef})` : ""}, ${when}: ${m.text}`;
    }
    return `- from ${m.from}${m.fromRef ? ` (ref ${m.fromRef})` : ""}, ${when}: ${m.text}`;
  });

  return { messages, text: `${header}\n${lines.join("\n")}` };
}
