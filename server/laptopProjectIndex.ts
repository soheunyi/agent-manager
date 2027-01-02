// Persistent laptop-local trusted project binding index for offline fallback restarts.
//
// Captures only stable project ID, display name, canonical selected root, and local
// Research Map / Project History locations from trusted local bindings before registry
// suspension. Never stores note text, agent authority, or secret material, never writes
// to registry.db, and never scans the home directory to discover projects.
//
// Exposed list()/get() results are structurally compatible with the Phase 5 fallback
// backend's injected project index without coupling to that branch.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { historyFolder, mapPath, projectRoot } from "./researchMap.ts";

const execFileAsync = promisify(execFile);

const SCHEMA_VERSION = 1 as const;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_PROJECTS = 1000;
const MAX_NAME_LENGTH = 200;
const HEX64 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_GENERATION_ID = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,127}$/;
/** macOS open(2) flag equivalent to flock(2) exclusive lock, released automatically on process death. */
const O_EXLOCK = 0x20;

const TOP_LEVEL_KEYS = new Set(["schemaVersion", "scope", "generation", "sourceGeneration", "capturedAt", "projects", "revision"]);
const SCOPE_KEYS = new Set(["machineId", "profileDir", "profileGeneration"]);
const PROJECT_KEYS = new Set(["projectId", "name", "root", "notePath", "historyPath"]);

export type LaptopProjectIndexErrorCode =
  | "stale_write" | "unsafe_path" | "scope_mismatch" | "corrupt_index"
  | "not_found" | "lock_timeout" | "invalid_input" | "suspended_registry";

export class LaptopProjectIndexError extends Error {
  readonly code: LaptopProjectIndexErrorCode;
  constructor(code: LaptopProjectIndexErrorCode, message: string) {
    super(message);
    this.name = "LaptopProjectIndexError";
    this.code = code;
  }
}

export interface LaptopProjectIndexScope { readonly machineId: string; readonly profileDir: string; readonly profileGeneration: string }
export interface LaptopProjectBinding { readonly projectId: string; readonly name: string; readonly root: string; readonly notePath: string; readonly historyPath: string | null }
export interface TrustedProjectBindingInput { readonly projectId: string; readonly name?: string; readonly root: string }
export type SkippedBindingReason =
  | "invalid-id" | "invalid-name" | "invalid-root" | "missing-root"
  | "replaced-root" | "unsafe-note-location" | "replaced-history" | "duplicate-id";
export interface SkippedProjectBinding { readonly projectId: string; readonly reason: SkippedBindingReason }
export interface LaptopProjectRootStatus {
  readonly status: "ready" | "missing" | "replaced" | "invalid"; readonly projectId: string; readonly root: string;
  readonly reason?: string; readonly notePath?: string; readonly historyPath?: string | null; readonly historyUnavailableReason?: string;
}
export interface LaptopProjectIndex {
  readonly scope: LaptopProjectIndexScope; readonly generation: number; readonly sourceGeneration: number;
  readonly revision: string; readonly capturedAt: number;
  list(): readonly LaptopProjectBinding[];
  get(projectId: string): LaptopProjectBinding | null;
  inspectRoot(projectId: string): Promise<LaptopProjectRootStatus>;
  verifyAll(): Promise<{ readonly ready: readonly LaptopProjectBinding[]; readonly unavailable: readonly LaptopProjectRootStatus[] }>;
}
export interface CaptureFromRegistryOptions { readonly home: string; readonly registryPath?: string; readonly expectedUid?: number }
export interface SaveLaptopProjectIndexOptions {
  readonly home: string; readonly scope: LaptopProjectIndexScope; readonly entries: readonly LaptopProjectBinding[];
  readonly expectedGeneration: number; readonly expectedRevision?: string; readonly sourceGeneration: number;
  readonly capturedAt?: number; readonly lockWaitMs?: number; readonly expectedUid?: number;
  readonly beforeRename?: (tempFile: string) => void | Promise<void>;
}
export interface SaveLaptopProjectIndexResult { readonly index: LaptopProjectIndex; readonly filePath: string }
export interface CaptureAndSaveOptions {
  readonly home: string; readonly scope: LaptopProjectIndexScope;
  readonly source:
    | { readonly kind: "registry"; readonly registryPath?: string }
    | { readonly kind: "bindings"; readonly bindings: readonly TrustedProjectBindingInput[] };
  readonly expectedGeneration: number; readonly expectedRevision?: string; readonly sourceGeneration: number;
  readonly capturedAt?: number; readonly lockWaitMs?: number; readonly expectedUid?: number;
  readonly beforeRename?: (tempFile: string) => void | Promise<void>;
}
export interface CaptureAndSaveResult { readonly index: LaptopProjectIndex; readonly skipped: readonly SkippedProjectBinding[]; readonly filePath: string }
export interface LoadLaptopProjectIndexOptions { readonly home: string; readonly expectedScope: LaptopProjectIndexScope; readonly minGeneration?: number; readonly expectedUid?: number }

