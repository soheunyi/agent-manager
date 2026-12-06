// M2a single-store transcript & three-state human attention triage persistence inside registry.db.
// Hard separation:
// - Durable user state (`human_read_cursors`): NEVER dropped on index rebuild.
// - Rebuildable search index (`transcript_files`, `transcript_messages`, `transcript_messages_fts`): safe to drop & re-index.
// - Agent inbox pickup (`messages.read_at`): NEVER touched by human read/triage/search/history operations.

import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { resolveAgentSessionJoins } from "../shared/triage.ts";
import type {
  AgentView,
  AttentionState,
  AttentionTriageSnapshot,
  IdeaView,
  MarkReadItem,
  SessionAttentionView,
  TranscriptCoverage,
  TranscriptHistoryResponse,
  TranscriptMessageView,
  TranscriptProvider,
  TranscriptSearchHit,
  TranscriptSearchResponse,
  WorkstreamView,
} from "../shared/types.ts";
import { RegistryError } from "./registry.ts";

const MAX_SEARCH_LIMIT = 100;
const MAX_HISTORY_LIMIT = 200;
const MAX_MARK_READ_BATCH = 500;

export interface TranscriptFileRow {
  path: string;
  provider: TranscriptProvider;
  inode: string;
  byte_offset: number;
  file_size: number;
  source_session_id: string | null;
  meta_json: string;
  updated_at: number;
}

export interface InsertTranscriptMessage {
  sessionId: string;
  provider: TranscriptProvider;
  sourceSessionId: string;
  messageUid: string;
  role: "user" | "assistant";
  body: string;
  at: number;
  sourcePath: string;
  sourceOffset: number;
}

interface CursorRow {
  session_id: string;
  human_seen_new: number;
  human_seen_seq: number;
  human_seen_uid: string | null;
  human_seen_at: number | null;
  updated_at: number;
}

export type IndexScanMode = "initial_seed" | "incremental" | "rebuild";

interface SessionAggRow {
  session_id: string;
  latest_assistant_seq: number;
  latest_at: number;
  unread_count: number;
  human_seen_new: number | null;
  human_seen_seq: number | null;
}

/**
 * Additive migration for M2a tables inside registry.db.
 * Strictly preserves all existing tables and rows.
 */
export function migrateTranscriptTables(db: DatabaseSync): void {
  db.exec(`
    -- Durable user state: NEVER dropped on index rebuild.
    create table if not exists human_read_cursors (
      session_id     text primary key,
      human_seen_new integer not null default 0,
      human_seen_seq integer not null default 0,
      human_seen_uid text,
      human_seen_at  integer,
      updated_at     integer not null
    );

    -- Rebuildable derived search index tables.
    create table if not exists transcript_files (
      path              text primary key,
      provider          text not null check (provider in ('codex', 'claude')),
      inode             text not null,
      byte_offset       integer not null default 0,
      file_size         integer not null default 0,
      source_session_id text,
      meta_json         text not null default '{}',
      updated_at        integer not null
    );

    create table if not exists transcript_messages (
      seq               integer primary key autoincrement,
      session_id        text not null,
      provider          text not null check (provider in ('codex', 'claude')),
      source_session_id text not null,
      message_uid       text not null,
      role              text not null check (role in ('user', 'assistant')),
      body              text not null,
      at                integer not null,
      source_path       text not null,
      source_offset     integer not null,
      unique(session_id, message_uid)
    );
    create index if not exists idx_tm_session_seq on transcript_messages(session_id, seq);
    create index if not exists idx_tm_session_role_seq on transcript_messages(session_id, role, seq);
    create index if not exists idx_tm_at on transcript_messages(at desc);
  `);

  createFtsTableAndTriggers(db);
  const cursorCols = (db.prepare("pragma table_info(human_read_cursors)").all() as { name: string }[]).map((c) => c.name);
  if (!cursorCols.includes("human_seen_uid")) db.exec("alter table human_read_cursors add column human_seen_uid text");
  if (!cursorCols.includes("human_seen_at")) db.exec("alter table human_read_cursors add column human_seen_at integer");
}

