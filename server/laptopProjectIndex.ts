// Persistent laptop-local trusted project binding index for offline fallback restarts.
//
// Captures only stable project ID, display name, canonical selected root, and local
// Research Map / Project History locations from trusted local bindings before registry
// suspension. Never stores note text, agent authority, or secret material, never writes
// to registry.db, and never scans the home directory to discover projects.
//
// Exposed list()/get() results are structurally compatible with the Phase 5 fallback
// backend's injected project index without coupling to that branch.

import { execFile, spawn } from "node:child_process";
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
const UINT64_STR = /^(?:0|[1-9][0-9]{0,19})$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_GENERATION_ID = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,127}$/;
/** macOS open(2) flag equivalent to flock(2) exclusive lock, released automatically on process death. */
const O_EXLOCK = 0x20;

const TOP_LEVEL_KEYS = new Set(["schemaVersion", "scope", "generation", "sourceGeneration", "capturedAt", "projects", "revision"]);
const SCOPE_KEYS = new Set(["machineId", "profileDir", "profileGeneration"]);
const PROJECT_KEYS = new Set(["projectId", "name", "root", "rootIdentity", "notePath", "historyPath"]);
const IDENTITY_KEYS = new Set(["dev", "ino"]);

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

export interface DirectoryIdentity { readonly dev: string; readonly ino: string }
export interface LaptopProjectIndexScope { readonly machineId: string; readonly profileDir: string; readonly profileGeneration: string }
export interface LaptopProjectBinding {
  readonly projectId: string; readonly name: string; readonly root: string;
  readonly rootIdentity: DirectoryIdentity; readonly notePath: string; readonly historyPath: string | null;
}
export interface TrustedProjectBindingInput { readonly projectId: string; readonly name?: string; readonly root: string }
export type SkippedBindingReason =
  | "invalid-id" | "invalid-name" | "invalid-root" | "missing-root"
  | "replaced-root" | "unsafe-note-location" | "replaced-history" | "duplicate-id";
export interface SkippedProjectBinding {
  readonly projectId: string;
  readonly reason: SkippedBindingReason;
  /** Absolute selected root from the trusted source when available; used to verify an unchanged selection. */
  readonly root?: string;
}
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
export interface CaptureFromRegistryOptions {
  readonly home: string; readonly registryPath?: string; readonly expectedUid?: number;
  /** Test-only in-memory synchronization hook inside the read transaction after guard checks and before the join. */
  readonly onAfterGuards?: () => void | Promise<void>;
}
export interface SaveLaptopProjectIndexOptions {
  readonly home: string; readonly scope: LaptopProjectIndexScope; readonly entries: readonly LaptopProjectBinding[];
  /** Still-selected bindings skipped due to inaccessible folders; prior identity is preserved only when skipped.root matches prev.root. */
  readonly skipped?: readonly SkippedProjectBinding[];
  readonly expectedGeneration: number; readonly expectedRevision?: string; readonly sourceGeneration: number;
  readonly capturedAt?: number; readonly lockWaitMs?: number; readonly expectedUid?: number;
  /** Explicit projectIds approved by user reselection to adopt a new directory identity at an unchanged path.
   * Callers / future reselection UI must warn the user that existing path-based Research Map notes persist. */
  readonly rebindProjectIds?: readonly string[];
  readonly beforeRename?: (tempFile: string) => void | Promise<void>;
}
export interface SaveLaptopProjectIndexResult { readonly index: LaptopProjectIndex; readonly filePath: string }
export interface CaptureAndSaveOptions {
  readonly home: string; readonly scope: LaptopProjectIndexScope;
  readonly source:
    | { readonly kind: "registry"; readonly registryPath?: string; readonly onAfterGuards?: () => void | Promise<void> }
    | { readonly kind: "bindings"; readonly bindings: readonly TrustedProjectBindingInput[] };
  readonly expectedGeneration: number; readonly expectedRevision?: string; readonly sourceGeneration: number;
  readonly capturedAt?: number; readonly lockWaitMs?: number; readonly expectedUid?: number;
  /** Explicit projectIds approved by user reselection to adopt a new directory identity at an unchanged path.
   * Callers / future reselection UI must warn the user that existing path-based Research Map notes persist. */
  readonly rebindProjectIds?: readonly string[];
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

function sanitizeDisplayName(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\t\r\n]+/g, " ").replace(/[\x00-\x1f\x7f]+/g, "").trim().slice(0, MAX_NAME_LENGTH).trim();
  return validDisplayName(cleaned) ? cleaned : null;
}