interface PersistedPayload {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly scope: LaptopProjectIndexScope;
  readonly generation: number;
  readonly sourceGeneration: number;
  readonly capturedAt: number;
  readonly projects: readonly LaptopProjectBinding[];
}

interface PersistedFile extends PersistedPayload {
  readonly revision: string;
}

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException)?.code;
const isMissing = (err: unknown): boolean => codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInside = (file: string, folder: string): boolean => file.startsWith(folder + path.sep);
const validId = (v: unknown): v is string => typeof v === "string" && SAFE_ID.test(v) && !v.includes("..");
const validGenerationId = (v: unknown): v is string => typeof v === "string" && SAFE_GENERATION_ID.test(v) && !v.includes("..");
const validAbsPath = (v: unknown): v is string => typeof v === "string" && path.isAbsolute(v) && !v.includes("\0");
const validDisplayName = (v: unknown): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= MAX_NAME_LENGTH && !/[\x00-\x1f\x7f]/.test(v);

function resolveUid(expectedUid?: number): number {
  const uid = expectedUid ?? process.getuid?.();
  if (typeof uid !== "number" || !Number.isInteger(uid) || uid < 0) {
    throw new LaptopProjectIndexError("unsafe_path", "Unable to determine expected local owner UID");
  }
  return uid;
}

function checkExactKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  const keys = Object.keys(obj);
  if (keys.length !== allowed.size || keys.some((k) => !allowed.has(k))) {
    throw new LaptopProjectIndexError("corrupt_index", `Unexpected or missing fields in ${label}`);
  }
}

function canonicalHome(home: string): string {
  if (!validAbsPath(home)) throw new LaptopProjectIndexError("invalid_input", "home must be an absolute path");
  try { return realpathSync.native(home); } catch {
    throw new LaptopProjectIndexError("unsafe_path", "home directory does not exist or cannot be resolved");
  }
}

/** Returns the private on-disk location for this profile's laptop project index. */
export function laptopProjectIndexPath(home: string): string {
  return path.join(canonicalHome(home), ".config", "agent-manager", "fallback", "project-index.json");
}

function validateScope(scope: LaptopProjectIndexScope, realHome: string): LaptopProjectIndexScope {
  const expectedProfileDir = path.join(realHome, ".config", "agent-manager");
  if (!validId(scope.machineId)) throw new LaptopProjectIndexError("invalid_input", "Invalid machineId in index scope");
  if (scope.profileDir !== expectedProfileDir) {
    throw new LaptopProjectIndexError("scope_mismatch", "Index scope profileDir does not match this laptop profile");
  }
  if (!validGenerationId(scope.profileGeneration)) throw new LaptopProjectIndexError("invalid_input", "Invalid profileGeneration in index scope");
  return Object.freeze({ machineId: scope.machineId, profileDir: scope.profileDir, profileGeneration: scope.profileGeneration });
}

function checkDir(dir: string, mask: number, uid: number, label: string) {
  let st;
  try { st = lstatSync(dir); } catch (err) {
    if (isMissing(err)) throw new LaptopProjectIndexError("not_found", `Missing ${label} directory`);
    throw err;
  }
  if (!st.isDirectory()) throw new LaptopProjectIndexError("unsafe_path", `${label} is a symbolic link or not a directory`);
  if (st.uid !== uid) throw new LaptopProjectIndexError("unsafe_path", `Unsafe ${label} owner`);
  if (st.mode & mask) throw new LaptopProjectIndexError("unsafe_path", `Unsafe ${label} permissions`);
  return st;
}

function ensurePrivateDir(dir: string, mask: number, uid: number, label: string) {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (err) {
    if (codeOf(err) !== "EEXIST") throw err;
  }
  return checkDir(dir, mask, uid, label);
}

function checkPrivateFile(file: string, uid: number, label: string, maxBytes?: number) {
  let st;
  try { st = lstatSync(file); } catch (err) {
    if (isMissing(err)) throw new LaptopProjectIndexError("not_found", `Missing ${label} file`);
    throw err;
  }
  if (!st.isFile() || st.nlink !== 1) throw new LaptopProjectIndexError("unsafe_path", `${label} is a link or not a regular file`);
  if (st.uid !== uid) throw new LaptopProjectIndexError("unsafe_path", `Unsafe ${label} owner`);
  if (st.mode & 0o077) throw new LaptopProjectIndexError("unsafe_path", `Unsafe ${label} permissions`);
  if (maxBytes !== undefined && (st.size <= 0 || st.size > maxBytes)) throw new LaptopProjectIndexError("corrupt_index", `Unexpected ${label} file size`);
  return st;
}

