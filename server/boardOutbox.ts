// Per-workstream advisory-board outbox ingestion (<cwd>/.agent-manager/board/outbox/).
// Watches and polls scoped non-symlink outbox directories, validates headers/workstream/seat/request,
// delegates to shared boardActions logic, and archives accepted files under outbox/done/.

import fs from "node:fs";
import path from "node:path";
import type { BoardMessageView, BoardReplyResponse, BoardTopicView, Snapshot } from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { boardOutboxReply, boardOutboxSummary, type BoardActionContext } from "./boardActions.ts";
import { RegistryError, type Registry } from "./registry.ts";

export const OUTBOX_REL_PARTS = [".agent-manager", "board", "outbox"] as const;
export const DONE_DIR_NAME = "done";
export const DEFAULT_OUTBOX_DEBOUNCE_MS = 150;
export const DEFAULT_OUTBOX_POLL_MS = 15_000;
const INCOMPLETE_RETRY_MS = 300;
const MAX_INCOMPLETE_RETRIES = 2;

const UUID_PART = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const REPLY_FILE_RE = new RegExp(`^(${UUID_PART})\\.md$`, "i");
const SUMMARY_FILE_RE = new RegExp(`^summary-(${UUID_PART})-(\\d{1,20})\\.md$`, "i");
const HEADER_LINE_RE = /^([a-zA-Z][a-zA-Z0-9_-]*)\s*:\s*(.*)$/;
const BLANK_LINE_RE = /\n[ \t]*\n/;

const REPLY_ALLOWED_HEADERS = new Set([
  "request",
  "seat",
  "stance",
  "topic",
  "workstream",
  "actor",
  "reply_to",
  "replyto",
]);
const SUMMARY_ALLOWED_HEADERS = new Set([
  "topic",
  "seat",
  "workstream",
  "actor",
  "reply_to",
  "replyto",
  "ts",
  "timestamp",
]);
const ALLOWED_STANCES = new Set(["held", "refined", "changed"]);

export interface OutboxTarget {
  cwd: string;
  realCwd: string;
  workstreamIds: string[];
}

export type OutboxFileClassification =
  | { kind: "reply"; requestId: string }
  | { kind: "summary"; topicId: string; ts: string }
  | { kind: "ignore" }
  | { kind: "invalid"; reason: string };

export type OutboxParsedContent =
  | { status: "incomplete"; reason: string }
  | { status: "invalid"; reason: string }
  | { status: "ok"; headers: Record<string, string>; body: string };

export type OutboxProcessResult =
  | { status: "accepted"; kind: "reply" | "summary"; messageId: string; archivedPath: string }
  | { status: "archived_existing"; kind: "reply" | "summary"; archivedPath: string }
  | { status: "incomplete"; reason: string }
  | { status: "ignored" }
  | { status: "missing" }
  | { status: "skipped_rejected" }
  | { status: "rejected"; reason: string };

export interface BoardOutboxWatcherOptions {
  registry: Registry;
  getActionContext: () => BoardActionContext;
  onReplyAccepted?: (result: BoardReplyResponse) => Promise<void> | void;
  onSummaryAccepted?: (result: { message: BoardMessageView; topic: BoardTopicView }) => Promise<void> | void;
  debounceMs?: number;
  pollMs?: number;
  onError?: (message: string) => void;
  now?: () => number;
}

export function outboxDirForCwd(cwd: string): string {
  return path.join(cwd, ...OUTBOX_REL_PARTS);
}