/** Separates display-label fallback from folder identity so label edits never drop a valid root binding. */
function resolveSafeDisplayName(rawName: string | undefined, canonicalRoot: string, projectId: string): string {
  return sanitizeDisplayName(rawName) ?? sanitizeDisplayName(path.basename(canonicalRoot)) ?? projectId;
}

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

function validateDirectoryIdentity(raw: unknown, label: string): DirectoryIdentity {
  if (!isRecord(raw)) throw new LaptopProjectIndexError("corrupt_index", `Missing ${label} directory identity`);
  checkExactKeys(raw, IDENTITY_KEYS, `${label} directory identity`);
  const { dev, ino } = raw;
  if (typeof dev !== "string" || !UINT64_STR.test(dev) || typeof ino !== "string" || !UINT64_STR.test(ino)) {
    throw new LaptopProjectIndexError("corrupt_index", `Invalid ${label} directory identity`);
  }
  return Object.freeze({ dev, ino });
}

function validateStoredBinding(raw: unknown, realHome?: string): LaptopProjectBinding {
  if (!isRecord(raw)) throw new LaptopProjectIndexError("corrupt_index", "Project binding must be an object");
  checkExactKeys(raw, PROJECT_KEYS, "project binding");
  const { projectId, name, root, rootIdentity, notePath, historyPath } = raw;
  if (!validId(projectId)) throw new LaptopProjectIndexError("corrupt_index", "Invalid projectId in persisted index");
  if (!validDisplayName(name)) throw new LaptopProjectIndexError("corrupt_index", `Invalid display name for ${projectId}`);
  if (!validAbsPath(root)) throw new LaptopProjectIndexError("corrupt_index", `Invalid root for ${projectId}`);
  const identity = validateDirectoryIdentity(rootIdentity, projectId);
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
  return Object.freeze({ projectId, name: name.trim(), root, rootIdentity: identity, notePath, historyPath });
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
  try { lst = await fs.lstat(entry.root, { bigint: true }); } catch (err) {
    if (isMissing(err)) return { status: "missing", projectId: entry.projectId, root: entry.root, reason: "project folder does not exist (it may have been moved or renamed; retry if the original folder returns)" };
    return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: "project folder cannot be read" };
  }
  if (lst.isSymbolicLink()) return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project folder was replaced by a symbolic link" };
  if (!lst.isDirectory()) return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: "project path is no longer a folder" };
  if (lst.dev.toString() !== entry.rootIdentity.dev || lst.ino.toString() !== entry.rootIdentity.ino) {
    return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project folder was replaced by a different directory at the same path; explicit rebinding is required (existing path-based Research Map notes persist unless cleared)" };
  }
  try {
    if ((await projectRoot(entry.root, realHome)) !== entry.root) {
      return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project folder resolved to a different path" };
    }
  } catch (err) {
    return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: err instanceof Error ? err.message : "project folder is invalid" };
  }
  try {
    const after = await fs.lstat(entry.root, { bigint: true });
    if (after.isSymbolicLink() || !after.isDirectory() || after.dev.toString() !== entry.rootIdentity.dev || after.ino.toString() !== entry.rootIdentity.ino) {
      return { status: "replaced", projectId: entry.projectId, root: entry.root, reason: "project folder changed during inspection; explicit rebinding is required" };
    }
  } catch (err) {
    if (isMissing(err)) return { status: "missing", projectId: entry.projectId, root: entry.root, reason: "project folder disappeared during inspection" };
    return { status: "invalid", projectId: entry.projectId, root: entry.root, reason: "project folder cannot be read" };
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
    try { lst = await fs.lstat(item.root, { bigint: true }); } catch (err) {
      skipped.push({ projectId: item.projectId, reason: isMissing(err) ? "missing-root" : "invalid-root", root: item.root });
      continue;
    }
    if (lst.isSymbolicLink()) { skipped.push({ projectId: item.projectId, reason: "replaced-root", root: item.root }); continue; }
    if (!lst.isDirectory()) { skipped.push({ projectId: item.projectId, reason: "invalid-root", root: item.root }); continue; }

    let canonical: string;
    try { canonical = await projectRoot(item.root, realHome); } catch (err) {
      const status = (err as { status?: number })?.status;
      skipped.push({ projectId: item.projectId, reason: status === 404 ? "missing-root" : "invalid-root", root: item.root });
      continue;
    }
    if (canonical !== item.root) { skipped.push({ projectId: item.projectId, reason: "replaced-root", root: item.root }); continue; }

    let after;
    try { after = await fs.lstat(canonical, { bigint: true }); } catch {
      skipped.push({ projectId: item.projectId, reason: "missing-root", root: item.root });
      continue;
    }
    if (after.isSymbolicLink() || !after.isDirectory() || after.dev !== lst.dev || after.ino !== lst.ino) {
      skipped.push({ projectId: item.projectId, reason: "replaced-root", root: item.root });
      continue;
    }
    const rootIdentity: DirectoryIdentity = Object.freeze({ dev: after.dev.toString(), ino: after.ino.toString() });

    const displayName = resolveSafeDisplayName(item.name, canonical, item.projectId);

    const notePath = mapPath(canonical, realHome);
    if (!(await verifyNoteParentNotRedirected(notePath, canonical, realHome))) {
      skipped.push({ projectId: item.projectId, reason: "unsafe-note-location", root: item.root });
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

    entries.push(Object.freeze({ projectId: item.projectId, name: displayName, root: canonical, rootIdentity, notePath, historyPath }));
  }

  entries.sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
  return { entries: Object.freeze(entries), skipped: Object.freeze(skipped) };
}