function readPrivateFileNoFollow(file: string, uid: number, label: string, maxBytes: number): Buffer {
  const lst = checkPrivateFile(file, uid, label, maxBytes);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (err) {
    if (codeOf(err) === "ELOOP") throw new LaptopProjectIndexError("unsafe_path", `${label} is a symbolic link`);
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1 || fst.uid !== uid || fst.mode & 0o077 || fst.ino !== lst.ino || fst.dev !== lst.dev) {
      throw new LaptopProjectIndexError("unsafe_path", `${label} changed or has unsafe permissions`);
    }
    if (fst.size <= 0 || fst.size > maxBytes) throw new LaptopProjectIndexError("corrupt_index", `Unexpected ${label} file size`);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

const computeRevision = (payload: PersistedPayload): string => createHash("sha256").update(JSON.stringify(payload)).digest("hex");

function assertSafeBoundRoot(root: string, realHome: string): void {
  if (!validAbsPath(root) || root === realHome || root === path.sep || isInside(realHome, root)) {
    throw new LaptopProjectIndexError("corrupt_index", "Stored project root is not a valid project folder");
  }
}

function validateStoredBinding(raw: unknown, realHome?: string): LaptopProjectBinding {
  if (!isRecord(raw)) throw new LaptopProjectIndexError("corrupt_index", "Project binding must be an object");
  checkExactKeys(raw, PROJECT_KEYS, "project binding");
  const { projectId, name, root, notePath, historyPath } = raw;
  if (!validId(projectId)) throw new LaptopProjectIndexError("corrupt_index", "Invalid projectId in persisted index");
  if (!validDisplayName(name)) throw new LaptopProjectIndexError("corrupt_index", `Invalid display name for ${projectId}`);
  if (!validAbsPath(root)) throw new LaptopProjectIndexError("corrupt_index", `Invalid root for ${projectId}`);
  if (!validAbsPath(notePath)) throw new LaptopProjectIndexError("corrupt_index", `Invalid notePath for ${projectId}`);
  if (realHome !== undefined) {
    assertSafeBoundRoot(root, realHome);
    if (notePath !== mapPath(root, realHome)) {
      throw new LaptopProjectIndexError("corrupt_index", `notePath does not match canonical Research Map path for ${projectId}`);
    }
  }
  if (historyPath !== null && historyPath !== path.join(root, "project-history")) {
    throw new LaptopProjectIndexError("corrupt_index", `historyPath does not match project root for ${projectId}`);
  }
  return Object.freeze({ projectId, name: name.trim(), root, notePath, historyPath });
}

function parsePersistedFile(rawBytes: Buffer): PersistedFile {
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes)); } catch {
    throw new LaptopProjectIndexError("corrupt_index", "Persisted project index is not valid UTF-8 JSON");
  }
  if (!isRecord(parsed)) throw new LaptopProjectIndexError("corrupt_index", "Persisted project index must be a JSON object");
  checkExactKeys(parsed, TOP_LEVEL_KEYS, "project index");
  if (parsed.schemaVersion !== SCHEMA_VERSION) throw new LaptopProjectIndexError("corrupt_index", "Unsupported project index schemaVersion");
  if (!isRecord(parsed.scope)) throw new LaptopProjectIndexError("corrupt_index", "Missing scope object");
  checkExactKeys(parsed.scope, SCOPE_KEYS, "scope");
  const scope: LaptopProjectIndexScope = Object.freeze({
    machineId: String(parsed.scope.machineId ?? ""),
    profileDir: String(parsed.scope.profileDir ?? ""),
    profileGeneration: String(parsed.scope.profileGeneration ?? ""),
  });
  if (!validId(scope.machineId) || !validAbsPath(scope.profileDir) || !validGenerationId(scope.profileGeneration)) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid scope values in persisted project index");
  }
  const { generation, sourceGeneration, capturedAt, projects, revision } = parsed;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid generation in persisted project index");
  }
  if (typeof sourceGeneration !== "number" || !Number.isSafeInteger(sourceGeneration) || sourceGeneration < 1) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid sourceGeneration in persisted project index");
  }
  if (typeof capturedAt !== "number" || !Number.isSafeInteger(capturedAt) || capturedAt < 0) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid capturedAt in persisted project index");
  }
  if (!Array.isArray(projects) || projects.length > MAX_PROJECTS) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid projects array in persisted project index");
  }
  if (typeof revision !== "string" || !HEX64.test(revision)) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid revision digest in persisted project index");
  }

  const seen = new Set<string>();
  const validated: LaptopProjectBinding[] = [];
  for (const item of projects) {
    const entry = validateStoredBinding(item);
    if (seen.has(entry.projectId)) throw new LaptopProjectIndexError("corrupt_index", `Duplicate projectId: ${entry.projectId}`);
    seen.add(entry.projectId);
    validated.push(entry);
  }
  for (let i = 1; i < validated.length; i++) {
    if (validated[i - 1]!.projectId >= validated[i]!.projectId) {
      throw new LaptopProjectIndexError("corrupt_index", "Persisted project list is not canonically sorted");
    }
  }

  const payload: PersistedPayload = { schemaVersion: SCHEMA_VERSION, scope, generation, sourceGeneration, capturedAt, projects: Object.freeze(validated) };
  if (computeRevision(payload) !== revision) throw new LaptopProjectIndexError("corrupt_index", "Persisted project index revision digest mismatch");
  return { ...payload, revision };
}