/** Classifies a single entry name inside `<cwd>/.agent-manager/board/outbox`. */
export function classifyOutboxFilename(filename: string): OutboxFileClassification {
  if (!filename || path.basename(filename) !== filename || filename.includes("\0")) {
    return { kind: "invalid", reason: "invalid path segment" };
  }
  if (
    filename === DONE_DIR_NAME ||
    filename.startsWith(".") ||
    filename.endsWith(".tmp") ||
    filename.endsWith(".part") ||
    filename.endsWith(".swp") ||
    filename.endsWith("~")
  ) {
    return { kind: "ignore" };
  }
  const replyMatch = filename.match(REPLY_FILE_RE);
  if (replyMatch) {
    return { kind: "reply", requestId: replyMatch[1]!.toLowerCase() };
  }
  const summaryMatch = filename.match(SUMMARY_FILE_RE);
  if (summaryMatch) {
    return { kind: "summary", topicId: summaryMatch[1]!.toLowerCase(), ts: summaryMatch[2]! };
  }
  if (!filename.toLowerCase().endsWith(".md")) {
    return { kind: "ignore" };
  }
  return { kind: "invalid", reason: `unrecognized outbox filename "${filename}"` };
}

/** Parses `key: value` header lines followed by a blank line and non-empty body. */
export function parseOutboxContent(raw: string, kind: "reply" | "summary"): OutboxParsedContent {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    return { status: "incomplete", reason: "empty file" };
  }
  const sep = normalized.match(BLANK_LINE_RE);
  if (!sep || sep.index === undefined) {
    return { status: "incomplete", reason: "waiting for blank line separator between headers and answer" };
  }
  const headerBlock = normalized.slice(0, sep.index);
  const body = normalized.slice(sep.index + sep[0].length).trim();
  if (!body) {
    return { status: "incomplete", reason: "empty body after blank line" };
  }

  const allowed = kind === "reply" ? REPLY_ALLOWED_HEADERS : SUMMARY_ALLOWED_HEADERS;
  const headers: Record<string, string> = {};
  for (const rawLine of headerBlock.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(HEADER_LINE_RE);
    if (!m) {
      return { status: "invalid", reason: `malformed header line "${line}"` };
    }
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if (!allowed.has(key)) {
      return { status: "invalid", reason: `unknown header "${key}"` };
    }
    if (Object.prototype.hasOwnProperty.call(headers, key)) {
      return { status: "invalid", reason: `duplicate header "${key}"` };
    }
    headers[key] = val;
  }

  if (kind === "reply") {
    if (!headers.request) return { status: "invalid", reason: "missing required header: request" };
    if (!headers.seat) return { status: "invalid", reason: "missing required header: seat" };
    if (headers.stance !== undefined && headers.stance !== "") {
      const stance = headers.stance.toLowerCase();
      if (!ALLOWED_STANCES.has(stance)) {
        return { status: "invalid", reason: `invalid stance "${headers.stance}" (expected held, refined, or changed)` };
      }
      headers.stance = stance;
    }
  } else {
    if (!headers.topic) return { status: "invalid", reason: "missing required header: topic" };
    if (!headers.seat) return { status: "invalid", reason: "missing required header: seat" };
  }

  return { status: "ok", headers, body };
}

function assertRealDirectory(dirPath: string): fs.Stats {
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink()) {
    throw new RegistryError(403, `symlink rejected at ${dirPath}`);
  }
  if (!st.isDirectory()) {
    throw new RegistryError(400, `expected directory at ${dirPath}`);
  }
  return st;
}

/**
 * Validates `<cwd>/.agent-manager/board/outbox` without following symlinks on any component
 * under `cwd`. Optionally creates missing directories one segment at a time.
 */
export function resolveSafeOutboxDir(
  cwd: string,
  createIfMissing: boolean,
): { cwd: string; realCwd: string; outboxDir: string; realOutboxDir: string } {
  assertRealDirectory(cwd);
  const realCwd = fs.realpathSync(cwd);

  let cur = cwd;
  for (const part of OUTBOX_REL_PARTS) {
    const next = path.join(cur, part);
    let exists = false;
    try {
      assertRealDirectory(next);
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (!createIfMissing) throw err;
        fs.mkdirSync(next, { mode: 0o755 });
        assertRealDirectory(next);
        exists = true;
      } else {
        throw err;
      }
    }
    if (exists) {
      const realNext = fs.realpathSync(next);
      if (!realNext.startsWith(realCwd + path.sep)) {
        throw new RegistryError(403, `path escapes workstream cwd: ${next}`);
      }
    }
    cur = next;
  }

  const realOutboxDir = fs.realpathSync(cur);
  if (!realOutboxDir.startsWith(realCwd + path.sep)) {
    throw new RegistryError(403, `outbox escapes workstream cwd: ${cur}`);
  }
  return { cwd, realCwd, outboxDir: cur, realOutboxDir };
}

