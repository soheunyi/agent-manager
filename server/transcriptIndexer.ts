// Background incremental JSONL tailer for M2a (runs off the 5 s snapshot loop).
// Handles:
// - Inode + byte-offset + prefix head-hash tracking (detects rotation AND truncation+regrowth on same inode).
// - Partial UTF-8 line safety (never splits multi-byte characters or consumes incomplete trailing lines).
// - Malformed JSON & oversized record caps without stalling the indexer.
// - Human-attention filter excluding tool calls, commentary, sidechains, meta, system tags, and wake notices.
// - Bounded batch sizes & async yields so backfill never stalls AM's 5 s refresh, SSE stream, or inbox pickup.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isIgnoredTranscriptText } from "../shared/transcriptTurn.ts";
import type { TranscriptProvider } from "../shared/types.ts";
import type { CacheMaintenanceReport, IndexScanMode, InsertTranscriptMessage, TranscriptStore } from "./transcriptStore.ts";

export const DEFAULT_CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
export const DEFAULT_CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

const HEAD_HASH_BYTES = 256;
const DEFAULT_MAX_CHUNK_BYTES = 512 * 1024; // 512 KiB per yielded batch
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB cap per single JSONL record
const DEFAULT_MAX_BODY_CHARS = 64_000;
const DEFAULT_YIELD_EVERY_FILES = 8;
const DEFAULT_YIELD_EVERY_DIRS = 8;

interface FileMeta {
  sessionId?: string;
  modern?: boolean;
  turnEndedAt?: number;
  ignoredUserAt?: number;
  title?: string;
  headHash?: string;
  headLen?: number;
}

export interface IndexerOptions {
  onRuntimeRecord?: (provider: TranscriptProvider, sessionId: string, record: Record<string, unknown>, now: number) => void;
  codexDir?: string;
  /** Observe worker events without adding secondary conversations to chat search. */
  secondary?: {
    dir: string;
    /** Exclude copies of secondary sessions from the primary chat and authentication indexes. */
    excludesPrimary?: (sessionId: string) => boolean;
    observe: NonNullable<IndexerOptions["onRuntimeRecord"]>;
  };
  claudeDir?: string;
  maxChunkBytes?: number;
  maxLineBytes?: number;
  yieldEveryFiles?: number;
  yieldEveryDirs?: number;
  yieldBetweenChunks?: () => Promise<void>;
  now?: () => number;
}

export interface ScanReport {
  filesDiscovered: number;
  filesScanned: number;
  includedBytes: number;
  messagesInserted: number;
  messagesSkippedOld: number;
  quietSeed: boolean;
  chunksProcessed: number;
  retentionDays: number | null;
  maxCacheBytes: number | null;
  maintenance: CacheMaintenanceReport | null;
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 24);
}