async function verifyNoteParentNotRedirected(notePath: string, canonicalRoot: string, realHome: string): Promise<boolean> {
  const expected = mapPath(canonicalRoot, realHome);
  if (notePath !== expected) return false;
  let cur = realHome;
  for (const part of path.relative(realHome, path.dirname(expected)).split(path.sep)) {
    cur = path.join(cur, part);
    try { if (!(await fs.lstat(cur)).isDirectory()) return false; } catch (err) {
      if (isMissing(err)) return true;
      return false;
    }
  }
  // Never read map.md bytes; only confirm path is not a symlink or hard link if present.
  for (const target of [expected, `${expected}.lock`]) {
    try {
      const st = await fs.lstat(target);
      if (!st.isFile() || st.nlink !== 1) return false;
    } catch (err) { if (!isMissing(err)) return false; }
  }
  return true;
}

async function inspectBindingOnDisk(entry: LaptopProjectBinding, realHome: string): Promise<LaptopProjectRootStatus> {
  let lst;
  try { lst = await fs.lstat(entry.root); } catch (err) {
    if (isMissing(err)) return { status: "missing", projectId: entry.projectId, root: entry.root, reason: "project folder does not exist (it may have been renamed or removed)" };
    return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: "project folder cannot be read" };
  }
  if (lst.isSymbolicLink()) return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project folder was replaced by a symbolic link" };
  if (!lst.isDirectory()) return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: "project path is no longer a folder" };
  try {
    if ((await projectRoot(entry.root, realHome)) !== entry.root) {
      return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project folder resolved to a different path" };
    }
  } catch (err) {
    return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: err instanceof Error ? err.message : "project folder is invalid" };
  }
  if (!(await verifyNoteParentNotRedirected(entry.notePath, entry.root, realHome))) {
    return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project Research Map path or parent folder was redirected" };
  }
  let effectiveHistoryPath: string | null = entry.historyPath;
  let historyUnavailableReason: string | undefined;
  const candidateHistory = path.join(entry.root, "project-history");
  try {
    const hst = await fs.lstat(candidateHistory);
    if (!hst.isDirectory()) {
      effectiveHistoryPath = null;
      historyUnavailableReason = "project history folder is a symbolic link or not a directory; Notes remain available";
    } else if (historyFolder(entry.root) !== candidateHistory) {
      effectiveHistoryPath = null;
      historyUnavailableReason = "project history folder is reserved; Notes remain available";
    }
  } catch (err) {
    if (isMissing(err)) {
      effectiveHistoryPath = null;
    } else {
      effectiveHistoryPath = null;
      historyUnavailableReason = "project history folder cannot be read; Notes remain available";
    }
  }
  return {
    status: "ready",
    projectId: entry.projectId,
    root: entry.root,
    notePath: entry.notePath,
    historyPath: effectiveHistoryPath,
    ...(historyUnavailableReason ? { historyUnavailableReason } : {}),
  };
}

function buildIndexObject(file: PersistedFile, realHome: string): LaptopProjectIndex {
  const byId = new Map(file.projects.map((p) => [p.projectId, p]));
  const inspectRoot = async (projectId: string): Promise<LaptopProjectRootStatus> => {
    const entry = validId(projectId) ? byId.get(projectId) : undefined;
    if (!entry) throw new LaptopProjectIndexError("not_found", "Unknown projectId in laptop project index");
    return inspectBindingOnDisk(entry, realHome);
  };
  return Object.freeze({
    scope: file.scope,
    generation: file.generation,
    sourceGeneration: file.sourceGeneration,
    revision: file.revision,
    capturedAt: file.capturedAt,
    list: () => file.projects,
    get: (projectId: string) => (validId(projectId) ? (byId.get(projectId) ?? null) : null),
    inspectRoot,
    async verifyAll() {
      const statuses = await Promise.all(file.projects.map((entry) => inspectBindingOnDisk(entry, realHome)));
      const ready: LaptopProjectBinding[] = [];
      const unavailable: LaptopProjectRootStatus[] = [];
      for (let i = 0; i < statuses.length; i++) {
        const st = statuses[i]!;
        if (st.status === "ready") {
          const base = file.projects[i]!;
          ready.push(
            st.historyPath === base.historyPath
              ? base
              : Object.freeze({ ...base, historyPath: st.historyPath ?? null }),
          );
        } else {
          unavailable.push(st);
        }
      }
      return { ready: Object.freeze(ready), unavailable: Object.freeze(unavailable) };
    },
  });
}