function ensureSafeDoneDir(outboxDir: string, realOutboxDir: string): string {
  const doneDir = path.join(outboxDir, DONE_DIR_NAME);
  try {
    assertRealDirectory(doneDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      fs.mkdirSync(doneDir, { mode: 0o755 });
      assertRealDirectory(doneDir);
    } else {
      throw err;
    }
  }
  const realDone = fs.realpathSync(doneDir);
  if (realDone !== path.join(realOutboxDir, DONE_DIR_NAME)) {
    throw new RegistryError(403, `done directory escapes outbox: ${doneDir}`);
  }
  return doneDir;
}

function readSafeFile(
  outboxDir: string,
  realOutboxDir: string,
  filename: string,
): { content: string; sig: string } {
  if (path.basename(filename) !== filename || filename.includes("..") || filename.includes("/") || filename.includes("\\")) {
    throw new RegistryError(403, `unsafe outbox filename "${filename}"`);
  }
  const filePath = path.join(outboxDir, filename);
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink()) {
    throw new RegistryError(403, `symlink rejected at outbox file "${filename}"`);
  }
  if (!st.isFile()) {
    throw new RegistryError(400, `outbox entry "${filename}" is not a regular file`);
  }
  const realFile = fs.realpathSync(filePath);
  if (realFile !== path.join(realOutboxDir, filename)) {
    throw new RegistryError(403, `outbox file "${filename}" resolves outside outbox`);
  }
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new RegistryError(400, `outbox entry "${filename}" is not a regular file`);
    }
    const content = fs.readFileSync(fd, "utf8");
    return { content, sig: `${fdStat.size}:${Math.trunc(fdStat.mtimeMs)}` };
  } finally {
    fs.closeSync(fd);
  }
}

function doneFileExists(doneDir: string, filename: string): boolean {
  try {
    fs.lstatSync(path.join(doneDir, filename));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    return true;
  }
}

function archiveFileToDone(
  outboxDir: string,
  realOutboxDir: string,
  filename: string,
  now: number,
): string {
  const doneDir = ensureSafeDoneDir(outboxDir, realOutboxDir);
  const srcPath = path.join(outboxDir, filename);
  const st = fs.lstatSync(srcPath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new RegistryError(403, `refusing to archive non-regular or symlinked file "${filename}"`);
  }
  let destName = filename;
  if (doneFileExists(doneDir, destName)) {
    const ext = path.extname(filename);
    const stem = path.basename(filename, ext);
    let n = 0;
    do {
      const suffix = n === 0 ? `${now}` : `${now}-${n}`;
      destName = `${stem}-${suffix}${ext}`;
      n++;
    } while (doneFileExists(doneDir, destName));
  }
  const destPath = path.join(doneDir, destName);
  fs.renameSync(srcPath, destPath);
  return destPath;
}

