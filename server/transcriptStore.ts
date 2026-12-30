// M2a transcript cache & durable three-state human attention triage persistence.
// Storage policy (approved 2026-12-06):
// - Durable user state (`human_read_cursors`) lives in `registry.db`, keyed by stable
//   (provider, source_session_id, message_uid / at / source_offset) — NEVER transient seq.
// - Disposable derived cache (`transcript_files`, `transcript_sessions`, `transcript_messages`,
//   `transcript_messages_fts`) lives in a separate, private, mode-0600 `transcripts.db` next to
//   `registry.db`. Missing or corrupt `transcripts.db` is recreated automatically without resetting `registry.db`.
// - Message-age retention (default 30 days) skips/prunes out-of-window message text while keeping
//   per-session metadata in `transcript_sessions` and durable read cursors in `registry.db`.
// - Cache size cap (default 200 MB) evicts oldest message text first, reclaims FTS content, and vacuums
//   outside the 5 s refresh path while preserving metadata and read cursors.
// - Agent inbox receipts (`messages.read_at`) are NEVER touched by human read/triage/search/history operations.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isFreshTurnStart, isIgnoredTranscriptText, type TurnMark } from "../shared/transcriptTurn.ts";
import { typedTitle } from "../shared/typedMessage.ts";
import { ideaChatAgentIds, resolveAgentSessionJoins, type TriageScope } from "../shared/triage.ts";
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
  TranscriptSessionMetaView,
  WorkstreamView,
} from "../shared/types.ts";
import { RegistryError } from "./registryError.ts";

const MAX_SEARCH_LIMIT = 100;
const MAX_HISTORY_LIMIT = 200;
const MAX_MARK_READ_BATCH = 500;

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_MAX_CACHE_BYTES = 200 * 1024 * 1024; // 200 MiB
const DAY_MS = 24 * 60 * 60 * 1000;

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
  /** Optional session title hint (e.g. Claude custom-title or first user prompt preview). */
  titleHint?: string;
}

export interface CursorRow {
  session_id: string;
  provider: string;
  source_session_id: string;
  human_seen_new: number;
  human_seen_seq: number;
  human_seen_uid: string | null;
  human_seen_at: number;
  seen_through_at: number;
  human_seen_offset: number;
  seeded?: number;
  updated_at: number;
}

interface SessionMetaRow {
  session_id: string;
  provider: TranscriptProvider;
  source_session_id: string;
  title: string;
  first_at: number;
  last_at: number;
  total_message_count: number;
  assistant_message_count: number;
  latest_assistant_at: number;
  latest_assistant_offset: number;
  latest_assistant_uid: string | null;
  turn_ended_at: number;
  turn_state: "" | TurnMark["state"];
  turn_at: number;
  ignored_user_at: number;
  updated_at: number;
}

export type IndexScanMode = "initial_seed" | "incremental" | "rebuild";

export interface TranscriptStoreOptions {
  /** Path to separate transcripts.db (":memory:" for in-memory tests). */
  cacheFile?: string;
  /** Path to registry.db (guarded so destructive cache recovery can NEVER touch registry.db). */
  registryFile?: string;
  /** SQLite busy_timeout in ms for transcripts.db (default 1000). */
  busyTimeoutMs?: number;
  /** Retain message text for N days based on message timestamp (default 30; 0/null disables). */
  retentionDays?: number | null;
  /** Max transcripts.db size in bytes before evicting oldest text + vacuum (default 200 MiB; 0/null disables). */
  maxCacheBytes?: number | null;
}

export interface CacheMaintenanceReport {
  prunedByAge: number;
  evictedByCap: number;
  vacuumed: boolean;
  sizeBytesBefore: number;
  sizeBytesAfter: number;
}

export function defaultTranscriptsDbPath(registryFile: string): string {
  if (registryFile === ":memory:") return ":memory:";
  return path.join(path.dirname(registryFile), "transcripts.db");
}

function chmod0600(file: string): void {
  if (file === ":memory:") return;
  for (const p of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      fs.chmodSync(p, 0o600);
    } catch {
      // WAL/SHM may not exist yet.
    }
  }
}

function unlinkCacheSidecars(file: string): void {
  if (file === ":memory:") return;
  for (const p of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      fs.unlinkSync(p);
    } catch {
      // Ignore missing files.
    }
  }
}

function isConfirmedCorruptionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/locked|busy|permission|eacces|eperm|emfile|enospc/i.test(msg)) return false;
  return /database disk image is malformed|file is not a database|malformed database schema|sqlite_corrupt|sqlite_notadb|not a database/i.test(
    msg,
  );
}

function pathsReferToSameFile(a: string, b: string): boolean {
  if (!a || !b || a === ":memory:" || b === ":memory:") return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) return true;
  try {
    if (fs.realpathSync(resolvedA) === fs.realpathSync(resolvedB)) return true;
  } catch {
    // One or both paths may not exist yet.
  }
  try {
    const stA = fs.statSync(resolvedA, { bigint: true });
    const stB = fs.statSync(resolvedB, { bigint: true });
    if (stA.dev === stB.dev && stA.ino === stB.ino) return true;
  } catch {
    // Ignore missing files.
  }
  return false;
}

/**
 * Additive migration for durable `human_read_cursors` inside `registry.db`.
 * Strictly preserves all existing tables and rows; puts NO derived transcript cache tables in `registry.db`.
 */