/**
 * Resolves trusted local project bindings into canonical entries without reading note text
 * and without scanning the home directory. Missing, renamed, or symlink-replaced roots are
 * surfaced cleanly in `skipped` so unrelated projects remain usable.
 */
export async function resolveTrustedProjectBindings(
  bindings: readonly TrustedProjectBindingInput[],
  home: string,
): Promise<{ readonly entries: readonly LaptopProjectBinding[]; readonly skipped: readonly SkippedProjectBinding[] }> {
  const realHome = canonicalHome(home);
  const seen = new Set<string>();
  const entries: LaptopProjectBinding[] = [];
  const skipped: SkippedProjectBinding[] = [];

  for (const item of bindings) {
    if (!validId(item.projectId)) { skipped.push({ projectId: String(item.projectId ?? ""), reason: "invalid-id" }); continue; }
    if (seen.has(item.projectId)) { skipped.push({ projectId: item.projectId, reason: "duplicate-id" }); continue; }
    seen.add(item.projectId);
    if (!validAbsPath(item.root)) { skipped.push({ projectId: item.projectId, reason: "invalid-root" }); continue; }

    let lst;
    try { lst = await fs.lstat(item.root); } catch (err) {
      skipped.push({ projectId: item.projectId, reason: isMissing(err) ? "missing-root" : "invalid-root" });
      continue;
    }
    if (lst.isSymbolicLink()) { skipped.push({ projectId: item.projectId, reason: "replaced-root" }); continue; }
    if (!lst.isDirectory()) { skipped.push({ projectId: item.projectId, reason: "invalid-root" }); continue; }

    let canonical: string;
    try { canonical = await projectRoot(item.root, realHome); } catch (err) {
      const status = (err as { status?: number })?.status;
      skipped.push({ projectId: item.projectId, reason: status === 404 ? "missing-root" : "invalid-root" });
      continue;
    }
    if (canonical !== item.root) { skipped.push({ projectId: item.projectId, reason: "replaced-root" }); continue; }

    const displayName = (item.name ?? path.basename(canonical)).trim();
    if (!validDisplayName(displayName)) { skipped.push({ projectId: item.projectId, reason: "invalid-name" }); continue; }

    const notePath = mapPath(canonical, realHome);
    if (!(await verifyNoteParentNotRedirected(notePath, canonical, realHome))) {
      skipped.push({ projectId: item.projectId, reason: "unsafe-note-location" });
      continue;
    }

    const candidateHistory = path.join(canonical, "project-history");
    let historyPath: string | null = null;
    try {
      const hst = await fs.lstat(candidateHistory);
      if (hst.isDirectory() && historyFolder(canonical) === candidateHistory) {
        historyPath = candidateHistory;
      }
    } catch {
      // Missing, linked, reserved, or unreadable history keeps safe Notes available with historyPath: null.
      historyPath = null;
    }

    entries.push(Object.freeze({ projectId: item.projectId, name: displayName, root: canonical, notePath, historyPath }));
  }

  entries.sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
  return { entries: Object.freeze(entries), skipped: Object.freeze(skipped) };
}