function isExistingRealDirectory(dirPath: string): boolean {
  try {
    assertRealDirectory(dirPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Collects unique existing non-symlink workstream cwds for boards in this snapshot/registry,
 * grouping workstream IDs when multiple workstreams share the same cwd.
 */
export function collectOutboxTargets(snapshot: Snapshot, registry: Registry): OutboxTarget[] {
  const boards = registry.boards.listBoards();
  if (boards.length === 0) return [];

  const workstreams = snapshot.workstreams ?? [];
  const wsById = new Map(workstreams.map((w) => [w.id, w]));
  const places = placeIndex(
    snapshot.agents,
    workstreams,
    snapshot.ideas ?? [],
    snapshot.boardSeats ?? [],
  );

  const byRealCwd = new Map<string, { cwd: string; realCwd: string; workstreamIds: Set<string> }>();

  const addCwd = (cwd: string | null | undefined, wsId: string) => {
    if (!cwd || !isExistingRealDirectory(cwd)) return;
    let realCwd: string;
    try {
      realCwd = fs.realpathSync(cwd);
    } catch {
      return;
    }
    const existing = byRealCwd.get(realCwd);
    if (existing) {
      existing.workstreamIds.add(wsId);
    } else {
      byRealCwd.set(realCwd, { cwd, realCwd, workstreamIds: new Set([wsId]) });
    }
  };

  for (const b of boards) {
    const wsId = b.workstreamId;
    const ws = wsById.get(wsId) ?? registry.getWorkstream(wsId);
    const mainId = ws && "mainId" in ws ? ws.mainId : ws?.main_agent_id ?? null;
    if (mainId) {
      const mainAgent = snapshot.agents.find((a) => a.id === mainId);
      addCwd(mainAgent?.projects[0] ?? registry.get(mainId)?.cwd ?? null, wsId);
    }
    for (const m of places.members(wsId)) {
      addCwd(m.projects[0] ?? null, wsId);
    }
    for (const seat of registry.boards.listSeats(b.id)) {
      if (seat.agent_id) addCwd(registry.get(seat.agent_id)?.cwd ?? null, wsId);
    }
  }

  return [...byRealCwd.values()].map((entry) => ({
    cwd: entry.cwd,
    realCwd: entry.realCwd,
    workstreamIds: [...entry.workstreamIds],
  }));
}

interface WatchedOutbox {
  cwd: string;
  realCwd: string;
  outboxDir: string;
  realOutboxDir: string;
  workstreamIds: Set<string>;
  watcher: fs.FSWatcher | null;
}

/**
 * Watches and polls `<cwd>/.agent-manager/board/outbox` across all workstreams with boards.
 * Accounts for workstreams sharing a cwd, duplicate fs events, incomplete writes, and symlinks.
 */
export class BoardOutboxWatcher {
  private readonly registry: Registry;
  private readonly getActionContext: () => BoardActionContext;
  private readonly onReplyAccepted?: (result: BoardReplyResponse) => Promise<void> | void;
  private readonly onSummaryAccepted?: (result: { message: BoardMessageView; topic: BoardTopicView }) => Promise<void> | void;
  private readonly debounceMs: number;
  private readonly pollMs: number;
  private readonly onError: (message: string) => void;
  private readonly now: () => number;

  private readonly watched = new Map<string, WatchedOutbox>();
  private readonly fileQueues = new Map<string, Promise<unknown>>();
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly incompleteRetries = new Map<string, number>();
  private readonly rejectedSignatures = new Map<string, string>();
  private pollTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(opts: BoardOutboxWatcherOptions) {
    this.registry = opts.registry;
    this.getActionContext = opts.getActionContext;
    this.onReplyAccepted = opts.onReplyAccepted;
    this.onSummaryAccepted = opts.onSummaryAccepted;
    this.debounceMs = opts.debounceMs ?? DEFAULT_OUTBOX_DEBOUNCE_MS;
    this.pollMs = opts.pollMs ?? DEFAULT_OUTBOX_POLL_MS;
    this.onError = opts.onError ?? ((msg) => console.error(`board outbox: ${msg}`));
    this.now = opts.now ?? (() => Date.now());
  }

  start(): void {
    this.stopped = false;
    if (this.pollTimer || this.pollMs <= 0) return;
    this.pollTimer = setInterval(() => {
      void this.scanAll();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const entry of this.watched.values()) {
      entry.watcher?.close();
      entry.watcher = null;
    }
    this.watched.clear();
    this.incompleteRetries.clear();
  }

  /** Updates the active outbox watch set from current workstream targets and scans newly added directories. */
  async syncTargets(targets: OutboxTarget[]): Promise<void> {
    if (this.stopped) return;
    const nextKeys = new Set(targets.map((t) => t.realCwd));

    for (const [realCwd, existing] of this.watched) {
      if (!nextKeys.has(realCwd)) {
        existing.watcher?.close();
        this.watched.delete(realCwd);
      }
    }

    const newlyAdded: WatchedOutbox[] = [];
    for (const target of targets) {
      const existing = this.watched.get(target.realCwd);
      if (existing) {
        existing.workstreamIds = new Set(target.workstreamIds);
        if (!existing.watcher) {
          this.attachFsWatch(existing);
        }
        continue;
      }

      try {
        const safe = resolveSafeOutboxDir(target.cwd, true);
        const entry: WatchedOutbox = {
          cwd: safe.cwd,
          realCwd: safe.realCwd,
          outboxDir: safe.outboxDir,
          realOutboxDir: safe.realOutboxDir,
          workstreamIds: new Set(target.workstreamIds),
          watcher: null,
        };
        this.attachFsWatch(entry);
        this.watched.set(safe.realCwd, entry);
        newlyAdded.push(entry);
      } catch (err) {
        this.onError(`cannot watch outbox for ${target.cwd}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const entry of newlyAdded) {
      await this.scanEntry(entry);
    }
  }

  private attachFsWatch(entry: WatchedOutbox): void {
    if (this.stopped) return;
    try {
      const watcher = fs.watch(entry.outboxDir, { persistent: false }, (_eventType, rawName) => {
        if (this.stopped) return;
        const name = rawName ? rawName.toString() : "";
        if (!name) {
          this.scheduleDirScan(entry);
          return;
        }
        const cls = classifyOutboxFilename(name);
        if (cls.kind === "ignore") return;
        this.incompleteRetries.delete(`${entry.realOutboxDir}/${name}`);
        this.scheduleFileProcess(entry, name, this.debounceMs);
      });
      watcher.on("error", (err) => {
        this.onError(`watcher error on ${entry.outboxDir}: ${err.message}`);
        watcher.close();
        if (entry.watcher === watcher) entry.watcher = null;
      });
      entry.watcher = watcher;
    } catch (err) {
      this.onError(`fs.watch failed on ${entry.outboxDir}: ${err instanceof Error ? err.message : String(err)}`);
      entry.watcher = null;
    }
  }

  private scheduleDirScan(entry: WatchedOutbox): void {
    const key = `dir:${entry.realOutboxDir}`;
    const prev = this.debounceTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (!this.stopped) void this.scanEntry(entry);
    }, this.debounceMs);
    timer.unref?.();
    this.debounceTimers.set(key, timer);
  }

  private scheduleFileProcess(entry: WatchedOutbox, filename: string, delayMs: number): void {
    const key = `${entry.realOutboxDir}/${filename}`;
    const prev = this.debounceTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);
      if (!this.stopped) void this.processWatchedFile(entry, filename);
    }, delayMs);
    timer.unref?.();
    this.debounceTimers.set(key, timer);
  }

  async scanAll(): Promise<void> {
    if (this.stopped) return;
    for (const entry of [...this.watched.values()]) {
      if (!entry.watcher) {
        try {
          resolveSafeOutboxDir(entry.cwd, false);
          this.attachFsWatch(entry);
        } catch {
          // Directory missing or unsafe; processEntry handles safely.
        }
      }
      await this.scanEntry(entry);
    }
  }

  async scanDir(cwd: string): Promise<void> {
    let realCwd: string;
    try {
      realCwd = fs.realpathSync(cwd);
    } catch {
      return;
    }
    const entry = this.watched.get(realCwd);
    if (!entry) return;
    await this.scanEntry(entry);
  }

  private async scanEntry(entry: WatchedOutbox): Promise<void> {
    let names: string[];
    try {
      const safe = resolveSafeOutboxDir(entry.cwd, false);
      if (safe.realOutboxDir !== entry.realOutboxDir) {
        this.onError(`outbox path changed unexpectedly for ${entry.cwd}`);
        return;
      }
      names = fs.readdirSync(entry.outboxDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        this.onError(`scan failed for ${entry.outboxDir}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    for (const name of names.sort()) {
      if (this.stopped) return;
      const cls = classifyOutboxFilename(name);
      if (cls.kind === "ignore") continue;
      await this.processWatchedFile(entry, name);
    }
  }

  /** Processes a single file in a watched `cwd` (usable directly in tests or via watcher/poll). */
  processFile(cwd: string, filename: string): Promise<OutboxProcessResult> {
    let realCwd: string;
    try {
      realCwd = fs.realpathSync(cwd);
    } catch (err) {
      return Promise.resolve({
        status: "rejected",
        reason: err instanceof Error ? err.message : `cannot resolve cwd: ${cwd}`,
      });
    }
    const entry = this.watched.get(realCwd);
    if (!entry) {
      return Promise.resolve({ status: "rejected", reason: `unwatched cwd: ${cwd}` });
    }
    return this.processWatchedFile(entry, filename);
  }

  private processWatchedFile(entry: WatchedOutbox, filename: string): Promise<OutboxProcessResult> {
    const lockKey = `${entry.realOutboxDir}/${filename}`;
    const prev = this.fileQueues.get(lockKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(() => this.processFileLocked(entry, filename, lockKey));
    const tail = next.catch(() => undefined);
    this.fileQueues.set(lockKey, tail);
    return next.finally(() => {
      if (this.fileQueues.get(lockKey) === tail) this.fileQueues.delete(lockKey);
    });
  }

  private async processFileLocked(
    entry: WatchedOutbox,
    filename: string,
    lockKey: string,
  ): Promise<OutboxProcessResult> {
    const cls = classifyOutboxFilename(filename);
    if (cls.kind === "ignore") return { status: "ignored" };

    let content: string;
    let sig: string;
    try {
      const safe = resolveSafeOutboxDir(entry.cwd, false);
      const read = readSafeFile(safe.outboxDir, safe.realOutboxDir, filename);
      content = read.content;
      sig = read.sig;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        this.incompleteRetries.delete(lockKey);
        this.rejectedSignatures.delete(lockKey);
        return { status: "missing" };
      }
      const reason = err instanceof Error ? err.message : String(err);
      this.reportRejectedOnce(lockKey, `unsafe:${reason}`, filename, reason);
      return { status: "rejected", reason };
    }

    if (this.rejectedSignatures.get(lockKey) === sig) {
      return { status: "skipped_rejected" };
    }

    if (cls.kind === "invalid") {
      this.reportRejectedOnce(lockKey, sig, filename, cls.reason);
      return { status: "rejected", reason: cls.reason };
    }

    const parsed = parseOutboxContent(content, cls.kind);
    if (parsed.status === "incomplete") {
      const retries = this.incompleteRetries.get(lockKey) ?? 0;
      if (!this.stopped && retries < MAX_INCOMPLETE_RETRIES) {
        this.incompleteRetries.set(lockKey, retries + 1);
        this.scheduleFileProcess(entry, filename, INCOMPLETE_RETRY_MS);
      }
      return { status: "incomplete", reason: parsed.reason };
    }
    this.incompleteRetries.delete(lockKey);

    if (parsed.status === "invalid") {
      this.reportRejectedOnce(lockKey, sig, filename, parsed.reason);
      return { status: "rejected", reason: parsed.reason };
    }

    const now = this.now();
    const ctx = this.getActionContext();
    const store = ctx.boardStore ?? this.registry.boards;
    const { headers, body } = parsed;

    if (cls.kind === "reply") {
      if (headers.request!.toLowerCase() !== cls.requestId) {
        const reason = `request header "${headers.request}" does not match filename "${filename}"`;
        this.reportRejectedOnce(lockKey, sig, filename, reason);
        return { status: "rejected", reason };
      }

      // Crash-recovery check: if DB already recorded this exact outbox file and done/ lacks it, archive without re-posting.
      const existingReq = store.getRequest(cls.requestId);
      if (existingReq) {
        const receipt = store.getOutboxReceipt(existingReq.boardId, filename);
        if (receipt) {
          const doneDir = ensureSafeDoneDir(entry.outboxDir, entry.realOutboxDir);
          if (!doneFileExists(doneDir, filename)) {
            const archivedPath = archiveFileToDone(entry.outboxDir, entry.realOutboxDir, filename, now);
            this.rejectedSignatures.delete(lockKey);
            return { status: "archived_existing", kind: "reply", archivedPath };
          }
          const reason = "duplicate outbox reply rejected (already processed and archived)";
          this.reportRejectedOnce(lockKey, sig, filename, reason);
          return { status: "rejected", reason };
        }
      }

      try {
        const result = boardOutboxReply(ctx, {
          allowedWorkstreamIds: entry.workstreamIds,
          filename,
          requestId: cls.requestId,
          seatName: headers.seat!,
          text: body,
          stance: headers.stance ?? null,
          topicId: headers.topic ?? null,
          workstreamId: headers.workstream ?? null,
          actor: headers.actor ?? null,
          replyToMessageId: headers.reply_to ?? headers.replyto ?? null,
        });
        const archivedPath = archiveFileToDone(entry.outboxDir, entry.realOutboxDir, filename, now);
        this.rejectedSignatures.delete(lockKey);
        await this.onReplyAccepted?.(result);
        return { status: "accepted", kind: "reply", messageId: result.message.id, archivedPath };
      } catch (err) {
        const reason = err instanceof RegistryError ? err.message : err instanceof Error ? err.message : String(err);
        this.reportRejectedOnce(lockKey, sig, filename, reason);
        return { status: "rejected", reason };
      }
    }

    // Summary ingestion (`summary-<topicId>-<ts>.md`).
    if (headers.topic!.toLowerCase() !== cls.topicId) {
      const reason = `topic header "${headers.topic}" does not match filename "${filename}"`;
      this.reportRejectedOnce(lockKey, sig, filename, reason);
      return { status: "rejected", reason };
    }

    const existingTopic = store.getTopic(cls.topicId);
    if (existingTopic) {
      const receipt = store.getOutboxReceipt(existingTopic.board_id, filename);
      if (receipt) {
        const doneDir = ensureSafeDoneDir(entry.outboxDir, entry.realOutboxDir);
        if (!doneFileExists(doneDir, filename)) {
          const archivedPath = archiveFileToDone(entry.outboxDir, entry.realOutboxDir, filename, now);
          this.rejectedSignatures.delete(lockKey);
          return { status: "archived_existing", kind: "summary", archivedPath };
        }
        const reason = "duplicate outbox summary rejected (already processed and archived)";
        this.reportRejectedOnce(lockKey, sig, filename, reason);
        return { status: "rejected", reason };
      }
    }

    try {
      const result = boardOutboxSummary(ctx, {
        allowedWorkstreamIds: entry.workstreamIds,
        filename,
        topicId: cls.topicId,
        seatName: headers.seat!,
        text: body,
        workstreamId: headers.workstream ?? null,
        actor: headers.actor ?? null,
        replyToMessageId: headers.reply_to ?? headers.replyto ?? null,
      });
      const archivedPath = archiveFileToDone(entry.outboxDir, entry.realOutboxDir, filename, now);
      this.rejectedSignatures.delete(lockKey);
      await this.onSummaryAccepted?.(result);
      return { status: "accepted", kind: "summary", messageId: result.message.id, archivedPath };
    } catch (err) {
      const reason = err instanceof RegistryError ? err.message : err instanceof Error ? err.message : String(err);
      this.reportRejectedOnce(lockKey, sig, filename, reason);
      return { status: "rejected", reason };
    }
  }

  private reportRejectedOnce(lockKey: string, sig: string, filename: string, reason: string): void {
    const prev = this.rejectedSignatures.get(lockKey);
    if (prev === sig) return;
    this.rejectedSignatures.set(lockKey, sig);
    this.onError(`rejected ${filename}: ${reason}`);
  }
}
