// Safe bounded experiment log reader (M4b).
//
// Local reads:
//   On EVERY read and rotation, revalidates root containment via lstatSync + realpathSync on
//   every path segment and inspects an opened file descriptor (O_RDONLY | O_NOFOLLOW | O_NONBLOCK
//   + fstatSync regular-file & dev/ino identity check), matching server/boardOutbox.ts safety.
//
// Remote reads:
//   SHIP DISABLED BY DEFAULT (`remoteEnabled` defaults to false; requires AM_REMOTE_LOGS_ENABLED=1).
//   Even when opted in, requires a verified structured non-shell SFTP transport under an approved
//   host + run root. Never interpolates paths into remote shell commands.

import fs from "node:fs";
import path from "node:path";
import type { RemoteHostsConfig } from "../shared/remoteHosts.ts";
import {
  EXPERIMENT_LOG_BOUNDS,
  parseMetricsJsonl,
  type ExperimentLogMetricsResponse,
  type ExperimentLogSourceView,
  type ExperimentLogTailResponse,
} from "../shared/experimentMetrics.ts";
import {
  findConfiguredRoot,
  isApprovedHostForWorkstream,
  validateRelativeLogPath,
  type ExperimentRootsConfig,
} from "./experimentRootsConfig.ts";
import { RegistryError } from "./registry.ts";

export interface RemoteLogTransportReadRequest {
  hostId: string;
  rootId: string;
  rootPath: string;
  relPath: string;
  maxBytes: number;
  timeoutMs: number;
}

export interface RemoteLogTransportReadResult {
  /** Raw bytes read (reader defensively clamps to maxBytes). */
  data: Uint8Array;
  fileSize: number;
  truncatedStart: boolean;
  mtimeMs?: number | null;
  inode?: string | number | null;
  /** Must explicitly confirm structured non-shell SFTP transport. */
  transport: "sftp";
}

export interface RemoteLogTransport {
  readonly protocol: "sftp";
  readFileTail(req: RemoteLogTransportReadRequest): Promise<RemoteLogTransportReadResult>;
}

export interface ExperimentLogReaderOptions {
  getRootsConfig: () => ExperimentRootsConfig;
  getRemoteHostsConfig?: () => RemoteHostsConfig | null;
  /** Remote log reads default strictly to FALSE (disabled by default). */
  remoteEnabled?: boolean;
  /** Optional structured non-shell SFTP transport (never used unless remoteEnabled === true). */
  remoteTransport?: RemoteLogTransport | null;
  maxReadBytes?: number;
  maxLineBytes?: number;
  maxDurationMs?: number;
  maxConcurrentReads?: number;
  maxMetricKeys?: number;
  maxMetricPoints?: number;
  now?: () => number;
  /** Optional test hook invoked while holding a concurrency slot (never used in production). */
  onReadStartForTest?: () => Promise<void> | void;
}

export interface LocalTargetValidation {
  exists: boolean;
  realRoot: string;
  realFile: string | null;
  inode: string | null;
  fileSize: number | null;
}

interface RawBoundedRead {
  data: Buffer;
  fileSize: number;
  truncatedStart: boolean;
  inode: string | null;
  mtimeMs: number | null;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const READ_CHUNK_BYTES = 16 * 1024;

function assertRealDirectory(dirPath: string, label: string): fs.Stats {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new RegistryError(404, `${label} does not exist`);
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new RegistryError(403, `symlink rejected at ${label}`);
  }
  if (!st.isDirectory()) {
    throw new RegistryError(400, `${label} is not a directory`);
  }
  return st;
}

function isWithinRoot(candidate: string, realRoot: string): boolean {
  return candidate.startsWith(realRoot + path.sep);
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character.
 */
export function truncateUtf8Line(line: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) {
    return { value: line, truncated: false };
  }
  const buf = Buffer.from(line, "utf8");
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) so we never cut mid-codepoint.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  // If we backed up onto a leading multi-byte byte whose full sequence doesn't fit, drop it too.
  if (end > 0) {
    const lead = buf[end - 1]!;
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end - 1 + seqLen > maxBytes) {
      end--;
    }
  }
  return { value: buf.subarray(0, Math.max(0, end)).toString("utf8"), truncated: true };
}