export function migrateDurableCursorTable(registryDb: DatabaseSync): void {
  registryDb.exec(`
    create table if not exists human_read_cursors (
      session_id        text primary key,
      provider          text not null default '',
      source_session_id text not null default '',
      human_seen_new    integer not null default 0,
      human_seen_seq    integer not null default 0,
      human_seen_uid    text,
      human_seen_at     integer not null default 0,
      seen_through_at   integer not null default 0,
      human_seen_offset integer not null default -1,
      seeded            integer not null default 0,
      updated_at        integer not null
    );
  `);
  const cols = (registryDb.prepare("pragma table_info(human_read_cursors)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("provider")) registryDb.exec("alter table human_read_cursors add column provider text not null default ''");
  if (!cols.includes("source_session_id")) {
    registryDb.exec("alter table human_read_cursors add column source_session_id text not null default ''");
  }
  if (!cols.includes("human_seen_uid")) registryDb.exec("alter table human_read_cursors add column human_seen_uid text");
  if (!cols.includes("human_seen_at")) {
    registryDb.exec("alter table human_read_cursors add column human_seen_at integer not null default 0");
  }
  if (!cols.includes("seen_through_at")) {
    registryDb.exec("alter table human_read_cursors add column seen_through_at integer not null default 0");
  }
  if (!cols.includes("human_seen_offset")) {
    registryDb.exec("alter table human_read_cursors add column human_seen_offset integer not null default -1");
  }
  if (!cols.includes("seeded")) {
    registryDb.exec("alter table human_read_cursors add column seeded integer not null default 0");
  }
}

/**
 * Schema initialization for the separate, disposable `transcripts.db` cache.
 */
export function migrateTranscriptCacheTables(cacheDb: DatabaseSync): void {
  cacheDb.exec(`
    pragma journal_mode = wal;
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

    create table if not exists transcript_sessions (
      session_id              text primary key,
      provider                text not null check (provider in ('codex', 'claude')),
      source_session_id       text not null,
      title                   text not null default '',
      first_at                integer not null default 0,
      last_at                 integer not null default 0,
      total_message_count     integer not null default 0,
      assistant_message_count integer not null default 0,
      latest_assistant_at     integer not null default 0,
      latest_assistant_offset integer not null default -1,
      latest_assistant_uid    text,
      turn_ended_at           integer not null default 0,
      turn_state              text not null default '',
      turn_at                 integer not null default 0,
      ignored_user_at         integer not null default 0,
      updated_at              integer not null
    );

    -- Body-free assistant turn ledger so exact unread counts survive retention trimming and size-cap eviction
    -- while keeping expired/evicted message text completely out of transcript_messages & FTS5.
    create table if not exists transcript_assistant_events (
      session_id    text not null,
      message_uid   text not null,
      at            integer not null,
      source_offset integer not null,
      primary key (session_id, message_uid)
    );
    create index if not exists idx_tae_session_order on transcript_assistant_events(session_id, at, source_offset, message_uid);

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
    create index if not exists idx_tm_session_role_order on transcript_messages(session_id, role, at, source_offset, message_uid);
    create index if not exists idx_tm_at_order on transcript_messages(at asc, source_offset asc, seq asc);
  `);

  createFtsTableAndTriggers(cacheDb);
  const tsCols = (cacheDb.prepare("pragma table_info(transcript_sessions)").all() as { name: string }[]).map((c) => c.name);
  if (!tsCols.includes("ignored_user_at")) {
    cacheDb.exec("alter table transcript_sessions add column ignored_user_at integer not null default 0");
  }
  if (!tsCols.includes("turn_ended_at")) {
    cacheDb.exec("alter table transcript_sessions add column turn_ended_at integer not null default 0");
  }
  if (!tsCols.includes("turn_state")) {
    cacheDb.exec("alter table transcript_sessions add column turn_state text not null default ''");
  }
  if (!tsCols.includes("turn_at")) {
    cacheDb.exec("alter table transcript_sessions add column turn_at integer not null default 0");
  }
}

function createFtsTableAndTriggers(cacheDb: DatabaseSync): void {
  cacheDb.exec(`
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

function parseSessionIdParts(sessionId: string): { provider: string; sourceSessionId: string } {
  const idx = sessionId.indexOf(":");
  if (idx <= 0) return { provider: "", sourceSessionId: sessionId };
  return { provider: sessionId.slice(0, idx), sourceSessionId: sessionId.slice(idx + 1) };
}

function isAfterBoundary(
  at: number,
  offset: number,
  uid: string,
  seenAt: number,
  seenOffset: number,
  seenUid: string | null,
): boolean {
  if (!seenUid && seenAt <= 0 && seenOffset < 0) return true;
  if (seenUid && uid === seenUid) return false;
  if (at !== seenAt) return at > seenAt;
  if (offset !== seenOffset) return offset > seenOffset;
  if (!seenUid) return true;
  return uid > seenUid;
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
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND ");
}

function hasHangul(text: string): boolean {
  return /[\uAC00-\uD7A3\u1100-\u11FF\u3130-\u318F]/.test(text);
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

function makePlainSnippet(body: string, term: string): string {
  const compact = body.replace(/\s+/g, " ").trim();
  if (compact.length <= 180) return compact;
  const lower = compact.toLowerCase();
  const needle = term.toLowerCase();
  let idx = lower.indexOf(needle.normalize("NFC"));
  if (idx < 0) idx = lower.indexOf(needle.normalize("NFD"));
  if (idx < 0) return `${compact.slice(0, 177)}...`;
  const start = Math.max(0, idx - 60);
  const end = Math.min(compact.length, start + 180);
  return `${start > 0 ? "..." : ""}${compact.slice(start, end)}${end < compact.length ? "..." : ""}`;
}

/**
 * Caps a Herdr pane's seen time at `latestEventAt`, the newest event of the session it shows.
 * The server records a focused pane's seen time as the refresh time, so the raw value moves on
 * every refresh and would change `effectiveSeenAt` and the triage revision with it. The cap keeps
 * every result that reads the seen time:
 * - `latestAssistantAt > seenAt` gives the same answer, because `latestEventAt >= latestAssistantAt`.
 * - A zero stays zero and a non-zero value stays non-zero (the cap is never below 1).
 * The capped value moves only when the session gets a newer event or the raw value grows up to it.
 * After focus leaves, the raw value stops at the last focused refresh, so a later message is unseen.
 */
export function clampHerdrSeenAt(herdrFocusedAt: number, latestEventAt: number): number {
  if (!(herdrFocusedAt > 0)) return 0;
  return Math.min(herdrFocusedAt, Math.max(1, latestEventAt));
}

/** To the minute, so that a chat at work does not send every page a new snapshot for each record. */
function turnView(s: SessionMetaRow, inProgress: boolean, agent: AgentView | undefined): Pick<SessionAttentionView, "turn"> {
  if (!s.turn_state || agent?.source === "herdr") return {};
  const at = Math.floor(Number(s.turn_at) / 60_000) * 60_000;
  if (s.turn_state !== "prompt") return { turn: { state: s.turn_state, at } };
  return inProgress ? { turn: { state: "open", at } } : {};
}

export class TranscriptStore {
  private readonly registryDb: DatabaseSync;
  private readonly cacheFile: string;
  private readonly registryFile: string | null;
  private readonly busyTimeoutMs: number;
  private cacheDb: DatabaseSync | null = null;
  private cursorMigrated = false;
  private indexEpoch = 0;
  private cacheRecreatedCount = 0;
  private lastCacheError: string | null = null;
  private lastIndexedAt: number | null = null;
  private indexing = false;
  private readonly retentionDays: number | null;
  private readonly maxCacheBytes: number | null;

  constructor(registryDb: DatabaseSync, opts: TranscriptStoreOptions = {}) {
    this.registryDb = registryDb;
    this.cacheFile = opts.cacheFile ?? ":memory:";
    this.registryFile = opts.registryFile ?? null;
    this.busyTimeoutMs =
      typeof opts.busyTimeoutMs === "number" && Number.isFinite(opts.busyTimeoutMs) && opts.busyTimeoutMs >= 0
        ? Math.floor(opts.busyTimeoutMs)
        : 1000;
    if (opts.retentionDays === null || opts.retentionDays === 0) {
      this.retentionDays = null;
    } else if (typeof opts.retentionDays === "number" && Number.isFinite(opts.retentionDays) && opts.retentionDays > 0) {
      this.retentionDays = opts.retentionDays;
    } else {
      this.retentionDays = DEFAULT_RETENTION_DAYS;
    }
    if (opts.maxCacheBytes === null || opts.maxCacheBytes === 0) {
      this.maxCacheBytes = null;
    } else if (typeof opts.maxCacheBytes === "number" && Number.isFinite(opts.maxCacheBytes) && opts.maxCacheBytes > 0) {
      this.maxCacheBytes = opts.maxCacheBytes;
    } else {
      this.maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
    }
  }

  getCacheFilePath(): string {
    return this.cacheFile;
  }

  getRetentionDays(): number | null {
    return this.retentionDays;
  }

  getMaxCacheBytes(): number | null {
    return this.maxCacheBytes;
  }

  getIndexEpoch(): number {
    return this.indexEpoch;
  }

  getCacheRecreatedCount(): number {
    return this.cacheRecreatedCount;
  }

  getLastCacheError(): string | null {
    return this.lastCacheError;
  }

  /** Ensures durable `human_read_cursors` exists in `registry.db` AND disposable `transcripts.db` is open & healthy. */
  ensureMigrated(): void {
    if (!this.cursorMigrated) {
      migrateDurableCursorTable(this.registryDb);
      this.cursorMigrated = true;
    }
    this.ensureCacheDb();
  }

  private assertSafeCacheTarget(): void {
    if (this.cacheFile === ":memory:" || !this.registryFile || this.registryFile === ":memory:") return;
    const forbidden = [this.registryFile, `${this.registryFile}-wal`, `${this.registryFile}-shm`];
    const targets = [this.cacheFile, `${this.cacheFile}-wal`, `${this.cacheFile}-shm`];
    for (const t of targets) {
      for (const f of forbidden) {
        if (pathsReferToSameFile(t, f)) {
          throw new Error("Refusing destructive cache operation: transcripts.db resolves to registry.db");
        }
      }
    }
  }

  private ensureCacheDb(): DatabaseSync {
    // If file-backed cache was externally deleted while open, close & recreate automatically.
    if (this.cacheDb && this.cacheFile !== ":memory:" && !fs.existsSync(this.cacheFile)) {
      this.recreateCacheDb();
    }
    if (this.cacheDb) return this.cacheDb;
    return this.openOrRecreateCacheDb();
  }

  private openOrRecreateCacheDb(): DatabaseSync {
    if (this.cacheFile !== ":memory:") {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
    }
    let candidate: DatabaseSync | null = null;
    try {
      candidate = new DatabaseSync(this.cacheFile);
      candidate.exec(`pragma busy_timeout = ${this.busyTimeoutMs}`);
      migrateTranscriptCacheTables(candidate);
      // Verify schema/integrity quickly on open so corrupt files trigger automatic recreation immediately.
      candidate.prepare("select count(*) from transcript_files").get();
      candidate.prepare("select count(*) from transcript_sessions").get();
      candidate.prepare("select count(*) from transcript_assistant_events").get();
      candidate.prepare("select count(*) from transcript_messages").get();
      chmod0600(this.cacheFile);
      this.cacheDb = candidate;
      this.lastCacheError = null;
      return candidate;
    } catch (err) {
      // Always close the failed candidate handle so no fd/lock leaks.
      if (candidate) {
        try {
          candidate.close();
        } catch {
          // Ignore close error on failed candidate.
        }
      }
      // ONLY unlink and recreate on confirmed database corruption — NEVER on SQLITE_BUSY/LOCKED or other operational errors!
      if (this.cacheFile !== ":memory:" && isConfirmedCorruptionError(err)) {
        return this.recreateCacheDb();
      }
      this.lastCacheError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  /**
   * Automatically recreates a missing or confirmed-corrupt `transcripts.db` (and its own WAL/SHM sidecars)
   * with mode 0600 without ever touching `registry.db`.
   */
  recreateCacheDb(): DatabaseSync {
    this.assertSafeCacheTarget();
    if (this.cacheDb) {
      try {
        this.cacheDb.close();
      } catch {
        // Ignore close error on corrupt handle.
      }
      this.cacheDb = null;
    }
    unlinkCacheSidecars(this.cacheFile);
    if (this.cacheFile !== ":memory:") {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
    }
    const db = new DatabaseSync(this.cacheFile);
    db.exec(`pragma busy_timeout = ${this.busyTimeoutMs}`);
    migrateTranscriptCacheTables(db);
    chmod0600(this.cacheFile);
    this.cacheDb = db;
    this.lastCacheError = null;
    this.indexEpoch += 1;
    this.cacheRecreatedCount += 1;
    return db;
  }

  close(): void {
    if (this.cacheDb) {
      try {
        this.cacheDb.close();
      } catch {
        // Ignore.
      }
      this.cacheDb = null;
    }
  }

  private withCache<T>(fn: (db: DatabaseSync) => T): T {
    this.ensureMigrated();
    try {
      const result = fn(this.ensureCacheDb());
      this.lastCacheError = null;
      return result;
    } catch (err) {
      if (this.cacheFile !== ":memory:" && isConfirmedCorruptionError(err)) {
        const fresh = this.recreateCacheDb();
        return fn(fresh);
      }
      this.lastCacheError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  private inTx<T>(db: DatabaseSync, fn: () => T): T {
    db.exec("begin immediate");
    try {
      const result = fn();
      db.exec("commit");
      return result;
    } catch (err) {
      try {
        db.exec("rollback");
      } catch {
        // Already rolled back.
      }
      throw err;
    }
  }

  /** Actual size of `transcripts.db` (+ `-wal` if uncheckpointed) in bytes, or SQLite page size for `:memory:`. */
  measureCacheBytes(): { dbBytes: number; walBytes: number; shmBytes: number; totalBytes: number } {
    this.ensureMigrated();
    if (this.cacheFile === ":memory:") {
      const db = this.ensureCacheDb();
      const pc = Number((db.prepare("pragma page_count").get() as { page_count: number }).page_count ?? 0);
      const ps = Number((db.prepare("pragma page_size").get() as { page_size: number }).page_size ?? 4096);
      const total = pc * ps;
      return { dbBytes: total, walBytes: 0, shmBytes: 0, totalBytes: total };
    }
    const sz = (p: string) => {
      try {
        return fs.statSync(p).size;
      } catch {
        return 0;
      }
    };
    const dbBytes = sz(this.cacheFile);
    const walBytes = sz(`${this.cacheFile}-wal`);
    const shmBytes = sz(`${this.cacheFile}-shm`);
    return { dbBytes, walBytes, shmBytes, totalBytes: dbBytes + walBytes };
  }

  checkpointCache(): void {
    this.withCache((db) => {
      db.exec("pragma wal_checkpoint(TRUNCATE)");
      chmod0600(this.cacheFile);
    });
  }

  setIndexerStatus(indexing: boolean, completedAt?: number): void {
    this.indexing = indexing;
    if (completedAt !== undefined) this.lastIndexedAt = completedAt;
  }

  getIndexerStatus(): { indexing: boolean; lastIndexedAt: number | null } {
    return { indexing: this.indexing, lastIndexedAt: this.lastIndexedAt };
  }

  hasIndexedFiles(): boolean {
    return this.withCache((db) => {
      const row = db.prepare("select count(*) as n from transcript_files").get() as { n: number };
      return Number(row.n) > 0;
    });
  }

  hasDurableCursors(): boolean {
    this.ensureMigrated();
    const row = this.registryDb.prepare("select count(*) as n from human_read_cursors").get() as { n: number };
    return Number(row.n) > 0;
  }

  getFileState(filePath: string): TranscriptFileRow | undefined {
    return this.withCache(
      (db) => db.prepare("select * from transcript_files where path = ?").get(filePath) as TranscriptFileRow | undefined,
    );
  }

  listSessions(): TranscriptSessionMetaView[] {
    return this.withCache((db) => {
      const rows = db
        .prepare(
          `select s.*,
                  (select count(*) from transcript_messages m where m.session_id = s.session_id) as retained_count
             from transcript_sessions s
            order by s.last_at desc`,
        )
        .all() as unknown as Array<SessionMetaRow & { retained_count: number }>;
      return rows.map((r) => ({
        sessionId: r.session_id,
        provider: r.provider,
        sourceSessionId: r.source_session_id,
        title: r.title,
        firstAt: r.first_at > 0 ? Number(r.first_at) : null,
        lastAt: r.last_at > 0 ? Number(r.last_at) : null,
        totalMessages: Number(r.total_message_count),
        retainedMessages: Number(r.retained_count),
      }));
    });
  }

  /**
   * Atomically commits one bounded batch of parsed messages and the file's new byte offset + inode
   * into `transcripts.db`, then updates durable `human_read_cursors` in `registry.db`.
   *
   * Retention policy (message-age based):
   * - Messages older than `now - retentionDays * 86400s` STILL update per-session metadata in
   *   `transcript_sessions`, while their body text is skipped from `transcript_messages`/`FTS5`.
   * - In-window messages update both metadata and searchable message text.
   * - Durable `human_read_cursors` in `registry.db` are NEVER weakened or erased on rebuild/trim.
   */
  commitFileBatch(
    file: Omit<TranscriptFileRow, "updated_at"> & { turnEndedAt?: number; ignoredUserAt?: number; turn?: TurnMark },
    messages: readonly InsertTranscriptMessage[],
    quietSeedOrMode: boolean | IndexScanMode,
    now = Date.now(),
    expectedEpoch?: number,
  ): { inserted: number; skippedOldMessages: number; touchedSessions: string[]; staleEpoch?: boolean } {
    this.ensureMigrated();
    const mode: IndexScanMode =
      typeof quietSeedOrMode === "boolean" ? (quietSeedOrMode ? "initial_seed" : "incremental") : quietSeedOrMode;
    const retentionCutoffMs = this.retentionDays !== null ? now - this.retentionDays * DAY_MS : null;

    const cacheResult = this.withCache((cacheDb) =>
      this.inTx(cacheDb, () => {
        if (expectedEpoch !== undefined && expectedEpoch !== this.indexEpoch) {
          return {
            inserted: 0,
            skippedOldMessages: 0,
            touchedSessions: [] as string[],
            sessionLatest: new Map<string, { provider: string; sourceSessionId: string; seq: number; at: number; offset: number; uid: string | null }>(),
            staleEpoch: true,
          };
        }

        const insertMsg = cacheDb.prepare(
          `insert or ignore into transcript_messages
             (session_id, provider, source_session_id, message_uid, role, body, at, source_path, source_offset)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        const insertAssistantEvent = cacheDb.prepare(
          `insert or ignore into transcript_assistant_events
             (session_id, message_uid, at, source_offset)
           values (?, ?, ?, ?)`,
        );

        const upsertSession = cacheDb.prepare(
          `insert into transcript_sessions
             (session_id, provider, source_session_id, title, first_at, last_at,
              total_message_count, assistant_message_count,
              latest_assistant_at, latest_assistant_offset, latest_assistant_uid,
              turn_ended_at, ignored_user_at, updated_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           on conflict(session_id) do update set
             title = case when transcript_sessions.title = '' and excluded.title != '' then excluded.title else transcript_sessions.title end,
             first_at = case
               when transcript_sessions.first_at = 0 then excluded.first_at
               when excluded.first_at > 0 and excluded.first_at < transcript_sessions.first_at then excluded.first_at
               else transcript_sessions.first_at
             end,
             last_at = max(transcript_sessions.last_at, excluded.last_at),
             total_message_count = transcript_sessions.total_message_count + excluded.total_message_count,
             assistant_message_count = transcript_sessions.assistant_message_count + excluded.assistant_message_count,
             latest_assistant_at = case
               when excluded.latest_assistant_uid is not null and (
                 excluded.latest_assistant_at > transcript_sessions.latest_assistant_at
                 or (excluded.latest_assistant_at = transcript_sessions.latest_assistant_at and excluded.latest_assistant_offset >= transcript_sessions.latest_assistant_offset)
               ) then excluded.latest_assistant_at
               else transcript_sessions.latest_assistant_at
             end,
             latest_assistant_offset = case
               when excluded.latest_assistant_uid is not null and (
                 excluded.latest_assistant_at > transcript_sessions.latest_assistant_at
                 or (excluded.latest_assistant_at = transcript_sessions.latest_assistant_at and excluded.latest_assistant_offset >= transcript_sessions.latest_assistant_offset)
               ) then excluded.latest_assistant_offset
               else transcript_sessions.latest_assistant_offset
             end,
             latest_assistant_uid = case
               when excluded.latest_assistant_uid is not null and (
                 excluded.latest_assistant_at > transcript_sessions.latest_assistant_at
                 or (excluded.latest_assistant_at = transcript_sessions.latest_assistant_at and excluded.latest_assistant_offset >= transcript_sessions.latest_assistant_offset)
               ) then excluded.latest_assistant_uid
               else transcript_sessions.latest_assistant_uid
             end,
             ignored_user_at = max(transcript_sessions.ignored_user_at, excluded.ignored_user_at),
             turn_ended_at = max(transcript_sessions.turn_ended_at, excluded.turn_ended_at),
             updated_at = excluded.updated_at`,
        );

        let inserted = 0;
        let skippedOldMessages = 0;
        const touched = new Set<string>();

        for (const m of messages) {
          touched.add(m.sessionId);
          const titleCandidate = m.titleHint?.trim() || (m.role === "user" ? typedTitle(m.body).replace(/\s+/g, " ").trim().slice(0, 120) : "");
          const isAssistant = m.role === "assistant";
          const withinRetention = retentionCutoffMs === null || m.at >= retentionCutoffMs;

          if (isAssistant) {
            insertAssistantEvent.run(m.sessionId, m.messageUid, m.at, m.sourceOffset);
          }

          let countedAsNewMsg = false;
          if (withinRetention) {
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
            if (Number(res.changes) > 0) {
              inserted++;
              countedAsNewMsg = true;
            }
          } else {
            skippedOldMessages++;
            // Metadata still records out-of-window message history (only counted once per offset advancement).
            countedAsNewMsg = true;
          }

          upsertSession.run(
            m.sessionId,
            m.provider,
            m.sourceSessionId,
            titleCandidate,
            m.at,
            m.at,
            countedAsNewMsg ? 1 : 0,
            countedAsNewMsg && isAssistant ? 1 : 0,
            isAssistant ? m.at : 0,
            isAssistant ? m.sourceOffset : -1,
            isAssistant ? m.messageUid : null,
            0,
            0,
            now,
          );
        }

        if (file.source_session_id) {
          const sid = `${file.provider}:${file.source_session_id}`;
          touched.add(sid);
          upsertSession.run(sid, file.provider, file.source_session_id, "", 0, 0, 0, 0, 0, -1, null,
            file.turnEndedAt ?? 0, file.ignoredUserAt ?? 0, now);
          if (file.turn) {
            cacheDb.prepare("update transcript_sessions set turn_state = ?, turn_at = ? where session_id = ? and turn_at <= ?")
              .run(file.turn.state, file.turn.at, sid, file.turn.at);
          }
        }

        cacheDb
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

        const sessionLatest = new Map<
          string,
          { provider: string; sourceSessionId: string; seq: number; at: number; offset: number; uid: string | null }
        >();
        for (const sid of touched) {
          const sRow = cacheDb
            .prepare("select * from transcript_sessions where session_id = ?")
            .get(sid) as SessionMetaRow | undefined;
          const mRow = cacheDb
            .prepare(
              `select seq, message_uid, at, source_offset from transcript_messages
                where session_id = ? and role = 'assistant'
                order by at desc, source_offset desc, seq desc limit 1`,
            )
            .get(sid) as { seq: number; message_uid: string; at: number; source_offset: number } | undefined;
          const parts = parseSessionIdParts(sid);
          const at = Math.max(Number(sRow?.latest_assistant_at ?? 0), Number(mRow?.at ?? 0));
          const useMsg = mRow && Number(mRow.at) >= Number(sRow?.latest_assistant_at ?? 0);
          sessionLatest.set(sid, {
            provider: sRow?.provider ?? parts.provider,
            sourceSessionId: sRow?.source_session_id ?? parts.sourceSessionId,
            seq: mRow ? Number(mRow.seq) : 0,
            at,
            offset: useMsg ? Number(mRow.source_offset) : Number(sRow?.latest_assistant_offset ?? -1),
            uid: useMsg ? mRow.message_uid : (sRow?.latest_assistant_uid ?? null),
          });
        }

        return {
          inserted,
          skippedOldMessages,
          touchedSessions: [...touched],
          sessionLatest,
          staleEpoch: false,
        };
      }),
    );

    if (cacheResult.staleEpoch) {
      return { inserted: 0, skippedOldMessages: 0, touchedSessions: [], staleEpoch: true };
    }

    // Update durable human_read_cursors in registry.db (completely separate from disposable transcripts.db).
    this.inTx(this.registryDb, () => {
      for (const [sid, latest] of cacheResult.sessionLatest) {
        const existing = this.registryDb
          .prepare("select * from human_read_cursors where session_id = ?")
          .get(sid) as CursorRow | undefined;

        if (mode === "rebuild") {
          if (existing) {
            // Preserve durable human_seen_new and durable (uid/at/offset) boundary untouched!
            // Only refresh cached human_seen_seq if the exact uid is present in the rebuilt cache.
            if (existing.human_seen_uid) {
              const anchor = this.withCache(
                (db) =>
                  db
                    .prepare("select seq from transcript_messages where session_id = ? and message_uid = ?")
                    .get(sid, existing.human_seen_uid) as { seq: number } | undefined,
              );
              if (anchor) {
                this.registryDb
                  .prepare("update human_read_cursors set human_seen_seq = ?, updated_at = ? where session_id = ?")
                  .run(Number(anchor.seq), now, sid);
              }
            }
          } else {
            // Brand-new session discovered during rebuild: seed quietly so rebuild never floods.
            this.registryDb
              .prepare(
                `insert into human_read_cursors
                   (session_id, provider, source_session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, human_seen_offset, seeded, updated_at)
                 values (?, ?, ?, 1, ?, ?, ?, ?, 1, ?)`,
              )
              .run(sid, latest.provider, latest.sourceSessionId, latest.seq, latest.uid, latest.at, latest.offset, now);
          }
          continue;
        }

        if (mode === "initial_seed") {
          if (!existing) {
            this.registryDb
              .prepare(
                `insert into human_read_cursors
                   (session_id, provider, source_session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, human_seen_offset, seeded, updated_at)
                 values (?, ?, ?, 1, ?, ?, ?, ?, 1, ?)`,
              )
              .run(sid, latest.provider, latest.sourceSessionId, latest.seq, latest.uid, latest.at, latest.offset, now);
          } else if (
            !existing.seen_through_at && latest.uid &&
            isAfterBoundary(
              latest.at,
              latest.offset,
              latest.uid,
              Number(existing.human_seen_at),
              Number(existing.human_seen_offset),
              existing.human_seen_uid,
            )
          ) {
            this.registryDb
              .prepare(
                `update human_read_cursors
                    set human_seen_new = max(human_seen_new, 1),
                        human_seen_seq = max(human_seen_seq, ?),
                        human_seen_uid = ?,
                        human_seen_at = ?,
                        human_seen_offset = ?,
                        seeded = case when seeded = 1 then 1 else 0 end,
                        updated_at = ?
                  where session_id = ?`,
              )
              .run(latest.seq, latest.uid, latest.at, latest.offset, now, sid);
          }
        } else {
          // Post-seed incremental discovery: new session starts unseen (blue border until acknowledged).
          this.registryDb
            .prepare(
              `insert or ignore into human_read_cursors
                 (session_id, provider, source_session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, human_seen_offset, updated_at)
               values (?, ?, ?, 0, 0, null, 0, -1, ?)`,
            )
            .run(sid, latest.provider, latest.sourceSessionId, now);
        }
      }
    });

    chmod0600(this.cacheFile);
    return {
      inserted: cacheResult.inserted,
      skippedOldMessages: cacheResult.skippedOldMessages,
      touchedSessions: cacheResult.touchedSessions,
    };
  }

  /**
   * Resets ONLY the disposable `transcripts.db` cache tables and bumps `indexEpoch`.
   * Durable `human_read_cursors` in `registry.db` (including `human_seen_new` and stable uid/at/offset
   * boundaries) are NEVER reset or altered!
   */
  rebuildIndex(): number {
    this.ensureMigrated();
    this.withCache((db) => {
      this.inTx(db, () => {
        db.exec(`
          drop trigger if exists trg_tm_ai;
          drop trigger if exists trg_tm_ad;
          drop trigger if exists trg_tm_au;
          drop table if exists transcript_messages_fts;
          delete from transcript_messages;
          delete from transcript_assistant_events;
          delete from transcript_sessions;
          delete from transcript_files;
        `);
        createFtsTableAndTriggers(db);
      });
    });
    this.indexEpoch += 1;
    return this.indexEpoch;
  }

  /**
   * Enforces message-age retention and the configurable `transcripts.db` size cap (default 200 MB).
   * Evicts oldest message text first, reclaims FTS content, and runs VACUUM + WAL truncate
   * outside the 5 s refresh path. Preserves `transcript_sessions` metadata and `human_read_cursors`.
   */
  enforceRetentionAndCap(now = Date.now()): CacheMaintenanceReport {
    this.ensureMigrated();
    let prunedByAge = 0;
    let evictedByCap = 0;
    let vacuumed = false;

    const before = this.measureCacheBytes().totalBytes;

    // 1. Prune aged-out message text past retention window (keep session metadata & durable read cursors).
    if (this.retentionDays !== null) {
      const cutoff = now - this.retentionDays * DAY_MS;
      prunedByAge = this.withCache((db) =>
        this.inTx(db, () => {
          const res = db.prepare("delete from transcript_messages where at < ?").run(cutoff);
          return Number(res.changes);
        }),
      );
    }

    if (prunedByAge > 0) {
      this.withCache((db) => {
        db.exec("insert into transcript_messages_fts(transcript_messages_fts) values('optimize')");
        db.exec("vacuum");
        db.exec("pragma wal_checkpoint(TRUNCATE)");
        chmod0600(this.cacheFile);
      });
      vacuumed = true;
    }

    // 2. Enforce cache size cap (evict oldest message text first, reclaim FTS, vacuum to shrink on disk).
    if (this.maxCacheBytes !== null) {
      if (this.cacheFile !== ":memory:") {
        this.checkpointCache();
      }
      for (let round = 0; round < 32; round++) {
        const curSize = this.measureCacheBytes().totalBytes;
        if (curSize <= this.maxCacheBytes) break;

        const remaining = this.withCache(
          (db) => Number((db.prepare("select count(*) as n from transcript_messages").get() as { n: number }).n),
        );
        if (remaining === 0) break;

        // Evict at least 20% of remaining messages (min 10) per round, oldest first, so we converge fast.
        const batchSize = Math.max(10, Math.ceil(remaining * 0.2));
        const deleted = this.withCache((db) =>
          this.inTx(db, () => {
            const res = db
              .prepare(
                `delete from transcript_messages
                  where seq in (
                    select seq from transcript_messages
                     order by at asc, source_offset asc, seq asc
                     limit ?
                  )`,
              )
              .run(batchSize);
            return Number(res.changes);
          }),
        );
        if (deleted === 0) break;
        evictedByCap += deleted;

        this.withCache((db) => {
          db.exec("insert into transcript_messages_fts(transcript_messages_fts) values('optimize')");
          db.exec("vacuum");
          db.exec("pragma wal_checkpoint(TRUNCATE)");
          chmod0600(this.cacheFile);
        });
        vacuumed = true;
      }
    }

    const after = this.measureCacheBytes().totalBytes;
    return {
      prunedByAge,
      evictedByCap,
      vacuumed,
      sizeBytesBefore: before,
      sizeBytesAfter: after,
    };
  }

  getCursor(sessionId: string): CursorRow | undefined {
    this.ensureMigrated();
    return this.registryDb.prepare("select * from human_read_cursors where session_id = ?").get(sessionId) as CursorRow | undefined;
  }

  /**
   * Bulk Mark-as-read using displayed (sessionId, displayedHighWaterSeq, optional displayedHighWaterUid).
   * Persists stable (provider, source_session_id, human_seen_uid, human_seen_at, human_seen_offset)
   * in `registry.db` so rebuilds, trimming, cache loss, and delayed clicks never lose the boundary.
   * NEVER touches agent inbox `messages.read_at`.
   */
  markRead(items: readonly MarkReadItem[], now = Date.now()): number {
    this.ensureMigrated();
    if (!Array.isArray(items) || items.length === 0) {
      throw new RegistryError(400, "items must be a non-empty array");
    }
    if (items.length > MAX_MARK_READ_BATCH) {
      throw new RegistryError(400, `items cannot exceed ${MAX_MARK_READ_BATCH} entries`);
    }

    const validated: Array<{ sessionId: string; seq: number; uid: string | null; seenNew: number; seenAt: number }> = [];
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
      const seenAt = typeof raw.seenAt === "number" && Number.isFinite(raw.seenAt) && raw.seenAt > 0 ? Math.round(raw.seenAt) : 0;
      validated.push({ sessionId: sid, seq, uid, seenNew, seenAt });
    }

    // Resolve stable (seq, uid, at, source_offset) anchors from transcripts.db before committing to registry.db.
    const resolved = validated.map((item) => {
      const parts = parseSessionIdParts(item.sessionId);
      const anchor = this.withCache((db) => {
        if (item.uid) {
          const byUid = db
            .prepare(
              `select seq, message_uid, at, source_offset from transcript_messages
                where session_id = ? and message_uid = ? limit 1`,
            )
            .get(item.sessionId, item.uid) as { seq: number; message_uid: string; at: number; source_offset: number } | undefined;
          if (byUid) return byUid;
          const byEvent = db
            .prepare(
              `select message_uid, at, source_offset from transcript_assistant_events
                where session_id = ? and message_uid = ? limit 1`,
            )
            .get(item.sessionId, item.uid) as { message_uid: string; at: number; source_offset: number } | undefined;
          if (byEvent) return { seq: item.seq, ...byEvent };
          const bySess = db
            .prepare(
              `select latest_assistant_uid as message_uid, latest_assistant_at as at, latest_assistant_offset as source_offset
                 from transcript_sessions
                where session_id = ? and latest_assistant_uid = ? limit 1`,
            )
            .get(item.sessionId, item.uid) as { message_uid: string; at: number; source_offset: number } | undefined;
          if (bySess) return { seq: item.seq, ...bySess };
        }
        if (item.seq > 0) {
          const bySeq = db
            .prepare(
              `select seq, message_uid, at, source_offset from transcript_messages
                where session_id = ? and role = 'assistant' and seq <= ?
                order by seq desc limit 1`,
            )
            .get(item.sessionId, item.seq) as { seq: number; message_uid: string; at: number; source_offset: number } | undefined;
          if (bySeq) return bySeq;
        }
        return undefined;
      });
      return { ...item, ...parts, anchor };
    });

    return this.inTx(this.registryDb, () => {
      let updated = 0;
      for (const r of resolved) {
        const existing = this.registryDb
          .prepare("select * from human_read_cursors where session_id = ?")
          .get(r.sessionId) as CursorRow | undefined;

        const targetSeq = r.anchor ? Number(r.anchor.seq) : r.seq;
        const targetUid = r.anchor?.message_uid ?? r.uid ?? null;
        const targetAt = r.anchor ? Number(r.anchor.at) : 0;
        const targetOffset = r.anchor ? Number(r.anchor.source_offset) : -1;

        if (!existing) {
          this.registryDb
            .prepare(
              `insert into human_read_cursors
                 (session_id, provider, source_session_id, human_seen_new, human_seen_seq, human_seen_uid, human_seen_at, human_seen_offset, seeded, updated_at)
               values (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
            )
            .run(r.sessionId, r.provider, r.sourceSessionId, r.seenNew, targetSeq, targetUid, targetAt, targetOffset, now);
        } else {
          const nextSeenNew = r.seenNew === 1 ? 1 : Number(existing.human_seen_new);
          // Advance boundary monotonically using durable (at, offset, uid) comparison!
          const advancesBoundary = targetUid !== null && isAfterBoundary(
            targetAt, targetOffset, targetUid,
            existing.human_seen_at, existing.human_seen_offset, existing.human_seen_uid,
          );
          this.registryDb
            .prepare(
              `update human_read_cursors
                  set human_seen_new = ?,
                      human_seen_seq = ?,
                      human_seen_uid = ?,
                      human_seen_at = ?,
                      human_seen_offset = ?,
                      seeded = 0,
                      updated_at = ?
                where session_id = ?`,
            )
            .run(
              nextSeenNew,
              advancesBoundary ? targetSeq : Math.max(Number(existing.human_seen_seq), targetSeq),
              advancesBoundary ? targetUid : existing.human_seen_uid,
              advancesBoundary ? targetAt : existing.human_seen_at,
              advancesBoundary ? targetOffset : Number(existing.human_seen_offset),
              now,
              r.sessionId,
            );
        }
        if (r.seenAt > 0) {
          this.registryDb.prepare(
            "update human_read_cursors set seen_through_at = max(seen_through_at, ?) where session_id = ?",
          ).run(r.seenAt, r.sessionId);
        }
        updated++;
      }
      return updated;
    });
  }

  /**
   * Computes the compact M2a attention triage summary for Snapshot/SSE (NO full message bodies).
   * Evaluates unread counts strictly against durable `human_read_cursors` in `registry.db`
   * using stable (at, source_offset, message_uid) — never relying on transient seq.
   * Also computes unified status-dot seen signals (a)-(f) and turn-edge inference.
   */
  triageSnapshot(
    agents: readonly AgentView[],
    options?: { herdrFocusedAtByAgentKey?: ReadonlyMap<string, number>; now?: number },
  ): AttentionTriageSnapshot {
    this.ensureMigrated();
    const now = options?.now ?? Date.now();
    const cursors = new Map<string, CursorRow>();
    for (const c of this.registryDb.prepare("select * from human_read_cursors").all() as unknown as CursorRow[]) {
      cursors.set(c.session_id, c);
    }

    const sessions = this.withCache(
      (db) => db.prepare("select * from transcript_sessions").all() as unknown as SessionMetaRow[],
    );

    // Precompute agent joins and Claude/Codex/Herdr external seen signals by sessionId & agentKey.
    const joins = resolveAgentSessionJoins(agents);
    let newestClaudeFocusedAt = 0;
    for (const a of agents) {
      if (a.source === "claude-app" && typeof a.app?.lastFocusedAt === "number" && a.app.lastFocusedAt > newestClaudeFocusedAt) {
        newestClaudeFocusedAt = a.app.lastFocusedAt;
      }
    }

    const agentBySessionId = new Map<string, AgentView>();
    const claudeFocusedAtBySessionId = new Map<string, number>();
    const onScreenClaudeSessionIds = new Set<string>();
    const herdrFocusedAtBySessionId = new Map<string, number>();
    for (const a of agents) {
      const join = joins.get(a.key);
      const sid = join?.coverage === "eligible" ? join.sessionId : null;
      if (sid) {
        if (!agentBySessionId.has(sid) || a.source === "claude-app" || a.source === "codex-app") {
          agentBySessionId.set(sid, a);
        }
        if (a.source === "claude-app" && typeof a.app?.lastFocusedAt === "number" && a.app.lastFocusedAt > 0) {
          const prev = claudeFocusedAtBySessionId.get(sid) ?? 0;
          if (a.app.lastFocusedAt > prev) claudeFocusedAtBySessionId.set(sid, a.app.lastFocusedAt);
          if (newestClaudeFocusedAt > 0 && a.app.lastFocusedAt === newestClaudeFocusedAt) {
            onScreenClaudeSessionIds.add(sid);
          }
        }
        if (a.source === "herdr") {
          const hAt = Math.max(
            options?.herdrFocusedAtByAgentKey?.get(a.key) ?? 0,
            a.herdr?.focused ? now : 0,
          );
          if (hAt > (herdrFocusedAtBySessionId.get(sid) ?? 0)) {
            herdrFocusedAtBySessionId.set(sid, hAt);
          }
        }
      }
    }

    const deliveredMessage = this.registryDb.prepare(
      `select 1 from messages where to_agent_id = ? and outcome != 'error'
         and (sent_at between ? and ? or sent_at = 0) and trim(text) = ? limit 1`,
    );

    const bySessionId: Record<string, SessionAttentionView> = {};

    this.withCache((db) => {
      // Count exact unread assistant turns from body-free `transcript_assistant_events` so age trimming
      // and size-cap eviction NEVER collapse exact unread counts (e.g. 3 stays 3, never drops to 1!).
      const countAfterStmt = db.prepare(
        `select count(*) as n
           from transcript_assistant_events
          where session_id = ?
            and (
              at > ?
              or (at = ? and source_offset > ?)
              or (at = ? and source_offset = ? and message_uid != ? and message_uid > ?)
            )`,
      );
      const countAllAssistantStmt = db.prepare(
        `select count(*) as n from transcript_assistant_events where session_id = ?`,
      );
      const latestMsgStmt = db.prepare(
        `select seq, message_uid, at, source_offset from transcript_messages
          where session_id = ? and role = 'assistant'
          order by at desc, source_offset desc, seq desc limit 1`,
      );
      const recentUsersStmt = db.prepare(
        `select body, at, source_offset from transcript_messages
          where session_id = ? and role = 'user'
          order by at desc, source_offset desc, seq desc`,
      );
      for (const s of sessions) {
        const cursor = cursors.get(s.session_id);
        const throughAt = cursor?.seen_through_at ?? 0;
        const seenAt = Math.max(throughAt, cursor?.human_seen_at ?? 0);
        // Open covers every event up to and including its timestamp, even across a cache rebuild.
        const seenOffset = throughAt > 0 && throughAt === seenAt ? Number.MAX_SAFE_INTEGER : cursor?.human_seen_offset ?? -1;
        const seenUid = cursor?.human_seen_uid ?? null;

        let unreadCount: number;
        if (!cursor || (!seenUid && seenAt <= 0 && seenOffset < 0)) {
          unreadCount = Number((countAllAssistantStmt.get(s.session_id) as { n: number }).n);
        } else {
          unreadCount = Number(
            (
              countAfterStmt.get(
                s.session_id,
                seenAt,
                seenAt,
                seenOffset,
                seenAt,
                seenOffset,
                seenUid ?? "",
                seenUid ?? "",
              ) as { n: number }
            ).n,
          );
        }

        // Preserve unread status even if message text was evicted by retention or size cap!
        if (
          unreadCount === 0 &&
          s.latest_assistant_uid &&
          isAfterBoundary(
            Number(s.latest_assistant_at),
            Number(s.latest_assistant_offset),
            s.latest_assistant_uid,
            seenAt,
            seenOffset,
            seenUid,
          )
        ) {
          unreadCount = 1;
        }

        const latestMsg = latestMsgStmt.get(s.session_id) as
          | { seq: number; message_uid: string; at: number; source_offset: number }
          | undefined;
        const hasNew = cursor ? Number(cursor.human_seen_new) === 0 : true;
        const state: AttentionState = unreadCount > 0 ? "unread" : hasNew ? "new" : "clear";

        // Compute current humanSeenSeq purely for display highlighting of retained messages.
        let displaySeenSeq = 0;
        if (cursor && (seenUid || seenAt > 0)) {
          if (seenUid && seenAt > throughAt) {
            const exact = db
              .prepare("select seq from transcript_messages where session_id = ? and message_uid = ?")
              .get(s.session_id, seenUid) as { seq: number } | undefined;
            if (exact) displaySeenSeq = Number(exact.seq);
          }
          if (displaySeenSeq === 0 && seenAt > 0) {
            const upTo = db
              .prepare(
                `select seq from transcript_messages
                  where session_id = ? and role = 'assistant'
                    and (at < ? or (at = ? and source_offset <= ?))
                  order by seq desc limit 1`,
              )
              .get(s.session_id, seenAt, seenAt, seenOffset) as { seq: number } | undefined;
            if (upTo) displaySeenSeq = Number(upTo.seq);
          }
        }

        const linkedAgent = agentBySessionId.get(s.session_id);
        let userTypedAt = 0;
        let userOffset = -1;
        for (const row of recentUsersStmt.iterate(s.session_id)) {
          const body = String(row.body).trim();
          const at = Number(row.at);
          if (isIgnoredTranscriptText(body)) continue;
          // Claude can log a background-task notice as a user record after a final reply.
          if (s.provider === "claude" && body.startsWith("<task-notification>")) continue;
          if (linkedAgent?.id && deliveredMessage.get(linkedAgent.id, at - 300_000, at + 5_000, body)) continue;
          userTypedAt = at;
          userOffset = Number(row.source_offset);
          break;
        }

        const claudeFocusedAt = claudeFocusedAtBySessionId.get(s.session_id) ?? 0;
        const onScreenClaude = onScreenClaudeSessionIds.has(s.session_id);
        const herdrFocusedAt = herdrFocusedAtBySessionId.get(s.session_id) ?? 0;
        const codexReceiptSeen = linkedAgent?.app?.codexReadReceiptSeen;

        const latestAssistantAt = Number(s.latest_assistant_at) || (latestMsg ? Number(latestMsg.at) : 0);
        const userIsLatest = userTypedAt > latestAssistantAt ||
          (userTypedAt > 0 && userTypedAt === latestAssistantAt && userOffset > s.latest_assistant_offset);
        const latestTurnRole = userIsLatest ? "user" : latestAssistantAt > 0 ? "assistant" : null;
        const latestTurnAt = Math.max(userTypedAt, latestAssistantAt);

        const explicitCursorSeenAt = cursor && !cursor.seeded ? seenAt : 0;
        const explicitSeenUid = cursor && !cursor.seeded ? (cursor.human_seen_uid ?? null) : null;
        // A focused Herdr pane reports `now` on every refresh. Seeing a pane later than its latest
        // session event adds nothing, so cap that signal there (see clampHerdrSeenAt).
        const herdrSeenAt = clampHerdrSeenAt(
          herdrFocusedAt,
          Math.max(latestTurnAt, latestAssistantAt, s.last_at > 0 ? Number(s.last_at) : 0),
        );
        const effectiveSeenAt = Math.max(explicitCursorSeenAt, userTypedAt, claudeFocusedAt, herdrSeenAt);
        const latestAssistantUid = latestMsg?.message_uid ?? s.latest_assistant_uid ?? null;

        let unseenAssistant = false;
        if (onScreenClaude || codexReceiptSeen === true || (linkedAgent?.source === "herdr" && linkedAgent.status === "idle")) {
          unseenAssistant = false;
        } else if (latestAssistantUid && explicitSeenUid && latestAssistantUid === explicitSeenUid) {
          unseenAssistant = false;
        } else if (latestAssistantAt > 0) {
          unseenAssistant = latestAssistantAt > effectiveSeenAt;
        } else if (linkedAgent?.source === "herdr" && linkedAgent.status === "done") {
          unseenAssistant = effectiveSeenAt === 0;
        }

        // Claude also updates lastTurnEdgeAt just after a final reply. Only a user
        // prompt can start another desktop turn; completion or interruption ends it.
        const turnInProgress = linkedAgent?.source === "herdr"
          ? linkedAgent.status === "working"
          // A message alone may be one that Agent Manager delivered. No state means nothing was written since the upgrade.
          : s.turn_state && s.turn_state !== "prompt" ? s.turn_state !== "closed" && isFreshTurnStart(s.turn_at, now)
          : userIsLatest && userTypedAt > s.turn_ended_at && isFreshTurnStart(userTypedAt, now);

        bySessionId[s.session_id] = {
          sessionId: s.session_id,
          agentKey: null,
          coverage: "indexed",
          unreadCount,
          hasNew,
          state,
          latestAssistantSeq: latestMsg ? Number(latestMsg.seq) : 0,
          latestAssistantUid,
          humanSeenSeq: displaySeenSeq,
          freshnessAt: s.last_at > 0 ? Number(s.last_at) : null,
          latestAssistantAt: latestAssistantAt > 0 ? latestAssistantAt : null,
          latestTurnRole,
          latestTurnAt: latestTurnAt > 0 ? latestTurnAt : null,
          effectiveSeenAt,
          unseenAssistant,
          turnInProgress,
          ...turnView(s, turnInProgress, linkedAgent),
        };
      }
    });

    const byAgentKey: Record<string, SessionAttentionView> = {};
    for (const agent of agents) {
      const join = joins.get(agent.key)!;
      if (join.coverage === "eligible" && join.sessionId) {
        const existing = bySessionId[join.sessionId];
        if (existing) {
          existing.agentKey = agent.key;
          byAgentKey[agent.key] = existing;
        } else {
          const cursor = cursors.get(join.sessionId);
          const cursorSeenAt = Math.max(cursor?.human_seen_at ?? 0, cursor?.seen_through_at ?? 0);
          const herdrFocusedAt =
            agent.source === "herdr"
              ? clampHerdrSeenAt(
                  Math.max(options?.herdrFocusedAtByAgentKey?.get(agent.key) ?? 0, agent.herdr?.focused ? now : 0),
                  agent.lastActivityAt ?? 0,
                )
              : 0;
          const claudeFocusedAt =
            agent.source === "claude-app" && typeof agent.app?.lastFocusedAt === "number" ? agent.app.lastFocusedAt : 0;
          const effectiveSeenAt = Math.max(cursorSeenAt, herdrFocusedAt, claudeFocusedAt);
          const onScreenClaude =
            agent.source === "claude-app" &&
            newestClaudeFocusedAt > 0 &&
            agent.app?.lastFocusedAt === newestClaudeFocusedAt;
          const unseenAssistant =
            !onScreenClaude &&
            agent.app?.codexReadReceiptSeen !== true &&
            agent.source === "herdr" &&
            agent.status === "done" &&
            effectiveSeenAt === 0;
          byAgentKey[agent.key] = {
            sessionId: join.sessionId,
            agentKey: agent.key,
            coverage: "unmatched",
            unreadCount: 0,
            hasNew: false,
            state: "clear",
            latestAssistantSeq: 0,
            latestAssistantUid: null,
            humanSeenSeq: cursor ? Number(cursor.human_seen_seq) : 0,
            freshnessAt: agent.lastActivityAt,
            latestAssistantAt: null,
            latestTurnRole: null,
            latestTurnAt: null,
            effectiveSeenAt,
            unseenAssistant,
            turnInProgress: agent.source === "herdr" && agent.status === "working",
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
          latestAssistantUid: null,
          humanSeenSeq: 0,
          freshnessAt: agent.lastActivityAt,
          latestAssistantAt: null,
          latestTurnRole: null,
          latestTurnAt: null,
          effectiveSeenAt: 0,
          unseenAssistant: false,
          turnInProgress: agent.source === "herdr" && agent.status === "working",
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
      revParts.push(
        `${sid}:${s.latestAssistantSeq}:${s.latestAssistantUid ?? ""}:${s.humanSeenSeq}:${s.hasNew ? 1 : 0}:${s.unreadCount}:${s.unseenAssistant ? 1 : 0}:${s.turnInProgress ? 1 : 0}:${s.turn?.state ?? ""}:${s.effectiveSeenAt ?? 0}:${s.freshnessAt ?? 0}:${s.latestAssistantAt ?? 0}:${s.latestTurnAt ?? 0}`,
      );
    }
    for (const key of Object.keys(byAgentKey).sort()) {
      const a = byAgentKey[key]!;
      revParts.push(`a:${key}:${a.coverage}:${a.sessionId}:${a.unseenAssistant ? 1 : 0}:${a.turnInProgress ? 1 : 0}`);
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
   * Paginated retained message history + durable session metadata (lists older sessions even when text aged out/evicted).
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

    const { rows, latestRow, sessRow, retainedCount } = this.withCache((db) => {
      const rowsRes = (
        beforeSeq !== null
          ? db
              .prepare(
                `select seq, message_uid, session_id, provider, source_session_id, role, body, at
                   from transcript_messages
                  where session_id = ? and seq < ?
                  order by seq desc
                  limit ?`,
              )
              .all(sid, beforeSeq, limit + 1)
          : db
              .prepare(
                `select seq, message_uid, session_id, provider, source_session_id, role, body, at
                   from transcript_messages
                  where session_id = ?
                  order by seq desc
                  limit ?`,
              )
              .all(sid, limit + 1)
      ) as Array<{
        seq: number;
        message_uid: string;
        session_id: string;
        provider: TranscriptProvider;
        source_session_id: string;
        role: "user" | "assistant";
        body: string;
        at: number;
      }>;
      const latest = db
        .prepare(
          `select seq, message_uid from transcript_messages
            where session_id = ? and role = 'assistant'
            order by at desc, source_offset desc, seq desc limit 1`,
        )
        .get(sid) as { seq: number; message_uid: string } | undefined;
      const sess = db
        .prepare("select * from transcript_sessions where session_id = ?")
        .get(sid) as SessionMetaRow | undefined;
      const retained = Number(
        (db.prepare("select count(*) as n from transcript_messages where session_id = ?").get(sid) as { n: number }).n,
      );
      return { rows: rowsRes, latestRow: latest, sessRow: sess, retainedCount: retained };
    });

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const messages: TranscriptMessageView[] = page.map((r) => ({
      seq: Number(r.seq),
      messageUid: r.message_uid,
      sessionId: r.session_id,
      provider: r.provider,
      sourceSessionId: r.source_session_id,
      role: r.role,
      body: r.body,
      at: Number(r.at),
    }));

    const latestAssistantSeq = latestRow ? Number(latestRow.seq) : 0;
    const cursor = this.getCursor(sid);
    const seenAtOpen = cursor?.seen_through_at ? this.withCache((db) =>
      db.prepare("select max(seq) as seq from transcript_messages where session_id = ? and role = 'assistant' and at <= ?")
        .get(sid, cursor.seen_through_at) as { seq: number | null },
    ) : null;
    const coverage: TranscriptCoverage = sid.startsWith("agy:")
      ? "metadata_only"
      : messages.length > 0 || Boolean(sessRow)
        ? "indexed"
        : "unmatched";

    const sessionMeta: TranscriptSessionMetaView | null = sessRow
      ? {
          sessionId: sessRow.session_id,
          provider: sessRow.provider,
          sourceSessionId: sessRow.source_session_id,
          title: sessRow.title,
          firstAt: sessRow.first_at > 0 ? Number(sessRow.first_at) : null,
          lastAt: sessRow.last_at > 0 ? Number(sessRow.last_at) : null,
          totalMessages: Number(sessRow.total_message_count),
          retainedMessages: retainedCount,
        }
      : null;

    return {
      sessionId: sid,
      coverage,
      messages,
      hasMore,
      latestAssistantSeq,
      latestAssistantUid: latestRow?.message_uid ?? sessRow?.latest_assistant_uid ?? null,
      humanSeenSeq: Math.max(cursor?.human_seen_seq ?? 0, seenAtOpen?.seq ?? 0),
      sessionMeta,
    };
  }

  /**
   * Full-message EN/KO search over retained text in `transcript_messages_fts` inside `transcripts.db`.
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
      /** "ideas" keeps only sessions of idea chats (Main and idea threads). Default "all". */
      scope?: TriageScope;
    } = {},
  ): TranscriptSearchResponse {
    this.ensureMigrated();
    const query = rawQuery.trim();
    if (!query) return { query: "", hits: [], total: 0 };
    const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Number(opts.limit ?? 30) || 30));

    const wsByIdea = new Map<string, string>();
    for (const i of opts.ideas ?? []) wsByIdea.set(i.id, i.workstreamId);
    const wsByAgentId = new Map<string, string>();
    for (const w of opts.workstreams ?? []) {
      if (w.mainId) wsByAgentId.set(w.mainId, w.id);
      if (w.coordinatorId) wsByAgentId.set(w.coordinatorId, w.id);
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

    const joins = resolveAgentSessionJoins(agents);
    const agentBySession = new Map<string, AgentView>();
    for (const a of agents) {
      const j = joins.get(a.key);
      if (j && j.coverage === "eligible" && j.sessionId) {
        agentBySession.set(j.sessionId, a);
      }
    }

    const ideaIds = opts.scope === "ideas" ? ideaChatAgentIds(opts.workstreams ?? []) : null;
    const allowedSessions =
      opts.workstreamId || ideaIds
        ? new Set(
            [...agentBySession.entries()]
              .filter(([, a]) => !opts.workstreamId || resolveAgentWs(a) === opts.workstreamId)
              .filter(([, a]) => !ideaIds || (a.id !== undefined && a.id !== null && ideaIds.has(a.id)))
              .map(([sid]) => sid),
          )
        : null;

    if (allowedSessions && (!allowedSessions.size || (opts.sessionId && !allowedSessions.has(opts.sessionId)))) {
      return { query, hits: [], total: 0 };
    }

    // Both search paths must rank only eligible rows. Bind the scope as one value even
    // for a workstream with more sessions than SQLite's host parameter limit.
    const filter = opts.sessionId
      ? "and m.session_id = ?"
      : allowedSessions ? "and m.session_id in (select value from json_each(?))" : "";
    const params = opts.sessionId ? [opts.sessionId] : allowedSessions ? [JSON.stringify([...allowedSessions])] : [];
    const tokens = tokenizeForFts(query.normalize("NFC"));
    const hitBySeq = new Map<number, TranscriptSearchHit>();
    type Match = {
      seq: number;
      session_id: string;
      message_uid: string;
      provider: TranscriptProvider;
      role: "user" | "assistant";
      snippet?: string;
      body: string;
      at: number;
    };

    this.withCache((db) => {
      // Actual neighbors in this session, since other sessions interleave sequences.
      // Only look up the bound for hits on this page. No neighboring bodies in search.
      const context = db.prepare(`
        select max(seq) as last from (
          select seq from transcript_messages where session_id = ? and seq >= ? order by seq limit 6
        )`);
      const add = (r: Match) => {
        const seq = Number(r.seq);
        if (hitBySeq.has(seq) || hitBySeq.size >= limit) return;
        const agent = agentBySession.get(r.session_id);
        const end = context.get(r.session_id, seq) as { last: number };
        hitBySeq.set(seq, {
          seq,
          sessionId: r.session_id,
          messageUid: r.message_uid,
          contextEndSeq: end.last,
          provider: r.provider,
          role: r.role,
          snippet: r.snippet ?? makePlainSnippet(r.body, tokens[0] ?? query),
          body: r.body,
          at: Number(r.at),
          agentKey: agent?.key ?? null,
          agentTitle: agent?.title ?? null,
          workstreamId: resolveAgentWs(agent),
          ideaId: agent?.ideaId ?? null,
        });
      };

      if (tokens.length > 0) {
        const rows = db.prepare(`
          select m.seq, m.session_id, m.message_uid, m.provider, m.role, m.body, m.at,
                 snippet(transcript_messages_fts, 0, '[', ']', '...', 18) as snippet
            from transcript_messages_fts
            join transcript_messages m on m.seq = transcript_messages_fts.rowid
           where transcript_messages_fts match ? ${filter}
           order by bm25(transcript_messages_fts), m.at desc, m.seq desc
           limit ?`).all(buildFtsQuery(tokens), ...params, limit) as Match[];
        rows.forEach(add);
      }

      if (hasHangul(query) && hitBySeq.size < limit) {
        // Include compound words and both common Unicode forms without rewriting evidence.
        // Read a full page because some rows may already be present from FTS.
        const patterns: string[] = [];
        const clauses = (tokens.length ? tokens : [query]).map((term) => {
          const forms = new Set([term.normalize("NFC"), term.normalize("NFD")]);
          const tests = [...forms].map((form) => {
            patterns.push(`%${escapeLike(form)}%`);
            return "m.body like ? escape '\\'";
          });
          return "(" + tests.join(" or ") + ")";
        });
        const rows = db.prepare(`
          select m.seq, m.session_id, m.message_uid, m.provider, m.role, m.body, m.at
            from transcript_messages m
           where ${clauses.join(" and ")} ${filter}
           order by m.at desc, m.seq desc
           limit ?`).all(...patterns, ...params, limit) as Match[];
        rows.forEach(add);
      }
    });

    const hits = [...hitBySeq.values()];
    return { query, hits, total: hits.length };
  }
}
