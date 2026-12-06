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
import type { TranscriptProvider } from "../shared/types.ts";
import type { InsertTranscriptMessage, TranscriptStore } from "./transcriptStore.ts";

export const DEFAULT_CODEX_SESSIONS_DIR = path.join(os.homedir(), ".codex", "sessions");
export const DEFAULT_CLAUDE_PROJECTS_DIR = path.join(os.homedir(), ".claude", "projects");

const HEAD_HASH_BYTES = 256;
const DEFAULT_MAX_CHUNK_BYTES = 512 * 1024; // 512 KiB per yielded batch
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB cap per single JSONL record
const DEFAULT_MAX_BODY_CHARS = 64_000;

interface FileMeta {
  sessionId?: string;
  modern?: boolean;
  headHash?: string;
  headLen?: number;
}

export interface IndexerOptions {
  codexDir?: string;
  claudeDir?: string;
  maxChunkBytes?: number;
  maxLineBytes?: number;
  yieldBetweenChunks?: () => Promise<void>;
  now?: () => number;
}

export interface ScanReport {
  filesScanned: number;
  messagesInserted: number;
  quietSeed: boolean;
  chunksProcessed: number;
}

const IGNORED_PREFIXES = [
  "<environment_context>",
  "<local-command",
  "<command-name>",
  "<system-reminder>",
  "<INSTRUCTIONS>",
  "<user_instructions>",
  "[Agent Manager]",
  "[agent-manager]",
];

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

function isIgnoredHumanText(body: string): boolean {
  const trimmed = body.trimStart();
  if (!trimmed) return true;
  for (const prefix of IGNORED_PREFIXES) {
    if (trimmed.startsWith(prefix)) return true;
  }
  return false;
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

    if (tag === "item_completed") {
      meta.modern = true;
      const item = payload.item && typeof payload.item === "object" ? (payload.item as Record<string, unknown>) : null;
      if (!item) return null;
      const kind = typeof item.type === "string" ? item.type.toLowerCase() : "";
      if (kind !== "usermessage" && kind !== "agentmessage") return null;
      if (item.phase === "commentary") return null;
      const rawBody = extractPlainText(item.content) || (typeof item.text === "string" ? item.text : "");
      if (isIgnoredHumanText(rawBody)) return null;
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
      if (isIgnoredHumanText(rawBody)) return null;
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
  if (isIgnoredHumanText(rawBody)) return null;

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
  };
}

function readPrefixHash(fd: number, len: number): string {
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, 0);
  return sha256Hex(buf.subarray(0, n));
}

function listJsonlFiles(root: string, maxDepth: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) {
        walk(full, depth - 1);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
  };
  walk(root, maxDepth);
  return out.sort().reverse();
}

export class TranscriptIndexer {
  private readonly store: TranscriptStore;
  private readonly codexDir: string;
  private readonly claudeDir: string;
  private readonly maxChunkBytes: number;
  private readonly maxLineBytes: number;
  private readonly yieldFn: () => Promise<void>;
  private readonly nowFn: () => number;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private initialized = false;