// Run read-only registry validation + capture in a separate child process so this process never
// opens/closes registry.db (POSIX close(fd) on any descriptor drops all fcntl locks held by other
// SQLite handles in the same process). Preserves O_NOFOLLOW, mode/uid, sidecar, header, and
// suspended/machine-scoped checks identically without creating -wal/-shm sidecars.
const REGISTRY_CAPTURE_SCRIPT = `
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const [file, uidStr] = process.argv.slice(1);
const uid = Number(uidStr);
const check = (p, label) => {
  let st;
  try { st = lstatSync(p); } catch (e) { throw new Fail(e?.code === "ENOENT" ? "not_found" : "unsafe_path", "Missing or unreadable " + label); }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || st.uid !== uid || (st.mode & 0o077)) throw new Fail("unsafe_path", "Unsafe " + label + " file");
  return st;
};
const sidecar = (s) => {
  try { check(file + s, "registry" + s); return true; } catch (e) { if (e instanceof Fail && e.code === "not_found") return false; throw e; }
};
try {
  const st = check(file, "registry");
  if (sidecar("-journal")) throw new Fail("unsafe_path", "Unrecovered rollback journal present on registry.db");
  const hasWal = sidecar("-wal"), hasShm = sidecar("-shm");
  if (hasWal !== hasShm) throw new Fail("unsafe_path", "Incomplete WAL sidecar set on registry.db");
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (e) {
    throw new Fail(e?.code === "ENOENT" ? "not_found" : "unsafe_path", "Cannot safely open registry.db");
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1 || fst.uid !== uid || (fst.mode & 0o077) || fst.dev !== st.dev || fst.ino !== st.ino)
      throw new Fail("unsafe_path", "registry.db changed during validation");
    const hdr = Buffer.alloc(20);
    if (readSync(fd, hdr, 0, 20, 0) !== 20 || hdr.subarray(0, 16).toString("utf8") !== "SQLite format 3\\0")
      throw new Fail("corrupt_index", "Expected SQLite registry database");
  } finally { closeSync(fd); }
  const db = new DatabaseSync(hasWal ? file : pathToFileURL(file).href + "?mode=ro&immutable=1", { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE lower(name) GLOB 'hub_*'").get() ||
        db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE lower(name)='machine'").get())
      throw new Fail("suspended_registry", "Refusing pre-suspension capture from a suspended or machine-scoped registry");
    const hasAtlas = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='atlas_projects'").get();
    const hasWs = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workstreams'").get();
    const rows = hasAtlas && hasWs
      ? db.prepare("SELECT w.id AS project_id, w.name AS name, p.root AS root FROM atlas_projects p JOIN workstreams w ON w.id = p.workstream_id ORDER BY w.id").all()
      : [];
    process.stdout.write(JSON.stringify({ ok: true, rows }));
  } finally { db.close(); }
} catch (e) {
  const code = e instanceof Fail ? e.code : "corrupt_index";
  process.stdout.write(JSON.stringify({ ok: false, code, message: e instanceof Error ? e.message : "Failed to read registry" }));
}`;

const VALID_CHILD_CODES = new Set<LaptopProjectIndexErrorCode>([
  "not_found", "unsafe_path", "corrupt_index", "suspended_registry", "invalid_input",
]);

