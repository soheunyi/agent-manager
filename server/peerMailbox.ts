// Passive peer-to-peer mailbox store (M5b).
// Additive tables in registry.db:
// - `peer_exchanges`: durable passive peer exchanges with message-time endpoint/link snapshots.
// - `peer_edge_cursors`: dedicated human read cursor per undirected edge, completely independent
//   of agent inbox pickup (`messages.read_at`).
//
// Security/auth note: while same-user agents share Agent Manager's global bearer token,
// peer-send link & membership checks act as workflow guards until sender-bound peer tokens are issued.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AgentView,
  EdgeActivityResponse,
  IdeaLinkStatus,
  PeerDeliveryMode,
  PeerEdgeCountSummary,
  PeerEdgeCursorView,
  PeerEdgeMarkReadRequest,
  PeerEdgeMarkReadResponse,
  PeerEdgeRelationship,
  PeerEdgeSummaryView,
  PeerExchangeView,
  WorkstreamPeerEdgesResponse,
} from "../shared/types.ts";
import type { IdeaLinkRow } from "./ideaLinks.ts";
import { RegistryError, type IdeaRow, type MessageRow } from "./registry.ts";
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
}

export interface PeerEdgeCursorRow {
  edge_key: string;
  workstream_id: string;
  last_read_at: number;
  last_exchange_id: string | null;
  updated_at: number;
}