function createFtsTableAndTriggers(db: DatabaseSync): void {
  db.exec(`
    create virtual table if not exists transcript_messages_fts using fts5(
      body,
      content='transcript_messages',
      content_rowid='seq',
      tokenize='porter unicode61 remove_diacritics 2'
    );

    create trigger if not exists trg_tm_ai after insert on transcript_messages begin
      insert into transcript_messages_fts(rowid, body) values (new.seq, new.body);
    end;

    create trigger if not exists trg_tm_ad after delete on transcript_messages begin
      insert into transcript_messages_fts(transcript_messages_fts, rowid, body) values ('delete', old.seq, old.body);
    end;

    create trigger if not exists trg_tm_au after update on transcript_messages begin
      insert into transcript_messages_fts(transcript_messages_fts, rowid, body) values ('delete', old.seq, old.body);
      insert into transcript_messages_fts(rowid, body) values (new.seq, new.body);
    end;
  `);
}

function tokenizeForFts(raw: string): string[] {
  const cleaned = raw.replace(/[^\p{L}\p{N}_-]+/gu, " ").trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 12);
}

function buildFtsQuery(tokens: string[]): string {
  // Quote each token safely and allow prefix matching (enables Korean stem prefixes like "배포"* -> "배포했습니다"
  // while Porter tokenizer handles English morphology).
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND ");
}

function hasHangul(text: string): boolean {
  return /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/.test(text);
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

function makePlainSnippet(body: string, query: string): string {
  const compact = body.replace(/\s+/g, " ").trim();
  if (compact.length <= 180) return compact;
  const idx = compact.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx < 0) return `${compact.slice(0, 177)}...`;
  const start = Math.max(0, idx - 60);
  const end = Math.min(compact.length, start + 180);
  return `${start > 0 ? "..." : ""}${compact.slice(start, end)}${end < compact.length ? "..." : ""}`;
}

export class TranscriptStore {
  private readonly db: DatabaseSync;
  private migrated = false;
  private indexEpoch = 0;
  private lastIndexedAt: number | null = null;
  private indexing = false;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Monotonic epoch bumped on every rebuildIndex() so in-flight chunks from stale scans cannot commit. */
  getIndexEpoch(): number {
    return this.indexEpoch;
  }

  /** Idempotently ensures the M2a tables (`human_read_cursors`, `transcript_files`, `transcript_messages`, `transcript_messages_fts`) exist. */
  ensureMigrated(): void {
    if (this.migrated) return;
    migrateTranscriptTables(this.db);
    this.migrated = true;
  }

  private inTx<T>(fn: () => T): T {
    this.db.exec("begin immediate");
    try {
      const result = fn();
      this.db.exec("commit");
      return result;
    } catch (err) {
      try {
        this.db.exec("rollback");
      } catch {
        // Already rolled back.
      }
      throw err;
    }
  }

  setIndexerStatus(indexing: boolean, completedAt?: number): void {
    this.indexing = indexing;
    if (completedAt !== undefined) this.lastIndexedAt = completedAt;
  }

  getIndexerStatus(): { indexing: boolean; lastIndexedAt: number | null } {
    return { indexing: this.indexing, lastIndexedAt: this.lastIndexedAt };
  }

  hasIndexedFiles(): boolean {
    this.ensureMigrated();
    const row = this.db.prepare("select count(*) as n from transcript_files").get() as { n: number };
    return Number(row.n) > 0;
  }

  getFileState(filePath: string): TranscriptFileRow | undefined {
    this.ensureMigrated();
    return this.db.prepare("select * from transcript_files where path = ?").get(filePath) as TranscriptFileRow | undefined;
  }