// Run read-only registry validation + capture in a separate child process so this process never
// opens/closes registry.db (POSIX close(fd) drops all fcntl locks held by other SQLite handles in
// the same process). Uses one consistent SQLite BEGIN read transaction across suspension, base
// registry schema, and binding join for mutable DELETE and active-WAL files; reserves immutable=1
// strictly for independently quiescent closed-WAL files with pre/post header + stat stability checks.
const REGISTRY_CAPTURE_SCRIPT = `
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
class Fail extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const [file, uidStr, pauseFlag = ""] = process.argv.slice(1);
const uid = Number(uidStr);
const check = (p, label) => {
  let st;
  try { st = lstatSync(p, { bigint: true }); } catch (e) { throw new Fail(e?.code === "ENOENT" ? "not_found" : "unsafe_path", "Missing or unreadable " + label); }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n || Number(st.uid) !== uid || (Number(st.mode) & 0o077))
    throw new Fail("unsafe_path", "Unsafe " + label + " file");
  return st;
};
const sidecar = (s) => {
  try { check(file + s, "registry" + s); return true; } catch (e) { if (e instanceof Fail && e.code === "not_found") return false; throw e; }
};
const readHeader = (expectedSt) => {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (e) {
    throw new Fail(e?.code === "ENOENT" ? "not_found" : "unsafe_path", "Cannot safely open registry.db");
  }
  try {
    const fst = fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.nlink !== 1n || Number(fst.uid) !== uid || (Number(fst.mode) & 0o077) ||
        fst.dev !== expectedSt.dev || fst.ino !== expectedSt.ino)
      throw new Fail("unsafe_path", "registry.db changed during validation");
    const hdr = Buffer.alloc(28);
    if (readSync(fd, hdr, 0, 28, 0) !== 28 || hdr.subarray(0, 16).toString("utf8") !== "SQLite format 3\\0")
      throw new Fail("corrupt_index", "Expected SQLite registry database");
    return { hdr, fst };
  } finally { closeSync(fd); }
};
const waitForPipeGo = () => {
  process.stderr.write("AFTER_GUARDS\\n");
  const buf = Buffer.alloc(1);
  const sab = new Int32Array(new SharedArrayBuffer(4));
  const limit = Date.now() + 5000;
  while (Date.now() < limit) {
    try {
      const n = readSync(0, buf, 0, 1, null);
      if (n >= 0) return;
    } catch (e) {
      if (e?.code !== "EAGAIN") return;
      Atomics.wait(sab, 0, 0, 5);
    }
  }
};
try {
  const st = check(file, "registry");
  if (sidecar("-journal")) throw new Fail("unsafe_path", "Unrecovered rollback journal present on registry.db");
  const hasWal = sidecar("-wal"), hasShm = sidecar("-shm");
  if (hasWal !== hasShm) throw new Fail("unsafe_path", "Incomplete WAL sidecar set on registry.db");
  const { hdr, fst: preStat } = readHeader(st);
  const vWrite = hdr[18], vRead = hdr[19];
  if (!((vWrite === 1 && vRead === 1) || (vWrite === 2 && vRead === 2)))
    throw new Fail("corrupt_index", "Unsupported SQLite format version on registry.db");
  if (vWrite === 1 && (hasWal || hasShm))
    throw new Fail("unsafe_path", "Unexpected WAL sidecars on rollback-journal registry.db");
  const quiescentClosedWal = vWrite === 2 && !hasWal && !hasShm;
  const openTarget = quiescentClosedWal ? pathToFileURL(file).href + "?mode=ro&immutable=1" : file;
  const db = new DatabaseSync(openTarget, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    if (!quiescentClosedWal) {
      const jm = String(db.prepare("PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase();
      if ((vWrite === 1 && jm === "wal") || (vWrite === 2 && jm !== "wal"))
        throw new Fail("unsafe_path", "registry.db journal mode changed during capture");
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE lower(name) GLOB 'hub_*'").get() ||
        db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE lower(name)='machine'").get())
      throw new Fail("suspended_registry", "Refusing pre-suspension capture from a suspended or machine-scoped registry");
    const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    const colsOf = (name) => new Set(db.prepare("SELECT lower(name) AS n FROM pragma_table_info(?)").all(name).map((r) => r.n));
    const requireTable = (name, cols) => {
      if (!hasTable(name)) throw new Fail("corrupt_index", "Database is not a valid local Project Atlas registry (missing " + name + ")");
      const actual = colsOf(name);
      for (const c of cols) {
        if (!actual.has(c)) throw new Fail("corrupt_index", "Database is not a valid local Project Atlas registry (missing " + name + "." + c + ")");
      }
    };
    requireTable("workstreams", ["id", "name", "main_agent_id", "created_at"]);
    requireTable("agents", ["id", "source", "kind"]);
    requireTable("messages", ["id", "to_agent_id", "text"]);
    requireTable("workstream_threads", ["workstream_id", "agent_id"]);
    if (pauseFlag === "1") waitForPipeGo();
    const hasAtlas = hasTable("atlas_projects");
    if (hasAtlas) requireTable("atlas_projects", ["workstream_id", "root"]);
    const rows = hasAtlas
      ? db.prepare("SELECT w.id AS project_id, w.name AS name, p.root AS root FROM atlas_projects p JOIN workstreams w ON w.id = p.workstream_id ORDER BY w.id").all()
      : [];
    const postSt = check(file, "registry");
    if (postSt.dev !== st.dev || postSt.ino !== st.ino)
      throw new Fail("unsafe_path", "registry.db was replaced during capture");
    if (sidecar("-journal")) throw new Fail("unsafe_path", "Rollback journal appeared during capture");
    if (vWrite === 1 && (sidecar("-wal") || sidecar("-shm")))
      throw new Fail("unsafe_path", "WAL sidecars appeared on rollback-journal registry.db during capture");
    if (quiescentClosedWal) {
      if (sidecar("-wal") || sidecar("-shm"))
        throw new Fail("unsafe_path", "Closed WAL registry.db became active during immutable capture");
      const { hdr: postHdr, fst: postFst } = readHeader(st);
      if (!postHdr.equals(hdr) || postFst.size !== preStat.size || postFst.mtimeNs !== preStat.mtimeNs || postFst.ctimeNs !== preStat.ctimeNs)
        throw new Fail("unsafe_path", "Closed WAL registry.db changed during immutable capture");
    }
    process.stdout.write(JSON.stringify({ ok: true, rows, fileIdentity: { dev: st.dev.toString(), ino: st.ino.toString() } }));
  } finally {
    try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
    db.close();
  }
} catch (e) {
  const code = e instanceof Fail ? e.code : (e?.errcode === 5 || /locked|busy/i.test(String(e?.message)) ? "lock_timeout" : "corrupt_index");
  process.stdout.write(JSON.stringify({ ok: false, code, message: e instanceof Error ? e.message : "Failed to read registry" }));
}`;