function parseEpochMs(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e11 ? Math.round(value) : Math.round(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function extractPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const typ = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    if (typ === "text" || typ === "input_text" || typ === "output_text") {
      if (typeof rec.text === "string" && rec.text) parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function clipBody(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length <= DEFAULT_MAX_BODY_CHARS) return trimmed;
  return trimmed.slice(0, DEFAULT_MAX_BODY_CHARS);
}

/**
 * Pure parser for one Codex or Claude JSONL record, applying the human-attention filter.
 * Updates `meta` (e.g. discovered `sessionId` and `modern` flag) in place.
 */
export function parseTranscriptRecord(
  record: Record<string, unknown>,
  provider: TranscriptProvider,
  meta: FileMeta,
  filePath: string,
  lineOffset: number,
  now: number,
): InsertTranscriptMessage | null {
  const typ = typeof record.type === "string" ? record.type : "";
  const at = parseEpochMs(record.timestamp, now);

  if (provider === "codex") {
    const payload = record.payload && typeof record.payload === "object" ? (record.payload as Record<string, unknown>) : {};
    if (typ === "session_meta") {
      const sid = (typeof payload.id === "string" && payload.id.trim()) || (typeof payload.session_id === "string" && payload.session_id.trim()) || "";
      if (sid) meta.sessionId = sid;
      return null;
    }
    const sourceSessionId = meta.sessionId;
    if (!sourceSessionId) return null;

    if (typ !== "event_msg") return null;
    const tag = typeof payload.type === "string" ? payload.type : "";

    if (["turn_aborted", "task_complete", "error"].includes(tag)) {
      meta.turnEndedAt = Math.max(meta.turnEndedAt ?? 0, at);
      return null;
    }

    if (tag === "item_completed") {
      meta.modern = true;
      const item = payload.item && typeof payload.item === "object" ? (payload.item as Record<string, unknown>) : null;
      if (!item) return null;
      const kind = typeof item.type === "string" ? item.type.toLowerCase() : "";
      if (kind !== "usermessage" && kind !== "agentmessage") return null;
      if (item.phase === "commentary") return null;
      const rawBody = extractPlainText(item.content) || (typeof item.text === "string" ? item.text : "");
      if (isIgnoredTranscriptText(rawBody)) return null;
      const role = kind === "usermessage" ? "user" : "assistant";
      const explicitId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : null;
      const messageUid = explicitId ? `id:${explicitId}` : `off:${path.basename(filePath)}:${lineOffset}:${sha256Hex(rawBody)}`;
      return {
        sessionId: `codex:${sourceSessionId}`,
        provider: "codex",
        sourceSessionId,
        messageUid,
        role,
        body: clipBody(rawBody),
        at,
        sourcePath: filePath,
        sourceOffset: lineOffset,
      };
    }

    if ((tag === "user_message" || tag === "agent_message") && !meta.modern) {
      if (payload.phase === "commentary") return null;
      const rawBody = typeof payload.message === "string" ? payload.message : "";
      if (isIgnoredTranscriptText(rawBody)) return null;
      const role = tag === "user_message" ? "user" : "assistant";
      // Include file offset so repeated identical utterances ("ok", "ok") stay distinct,
      // while re-reading the same offset after a crash still deduplicates.
      const messageUid = `off:${path.basename(filePath)}:${lineOffset}:${sha256Hex(`${tag}:${rawBody}`)}`;
      return {
        sessionId: `codex:${sourceSessionId}`,
        provider: "codex",
        sourceSessionId,
        messageUid,
        role,
        body: clipBody(rawBody),
        at,
        sourcePath: filePath,
        sourceOffset: lineOffset,
      };
    }

    return null;
  }

  // Claude Code JSONL
  if (record.isSidechain === true || record.isMeta === true) return null;
  if (typ === "custom-title") {
    if (typeof record.customTitle === "string" && record.customTitle.trim()) {
      meta.title = record.customTitle.trim().slice(0, 240);
    }
    return null;
  }
  if (typ !== "user" && typ !== "assistant") return null;

  if (!meta.sessionId) {
    const rawSid = typeof record.sessionId === "string" && record.sessionId.trim() ? record.sessionId.trim() : path.basename(filePath, ".jsonl");
    if (rawSid) meta.sessionId = rawSid;
  }
  const sourceSessionId = meta.sessionId;
  if (!sourceSessionId) return null;

  const message = record.message && typeof record.message === "object" ? (record.message as Record<string, unknown>) : {};
  const content = message.content;

  // Exclude tool_use / tool_result-only turns and assistant narration leading into a tool call.
  if (typ === "assistant") {
    if (message.stop_reason === "tool_use") return null;
    if (Array.isArray(content) && content.some((c) => c && typeof c === "object" && (c as Record<string, unknown>).type === "tool_use")) {
      return null;
    }
  }
  if (typ === "user" && Array.isArray(content) && content.every((c) => c && typeof c === "object" && (c as Record<string, unknown>).type === "tool_result")) {
    return null;
  }

  const rawBody = extractPlainText(content);
  if (record.isApiErrorMessage === true) meta.turnEndedAt = Math.max(meta.turnEndedAt ?? 0, at);
  if (typ === "user" && /^\[Request interrupted by user(?: for tool use)?\]$/.test(rawBody.trim())) {
    meta.turnEndedAt = Math.max(meta.turnEndedAt ?? 0, at);
    return null;
  }
  if (isIgnoredTranscriptText(rawBody)) {
    if (typ === "user" && rawBody.trim()) meta.ignoredUserAt = Math.max(meta.ignoredUserAt ?? 0, at);
    return null;
  }

  const explicitUuid = typeof record.uuid === "string" && record.uuid.trim() ? record.uuid.trim() : null;
  const messageUid = explicitUuid ? `uuid:${explicitUuid}` : `off:${path.basename(filePath)}:${lineOffset}:${sha256Hex(rawBody)}`;
  return {
    sessionId: `claude:${sourceSessionId}`,
    provider: "claude",
    sourceSessionId,
    messageUid,
    role: typ,
    body: clipBody(rawBody),
    at,
    sourcePath: filePath,
    sourceOffset: lineOffset,
    ...(meta.title ? { titleHint: meta.title } : {}),
  };
}

function readPrefixHash(fd: number, len: number): string {
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, 0);
  return sha256Hex(buf.subarray(0, n));
}

async function listJsonlFilesAsync(
  root: string,
  maxDepth: number,
  yieldEveryDirs: number,
  yieldFn: () => Promise<void>,
  shouldAbort: () => boolean,
): Promise<string[]> {
  const out: string[] = [];
  let dirsVisited = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (shouldAbort()) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirsVisited++;
    if (dirsVisited % yieldEveryDirs === 0) {
      await yieldFn();
      if (shouldAbort()) return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) {
        await walk(full, depth - 1);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
  };
  await walk(root, maxDepth);
  return out.sort().reverse();
}

export class TranscriptIndexer {
  private readonly store: TranscriptStore;
  private readonly codexDir: string;
  private readonly secondary?: IndexerOptions["secondary"];
  private readonly workerEvents = new Set<string>();

  private observeCodex(session: string, record: Record<string, unknown>, secondary: boolean) {
    const observe = secondary ? this.secondary?.observe : this.onRuntimeRecord;
    if (!observe) return;
    const event = record.type === "event_msg" && (record.payload as { type?: unknown } | null)?.type;
    if (event !== "token_count" && event !== "error" && event !== "agent_message" && event !== "item_completed") {
      if (!secondary) observe("codex", session, record, this.nowFn());
      return;
    }
    // Overlapping tails from a rotated or copied rollout can have different
    // filenames. Keep bounded fingerprints, never a second copy of the text.
    const id = crypto.createHash("sha256").update(JSON.stringify([secondary, session, record])).digest("hex");
    if (this.workerEvents.has(id)) return;
    observe("codex", session, record, this.nowFn());
    this.workerEvents.add(id);
    if (this.workerEvents.size > 8192) this.workerEvents.delete(this.workerEvents.values().next().value!);
  }

  private readonly claudeDir: string;
  private readonly maxChunkBytes: number;
  private readonly maxLineBytes: number;
  private readonly yieldEveryFiles: number;
  private readonly yieldEveryDirs: number;
  private readonly yieldFn: () => Promise<void>;
  private readonly nowFn: () => number;
  private readonly onRuntimeRecord?: IndexerOptions["onRuntimeRecord"];
  private running = false;
  private activeScan: Promise<ScanReport> | null = null;
  private queuedScan: Promise<ScanReport> | null = null;
  private queuedScanOpts: { forceQuietSeed?: boolean; mode?: IndexScanMode } | null = null;
  private rebuildPending = false;
  private activeRebuild: Promise<ScanReport> | null = null;
  private lastCacheRecreatedCount = 0;
  private startDelayTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private initialized = false;

  constructor(store: TranscriptStore, opts: IndexerOptions = {}) {
    this.store = store;
    this.secondary = opts.secondary;
    this.codexDir = opts.codexDir ?? DEFAULT_CODEX_SESSIONS_DIR;
    this.claudeDir = opts.claudeDir ?? DEFAULT_CLAUDE_PROJECTS_DIR;
    this.maxChunkBytes = Math.max(4096, opts.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES);
    this.maxLineBytes = Math.max(4096, opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
    this.yieldEveryFiles = Math.max(1, opts.yieldEveryFiles ?? DEFAULT_YIELD_EVERY_FILES);
    this.yieldEveryDirs = Math.max(1, opts.yieldEveryDirs ?? DEFAULT_YIELD_EVERY_DIRS);
    this.yieldFn = opts.yieldBetweenChunks ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    this.nowFn = opts.now ?? (() => Date.now());
    this.onRuntimeRecord = opts.onRuntimeRecord;
  }

  /**
   * Starts periodic background indexing off the 5 s snapshot loop.
   */
  start(intervalMs = 4000, onUpdate?: () => void, initialDelayMs = 250): void {
    if (this.timer || this.startDelayTimer) return;
    const run = async () => {
      if (this.running || this.rebuildPending) return;
      try {
        const report = await this.scanOnce();
        // A completion or interruption can change status without inserting a message.
        if (report.filesScanned > 0) onUpdate?.();
      } catch (err) {
        console.error("transcript indexer pass failed:", err);
      }
    };
    // Kick off first pass asynchronously so startup never blocks.
    this.startDelayTimer = setTimeout(() => {
      this.startDelayTimer = null;
      void run();
    }, initialDelayMs);
    this.timer = setInterval(() => void run(), intervalMs);
  }

  stop(): void {
    if (this.startDelayTimer) {
      clearTimeout(this.startDelayTimer);
      this.startDelayTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Coordinates an atomic index reset + full replay with any active scan so earlier chunks can
   * NEVER be lost and stale pre-reset offsets can NEVER be committed after reset.
   * Preserves durable `human_read_cursors` (both `human_seen_new` and unread boundaries).
   */
  async rebuildAndScan(): Promise<ScanReport> {
    if (this.activeRebuild) return this.activeRebuild;
    const run = (async () => {
      this.rebuildPending = true;
      try {
        // Wait for any active scan (and any queued scan) to see rebuildPending and exit cleanly BEFORE reset.
        while (this.activeScan) {
          await this.activeScan.catch(() => undefined);
        }
        this.store.rebuildIndex();
        this.rebuildPending = false;
        const report = await this.executeScanOnce({ mode: "rebuild" });
        return report;
      } finally {
        this.rebuildPending = false;
        this.activeRebuild = null;
      }
    })();
    this.activeRebuild = run;
    return run;
  }

  /**
   * Runs one full incremental pass over discovered Codex & Claude JSONL files with bounded chunks +
   * yields across discovery, short/unchanged files, and multi-chunk files.
   * Callers arriving during an active scan or rebuild are NEVER dropped: they coalesce into one
   * guaranteed follow-up scan after the active work completes.
   */
  scanOnce(opts: { forceQuietSeed?: boolean; mode?: IndexScanMode } = {}): Promise<ScanReport> {
    if (this.running || this.activeRebuild || this.rebuildPending) {
      // Coalesce concurrent callers into one follow-up pass after active scan/rebuild completes.
      this.queuedScanOpts = opts;
      if (!this.queuedScan) {
        this.queuedScan = (async () => {
          try {
            while (this.activeRebuild || this.activeScan || this.rebuildPending) {
              if (this.activeRebuild) await this.activeRebuild.catch(() => undefined);
              if (this.activeScan) await this.activeScan.catch(() => undefined);
            }
            const nextOpts = this.queuedScanOpts ?? {};
            this.queuedScanOpts = null;
            return await this.executeScanOnce(nextOpts);
          } finally {
            this.queuedScan = null;
          }
        })();
      }
      return this.queuedScan;
    }
    return this.executeScanOnce(opts);
  }

  private async executeScanOnce(opts: { forceQuietSeed?: boolean; mode?: IndexScanMode }): Promise<ScanReport> {
    const task = this.runScanOnce(opts);
    this.activeScan = task;
    try {
      return await task;
    } finally {
      if (this.activeScan === task) this.activeScan = null;
    }
  }

  private async runScanOnce(opts: { forceQuietSeed?: boolean; mode?: IndexScanMode }): Promise<ScanReport> {
    this.running = true;
    this.store.setIndexerStatus(true);
    let filesDiscovered = 0;
    let includedBytes = 0;
    let filesScanned = 0;
    let messagesInserted = 0;
    let messagesSkippedOld = 0;
    let chunksProcessed = 0;
    let quietSeed = false;
    let maintenance: CacheMaintenanceReport | null = null;

    const emptyReport = (): ScanReport => ({
      filesDiscovered,
      filesScanned,
      includedBytes,
      messagesInserted,
      messagesSkippedOld,
      quietSeed,
      chunksProcessed,
      retentionDays: this.store.getRetentionDays(),
      maxCacheBytes: this.store.getMaxCacheBytes(),
      maintenance,
    });

    try {
      // Ensure disposable transcripts.db is open & healthy INSIDE try/finally so transient
      // SQLITE_BUSY/LOCKED errors always clear `running` and retry cleanly on the next tick.
      this.store.ensureMigrated();
      const recreated = this.store.getCacheRecreatedCount() > this.lastCacheRecreatedCount;
      this.lastCacheRecreatedCount = this.store.getCacheRecreatedCount();

      const epoch = this.store.getIndexEpoch();
      const shouldAbort = () => this.rebuildPending || this.store.getIndexEpoch() !== epoch;
      const cacheEmpty = !this.store.hasIndexedFiles();
      const hasExistingCursors = this.store.hasDurableCursors();
      const mode: IndexScanMode =
        opts.mode ??
        (recreated || (cacheEmpty && hasExistingCursors)
          ? "rebuild"
          : opts.forceQuietSeed === true
            ? "initial_seed"
            : opts.forceQuietSeed === false
              ? "incremental"
              : !this.initialized && cacheEmpty
                ? "initial_seed"
                : "incremental");
      quietSeed = mode === "initial_seed";

      const codexFiles = await listJsonlFilesAsync(this.codexDir, 4, this.yieldEveryDirs, this.yieldFn, shouldAbort);
      if (shouldAbort()) return emptyReport();
      const secondary = this.secondary
        ? await listJsonlFilesAsync(this.secondary.dir, 4, this.yieldEveryDirs, this.yieldFn, shouldAbort) : [];
      if (shouldAbort()) return emptyReport();
      const claudeFiles = await listJsonlFilesAsync(this.claudeDir, 2, this.yieldEveryDirs, this.yieldFn, shouldAbort);
      if (shouldAbort()) return emptyReport();
      const files: Array<{ filePath: string; provider: TranscriptProvider; secondary?: boolean }> = [
        ...secondary.map(filePath => ({ filePath, provider: "codex" as const, secondary: true })),
        ...codexFiles.map((filePath) => ({ filePath, provider: "codex" as const })),
        ...claudeFiles.map((filePath) => ({ filePath, provider: "claude" as const })),
      ];
      filesDiscovered = files.length;

      let filesSinceYield = 0;
      for (const { filePath, provider, secondary } of files) {
        if (shouldAbort()) break;
        try {
          const st = fs.statSync(filePath);
          includedBytes += st.size;
          const res = await this.scanFile(filePath, provider, mode, epoch, shouldAbort, secondary);
          if (res.scanned) filesScanned++;
          messagesInserted += res.inserted;
          messagesSkippedOld += res.skippedOld;
          chunksProcessed += res.chunks;
        } catch {
          // One unreadable/disappeared file never stalls other transcripts.
        }
        filesSinceYield++;
        // Enforce yields across short and unchanged files as well as multi-chunk files.
        if (filesSinceYield >= this.yieldEveryFiles) {
          filesSinceYield = 0;
          await this.yieldFn();
        }
      }

      if (!shouldAbort()) {
        // Enforce message-age retention and cache size cap (with FTS optimize + VACUUM) outside the 5 s refresh path.
        maintenance = this.store.enforceRetentionAndCap(this.nowFn());
        this.initialized = true;
        this.store.setIndexerStatus(false, this.nowFn());
      }
      return emptyReport();
    } finally {
      this.running = false;
      this.store.setIndexerStatus(false);
    }
  }

  async scanFile(
    filePath: string,
    provider: TranscriptProvider,
    quietSeedOrMode: boolean | IndexScanMode,
    expectedEpoch = this.store.getIndexEpoch(),
    shouldAbort: () => boolean = () => this.rebuildPending || this.store.getIndexEpoch() !== expectedEpoch,
    secondary = false,
  ): Promise<{ scanned: boolean; inserted: number; skippedOld: number; chunks: number }> {
    if (shouldAbort()) return { scanned: false, inserted: 0, skippedOld: 0, chunks: 0 };
    const mode: IndexScanMode =
      typeof quietSeedOrMode === "boolean" ? (quietSeedOrMode ? "initial_seed" : "incremental") : quietSeedOrMode;

    let fd: number;
    try {
      fd = fs.openSync(filePath, "r");
    } catch {
      return { scanned: false, inserted: 0, skippedOld: 0, chunks: 0 };
    }

    let totalInserted = 0;
    let totalSkippedOld = 0;
    let chunks = 0;

    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const inode = stat.ino.toString();
      const fileSize = Number(stat.size);

      const existing = this.store.getFileState(filePath);
      let meta: FileMeta = {};
      let offset = 0;
      if (existing) {
        try {
          meta = JSON.parse(existing.meta_json) as FileMeta;
        } catch {
          meta = {};
        }
        const sameInode = existing.inode === inode;
        const sizeNotShrunk = existing.byte_offset <= fileSize;
        // Detect truncation + immediate regrowth on the same inode via exact prefix hash!
        const headMatches =
          !meta.headHash || !meta.headLen
            ? sizeNotShrunk
            : fileSize >= meta.headLen && readPrefixHash(fd, meta.headLen) === meta.headHash;
        if (sameInode && sizeNotShrunk && headMatches) {
          offset = existing.byte_offset;
        } else {
          // Rotated or truncated/regrown -> re-scan from byte 0.
          offset = 0;
          meta = {};
        }
      }

      const dual = provider === "codex" && this.secondary;
      let hidden = secondary;
      // Resolve ownership once per changed file and again for each new session header.
      let checkedSession: string | undefined;
      const prefixLen = Math.min(HEAD_HASH_BYTES, fileSize);
      if (prefixLen > 0) {
        meta.headLen = prefixLen;
        meta.headHash = readPrefixHash(fd, prefixLen);
      }

      if (offset >= fileSize) {
        return { scanned: false, inserted: 0, skippedOld: 0, chunks: 0 };
      }

      const readBuf = Buffer.allocUnsafe(Math.min(this.maxChunkBytes, Math.max(4096, fileSize - offset)));
      let carry = Buffer.alloc(0);
      let carryStartOffset = offset;
      let skippingOversized = false;

      while (offset < fileSize) {
        if (shouldAbort()) break;
        const toRead = Math.min(readBuf.length, fileSize - offset);
        const bytesRead = fs.readSync(fd, readBuf, 0, toRead, offset);
        if (bytesRead <= 0) break;

        const chunk = readBuf.subarray(0, bytesRead);
        const batch: InsertTranscriptMessage[] = [];
        let cursor = 0;
        let committedOffset = carryStartOffset;

        while (cursor < chunk.length) {
          const nlIdx = chunk.indexOf(0x0a, cursor);
          if (nlIdx === -1) {
            const tail = chunk.subarray(cursor);
            if (skippingOversized) {
              // Keep skipping until newline arrives.
            } else if (carry.length + tail.length > this.maxLineBytes) {
              skippingOversized = true;
              carry = Buffer.alloc(0);
            } else {
              carry = carry.length > 0 ? Buffer.concat([carry, tail]) : Buffer.from(tail);
            }
            cursor = chunk.length;
            break;
          }

          const segment = chunk.subarray(cursor, nlIdx);
          const lineEndOffset = offset + nlIdx + 1;
          const lineStartOffset = carryStartOffset;

          if (skippingOversized) {
            skippingOversized = false;
            carry = Buffer.alloc(0);
          } else if (carry.length + segment.length <= this.maxLineBytes) {
            const fullLineBuf = carry.length > 0 ? Buffer.concat([carry, segment]) : segment;
            carry = Buffer.alloc(0);
            const lineStr = fullLineBuf.toString("utf8").trim();
            if (lineStr) {
              try {
                const parsed = JSON.parse(lineStr) as unknown;
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  const record = parsed as Record<string, unknown>;
                  const header = dual && record.type === "session_meta";
                  if (header) {
                    delete meta.sessionId;
                    parseTranscriptRecord(record, provider, meta, filePath, lineStartOffset, this.nowFn());
                  }
                  if (dual && (header || checkedSession !== meta.sessionId)) {
                    checkedSession = meta.sessionId;
                    hidden = secondary || Boolean(checkedSession && dual.excludesPrimary?.(checkedSession));
                  }
                  if (!hidden && !header) {
                    const msg = parseTranscriptRecord(record, provider, meta, filePath, lineStartOffset, this.nowFn());
                    if (msg) batch.push(msg);
                  }
                  if (meta.sessionId && dual && (secondary || !hidden)) this.observeCodex(meta.sessionId, record, secondary);
                  else if (meta.sessionId && !hidden) this.onRuntimeRecord?.(provider, meta.sessionId, record, this.nowFn());
                }
              } catch {
                // Skip malformed JSON line without stalling the index.
              }
            }
          } else {
            carry = Buffer.alloc(0);
          }

          committedOffset = lineEndOffset;
          carryStartOffset = lineEndOffset;
          cursor = nlIdx + 1;
        }

        offset += bytesRead;

        if (committedOffset > 0) {
          if (shouldAbort()) break;
          const res = this.store.commitFileBatch(
            {
              path: filePath,
              provider,
              inode,
              byte_offset: committedOffset,
              file_size: fileSize,
              source_session_id: hidden ? null : meta.sessionId ?? null,
              meta_json: JSON.stringify(meta),
              turnEndedAt: hidden ? undefined : meta.turnEndedAt,
              ignoredUserAt: meta.ignoredUserAt,
            },
            batch,
            mode,
            this.nowFn(),
            expectedEpoch,
          );
          if (res.staleEpoch) break;
          totalInserted += res.inserted;
          totalSkippedOld += res.skippedOldMessages;
        }

        chunks++;
        if (offset < fileSize) {
          await this.yieldFn();
        }
      }

      return { scanned: true, inserted: totalInserted, skippedOld: totalSkippedOld, chunks };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}