/** Creates the additive M5b peer mailbox tables and indexes if missing. */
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
      delivery_mode   text not null check (delivery_mode in ('inbox_queued', 'pane_mailbox')),
      message_id      integer,
      created_at      integer not null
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
  `);
}

/** Removes all peer mailbox rows and human cursors for `workstreamId` (called atomically in `deleteWorkstream`). */
export function deleteWorkstreamPeerMailbox(db: DatabaseSync, workstreamId: string): void {
  db.prepare("delete from peer_exchanges where workstream_id = ?").run(workstreamId);
  db.prepare("delete from peer_edge_cursors where workstream_id = ?").run(workstreamId);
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

export function toPeerExchangeView(row: PeerExchangeRow): PeerExchangeView {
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
}

export class PeerMailboxStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  getExchange(id: string): PeerExchangeRow | undefined {
    return this.db
      .prepare("select * from peer_exchanges where id = ?")
      .get(id) as PeerExchangeRow | undefined;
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
   * Atomically persists a passive peer exchange. For `inbox_queued` desktop-app recipients,
   * writes both the `messages` row (`via = 'peer-mailbox'`, `outcome = 'queued'`) and the
   * `peer_exchanges` row in a single SQLite transaction. Always sets `wake = 0` in M5b.
   */
  recordPassiveExchange(input: RecordPeerExchangeInput): { exchange: PeerExchangeRow; message: MessageRow | null } {
    const edgeKey = canonicalEdgeKey(input.fromIdeaId, input.toIdeaId);
    const id = crypto.randomUUID();
    this.db.exec("begin");
    try {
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
             from_idea_name, to_idea_name, text, no_reply, wake, delivery_mode, message_id, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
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
          input.deliveryMode,
          message?.id ?? null,
          input.createdAt,
        );
      this.db.exec("commit");
      const exchange = this.getExchange(id)!;
      return { exchange, message };
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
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
   * endpoint/link snapshots, current live edge status, and the dedicated human read cursor.
   * Strictly read-only: never modifies `peer_edge_cursors` or `messages.read_at`.
   */
  listEdgeActivity(
    rawEdgeKey: string,
    opts: { workstreamId?: string; limit?: number } = {},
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
    const sliced = allAsc.length > limit ? allAsc.slice(allAsc.length - limit) : allAsc;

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
      exchanges: sliced.map(toPeerExchangeView),
    };
  }

  /**
   * Advances the dedicated human Edge Activity read cursor for `edgeKey` without touching
   * `messages.read_at` (agent inbox pickup remains completely independent).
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
   * Compact pull-only 1-line digest for `op: "health"` (zero orchestrator wake cost).
   * Example: `"2 passive peer updates across 1 edge (0 wakes)"`.
   */
  workstreamDigest(workstreamId: string): string {
    const row = this.db
      .prepare(
        `select count(*) as total, count(distinct edge_key) as edges, coalesce(sum(wake), 0) as wakes
           from peer_exchanges
          where workstream_id = ?`,
      )
      .get(workstreamId) as { total: number; edges: number; wakes: number };
    const total = Number(row?.total ?? 0);
    const edges = Number(row?.edges ?? 0);
    const wakes = Number(row?.wakes ?? 0);
    return `${total} passive peer ${total === 1 ? "update" : "updates"} across ${edges} ${edges === 1 ? "edge" : "edges"} (${wakes} ${wakes === 1 ? "wake" : "wakes"})`;
  }

  /** Lists all edges with peer activity in a workstream, with unread counts and historical fallback names. */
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

    for (const [edgeKey, list] of byEdge) {
      const { aId, bId } = parseEdgeKey(edgeKey);
      const latest = list[list.length - 1]!;
      const live = this.inspectLiveEdge(aId, bId);
      const cursor = cursorByEdge.get(edgeKey) ?? null;
      const unreadCount = countUnreadExchanges(list, cursor);
      totalUnread += unreadCount;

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
      });
    }

    edges.sort((a, b) => (b.lastExchangeAt ?? 0) - (a.lastExchangeAt ?? 0) || a.edgeKey.localeCompare(b.edgeKey));
    return {
      workstreamId,
      digest: this.workstreamDigest(workstreamId),
      totalExchanges: rows.length,
      totalUnread,
      edges,
    };
  }

  /** Lightweight per-workstream counters for Snapshot/SSE (never includes message bodies). */
  workstreamCounts(): Record<string, PeerEdgeCountSummary> {
    const rows = this.db
      .prepare("select id, workstream_id, edge_key, created_at from peer_exchanges order by created_at asc, rowid asc")
      .all() as { id: string; workstream_id: string; edge_key: string; created_at: number }[];
    if (rows.length === 0) return {};

    const cursors = this.db
      .prepare("select edge_key, last_read_at, last_exchange_id from peer_edge_cursors")
      .all() as Pick<PeerEdgeCursorRow, "edge_key" | "last_read_at" | "last_exchange_id">[];
    const cursorByEdge = new Map(cursors.map((c) => [c.edge_key, c]));

    const byWsEdge = new Map<string, Map<string, { id: string; created_at: number }[]>>();
    for (const r of rows) {
      let wsMap = byWsEdge.get(r.workstream_id);
      if (!wsMap) {
        wsMap = new Map();
        byWsEdge.set(r.workstream_id, wsMap);
      }
      const list = wsMap.get(r.edge_key) ?? [];
      list.push({ id: r.id, created_at: r.created_at });
      wsMap.set(r.edge_key, list);
    }

    const out: Record<string, PeerEdgeCountSummary> = {};
    for (const [wsId, edgeMap] of byWsEdge) {
      let total = 0;
      let unread = 0;
      for (const [edgeKey, list] of edgeMap) {
        total += list.length;
        unread += countUnreadExchanges(list, cursorByEdge.get(edgeKey) ?? null);
      }
      out[wsId] = { total, unread, edges: edgeMap.size };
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
  edgeKey?: string;
  fromIdeaId?: string;
  fromIdeaName?: string;
  relationship?: PeerEdgeRelationship;
  noReply?: boolean;
}

/**
 * Formats queued inbox messages for GET /api/act/inbox and the Claude/Codex/Antigravity prompt hooks.
 * - Preserves 100% identical legacy output when no `peer-mailbox` messages are present.
 * - Carries `noReply: true` explicitly as `[Peer FYI · no reply requested]` and omits reply instructions/refs
 *   so recipients are never invited to reply to terminal FYIs.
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
      `[Agent Manager] ${messages.length} message${messages.length === 1 ? "" : "s"} (reply: agent-manager skill, send to the ref)\n` +
      messages
        .map((m) => `- from ${m.from}${m.fromRef ? ` (ref ${m.fromRef})` : ""}, ${new Date(m.sentAt).toLocaleString()}: ${m.text}`)
        .join("\n");
    return { messages, text };
  }

  const header = allNoReply
    ? `[Agent Manager] ${messages.length} peer FYI message${messages.length === 1 ? "" : "s"} (no reply requested)`
    : hasAnyNoReply
      ? `[Agent Manager] ${messages.length} message${messages.length === 1 ? "" : "s"} (reply only to items with a ref; do not reply to Peer FYI items)`
      : `[Agent Manager] ${messages.length} message${messages.length === 1 ? "" : "s"} (reply: agent-manager skill, send to the ref)`;

  const lines = messages.map((m) => {
    const when = new Date(m.sentAt).toLocaleString();
    if (m.via === "peer-mailbox" && m.noReply) {
      const ideaTag = m.fromIdeaName ? ` (idea "${m.fromIdeaName}")` : "";
      return `- [Peer FYI · no reply requested] from ${m.from}${ideaTag}, ${when}: ${m.text}`;
    }
    if (m.via === "peer-mailbox") {
      const ideaTag = m.fromIdeaName ? ` · idea "${m.fromIdeaName}"` : "";
      return `- [Peer message${ideaTag}] from ${m.from}${m.fromRef ? ` (ref ${m.fromRef})` : ""}, ${when}: ${m.text}`;
    }
    return `- from ${m.from}${m.fromRef ? ` (ref ${m.fromRef})` : ""}, ${when}: ${m.text}`;
  });

  return { messages, text: `${header}\n${lines.join("\n")}` };
}