  constructor(store: TranscriptStore, opts: IndexerOptions = {}) {
    this.store = store;
    this.codexDir = opts.codexDir ?? DEFAULT_CODEX_SESSIONS_DIR;
    this.claudeDir = opts.claudeDir ?? DEFAULT_CLAUDE_PROJECTS_DIR;
    this.maxChunkBytes = Math.max(4096, opts.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES);
    this.maxLineBytes = Math.max(4096, opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
    this.yieldFn = opts.yieldBetweenChunks ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    this.nowFn = opts.now ?? (() => Date.now());
  }

  /**
   * Starts periodic background indexing off the 5 s snapshot loop.
   */
  start(intervalMs = 4000, onUpdate?: () => void): void {
    if (this.timer) return;
    const run = async () => {
      if (this.running) return;
      try {
        const report = await this.scanOnce();
        if (report.messagesInserted > 0 && onUpdate) onUpdate();
      } catch (err) {
        console.error("transcript indexer pass failed:", err);
      }
    };
    // Kick off first pass asynchronously so startup never blocks.
    setTimeout(() => void run(), 250);
    this.timer = setInterval(() => void run(), intervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Runs one full incremental pass over discovered Codex & Claude JSONL files with bounded chunks + yields.
   * First pass on an empty `transcript_files` table seeds `human_read_cursors` quietly.
   */
  async scanOnce(opts: { forceQuietSeed?: boolean } = {}): Promise<ScanReport> {
    if (this.running) {
      return { filesScanned: 0, messagesInserted: 0, quietSeed: false, chunksProcessed: 0 };
    }
    this.running = true;
    this.store.setIndexerStatus(true);
    const quietSeed = opts.forceQuietSeed ?? (!this.initialized && !this.store.hasIndexedFiles());
    let filesScanned = 0;
    let messagesInserted = 0;
    let chunksProcessed = 0;

    try {
      const files: Array<{ filePath: string; provider: TranscriptProvider }> = [
        ...listJsonlFiles(this.codexDir, 4).map((filePath) => ({ filePath, provider: "codex" as const })),
        ...listJsonlFiles(this.claudeDir, 2).map((filePath) => ({ filePath, provider: "claude" as const })),
      ];

      for (const { filePath, provider } of files) {
        try {
          const res = await this.scanFile(filePath, provider, quietSeed);
          if (res.scanned) filesScanned++;
          messagesInserted += res.inserted;
          chunksProcessed += res.chunks;
        } catch {
          // One unreadable/disappeared file never stalls other transcripts.
          continue;
        }
      }

      this.initialized = true;
      this.store.setIndexerStatus(false, this.nowFn());
      return { filesScanned, messagesInserted, quietSeed, chunksProcessed };
    } finally {
      this.running = false;
      this.store.setIndexerStatus(false);
    }
  }

  async scanFile(
    filePath: string,
    provider: TranscriptProvider,
    quietSeed: boolean,
  ): Promise<{ scanned: boolean; inserted: number; chunks: number }> {
    let fd: number;
    try {
      fd = fs.openSync(filePath, "r");
    } catch {
      return { scanned: false, inserted: 0, chunks: 0 };
    }

    let totalInserted = 0;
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

      const prefixLen = Math.min(HEAD_HASH_BYTES, fileSize);
      if (prefixLen > 0) {
        meta.headLen = prefixLen;
        meta.headHash = readPrefixHash(fd, prefixLen);
      }

      if (offset >= fileSize) {
        return { scanned: false, inserted: 0, chunks: 0 };
      }

      const readBuf = Buffer.allocUnsafe(Math.min(this.maxChunkBytes, Math.max(4096, fileSize - offset)));
      let carry = Buffer.alloc(0);
      let carryStartOffset = offset;
      let skippingOversized = false;

      while (offset < fileSize) {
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
            // Trailing partial line (may split a multi-byte UTF-8 sequence) -> carry into next chunk or leave unconsumed!
            const tail = chunk.subarray(cursor);
            if (skippingOversized) {
              // Keep skipping until newline arrives.
            } else if (carry.length + tail.length > this.maxLineBytes) {
              // Single line exceeds cap: discard buffer and wait for its terminating newline.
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
                  const msg = parseTranscriptRecord(
                    parsed as Record<string, unknown>,
                    provider,
                    meta,
                    filePath,
                    lineStartOffset,
                    this.nowFn(),
                  );
                  if (msg) batch.push(msg);
                }
              } catch {
                // Skip malformed JSON line without stalling the index.
              }
            }
          } else {
            // Line exceeds maxLineBytes cap -> skip safely.
            carry = Buffer.alloc(0);
          }

          committedOffset = lineEndOffset;
          carryStartOffset = lineEndOffset;
          cursor = nlIdx + 1;
        }

        offset += bytesRead;

        // Commit only up to `committedOffset` (the byte strictly after the last complete '\n').
        // Any partial UTF-8 trailing line remains unconsumed until completed on a later pass.
        if (committedOffset > (existing?.byte_offset ?? 0) || batch.length > 0 || committedOffset > 0) {
          if (committedOffset > 0) {
            const res = this.store.commitFileBatch(
              {
                path: filePath,
                provider,
                inode,
                byte_offset: committedOffset,
                file_size: fileSize,
                source_session_id: meta.sessionId ?? null,
                meta_json: JSON.stringify(meta),
              },
              batch,
              quietSeed,
              this.nowFn(),
            );
            totalInserted += res.inserted;
          }
        }

        chunks++;
        if (offset < fileSize) {
          await this.yieldFn();
        }
      }

      return { scanned: true, inserted: totalInserted, chunks };
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}