  /**
   * Atomically commits one bounded batch of parsed messages and the file's new byte offset + inode.
   * - `mode = "initial_seed"`: quiet initial backfill (seeds unseen history as read).
   * - `mode = "incremental"`: post-seed incremental discovery (new sessions start with human_seen_new=0).
   * - `mode = "rebuild"`: preserves existing `human_read_cursors` (both `human_seen_new` and exact unread
   *   boundary via durable `human_seen_uid`), re-anchoring `human_seen_seq` to the replayed seq.
   * When `expectedEpoch` is provided and no longer matches `indexEpoch`, aborts without writing so a
   * pre-rebuild in-flight chunk can never clobber a freshly reset index.
   */
  commitFileBatch(
    file: Omit<TranscriptFileRow, "updated_at">,
    messages: readonly InsertTranscriptMessage[],
    quietSeedOrMode: boolean | IndexScanMode,
    now = Date.now(),
    expectedEpoch?: number,
  ): { inserted: number; touchedSessions: string[]; staleEpoch?: boolean } {
    this.ensureMigrated();
    const mode: IndexScanMode =
      typeof quietSeedOrMode === "boolean" ? (quietSeedOrMode ? "initial_seed" : "incremental") : quietSeedOrMode;

    return this.inTx(() => {
      if (expectedEpoch !== undefined && expectedEpoch !== this.indexEpoch) {
        return { inserted: 0, touchedSessions: [], staleEpoch: true };
      }

      const insertMsg = this.db.prepare(
        `insert or ignore into transcript_messages
           (session_id, provider, source_session_id, message_uid, role, body, at, source_path, source_offset)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let inserted = 0;
      const touched = new Set<string>();
      for (const m of messages) {
        const res = insertMsg.run(
          m.sessionId,
          m.provider,
          m.sourceSessionId,
          m.messageUid,
          m.role,
          m.body,
          m.at,
          m.sourcePath,
          m.sourceOffset,
        );
        if (Number(res.changes) > 0) inserted++;
        touched.add(m.sessionId);
      }

      if (file.source_session_id) {
        touched.add(`${file.provider}:${file.source_session_id}`);
      }

      this.db
        .prepare(
          `insert into transcript_files (path, provider, inode, byte_offset, file_size, source_session_id, meta_json, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?)
           on conflict(path) do update set
             provider = excluded.provider,
             inode = excluded.inode,
             byte_offset = excluded.byte_offset,
             file_size = excluded.file_size,
             source_session_id = coalesce(excluded.source_session_id, transcript_files.source_session_id),
             meta_json = excluded.meta_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          file.path,
          file.provider,
          file.inode,
          file.byte_offset,
          file.file_size,
          file.source_session_id,
          file.meta_json,
          now,
        );

      for (const sid of touched) {
        const existingCursor = this.db
          .prepare("select * from human_read_cursors where session_id = ?")
          .get(sid) as CursorRow | undefined;

        if (mode === "rebuild") {
          if (existingCursor) {
            // Preserve human_seen_new strictly; re-anchor human_seen_seq via durable human_seen_uid!
            if (existingCursor.human_seen_uid) {
              const anchor = this.db
                .prepare("select seq from transcript_messages where session_id = ? and message_uid = ?")
                .get(sid, existingCursor.human_seen_uid) as { seq: number } | undefined;
              if (anchor) {
                this.db
                  .prepare("update human_read_cursors set human_seen_seq = ?, updated_at = ? where session_id = ?")
                  .run(Number(anchor.seq), now, sid);
              }
            }
          } else {
            // Truly unseen session discovered during rebuild: seed quietly so rebuild does not flood.
            const latest = this.db
              .prepare(
                `select seq, message_uid, at from transcript_messages
                  where session_id = ? and role = 'assistant'
                  order by seq desc limit 1`,
              )
              .get(sid) as { seq: number; message_uid: string; at: number } | undefined;
            this.db
              .prepare(
                `insert into human_read_cursors (session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, updated_at)
                 values (?, 1, ?, ?, ?, ?)`,
              )
              .run(sid, latest ? Number(latest.seq) : 0, latest?.message_uid ?? null, latest ? Number(latest.at) : null, now);
          }
          continue;
        }

        if (mode === "initial_seed") {
          const latest = this.db
            .prepare(
              `select seq, message_uid, at from transcript_messages
                where session_id = ? and role = 'assistant'
                order by seq desc limit 1`,
            )
            .get(sid) as { seq: number; message_uid: string; at: number } | undefined;
          const maxAssistantSeq = latest ? Number(latest.seq) : 0;
          this.db
            .prepare(
              `insert into human_read_cursors (session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, updated_at)
               values (?, 1, ?, ?, ?, ?)
               on conflict(session_id) do update set
                 human_seen_new = max(human_read_cursors.human_seen_new, 1),
                 human_seen_seq = case
                   when excluded.human_seen_seq > human_read_cursors.human_seen_seq then excluded.human_seen_seq
                   else human_read_cursors.human_seen_seq
                 end,
                 human_seen_uid = case
                   when excluded.human_seen_seq > human_read_cursors.human_seen_seq then excluded.human_seen_uid
                   else human_read_cursors.human_seen_uid
                 end,
                 human_seen_at = case
                   when excluded.human_seen_seq > human_read_cursors.human_seen_seq then excluded.human_seen_at
                   else human_read_cursors.human_seen_at
                 end,
                 updated_at = excluded.updated_at`,
            )
            .run(sid, maxAssistantSeq, latest?.message_uid ?? null, latest ? Number(latest.at) : null, now);
        } else {
          // Newly discovered post-seed session starts unseen (blue border until acknowledged).
          this.db
            .prepare(
              `insert or ignore into human_read_cursors (session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, updated_at)
               values (?, 0, 0, null, null, ?)`,
            )
            .run(sid, now);
        }
      }

      return { inserted, touchedSessions: [...touched] };
    });
  }