/**
 * Validates that a local relative path stays strictly inside `rootPath` (no symlinks on root,
 * any intermediate directory, or the leaf file) and—if the leaf exists—opens an fd with
 * O_NOFOLLOW | O_NONBLOCK and verifies via fstatSync that it is a regular file.
 */
export function validateLocalLogTarget(
  rootPath: string,
  relPath: string,
  allowMissingLeaf: boolean,
): LocalTargetValidation {
  const relCheck = validateRelativeLogPath(relPath);
  if (!relCheck.ok) {
    throw new RegistryError(400, relCheck.reason);
  }

  assertRealDirectory(rootPath, "configured run root");
  const realRoot = fs.realpathSync(rootPath);

  let cur = realRoot;
  const segments = relCheck.segments;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const next = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (allowMissingLeaf) {
          return { exists: false, realRoot, realFile: null, inode: null, fileSize: null };
        }
        throw err;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new RegistryError(403, `symlink rejected in log path segment "${seg}"`);
    }
    if (!st.isDirectory()) {
      throw new RegistryError(400, `path segment "${seg}" is not a directory`);
    }
    const realNext = fs.realpathSync(next);
    if (realNext !== next || !isWithinRoot(realNext, realRoot)) {
      throw new RegistryError(403, `log path segment "${seg}" escapes configured run root`);
    }
    cur = realNext;
  }

  const leaf = segments[segments.length - 1]!;
  const filePath = path.join(cur, leaf);
  let leafStat: fs.Stats;
  try {
    leafStat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT" && allowMissingLeaf) {
      return { exists: false, realRoot, realFile: null, inode: null, fileSize: null };
    }
    throw err;
  }
  if (leafStat.isSymbolicLink()) {
    throw new RegistryError(403, "symlink rejected at log file");
  }
  if (!leafStat.isFile()) {
    throw new RegistryError(400, "log target is not a regular file");
  }
  const realFile = fs.realpathSync(filePath);
  if (realFile !== filePath || !isWithinRoot(realFile, realRoot)) {
    throw new RegistryError(403, "log file resolves outside configured run root");
  }

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonBlock);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new RegistryError(403, "symlink rejected while opening log file");
    }
    throw err;
  }
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new RegistryError(400, "opened log target is not a regular file");
    }
    if (fdStat.dev !== leafStat.dev || fdStat.ino !== leafStat.ino) {
      throw new RegistryError(409, "log file rotated during validation; retry");
    }
    return {
      exists: true,
      realRoot,
      realFile,
      inode: String(fdStat.ino),
      fileSize: fdStat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function readLocalFileTailBounded(
  rootPath: string,
  relPath: string,
  maxBytes: number,
  deadlineMs: number,
  now: () => number,
): RawBoundedRead | { missing: true } {
  const relCheck = validateRelativeLogPath(relPath);
  if (!relCheck.ok) {
    throw new RegistryError(400, relCheck.reason);
  }

  assertRealDirectory(rootPath, "configured run root");
  const realRoot = fs.realpathSync(rootPath);

  let cur = realRoot;
  const segments = relCheck.segments;
  for (let i = 0; i < segments.length - 1; i++) {
    if (now() > deadlineMs) {
      throw new RegistryError(504, "experiment log read exceeded duration budget");
    }
    const seg = segments[i]!;
    const next = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { missing: true };
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new RegistryError(403, `symlink rejected in log path segment "${seg}"`);
    }
    if (!st.isDirectory()) {
      throw new RegistryError(400, `path segment "${seg}" is not a directory`);
    }
    const realNext = fs.realpathSync(next);
    if (realNext !== next || !isWithinRoot(realNext, realRoot)) {
      throw new RegistryError(403, `log path segment "${seg}" escapes configured run root`);
    }
    cur = realNext;
  }

  const leaf = segments[segments.length - 1]!;
  const filePath = path.join(cur, leaf);
  let leafStat: fs.Stats;
  try {
    leafStat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { missing: true };
    }
    throw err;
  }
  if (leafStat.isSymbolicLink()) {
    throw new RegistryError(403, "symlink rejected at log file");
  }
  if (!leafStat.isFile()) {
    throw new RegistryError(400, "log target is not a regular file");
  }
  const realFile = fs.realpathSync(filePath);
  if (realFile !== filePath || !isWithinRoot(realFile, realRoot)) {
    throw new RegistryError(403, "log file resolves outside configured run root");
  }

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow | nonBlock);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { missing: true };
    if (code === "ELOOP") {
      throw new RegistryError(403, "symlink rejected while opening log file");
    }
    throw err;
  }

  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new RegistryError(400, "opened log target is not a regular file");
    }
    if (fdStat.dev !== leafStat.dev || fdStat.ino !== leafStat.ino) {
      throw new RegistryError(409, "log file rotated while opening; retry read");
    }

    const fileSize = fdStat.size;
    const startOffset = Math.max(0, fileSize - maxBytes);
    const toRead = Math.max(0, fileSize - startOffset);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      if (now() > deadlineMs) {
        throw new RegistryError(504, "experiment log read exceeded duration budget");
      }
      const chunkLen = Math.min(READ_CHUNK_BYTES, toRead - offset);
      const n = fs.readSync(fd, buf, offset, chunkLen, startOffset + offset);
      if (n <= 0) break;
      offset += n;
    }

    return {
      data: buf.subarray(0, offset),
      fileSize,
      truncatedStart: startOffset > 0,
      inode: String(fdStat.ino),
      mtimeMs: Math.trunc(fdStat.mtimeMs),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function formatBoundedTextTail(
  rawText: string,
  truncatedStart: boolean,
  maxLineBytes: number,
  deadlineMs: number,
  now: () => number,
): { text: string; lines: string[]; truncatedLines: number } {
  let text = rawText;
  if (truncatedStart) {
    const firstNl = text.indexOf("\n");
    if (firstNl >= 0) {
      text = text.slice(firstNl + 1);
    }
  }
  if (text.length === 0) {
    return { text: "", lines: [], truncatedLines: 0 };
  }
  const rawLines = text.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const boundedLines: string[] = [];
  let truncatedLines = 0;
  for (let i = 0; i < rawLines.length; i++) {
    if ((i & 63) === 0 && now() > deadlineMs) {
      throw new RegistryError(504, "experiment log read exceeded duration budget");
    }
    const rawLine = rawLines[i]!;
    const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const capped = truncateUtf8Line(clean, maxLineBytes);
    if (capped.truncated) truncatedLines++;
    boundedLines.push(capped.value);
  }
  return {
    text: boundedLines.join("\n"),
    lines: boundedLines,
    truncatedLines,
  };
}

export class ExperimentLogReader {
  private readonly getRootsConfig: () => ExperimentRootsConfig;
  private readonly getRemoteHostsConfig: () => RemoteHostsConfig | null;
  readonly remoteEnabled: boolean;
  private readonly remoteTransport: RemoteLogTransport | null;
  readonly maxReadBytes: number;
  readonly maxLineBytes: number;
  readonly maxDurationMs: number;
  readonly maxConcurrentReads: number;
  readonly maxMetricKeys: number;
  readonly maxMetricPoints: number;
  private readonly now: () => number;
  private readonly onReadStartForTest?: () => Promise<void> | void;

  private activeReads = 0;

  constructor(opts: ExperimentLogReaderOptions) {
    this.getRootsConfig = opts.getRootsConfig;
    this.getRemoteHostsConfig = opts.getRemoteHostsConfig ?? (() => null);
    this.remoteEnabled = opts.remoteEnabled === true;
    this.remoteTransport = opts.remoteTransport ?? null;
    this.maxReadBytes = Math.max(
      256,
      Math.min(EXPERIMENT_LOG_BOUNDS.maxReadBytes, Math.trunc(opts.maxReadBytes ?? EXPERIMENT_LOG_BOUNDS.maxReadBytes)),
    );
    this.maxLineBytes = Math.max(
      128,
      Math.min(EXPERIMENT_LOG_BOUNDS.maxLineBytes, Math.trunc(opts.maxLineBytes ?? EXPERIMENT_LOG_BOUNDS.maxLineBytes)),
    );
    this.maxDurationMs = Math.max(50, Math.trunc(opts.maxDurationMs ?? EXPERIMENT_LOG_BOUNDS.maxDurationMs));
    this.maxConcurrentReads = Math.max(1, Math.trunc(opts.maxConcurrentReads ?? EXPERIMENT_LOG_BOUNDS.maxConcurrentReads));
    this.maxMetricKeys = Math.max(
      1,
      Math.min(EXPERIMENT_LOG_BOUNDS.maxMetricKeys, Math.trunc(opts.maxMetricKeys ?? EXPERIMENT_LOG_BOUNDS.maxMetricKeys)),
    );
    this.maxMetricPoints = Math.max(
      1,
      Math.min(
        EXPERIMENT_LOG_BOUNDS.maxMetricPoints,
        Math.trunc(opts.maxMetricPoints ?? EXPERIMENT_LOG_BOUNDS.maxMetricPoints),
      ),
    );
    this.now = opts.now ?? (() => Date.now());
    this.onReadStartForTest = opts.onReadStartForTest;
  }

  activeReadCount(): number {
    return this.activeReads;
  }

  private clampRequestedBytes(requested?: number | null): number {
    if (requested === undefined || requested === null) return this.maxReadBytes;
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new RegistryError(400, "bytes must be a positive integer");
    }
    return Math.min(this.maxReadBytes, Math.max(1, Math.trunc(requested)));
  }

  private async readSourceBytes(
    source: ExperimentLogSourceView,
    maxBytes: number,
    deadlineMs: number,
  ): Promise<{ ok: true; raw: RawBoundedRead } | { ok: false; reason: string }> {
    const rootsConfig = this.getRootsConfig();
    const rootCheck = findConfiguredRoot(rootsConfig, source.workstreamId, source.rootId, source.hostId);
    if (!rootCheck.ok) {
      return { ok: false, reason: rootCheck.reason };
    }

    const relCheck = validateRelativeLogPath(source.relPath);
    if (!relCheck.ok) {
      throw new RegistryError(400, relCheck.reason);
    }

    if (source.hostId === "local") {
      const local = readLocalFileTailBounded(rootCheck.root.path, relCheck.value, maxBytes, deadlineMs, this.now);
      if ("missing" in local) {
        return { ok: false, reason: "experiment log file does not exist yet" };
      }
      return { ok: true, raw: local };
    }

    // Remote reads: DISABLED BY DEFAULT. Even when explicitly opted in, require approved M4a host
    // + verified structured non-shell SFTP transport (zero shell command interpolation).
    if (!this.remoteEnabled) {
      return {
        ok: false,
        reason: "remote experiment log reads are disabled by default (set AM_REMOTE_LOGS_ENABLED=1 to opt in)",
      };
    }

    const hostCheck = isApprovedHostForWorkstream(source.hostId, source.workstreamId, this.getRemoteHostsConfig());
    if (!hostCheck.ok) {
      return { ok: false, reason: hostCheck.reason };
    }

    if (!this.remoteTransport || this.remoteTransport.protocol !== "sftp") {
      return {
        ok: false,
        reason: "verified structured SFTP transport is unavailable for remote experiment log reads",
      };
    }

    const remainingMs = Math.max(1, deadlineMs - this.now());
    let timer: NodeJS.Timeout | null = null;
    try {
      const result = await Promise.race([
        this.remoteTransport.readFileTail({
          hostId: source.hostId,
          rootId: source.rootId,
          rootPath: rootCheck.root.path,
          relPath: relCheck.value,
          maxBytes,
          timeoutMs: remainingMs,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new RegistryError(504, "remote experiment log read exceeded duration budget"));
          }, remainingMs);
          timer.unref?.();
        }),
      ]);

      if (!result || result.transport !== "sftp") {
        return {
          ok: false,
          reason: "remote log transport did not satisfy the structured SFTP contract",
        };
      }

      const rawBuf = Buffer.from(result.data);
      const clamped = rawBuf.length > maxBytes ? rawBuf.subarray(rawBuf.length - maxBytes) : rawBuf;
      return {
        ok: true,
        raw: {
          data: clamped,
          fileSize: Math.max(clamped.length, Math.trunc(result.fileSize)),
          truncatedStart: result.truncatedStart || rawBuf.length > maxBytes,
          inode: result.inode !== undefined && result.inode !== null ? String(result.inode) : null,
          mtimeMs:
            typeof result.mtimeMs === "number" && Number.isFinite(result.mtimeMs)
              ? Math.trunc(result.mtimeMs)
              : null,
        },
      };
    } catch (err) {
      if (err instanceof RegistryError) throw err;
      return {
        ok: false,
        reason: `remote SFTP log read unavailable: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async withConcurrencySlot<T>(fn: (startedAt: number, deadlineMs: number) => Promise<T>): Promise<T> {
    if (this.activeReads >= this.maxConcurrentReads) {
      throw new RegistryError(429, `too many concurrent experiment log reads (max ${this.maxConcurrentReads})`);
    }
    this.activeReads++;
    try {
      const startedAt = this.now();
      const deadlineMs = startedAt + this.maxDurationMs;
      if (this.onReadStartForTest) {
        await this.onReadStartForTest();
      }
      if (this.now() > deadlineMs) {
        throw new RegistryError(504, "experiment log read exceeded duration budget");
      }
      return await fn(startedAt, deadlineMs);
    } finally {
      this.activeReads--;
    }
  }

  async readTail(
    source: ExperimentLogSourceView,
    opts: { bytes?: number | null } = {},
  ): Promise<ExperimentLogTailResponse> {
    const maxBytes = this.clampRequestedBytes(opts.bytes);
    return this.withConcurrencySlot(async (startedAt, deadlineMs) => {
      const loaded = await this.readSourceBytes(source, maxBytes, deadlineMs);
      if (!loaded.ok) {
        return {
          status: "unavailable",
          source,
          reason: loaded.reason,
          remoteLogsEnabled: this.remoteEnabled,
          readAt: startedAt,
        };
      }
      const rawText = utf8Decoder.decode(loaded.raw.data);
      const formatted = formatBoundedTextTail(
        rawText,
        loaded.raw.truncatedStart,
        this.maxLineBytes,
        deadlineMs,
        this.now,
      );
      return {
        status: "ok",
        source,
        contentType: "text/plain",
        text: formatted.text,
        lines: formatted.lines,
        bytesRead: loaded.raw.data.length,
        fileSize: loaded.raw.fileSize,
        truncatedStart: loaded.raw.truncatedStart,
        truncatedLines: formatted.truncatedLines,
        maxBytes,
        maxLineBytes: this.maxLineBytes,
        inode: loaded.raw.inode,
        mtimeMs: loaded.raw.mtimeMs,
        readAt: startedAt,
      };
    });
  }

  async readMetrics(
    source: ExperimentLogSourceView,
    opts: { runId?: string | null; bytes?: number | null } = {},
  ): Promise<ExperimentLogMetricsResponse> {
    const maxBytes = this.clampRequestedBytes(opts.bytes);
    return this.withConcurrencySlot(async (startedAt, deadlineMs) => {
      const loaded = await this.readSourceBytes(source, maxBytes, deadlineMs);
      if (!loaded.ok) {
        return {
          status: "unavailable",
          source,
          reason: loaded.reason,
          remoteLogsEnabled: this.remoteEnabled,
          readAt: startedAt,
        };
      }
      const rawText = utf8Decoder.decode(loaded.raw.data);
      const parsed = parseMetricsJsonl(rawText, {
        truncatedStart: loaded.raw.truncatedStart,
        runId: opts.runId ?? null,
        maxLineBytes: this.maxLineBytes,
        maxMetricKeys: this.maxMetricKeys,
        maxMetricPoints: this.maxMetricPoints,
      });
      if (this.now() > deadlineMs) {
        throw new RegistryError(504, "experiment log read exceeded duration budget");
      }
      return {
        status: "ok",
        source,
        parsed,
        bytesRead: loaded.raw.data.length,
        fileSize: loaded.raw.fileSize,
        truncatedStart: loaded.raw.truncatedStart,
        maxBytes,
        inode: loaded.raw.inode,
        mtimeMs: loaded.raw.mtimeMs,
        readAt: startedAt,
      };
    });
  }
}