const VALID_CHILD_CODES = new Set<LaptopProjectIndexErrorCode>([
  "not_found", "unsafe_path", "corrupt_index", "suspended_registry", "invalid_input", "lock_timeout",
]);

async function runCaptureChildWithHook(args: string[], onAfterGuards: () => void | Promise<void>): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    const outChunks: Buffer[] = [];
    let outBytes = 0;
    let errText = "";
    let hookTriggered = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new LaptopProjectIndexError("corrupt_index", "Isolated registry capture timed out")));
    }, 10_000);
    child.on("error", (err) => finish(() => reject(new LaptopProjectIndexError("corrupt_index", err.message))));
    child.stdout.on("data", (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > 4 * 1024 * 1024) {
        child.kill("SIGKILL");
        finish(() => reject(new LaptopProjectIndexError("corrupt_index", "Isolated registry capture exceeded output limit")));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errText += chunk.toString("utf8");
      if (!hookTriggered && errText.includes("AFTER_GUARDS\n")) {
        hookTriggered = true;
        void Promise.resolve()
          .then(() => onAfterGuards())
          .then(
            () => { if (!child.stdin.destroyed) child.stdin.end("1\n"); },
            (err) => {
              child.kill("SIGKILL");
              finish(() => reject(err instanceof Error ? err : new Error(String(err))));
            },
          );
      }
    });
    child.once("close", (code) => {
      finish(() => {
        if (code !== 0) reject(new LaptopProjectIndexError("corrupt_index", `Isolated registry capture exited with code ${code}`));
        else resolve(Buffer.concat(outChunks).toString("utf8"));
      });
    });
  });
}