async function captureRegistryRowsIsolated(
  file: string,
  uid: number,
): Promise<{ project_id: unknown; name: unknown; root: unknown }[]> {
  let stdout: string;
  try {
    const out = await execFileAsync(process.execPath, ["--input-type=module", "-e", REGISTRY_CAPTURE_SCRIPT, file, String(uid)], {
      env: {}, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
    });
    stdout = out.stdout;
  } catch (err) {
    throw new LaptopProjectIndexError("corrupt_index", err instanceof Error ? err.message : "Isolated registry capture failed");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch {
    throw new LaptopProjectIndexError("corrupt_index", "Malformed isolated registry capture response");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid isolated registry capture response");
  }
  const res = parsed as { ok?: unknown; rows?: unknown; code?: unknown; message?: unknown };
  if (res.ok === true && Array.isArray(res.rows)) {
    return res.rows as { project_id: unknown; name: unknown; root: unknown }[];
  }
  const code = typeof res.code === "string" && VALID_CHILD_CODES.has(res.code as LaptopProjectIndexErrorCode)
    ? (res.code as LaptopProjectIndexErrorCode)
    : "corrupt_index";
  throw new LaptopProjectIndexError(code, typeof res.message === "string" ? res.message : "Isolated registry capture failed");
}

/** Captures trusted local project bindings read-only in a child process (never opens registry.db here). */
export async function captureBindingsFromLocalRegistry(
  options: CaptureFromRegistryOptions,
): Promise<{ readonly entries: readonly LaptopProjectBinding[]; readonly skipped: readonly SkippedProjectBinding[] }> {
  const realHome = canonicalHome(options.home);
  const uid = resolveUid(options.expectedUid);
  let registryFile: string;
  if (options.registryPath !== undefined) {
    if (!validAbsPath(options.registryPath)) throw new LaptopProjectIndexError("invalid_input", "registryPath must be an absolute path");
    registryFile = options.registryPath;
  } else {
    checkDir(path.join(realHome, ".config"), 0o022, uid, ".config");
    checkDir(path.join(realHome, ".config", "agent-manager"), 0o077, uid, "agent-manager");
    registryFile = path.join(realHome, ".config", "agent-manager", "registry.db");
  }

  const rows = await captureRegistryRowsIsolated(registryFile, uid);
  const inputs: TrustedProjectBindingInput[] = rows.map((row) => ({
    projectId: String(row.project_id ?? ""),
    name: typeof row.name === "string" ? row.name : undefined,
    root: String(row.root ?? ""),
  }));
  return resolveTrustedProjectBindings(inputs, realHome);
}

async function withIndexLock<T>(lockFile: string, uid: number, waitMs: number, run: () => Promise<T>): Promise<T> {
  const until = Date.now() + Math.max(0, waitMs);
  if (process.platform === "darwin") {
    const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW | O_EXLOCK;
    for (;;) {
      let handle: fs.FileHandle;
      try { handle = await fs.open(lockFile, flags, 0o600); } catch (err) {
        if (codeOf(err) === "ELOOP") throw new LaptopProjectIndexError("unsafe_path", "index lock file is a symbolic link");
        if (codeOf(err) !== "EAGAIN") throw err;
        if (Date.now() >= until) throw new LaptopProjectIndexError("lock_timeout", "Another process holds the project index lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      try {
        const st = await handle.stat();
        if (!st.isFile() || st.nlink !== 1 || st.uid !== uid || st.mode & 0o077) {
          throw new LaptopProjectIndexError("unsafe_path", "Unsafe project index lock file");
        }
        return await run();
      } finally { await handle.close(); }
    }
  }
  for (;;) {
    let handle: fs.FileHandle;
    try { handle = await fs.open(lockFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); } catch (err) {
      if (codeOf(err) === "ELOOP") throw new LaptopProjectIndexError("unsafe_path", "index lock file is a symbolic link");
      if (codeOf(err) !== "EEXIST") throw err;
      if (Date.now() >= until) throw new LaptopProjectIndexError("lock_timeout", "Another process holds the project index lock");
      await new Promise((resolve) => setTimeout(resolve, 25));
      continue;
    }
    try { return await run(); } finally { await handle.close(); rmSync(lockFile, { force: true }); }
  }
}

/**
 * Atomically persists the laptop project index under private permissions (0o700 dir, 0o600 file)
 * with exclusive locking and compare-and-swap stale-write protection.
 */
export async function saveLaptopProjectIndex(options: SaveLaptopProjectIndexOptions): Promise<SaveLaptopProjectIndexResult> {
  const realHome = canonicalHome(options.home);
  const uid = resolveUid(options.expectedUid);
  const scope = validateScope(options.scope, realHome);
  if (!Number.isSafeInteger(options.expectedGeneration) || options.expectedGeneration < 0) {
    throw new LaptopProjectIndexError("invalid_input", "expectedGeneration must be a non-negative integer");
  }
  if (!Number.isSafeInteger(options.sourceGeneration) || options.sourceGeneration < 1) {
    throw new LaptopProjectIndexError("invalid_input", "sourceGeneration must be a positive integer");
  }
  const capturedAt = options.capturedAt ?? Date.now();
  if (!Number.isSafeInteger(capturedAt) || capturedAt < 0) {
    throw new LaptopProjectIndexError("invalid_input", "capturedAt must be a non-negative integer");
  }
  if (options.entries.length > MAX_PROJECTS) {
    throw new LaptopProjectIndexError("invalid_input", `Project index cannot exceed ${MAX_PROJECTS} projects`);
  }

  const seen = new Set<string>();
  const sortedEntries: LaptopProjectBinding[] = [];
  for (const raw of options.entries) {
    const entry = validateStoredBinding(raw, realHome);
    if (seen.has(entry.projectId)) throw new LaptopProjectIndexError("invalid_input", `Duplicate projectId: ${entry.projectId}`);
    seen.add(entry.projectId);
    sortedEntries.push(entry);
  }
  sortedEntries.sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));

  const configDir = path.join(realHome, ".config");
  const baseDir = path.join(configDir, "agent-manager");
  const fallbackDir = path.join(baseDir, "fallback");
  ensurePrivateDir(configDir, 0o022, uid, ".config");
  ensurePrivateDir(baseDir, 0o077, uid, "agent-manager");
  ensurePrivateDir(fallbackDir, 0o077, uid, "fallback");

  const filePath = path.join(fallbackDir, "project-index.json");
  const persisted = await withIndexLock(`${filePath}.lock`, uid, options.lockWaitMs ?? 2000, async () => {
    let current: PersistedFile | null = null;
    try {
      current = parsePersistedFile(readPrivateFileNoFollow(filePath, uid, "project index", MAX_INDEX_BYTES));
    } catch (err) {
      if (!(err instanceof LaptopProjectIndexError && err.code === "not_found")) throw err;
    }

    if (current === null) {
      if (options.expectedGeneration !== 0 || options.expectedRevision !== undefined) {
        throw new LaptopProjectIndexError("stale_write", "Stale index write: expected an existing generation, found none");
      }
    } else {
      if (current.scope.machineId !== scope.machineId || current.scope.profileDir !== scope.profileDir) {
        throw new LaptopProjectIndexError("scope_mismatch", "Existing project index belongs to another laptop or profile");
      }
      if (current.generation !== options.expectedGeneration) {
        throw new LaptopProjectIndexError("stale_write", `Stale index write: expected generation ${options.expectedGeneration}, current is ${current.generation}`);
      }
      if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
        throw new LaptopProjectIndexError("stale_write", "Stale index write: revision mismatch");
      }
      if (options.sourceGeneration < current.sourceGeneration) {
        throw new LaptopProjectIndexError("stale_write", `Stale capture: sourceGeneration ${options.sourceGeneration} predates current ${current.sourceGeneration}`);
      }
    }

    const payload: PersistedPayload = {
      schemaVersion: SCHEMA_VERSION,
      scope,
      generation: options.expectedGeneration + 1,
      sourceGeneration: options.sourceGeneration,
      capturedAt,
      projects: Object.freeze(sortedEntries),
    };
    const nextFile: PersistedFile = { ...payload, revision: computeRevision(payload) };
    const encoded = Buffer.from(`${JSON.stringify(nextFile, null, 2)}\n`, "utf8");
    if (encoded.length > MAX_INDEX_BYTES) throw new LaptopProjectIndexError("invalid_input", "Serialized project index exceeds 1 MiB limit");

    const tempFile = path.join(fallbackDir, `.project-index-${randomUUID()}.tmp`);
    let renamed = false;
    try {
      const fd = openSync(tempFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeFileSync(fd, encoded); fsyncSync(fd); } finally { closeSync(fd); }
      if (options.beforeRename) await options.beforeRename(tempFile);
      renameSync(tempFile, filePath);
      renamed = true;
      fsyncDir(fallbackDir);
    } finally { if (!renamed) rmSync(tempFile, { force: true }); }
    return nextFile;
  });

  return { index: buildIndexObject(persisted, realHome), filePath };
}