  /**
   * Drops and recreates ONLY rebuildable search index tables (`transcript_files`, `transcript_messages`,
   * `transcript_messages_fts`), bumping `indexEpoch` so stale in-flight chunks cannot commit.
   * Before wiping `transcript_messages`, backfills durable `human_seen_uid` / `human_seen_at` anchors
   * on `human_read_cursors` so human seen/new and unread boundaries survive even when replay seqs shift.
   */
  rebuildIndex(now = Date.now()): number {
    this.ensureMigrated();
    return this.inTx(() => {
      // Backfill durable message_uid/timestamp anchors before clearing transcript_messages.
      const cursors = this.db.prepare("select * from human_read_cursors").all() as unknown as CursorRow[];
      const findAnchor = this.db.prepare(
        `select message_uid, at from transcript_messages
          where session_id = ? and role = 'assistant' and seq <= ?
          order by seq desc limit 1`,
      );
      const saveAnchor = this.db.prepare(
        `update human_read_cursors
            set human_seen_uid = ?, human_seen_at = ?, human_seen_seq = 0, updated_at = ?
          where session_id = ?`,
      );
      for (const c of cursors) {
        let uid = c.human_seen_uid;
        let seenAt = c.human_seen_at;
        if (!uid && Number(c.human_seen_seq) > 0) {
          const hit = findAnchor.get(c.session_id, Number(c.human_seen_seq)) as { message_uid: string; at: number } | undefined;
          if (hit) {
            uid = hit.message_uid;
            seenAt = Number(hit.at);
          }
        }
        // Reset seq to 0 until the replayed anchor message re-establishes its new seq.
        // human_seen_new is preserved untouched!
        saveAnchor.run(uid ?? null, seenAt ?? null, now, c.session_id);
      }

      this.db.exec(`
        drop trigger if exists trg_tm_ai;
        drop trigger if exists trg_tm_ad;
        drop trigger if exists trg_tm_au;
        drop table if exists transcript_messages_fts;
        delete from transcript_messages;
        delete from transcript_files;
      `);
      createFtsTableAndTriggers(this.db);
      this.indexEpoch += 1;
      return this.indexEpoch;
    });
  }

  /**
   * Re-anchors any cursors whose exact `human_seen_uid` disappeared (e.g. rotated/deleted file)
   * using their durable `human_seen_at` fallback, without ever altering `human_seen_new`.
   */
  finalizeRebuildAnchors(now = Date.now()): void {
    this.ensureMigrated();
    this.inTx(() => {
      const cursors = this.db
        .prepare("select * from human_read_cursors where human_seen_seq = 0 and (human_seen_uid is not null or human_seen_at is not null)")
        .all() as unknown as CursorRow[];
      for (const c of cursors) {
        if (c.human_seen_uid) {
          const exact = this.db
            .prepare("select seq from transcript_messages where session_id = ? and message_uid = ?")
            .get(c.session_id, c.human_seen_uid) as { seq: number } | undefined;
          if (exact) {
            this.db
              .prepare("update human_read_cursors set human_seen_seq = ?, updated_at = ? where session_id = ?")
              .run(Number(exact.seq), now, c.session_id);
            continue;
          }
        }
        if (c.human_seen_at !== null) {
          const byAt = this.db
            .prepare(
              `select seq, message_uid from transcript_messages
                where session_id = ? and role = 'assistant' and at <= ?
                order by seq desc limit 1`,
            )
            .get(c.session_id, Number(c.human_seen_at)) as { seq: number; message_uid: string } | undefined;
          if (byAt) {
            this.db
              .prepare("update human_read_cursors set human_seen_seq = ?, human_seen_uid = ?, updated_at = ? where session_id = ?")
              .run(Number(byAt.seq), byAt.message_uid, now, c.session_id);
          }
        }
      }
    });
  }