async function captureRegistryRowsIsolated(
  file: string,
  uid: number,
  onAfterGuards?: () => void | Promise<void>,
): Promise<{
  readonly rows: { project_id: unknown; name: unknown; root: unknown }[];
  readonly fileIdentity: DirectoryIdentity;
}> {
  const args = ["--input-type=module", "-e", REGISTRY_CAPTURE_SCRIPT, file, String(uid)];
  let stdout: string;
  if (onAfterGuards) {
    args.push("1");
    stdout = await runCaptureChildWithHook(args, onAfterGuards);
  } else {
    try {
      const out = await execFileAsync(process.execPath, args, {
        env: {}, timeout: 10_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
      });
      stdout = out.stdout;
    } catch (err) {
      throw new LaptopProjectIndexError("corrupt_index", err instanceof Error ? err.message : "Isolated registry capture failed");
    }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch {
    throw new LaptopProjectIndexError("corrupt_index", "Malformed isolated registry capture response");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new LaptopProjectIndexError("corrupt_index", "Invalid isolated registry capture response");
  }
  const res = parsed as { ok?: unknown; rows?: unknown; fileIdentity?: unknown; code?: unknown; message?: unknown };
  if (res.ok === true && Array.isArray(res.rows)) {
    const fileIdentity = validateDirectoryIdentity(res.fileIdentity, "registry.db");
    return { rows: res.rows as { project_id: unknown; name: unknown; root: unknown }[], fileIdentity };
  }
  const code = typeof res.code === "string" && VALID_CHILD_CODES.has(res.code as LaptopProjectIndexErrorCode)
    ? (res.code as LaptopProjectIndexErrorCode)
    : "corrupt_index";
  throw new LaptopProjectIndexError(code, typeof res.message === "string" ? res.message : "Isolated registry capture failed");
}

function resolveRegistryFilePath(home: string, uid: number, registryPath?: string): string {
  const realHome = canonicalHome(home);
  if (registryPath !== undefined) {
    if (!validAbsPath(registryPath)) throw new LaptopProjectIndexError("invalid_input", "registryPath must be an absolute path");
    return registryPath;
  }
  checkDir(path.join(realHome, ".config"), 0o022, uid, ".config");
  checkDir(path.join(realHome, ".config", "agent-manager"), 0o077, uid, "agent-manager");
  return path.join(realHome, ".config", "agent-manager", "registry.db");
}

async function captureBindingsWithIdentity(options: CaptureFromRegistryOptions): Promise<{
  readonly entries: readonly LaptopProjectBinding[];
  readonly skipped: readonly SkippedProjectBinding[];
  readonly registryFile: string;
  readonly fileIdentity: DirectoryIdentity;
}> {
  const realHome = canonicalHome(options.home);
  const uid = resolveUid(options.expectedUid);
  const registryFile = resolveRegistryFilePath(realHome, uid, options.registryPath);
  const { rows, fileIdentity } = await captureRegistryRowsIsolated(registryFile, uid, options.onAfterGuards);
  const inputs: TrustedProjectBindingInput[] = rows.map((row) => ({
    projectId: String(row.project_id ?? ""),
    name: typeof row.name === "string" ? row.name : undefined,
    root: String(row.root ?? ""),
  }));
  const resolved = await resolveTrustedProjectBindings(inputs, realHome);
  return { ...resolved, registryFile, fileIdentity };
}

/** Captures trusted local project bindings read-only in a child process (never opens registry.db here). */
export async function captureBindingsFromLocalRegistry(
  options: CaptureFromRegistryOptions,
): Promise<{ readonly entries: readonly LaptopProjectBinding[]; readonly skipped: readonly SkippedProjectBinding[] }> {
  const { entries, skipped } = await captureBindingsWithIdentity(options);
  return { entries, skipped };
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

const PRESERVABLE_SKIP_REASONS = new Set<SkippedBindingReason>([
  "missing-root", "replaced-root", "invalid-root", "unsafe-note-location", "replaced-history", "invalid-name",
]);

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

  const rebindAllowed = new Set<string>();
  if (options.rebindProjectIds !== undefined) {
    for (const id of options.rebindProjectIds) {
      if (!validId(id)) throw new LaptopProjectIndexError("invalid_input", "Invalid projectId in rebindProjectIds");
      rebindAllowed.add(id);
    }
  }
  const skippedRootById = new Map<string, string | null>();
  if (options.skipped !== undefined) {
    for (const item of options.skipped) {
      if (!isRecord(item) || !validId(item.projectId)) continue;
      if (item.reason === "duplicate-id") continue;
      const root =
        typeof item.reason === "string" &&
        PRESERVABLE_SKIP_REASONS.has(item.reason as SkippedBindingReason) &&
        validAbsPath(item.root)
          ? item.root
          : null;
      const existing = skippedRootById.get(item.projectId);
      if (existing === undefined) skippedRootById.set(item.projectId, root);
      else if (existing !== root) skippedRootById.set(item.projectId, null);
    }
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
    }
    const mergedEntries: LaptopProjectBinding[] = [...sortedEntries];
    if (current !== null) {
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
      // Prevent silent adoption of a different directory that replaced a bound folder at the same path.
      // Only an explicit user reselection listing the projectId in rebindProjectIds may replace identity at an unchanged path.
      const prevById = new Map(current.projects.map((p) => [p.projectId, p]));
      for (const next of sortedEntries) {
        const prev = prevById.get(next.projectId);
        if (
          prev &&
          prev.root === next.root &&
          (prev.rootIdentity.dev !== next.rootIdentity.dev || prev.rootIdentity.ino !== next.rootIdentity.ino) &&
          !rebindAllowed.has(next.projectId)
        ) {
          throw new LaptopProjectIndexError(
            "unsafe_path",
            `Directory identity changed at unchanged path for ${next.projectId}; explicit reselection via rebindProjectIds is required`,
          );
        }
      }
      // Preserve last known directory identity ONLY for a demonstrably unchanged selection
      // (skipped.root strictly equals prev.root under an unavailability skip reason). If the
      // selected root changed (e.g. A->B) and B is unavailable, drop old A so A is never exposed
      // as ready under the new selection.
      for (const [skippedId, skippedRoot] of skippedRootById) {
        if (seen.has(skippedId) || skippedRoot === null) continue;
        const prev = prevById.get(skippedId);
        if (prev && prev.root === skippedRoot) mergedEntries.push(validateStoredBinding(prev, realHome));
      }
      mergedEntries.sort((a, b) => (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
      if (mergedEntries.length > MAX_PROJECTS) {
        throw new LaptopProjectIndexError("invalid_input", `Project index cannot exceed ${MAX_PROJECTS} projects`);
      }
    }

    const payload: PersistedPayload = {
      schemaVersion: SCHEMA_VERSION,
      scope,
      generation: options.expectedGeneration + 1,
      sourceGeneration: options.sourceGeneration,
      capturedAt,
      projects: Object.freeze(mergedEntries),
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
  const uid = resolveUid(options.expectedUid);
  let registrySource: { readonly registryFile: string; readonly fileIdentity: DirectoryIdentity } | null = null;
  let captured: { readonly entries: readonly LaptopProjectBinding[]; readonly skipped: readonly SkippedProjectBinding[] };
  if (options.source.kind === "registry") {
    const res = await captureBindingsWithIdentity({
      home: options.home,
      registryPath: options.source.registryPath,
      expectedUid: options.expectedUid,
      onAfterGuards: options.source.onAfterGuards,
    });
    captured = res;
    registrySource = { registryFile: res.registryFile, fileIdentity: res.fileIdentity };
  } else {
    captured = await resolveTrustedProjectBindings(options.source.bindings, options.home);
  }

  const saved = await saveLaptopProjectIndex({
    home: options.home,
    scope: options.scope,
    entries: captured.entries,
    skipped: captured.skipped,
    expectedGeneration: options.expectedGeneration,
    expectedRevision: options.expectedRevision,
    sourceGeneration: options.sourceGeneration,
    capturedAt: options.capturedAt,
    lockWaitMs: options.lockWaitMs,
    expectedUid: options.expectedUid,
    rebindProjectIds: options.rebindProjectIds,
    beforeRename: async (tempFile) => {
      if (options.beforeRename) await options.beforeRename(tempFile);
      if (registrySource) {
        // Recheck registry.db file identity without opening any fd in this process before publishing.
        let st;
        try { st = lstatSync(registrySource.registryFile, { bigint: true }); } catch (err) {
          throw new LaptopProjectIndexError(isMissing(err) ? "not_found" : "unsafe_path", "registry.db disappeared or changed before index publish");
        }
        if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n || Number(st.uid) !== uid || (Number(st.mode) & 0o077) ||
            st.dev.toString() !== registrySource.fileIdentity.dev || st.ino.toString() !== registrySource.fileIdentity.ino) {
          throw new LaptopProjectIndexError("unsafe_path", "registry.db was replaced before index publish; keeping previous index");
        }
      }
    },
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