/** Captures trusted local bindings (from pre-suspension registry.db or explicit local bindings) and persists atomically. */
export async function captureAndSaveLaptopProjectIndex(options: CaptureAndSaveOptions): Promise<CaptureAndSaveResult> {
  const captured =
    options.source.kind === "registry"
      ? await captureBindingsFromLocalRegistry({ home: options.home, registryPath: options.source.registryPath, expectedUid: options.expectedUid })
      : await resolveTrustedProjectBindings(options.source.bindings, options.home);

  const saved = await saveLaptopProjectIndex({
    home: options.home,
    scope: options.scope,
    entries: captured.entries,
    expectedGeneration: options.expectedGeneration,
    expectedRevision: options.expectedRevision,
    sourceGeneration: options.sourceGeneration,
    capturedAt: options.capturedAt,
    lockWaitMs: options.lockWaitMs,
    expectedUid: options.expectedUid,
    beforeRename: options.beforeRename,
  });
  return { index: saved.index, skipped: captured.skipped, filePath: saved.filePath };
}

/**
 * Reloads the persisted laptop project index offline without requiring the Hub,
 * without touching registry.db, and without scanning the home directory.
 */
export function loadLaptopProjectIndex(options: LoadLaptopProjectIndexOptions): LaptopProjectIndex {
  const realHome = canonicalHome(options.home);
  const uid = resolveUid(options.expectedUid);
  const expectedScope = validateScope(options.expectedScope, realHome);

  const configDir = path.join(realHome, ".config");
  const baseDir = path.join(configDir, "agent-manager");
  const fallbackDir = path.join(baseDir, "fallback");
  checkDir(configDir, 0o022, uid, ".config");
  checkDir(baseDir, 0o077, uid, "agent-manager");
  checkDir(fallbackDir, 0o077, uid, "fallback");

  const filePath = path.join(fallbackDir, "project-index.json");
  try { checkPrivateFile(`${filePath}.lock`, uid, "project index lock"); } catch (err) {
    if (!(err instanceof LaptopProjectIndexError && err.code === "not_found")) throw err;
  }

  const persisted = parsePersistedFile(readPrivateFileNoFollow(filePath, uid, "project index", MAX_INDEX_BYTES));
  if (
    persisted.scope.machineId !== expectedScope.machineId ||
    persisted.scope.profileDir !== expectedScope.profileDir ||
    persisted.scope.profileGeneration !== expectedScope.profileGeneration
  ) {
    throw new LaptopProjectIndexError("scope_mismatch", "Persisted project index scope does not match this laptop, profile, or generation");
  }
  for (const item of persisted.projects) validateStoredBinding(item, realHome);
  if (options.minGeneration !== undefined) {
    if (!Number.isSafeInteger(options.minGeneration) || options.minGeneration < 1) {
      throw new LaptopProjectIndexError("invalid_input", "minGeneration must be a positive integer");
    }
    if (persisted.generation < options.minGeneration) {
      throw new LaptopProjectIndexError("scope_mismatch", `Persisted project index generation ${persisted.generation} is older than required ${options.minGeneration}`);
    }
  }
  return buildIndexObject(persisted, realHome);
}