  getCursor(sessionId: string): CursorRow | undefined {
    this.ensureMigrated();
    return this.db.prepare("select * from human_read_cursors where session_id = ?").get(sessionId) as CursorRow | undefined;
  }

  /**
   * Bulk Mark-as-read using displayed (sessionId, displayedHighWaterSeq) pairs.
   * Advances `human_seen_seq = max(human_seen_seq, displayedHighWaterSeq)` so newer replies
   * arriving mid-click are never erased. NEVER touches `messages.read_at`.
   */
  markRead(items: readonly MarkReadItem[], now = Date.now()): number {
    this.ensureMigrated();
    if (!Array.isArray(items) || items.length === 0) {
      throw new RegistryError(400, "items must be a non-empty array");
    }
    if (items.length > MAX_MARK_READ_BATCH) {
      throw new RegistryError(400, `items cannot exceed ${MAX_MARK_READ_BATCH} entries`);
    }
    const validated: Array<{ sessionId: string; seq: number; uid: string | null; seenNew: number }> = [];
    for (const raw of items) {
      if (!raw || typeof raw !== "object") {
        throw new RegistryError(400, "each mark-read item must be an object");
      }
      const sid = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
      if (!sid) throw new RegistryError(400, "sessionId must be a non-empty string");
      const seq = raw.displayedHighWaterSeq;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
        throw new RegistryError(400, "displayedHighWaterSeq must be a non-negative integer");
      }
      const uid =
        typeof raw.displayedHighWaterUid === "string" && raw.displayedHighWaterUid.trim()
          ? raw.displayedHighWaterUid.trim()
          : null;
      const seenNew = raw.markSeenNew === false ? 0 : 1;
      validated.push({ sessionId: sid, seq, uid, seenNew });
    }

    return this.inTx(() => {
      const findByUid = this.db.prepare(
        `select seq, message_uid, at from transcript_messages
          where session_id = ? and message_uid = ?
          limit 1`,
      );
      const findAnchor = this.db.prepare(
        `select seq, message_uid, at from transcript_messages
          where session_id = ? and role = 'assistant' and seq <= ?
          order by seq desc limit 1`,
      );
      const stmt = this.db.prepare(
        `insert into human_read_cursors (session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, updated_at)
         values (?, ?, ?, ?, ?, ?)
         on conflict(session_id) do update set
           human_seen_new = case when excluded.human_seen_new = 1 then 1 else human_read_cursors.human_seen_new end,
           human_seen_seq = max(human_read_cursors.human_seen_seq, excluded.human_seen_seq),
           human_seen_uid = case
             when excluded.human_seen_seq >= human_read_cursors.human_seen_seq and excluded.human_seen_uid is not null
               then excluded.human_seen_uid
             else human_read_cursors.human_seen_uid
           end,
           human_seen_at = case
             when excluded.human_seen_seq >= human_read_cursors.human_seen_seq and excluded.human_seen_at is not null
               then excluded.human_seen_at
             else human_read_cursors.human_seen_at
           end,
           updated_at = excluded.updated_at`,
      );
      let updated = 0;
      for (const item of validated) {
        // If caller supplied a stable message_uid (surviving rebuild seq shifts), resolve its current seq first!
        let resolvedSeq = item.seq;
        let anchor: { seq: number; message_uid: string; at: number } | undefined;
        if (item.uid) {
          const byUid = findByUid.get(item.sessionId, item.uid) as { seq: number; message_uid: string; at: number } | undefined;
          if (byUid) {
            resolvedSeq = Number(byUid.seq);
            anchor = byUid;
          }
        }
        if (!anchor && resolvedSeq > 0) {
          anchor = findAnchor.get(item.sessionId, resolvedSeq) as { seq: number; message_uid: string; at: number } | undefined;
        }
        stmt.run(
          item.sessionId,
          item.seenNew,
          resolvedSeq,
          anchor?.message_uid ?? item.uid,
          anchor ? Number(anchor.at) : null,
          now,
        );
        updated++;
      }
      return updated;
    });
  }

  /**
   * Computes the compact M2a attention triage summary for Snapshot/SSE (NO full message bodies).
   * Joins agents strictly by explicit verified IDs (never fuzzy title joins).
   */
  triageSnapshot(agents: readonly AgentView[]): AttentionTriageSnapshot {
    this.ensureMigrated();
    const aggRows = this.db
      .prepare(
        `select
           m.session_id as session_id,
           coalesce(max(case when m.role = 'assistant' then m.seq end), 0) as latest_assistant_seq,
           coalesce(max(m.at), 0) as latest_at,
           sum(case when m.role = 'assistant' and m.seq > coalesce(c.human_seen_seq, 0) then 1 else 0 end) as unread_count,
           c.human_seen_new as human_seen_new,
           c.human_seen_seq as human_seen_seq
         from transcript_messages m
         left join human_read_cursors c on c.session_id = m.session_id
         group by m.session_id`,
      )
      .all() as unknown as SessionAggRow[];

    const aggBySession = new Map<string, SessionAggRow>();
    for (const r of aggRows) aggBySession.set(r.session_id, r);

    const latestUidBySession = new Map<string, string>();
    const uidRows = this.db
      .prepare(
        `select m.session_id, m.message_uid
           from transcript_messages m
           join (
             select session_id, max(seq) as max_seq
               from transcript_messages
              where role = 'assistant'
              group by session_id
           ) latest on latest.session_id = m.session_id and latest.max_seq = m.seq`,
      )
      .all() as Array<{ session_id: string; message_uid: string }>;
    for (const u of uidRows) latestUidBySession.set(u.session_id, u.message_uid);

    const bySessionId: Record<string, SessionAttentionView> = {};
    for (const r of aggRows) {
      const unreadCount = Number(r.unread_count ?? 0);
      const hasNew = r.human_seen_new !== null ? Number(r.human_seen_new) === 0 : true;
      const state: AttentionState = unreadCount > 0 ? "unread" : hasNew ? "new" : "clear";
      bySessionId[r.session_id] = {
        sessionId: r.session_id,
        agentKey: null,
        coverage: "indexed",
        unreadCount,
        hasNew,
        state,
        latestAssistantSeq: Number(r.latest_assistant_seq ?? 0),
        latestAssistantUid: latestUidBySession.get(r.session_id) ?? null,
        humanSeenSeq: Number(r.human_seen_seq ?? 0),
        freshnessAt: r.latest_at ? Number(r.latest_at) : null,
      };
    }

    const joins = resolveAgentSessionJoins(agents);
    const byAgentKey: Record<string, SessionAttentionView> = {};
    for (const agent of agents) {
      const join = joins.get(agent.key)!;
      if (join.coverage === "eligible" && join.sessionId) {
        const existing = bySessionId[join.sessionId];
        if (existing) {
          existing.agentKey = agent.key;
          byAgentKey[agent.key] = existing;
        } else {
          // Verified session ID, not yet present in transcript_messages.
          const cursor = this.getCursor(join.sessionId);
          byAgentKey[agent.key] = {
            sessionId: join.sessionId,
            agentKey: agent.key,
            coverage: "unmatched",
            unreadCount: 0,
            hasNew: false,
            state: "clear",
            latestAssistantSeq: 0,
            humanSeenSeq: cursor ? Number(cursor.human_seen_seq) : 0,
            freshnessAt: agent.lastActivityAt,
          };
        }
      } else {
        const sid = join.sessionId ?? `unmatched:${agent.key}`;
        const cov: TranscriptCoverage = join.coverage === "eligible" ? "unmatched" : join.coverage;
        byAgentKey[agent.key] = {
          sessionId: sid,
          agentKey: agent.key,
          coverage: cov,
          unreadCount: 0,
          hasNew: false,
          state: "clear",
          latestAssistantSeq: 0,
          humanSeenSeq: 0,
          freshnessAt: agent.lastActivityAt,
        };
      }
    }

    let totalUnread = 0;
    let totalNew = 0;
    const revParts: string[] = [this.indexing ? "1" : "0"];
    for (const sid of Object.keys(bySessionId).sort()) {
      const s = bySessionId[sid]!;
      totalUnread += s.unreadCount;
      if (s.hasNew) totalNew += 1;
      revParts.push(`${sid}:${s.latestAssistantSeq}:${s.humanSeenSeq}:${s.hasNew ? 1 : 0}:${s.unreadCount}`);
    }
    for (const key of Object.keys(byAgentKey).sort()) {
      const a = byAgentKey[key]!;
      revParts.push(`a:${key}:${a.coverage}:${a.sessionId}`);
    }

    const revision = `v1:${crypto.createHash("sha256").update(revParts.join("|")).digest("hex").slice(0, 16)}`;
    return {
      revision,
      lastIndexedAt: this.lastIndexedAt,
      indexing: this.indexing,
      byAgentKey,
      bySessionId,
      totalUnread,
      totalNew,
    };
  }

  /**
   * Paginated full message history for one explicit session (on-demand via /api/history, never in Snapshot/SSE).
   */
  getHistory(
    sessionId: string,
    opts: { beforeSeq?: number; limit?: number } = {},
  ): TranscriptHistoryResponse {
    this.ensureMigrated();
    const sid = sessionId.trim();
    if (!sid) throw new RegistryError(400, "sessionId is required");
    const limit = Math.max(1, Math.min(MAX_HISTORY_LIMIT, Number(opts.limit ?? 50) || 50));
    const beforeSeq = opts.beforeSeq !== undefined && Number.isSafeInteger(opts.beforeSeq) && opts.beforeSeq > 0 ? opts.beforeSeq : null;

    const rows = (
      beforeSeq !== null
        ? this.db
            .prepare(
              `select seq, session_id, provider, source_session_id, role, body, at
                 from transcript_messages
                where session_id = ? and seq < ?
                order by seq desc
                limit ?`,
            )
            .all(sid, beforeSeq, limit + 1)
        : this.db
            .prepare(
              `select seq, session_id, provider, source_session_id, role, body, at
                 from transcript_messages
                where session_id = ?
                order by seq desc
                limit ?`,
            )
            .all(sid, limit + 1)
    ) as Array<{
      seq: number;
      session_id: string;
      provider: TranscriptProvider;
      source_session_id: string;
      role: "user" | "assistant";
      body: string;
      at: number;
    }>;

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const messages: TranscriptMessageView[] = page.map((r) => ({
      seq: Number(r.seq),
      sessionId: r.session_id,
      provider: r.provider,
      sourceSessionId: r.source_session_id,
      role: r.role,
      body: r.body,
      at: Number(r.at),
    }));

    const latestRow = this.db
      .prepare(
        `select seq, message_uid from transcript_messages
          where session_id = ? and role = 'assistant'
          order by seq desc limit 1`,
      )
      .get(sid) as { seq: number; message_uid: string } | undefined;
    const latestAssistantSeq = latestRow ? Number(latestRow.seq) : 0;
    const cursor = this.getCursor(sid);
    const coverage: TranscriptCoverage = sid.startsWith("agy:")
      ? "metadata_only"
      : messages.length > 0 || latestAssistantSeq > 0
        ? "indexed"
        : "unmatched";

    return {
      sessionId: sid,
      coverage,
      messages,
      hasMore,
      latestAssistantSeq,
      latestAssistantUid: latestRow?.message_uid ?? null,
      humanSeenSeq: cursor ? Number(cursor.human_seen_seq) : 0,
    };
  }

  /**
   * Full-message EN/KO search over `transcript_messages_fts` (plus Hangul substring supplement).
   * Resolves agent/workstream/idea metadata strictly by explicit session joins.
   */
  searchMessages(
    rawQuery: string,
    agents: readonly AgentView[],
    opts: {
      sessionId?: string;
      workstreamId?: string;
      limit?: number;
      workstreams?: readonly WorkstreamView[];
      ideas?: readonly IdeaView[];
    } = {},
  ): TranscriptSearchResponse {
    this.ensureMigrated();
    const query = rawQuery.trim();
    if (!query) return { query: "", hits: [], total: 0 };
    const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Number(opts.limit ?? 30) || 30));

    // Resolve workstream ID per agent via workstreams + ideas.
    const wsByIdea = new Map<string, string>();
    for (const i of opts.ideas ?? []) wsByIdea.set(i.id, i.workstreamId);
    const wsByAgentId = new Map<string, string>();
    for (const w of opts.workstreams ?? []) {
      if (w.mainId) wsByAgentId.set(w.mainId, w.id);
      if (w.orchestratorId) wsByAgentId.set(w.orchestratorId, w.id);
      for (const tid of w.threadIds ?? []) wsByAgentId.set(tid, w.id);
    }
    const resolveAgentWs = (a: AgentView | undefined): string | null => {
      if (!a) return null;
      if (a.ideaId) {
        const fromIdea = wsByIdea.get(a.ideaId);
        if (fromIdea) return fromIdea;
        if ((opts.workstreams ?? []).some((w) => w.id === a.ideaId)) return a.ideaId;
      }
      if (a.id && wsByAgentId.has(a.id)) return wsByAgentId.get(a.id)!;
      return null;
    };

    // Build explicit sessionId -> AgentView map (excluding ambiguous claims).
    const joins = resolveAgentSessionJoins(agents);
    const agentBySession = new Map<string, AgentView>();
    for (const a of agents) {
      const j = joins.get(a.key);
      if (j && j.coverage === "eligible" && j.sessionId) {
        agentBySession.set(j.sessionId, a);
      }
    }

    const allowedSessions = opts.workstreamId
      ? new Set(
          [...agentBySession.entries()]
            .filter(([, a]) => resolveAgentWs(a) === opts.workstreamId)
            .map(([sid]) => sid),
        )
      : null;

    if (allowedSessions && allowedSessions.size === 0) {
      return { query, hits: [], total: 0 };
    }

    const tokens = tokenizeForFts(query);
    const hitBySeq = new Map<number, TranscriptSearchHit>();

    const pushRow = (r: {
      seq: number;
      session_id: string;
      provider: TranscriptProvider;
      role: "user" | "assistant";
      snippet: string;
      body: string;
      at: number;
    }) => {
      if (opts.sessionId && r.session_id !== opts.sessionId) return;
      if (allowedSessions && !allowedSessions.has(r.session_id)) return;
      const seq = Number(r.seq);
      if (hitBySeq.has(seq)) return;
      const agent = agentBySession.get(r.session_id);
      hitBySeq.set(seq, {
        seq,
        sessionId: r.session_id,
        provider: r.provider,
        role: r.role,
        snippet: r.snippet,
        body: r.body,
        at: Number(r.at),
        agentKey: agent?.key ?? null,
        agentTitle: agent?.title ?? null,
        workstreamId: resolveAgentWs(agent),
        ideaId: agent?.ideaId ?? null,
      });
    };

    if (tokens.length > 0) {
      const ftsQuery = buildFtsQuery(tokens);
      const whereSession = opts.sessionId ? "and m.session_id = ?" : "";
      const params: (string | number)[] = [ftsQuery];
      if (opts.sessionId) params.push(opts.sessionId);
      params.push(limit * 2);

      const ftsRows = this.db
        .prepare(
          `select
             m.seq,
             m.session_id,
             m.provider,
             m.role,
             snippet(transcript_messages_fts, 0, '[', ']', '...', 18) as snippet,
             m.body,
             m.at
           from transcript_messages_fts
           join transcript_messages m on m.seq = transcript_messages_fts.rowid
           where transcript_messages_fts match ?
           ${whereSession}
           order by bm25(transcript_messages_fts), m.at desc
           limit ?`,
        )
        .all(...params) as Array<{
        seq: number;
        session_id: string;
        provider: TranscriptProvider;
        role: "user" | "assistant";
        snippet: string;
        body: string;
        at: number;
      }>;
      for (const r of ftsRows) pushRow(r);
    }

    // Supplement for Korean mid-word compounds/particles (e.g. searching "오류" matching "서버오류입니다").
    if (hasHangul(query) && hitBySeq.size < limit) {
      const likeTerms = tokens.length > 0 ? tokens : [query];
      const likeClauses = likeTerms.map(() => "m.body like ? escape '\\'").join(" and ");
      const whereSession = opts.sessionId ? "and m.session_id = ?" : "";
      const params: (string | number)[] = likeTerms.map((t) => `%${escapeLike(t)}%`);
      if (opts.sessionId) params.push(opts.sessionId);
      params.push(limit * 2);

      const likeRows = this.db
        .prepare(
          `select m.seq, m.session_id, m.provider, m.role, m.body, m.at
             from transcript_messages m
            where ${likeClauses}
            ${whereSession}
            order by m.at desc
            limit ?`,
        )
        .all(...params) as Array<{
        seq: number;
        session_id: string;
        provider: TranscriptProvider;
        role: "user" | "assistant";
        body: string;
        at: number;
      }>;
      for (const r of likeRows) {
        pushRow({ ...r, snippet: makePlainSnippet(r.body, likeTerms[0]!) });
      }
    }

    const hits = [...hitBySeq.values()].slice(0, limit);
    return { query, hits, total: hits.length };
  }
}
