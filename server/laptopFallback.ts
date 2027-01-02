// Phase 5 isolated laptop fallback backend.
//
// Serves local Atlas research actions under the dedicated /api/fallback/* namespace
// (GET /api/fallback/health, GET /api/fallback/projects, GET /api/fallback/atlas/:id,
// PUT /api/fallback/atlas/:id/map, GET /api/fallback/atlas/:id/source,
// POST /api/fallback/atlas/:id/source/open) when the laptop's legacy registry is sealed
// for Hub cutover, without opening registry.db or authority.db for write and without
// requiring the Hub. Refuses /api/atlas/* with no compatibility alias.
//
// Launcher boundary: every fallback process MUST receive an explicit fresh per-process
// secret (e.g. via generateFallbackToken()), never defaulting to or reusing the normal
// server's ~/.config/agent-manager/token. This separates server switches on localhost:7777
// by both URL namespace and per-process secret.
//
// Wiring stays disabled outside tests until follow-up UI and launcher integration.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";
import { NEW_MAP, type AtlasView } from "../shared/projectAtlas.ts";
import { tokenMatches } from "./auth.ts";
import { openFile, openInApp, type OpenFileDeps } from "./openFile.ts";
import { machineImageLimit } from "./registryBackup.ts";
import { RegistryError } from "./registryError.ts";
import { sourceMarker } from "./registryTransfer.ts";
import { historyFolder, loadMap, loadRecords, mapPath, MAX_MAP_BYTES, projectRoot, readSource, saveMapGuarded, sourcePath } from "./researchMap.ts";

const HEX64 = /^[a-f0-9]{64}$/;
const UINT64_STR = /^(?:0|[1-9][0-9]{0,19})$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SQLITE_TABLE_NAME = /^[a-z_]+$/;
const CUTOVER_PREFIX = "hub_cutover_";
const MAX_BODY_BYTES = 100_000;
const MIN_TOKEN_LENGTH = 32;
const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "::1"]);
const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

export interface SealedLegacyProfile {
  readonly kind: "sealed"; readonly holdId: string; readonly backupSha256: string;
  readonly stateDigest: string; readonly seedSha256: string; readonly challenge: string; readonly sourceMarker: string;
}

export interface LaptopFallbackDirectoryIdentity { readonly dev: string; readonly ino: string }

export interface LaptopFallbackProjectEntry {
  readonly projectId: string; readonly name?: string; readonly root: string;
  readonly rootIdentity: LaptopFallbackDirectoryIdentity;
  readonly notePath: string; readonly historyPath: string | null;
}

export interface LaptopFallbackProjectIndex {
  list(): readonly LaptopFallbackProjectEntry[];
  get(projectId: string): LaptopFallbackProjectEntry | null;
}

export interface LaptopFallbackConfig {
  readonly enabled: boolean; readonly ready: boolean; readonly host: string | null;
  readonly port: number | null; readonly configError: string | null;
}

export interface LaptopFallbackHealth {
  readonly ok: boolean; readonly mode: "laptop-fallback"; readonly authority: "hub-sealed"; readonly hubRequired: false;
  readonly legacyRegistry: { readonly sealed: boolean; readonly writable: false; readonly openedForWrite: false; readonly holdId: string | null; readonly backupSha256: string | null };
  readonly capabilities: { readonly notesRead: boolean; readonly notesWrite: boolean; readonly historyRead: boolean; readonly sourceRead: boolean; readonly sourceOpen: boolean; readonly sharedCoordination: false; readonly agentMutations: false; readonly dispatch: false };
  readonly projectCount: number; readonly error?: string;
}

export interface LaptopFallbackProjectSummary {
  readonly projectId: string; readonly name: string; readonly root: string; readonly historyBound: boolean;
}

export interface LaptopFallbackHandlerOptions {
  readonly home: string; readonly token: string; readonly projectIndex: LaptopFallbackProjectIndex;
  readonly allowedHosts: ReadonlySet<string>; readonly open?: OpenFileDeps["open"];
  readonly platform?: string; readonly lockWaitMs?: number;
  readonly inspectSeal?: () => SealedLegacyProfile;
  readonly verifySeal?: (current: SealedLegacyProfile) => void;
  /** Latch a failure at detection, even if the profile is valid again by the time the response arrives. */
  readonly onSealFailure?: () => void;
  readonly pinnedSeal?: SealedLegacyProfile;
  readonly syntheticSealForTests?: () => SealedLegacyProfile;
  readonly onBeforeMapReplace?: () => void;
}

export interface LaptopFallbackServerOptions {
  /** Must be explicitly true so fallback wiring remains disabled outside tests. */
  readonly enabled: boolean; readonly home: string;
  readonly projectIndex: LaptopFallbackProjectIndex | readonly LaptopFallbackProjectEntry[];
  /** Required fresh per-process bearer secret (>= 32 chars, distinct from ~/.config/agent-manager/token). */
  readonly token: string;
  /** Loopback bind address only ("127.0.0.1" default, or "::1"). */
  readonly host?: string;
  /** Loopback port 0..65535 (default 0). */
  readonly port?: number;
  readonly open?: OpenFileDeps["open"]; readonly platform?: string; readonly lockWaitMs?: number;
  readonly onBeforeMapReplace?: () => void;
}

export interface LaptopFallbackServer {
  readonly host: string; readonly port: number; readonly baseUrl: string;
  readonly sealed: SealedLegacyProfile; readonly isListening: boolean;
  close(): Promise<void>;
}

const parseBoolEnv = (raw: string | undefined): boolean => {
  const v = raw?.trim().toLowerCase();
  return v === "1" || v === "true";
};

/** Loads opt-in Phase 5 fallback config. Disabled by default; fails closed unless loopback-bound. */
export function loadLaptopFallbackConfig(env: NodeJS.ProcessEnv = process.env): LaptopFallbackConfig {
  if (!parseBoolEnv(env.AM_LAPTOP_FALLBACK_ENABLED)) {
    return { enabled: false, ready: false, host: null, port: null, configError: null };
  }
  const host = (env.AM_LAPTOP_FALLBACK_HOST ?? "127.0.0.1").trim();
  if (!LOOPBACK_BIND_HOSTS.has(host)) {
    return { enabled: true, ready: false, host, port: null, configError: "AM_LAPTOP_FALLBACK_HOST must be a loopback address (127.0.0.1 or ::1)" };
  }
  const rawPort = (env.AM_LAPTOP_FALLBACK_PORT ?? "7777").trim();
  const port = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return { enabled: true, ready: false, host, port: null, configError: "AM_LAPTOP_FALLBACK_PORT must be an integer between 0 and 65535" };
  }
  return { enabled: true, ready: true, host, port, configError: null };
}

function checkDir(dir: string, mask: number, label: string) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & mask) throw new Error(`Unsafe ${label} directory`);
  return st;
}

function checkPrivateFile(file: string, label: string, maxBytes?: number) {
  const st = lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077) throw new Error(`Unsafe ${label} file`);
  if (maxBytes !== undefined && (st.size === 0 || st.size > maxBytes)) throw new Error(`Unexpected ${label} size`);
  return st;
}

function assertNoSidecars(file: string, label: string) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try { lstatSync(file + suffix); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    throw new Error(`Unexpected SQLite sidecar on ${label}`);
  }
}

function checkCleanRollbackSqlite(file: string, label: string, maxBytes?: number) {
  const st = checkPrivateFile(file, label, maxBytes);
  assertNoSidecars(file, label);
  // Read the 20-byte SQLite header out of process so no raw fd close in this process can release SQLite POSIX locks.
  const header = execFileSync("/usr/bin/head", ["-c", "20", file], { env: {}, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  if (header.length !== 20 || header.subarray(0, 16).toString("utf8") !== "SQLite format 3\0" ||
    header[18] !== 1 || header[19] !== 1) {
    throw new Error(`Expected rollback-journal SQLite database for ${label}`);
  }
  return st;
}

function openLockedReadTransaction(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw new Error("Expected delete journal mode");
    return db;
  } catch (err) { db.close(); throw err; }
}

/**
 * Verifies strictly read-only that both writer/authority.db and registry.db are durably sealed
 * while holding short consistent SQLite SHARED read transactions on both rollback-journal files
 * across synchronous `run(seal)`. Never writes, creates sidecars, or closes raw fds on sealed DBs.
 */
function withSealedProfileReadLock<T>(home: string, run: (seal: SealedLegacyProfile) => T): T {
  const realHome = realpathSync.native(home);
  checkDir(path.join(realHome, ".config"), 0o022, ".config");
  const baseDir = path.join(realHome, ".config", "agent-manager");
  const baseStat = checkDir(baseDir, 0o077, "agent-manager");
  const writerDir = path.join(baseDir, "writer");
  const writerStat = checkDir(writerDir, 0o077, "writer");
  const authorityFile = path.join(writerDir, "authority.db");
  const registryFile = path.join(baseDir, "registry.db");
  const authorityStat = checkCleanRollbackSqlite(authorityFile, "authority");
  const registryStat = checkCleanRollbackSqlite(registryFile, "registry", machineImageLimit);
  if (registryStat.dev !== baseStat.dev || registryStat.dev !== writerStat.dev || authorityStat.dev !== writerStat.dev) {
    throw new Error("Expected legacy profile files on one local volume");
  }

  let authority: DatabaseSync | undefined;
  let registry: DatabaseSync | undefined;
  try {
    authority = openLockedReadTransaction(authorityFile);
    const epoch = authority.prepare("PRAGMA main.user_version").get()?.user_version;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0 || epoch % 2 !== 0) {
      throw new Error("Legacy profile is not in a sealed cutover epoch");
    }
    const schema = authority.prepare("SELECT type, name FROM sqlite_schema").all() as { type: string; name: string }[];
    const names = schema.map((r) => r.name).sort();
    if (schema.some((r) => r.type !== "table") || names.length !== 2 || names[0] !== "outgoing" || names[1] !== "writer") {
      throw new Error("Legacy registry is not sealed for cutover");
    }
    const writers = authority.prepare("SELECT id, hold, backup, state FROM writer").all() as Record<string, unknown>[];
    const w = writers[0];
    if (writers.length !== 1 || w?.id !== 1 || typeof w.hold !== "string" || !uniqueId.test(w.hold) ||
      typeof w.backup !== "string" || !HEX64.test(w.backup) || typeof w.state !== "string" || !HEX64.test(w.state)) {
      throw new Error("Invalid sealed writer record");
    }
    const outgoing = authority.prepare("SELECT hold, seed, signer, challenge FROM outgoing").all() as Record<string, unknown>[];
    const t = outgoing[0];
    if (outgoing.length !== 1 || t?.hold !== w.hold || typeof t.seed !== "string" || !HEX64.test(t.seed) ||
      !(t.signer instanceof Uint8Array) || t.signer.length === 0 || typeof t.challenge !== "string" || !HEX64.test(t.challenge)) {
      throw new Error("Legacy registry transfer is not sealed");
    }
    const seal: SealedLegacyProfile = Object.freeze({
      kind: "sealed", holdId: w.hold, backupSha256: w.backup, stateDigest: w.state,
      seedSha256: t.seed, challenge: t.challenge, sourceMarker: sourceMarker(authority, w.hold),
    });

    registry = openLockedReadTransaction(registryFile);
    if (registry.prepare("SELECT 1 FROM sqlite_schema WHERE type='view'").get()) throw new Error("Unexpected view on sealed registry");
    if (!registry.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hub_cutover_hold'").get()) {
      throw new Error("Legacy registry is missing its cutover seal marker");
    }
    const holdRows = registry.prepare("SELECT id FROM hub_cutover_hold").all() as { id?: unknown }[];
    if (holdRows.length !== 1 || holdRows[0]?.id !== seal.sourceMarker) {
      throw new Error("Legacy registry seal marker does not match authority");
    }
    const tables = registry
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name != 'hub_cutover_hold' ORDER BY name")
      .all() as { name: unknown }[];
    const tableNames = new Set<string>();
    const expectedGuards = new Map<string, string>();
    for (const { name } of tables) {
      if (typeof name !== "string" || !SQLITE_TABLE_NAME.test(name)) throw new Error("Unexpected table on sealed registry");
      tableNames.add(name);
      for (const op of ["INSERT", "UPDATE", "DELETE"]) {
        const key = `${CUTOVER_PREFIX}${op.toLowerCase()}_${name}`;
        expectedGuards.set(key, `CREATE TRIGGER ${key} BEFORE ${op} ON "${name}" BEGIN SELECT RAISE(ABORT,'Registry suspended'); END`);
      }
    }
    if (!tableNames.has("agents") || !tableNames.has("workstreams") || !tableNames.has("messages")) {
      throw new Error("Legacy registry is missing core tables");
    }
    const triggers = registry.prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger'").all() as { name: unknown; sql: unknown }[];
    if (triggers.length !== expectedGuards.size || triggers.some((tr) => typeof tr.name !== "string" || expectedGuards.get(tr.name) !== tr.sql)) {
      throw new Error("Legacy registry write-guard triggers do not match a sealed cutover");
    }

    // Re-check file identity and sidecars while BOTH SQLite SHARED locks are actively held.
    const aNow = checkPrivateFile(authorityFile, "authority");
    const rNow = checkPrivateFile(registryFile, "registry", machineImageLimit);
    if (aNow.dev !== authorityStat.dev || aNow.ino !== authorityStat.ino ||
      rNow.dev !== registryStat.dev || rNow.ino !== registryStat.ino) {
      throw new Error("Legacy profile file replaced during seal verification");
    }
    assertNoSidecars(authorityFile, "authority");
    assertNoSidecars(registryFile, "registry");
    return run(seal);
  } finally {
    if (registry) { try { if (registry.isTransaction) registry.exec("ROLLBACK"); } catch { /* ignore */ } registry.close(); }
    if (authority) { try { if (authority.isTransaction) authority.exec("ROLLBACK"); } catch { /* ignore */ } authority.close(); }
  }
}

/** Verifies strictly read-only that the laptop's legacy profile is durably sealed for Hub cutover. */
export function inspectSealedLegacyProfile(home: string): SealedLegacyProfile {
  return withSealedProfileReadLock(home, (seal) => seal);
}

/** Generates a fresh 256-bit hex secret for a single fallback server process at the launcher boundary. */
export const generateFallbackToken = (): string => randomBytes(32).toString("hex");

function validateToken(token: unknown): string {
  if (typeof token !== "string") throw new Error("Local fallback token must be an explicit non-empty string");
  const trimmed = token.trim();
  if (trimmed.length < MIN_TOKEN_LENGTH || /[\s\x00-\x1f\x7f]/.test(trimmed)) throw new Error("Local fallback token must be at least 32 visible non-whitespace characters");
  return trimmed;
}

/** Reads an existing local bearer token strictly read-only. Never creates or modifies token files. */
export function readLocalAuthToken(home: string): string {
  const realHome = realpathSync.native(home);
  checkDir(path.join(realHome, ".config"), 0o022, ".config");
  checkDir(path.join(realHome, ".config", "agent-manager"), 0o077, "agent-manager");
  const tokenFile = path.join(realHome, ".config", "agent-manager", "token");
  checkPrivateFile(tokenFile, "token", 4096);
  const fd = openSync(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return validateToken(readFileSync(fd, "utf8")); } finally { closeSync(fd); }
}

const validProjectId = (id: unknown): id is string => typeof id === "string" && PROJECT_ID.test(id) && !id.includes("..");
const validAbsPath = (p: unknown): p is string => typeof p === "string" && path.isAbsolute(p) && !p.includes("\0");

function normalizeRootIdentity(raw: unknown, projectId: string): LaptopFallbackDirectoryIdentity {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Missing directory identity for ${projectId}`);
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || typeof obj.dev !== "string" || !UINT64_STR.test(obj.dev) ||
      typeof obj.ino !== "string" || !UINT64_STR.test(obj.ino)) {
    throw new Error(`Invalid directory identity for ${projectId}`);
  }
  return Object.freeze({ dev: obj.dev, ino: obj.ino });
}

function normalizeEntry(entry: LaptopFallbackProjectEntry): LaptopFallbackProjectEntry {
  if (!validProjectId(entry.projectId)) throw new Error("Invalid stable projectId in laptop fallback index");
  if (!validAbsPath(entry.root)) throw new Error(`Invalid project root for ${entry.projectId}`);
  const rootIdentity = normalizeRootIdentity(entry.rootIdentity, entry.projectId);
  if (!validAbsPath(entry.notePath)) throw new Error(`Invalid notePath for ${entry.projectId}`);
  if (entry.historyPath !== null && !validAbsPath(entry.historyPath)) throw new Error(`Invalid historyPath for ${entry.projectId}`);
  return Object.freeze({ projectId: entry.projectId, ...(entry.name !== undefined ? { name: entry.name } : {}), root: entry.root, rootIdentity, notePath: entry.notePath, historyPath: entry.historyPath });
}

async function assertRootIdentity(root: string, expected: LaptopFallbackDirectoryIdentity): Promise<void> {
  let st;
  try { st = await fs.lstat(root, { bigint: true }); } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new RegistryError(409, "project folder is currently missing or moved; retry once the original folder returns or explicitly rebind it");
    }
    throw new RegistryError(409, "project folder is unreadable; retry once the original folder is accessible or explicitly rebind it");
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.dev.toString() !== expected.dev || st.ino.toString() !== expected.ino) {
    throw new RegistryError(409, "project folder was replaced by a different directory at the same path; explicit rebinding is required (existing path-based Research Map notes persist unless cleared)");
  }
}

function assertRootIdentitySync(root: string, expected: LaptopFallbackDirectoryIdentity): void {
  let st;
  try { st = lstatSync(root, { bigint: true }); } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new RegistryError(409, "project folder is currently missing or moved; retry once the original folder returns or explicitly rebind it");
    }
    throw new RegistryError(409, "project folder is unreadable; retry once the original folder is accessible or explicitly rebind it");
  }
  if (st.isSymbolicLink() || !st.isDirectory() || st.dev.toString() !== expected.dev || st.ino.toString() !== expected.ino) {
    throw new RegistryError(409, "project folder was replaced by a different directory at the same path; explicit rebinding is required (existing path-based Research Map notes persist unless cleared)");
  }
}

function isProjectIndex(v: LaptopFallbackProjectIndex | readonly LaptopFallbackProjectEntry[]): v is LaptopFallbackProjectIndex {
  return !Array.isArray(v) && typeof (v as LaptopFallbackProjectIndex).get === "function" && typeof (v as LaptopFallbackProjectIndex).list === "function";
}

/** Builds a frozen in-memory project index from trusted laptop project bindings. */
export function createLaptopFallbackProjectIndex(entries: readonly LaptopFallbackProjectEntry[]): LaptopFallbackProjectIndex {
  const map = new Map<string, LaptopFallbackProjectEntry>();
  for (const raw of entries) {
    const entry = normalizeEntry(raw);
    if (map.has(entry.projectId)) throw new Error(`Duplicate projectId in laptop fallback index: ${entry.projectId}`);
    map.set(entry.projectId, entry);
  }
  const ordered = Object.freeze([...map.values()]);
  return { list: () => ordered, get: (projectId: string) => (validProjectId(projectId) ? (map.get(projectId) ?? null) : null) };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", ...extraHeaders }).end(JSON.stringify(body));
}

function readJsonObject(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return Promise.reject(new RegistryError(415, "content-type must be application/json"));
  return new Promise((resolve, reject) => {
    let size = 0; let settled = false;
    const chunks: Buffer[] = [];
    const fail = (err: Error) => { if (!settled) { settled = true; reject(err); } };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) { req.pause(); fail(new RegistryError(413, "body too large")); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) return reject(new RegistryError(400, "the body must be a JSON object"));
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return reject(new RegistryError(400, "the body must be a JSON object"));
        resolve(parsed as Record<string, unknown>);
      } catch { reject(new RegistryError(400, "body must be JSON")); }
    });
    req.on("error", fail);
  });
}

const extractBearerToken = (h: string | string[] | undefined): string | null =>
  typeof h === "string" ? (/^Bearer ([!-~]+)$/.exec(h.trim())?.[1] ?? null) : null;

async function verifyNoteLocation(notePath: string, canonicalRoot: string, realHome: string): Promise<string> {
  const expected = mapPath(canonicalRoot, realHome);
  if (notePath !== expected) throw new RegistryError(409, "project note location does not match the canonical Research Map path");
  let cur = realHome;
  for (const part of path.relative(realHome, path.dirname(expected)).split(path.sep)) {
    cur = path.join(cur, part);
    try {
      if (!(await fs.lstat(cur)).isDirectory()) throw new RegistryError(409, "project note folder is redirected or not a directory");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return expected;
      throw err;
    }
  }
  for (const target of [expected, `${expected}.lock`]) {
    try {
      const st = await fs.lstat(target);
      if (!st.isFile() || st.nlink !== 1) throw new RegistryError(409, "project note file is a link or not a regular file");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return expected;
}

// An editor can ignore map.md.lock while we sync the temporary file. Recheck the
// byte revision synchronously under both seals, immediately before rename.
function assertMapRevision(target: string, revision: unknown): void {
  const changed = () => new RegistryError(409, "the map changed elsewhere. Nothing was saved");
  const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    if (revision !== NEW_MAP) throw changed();
    return;
  }
  if (revision === NEW_MAP || !stat.isFile() || stat.nlink !== 1n || stat.size > MAX_MAP_BYTES) throw changed();
  let fd: number;
  try {
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch { throw changed(); }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw changed();
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw changed();
      offset += n;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== revision) throw changed();
    const after = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!after || after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeNs !== stat.ctimeNs) throw changed();
  } finally { closeSync(fd); }
}

export type LaptopFallbackAtlasView =
  | Exclude<AtlasView, { state: "ready" }>
  | (Extract<AtlasView, { state: "ready" }> & { readonly historyUnavailableReason?: string });

type HistoryStatus = { readonly kind: "bound"; readonly dir: string } | { readonly kind: "absent" | "unbound" } | { readonly kind: "linked" | "reserved"; readonly reason: string };

async function inspectHistoryStatus(historyPath: string | null, canonicalRoot: string): Promise<HistoryStatus> {
  const expected = path.join(canonicalRoot, "project-history");
  if (historyPath !== null && historyPath !== expected) throw new RegistryError(409, "project history location does not match the project root");
  try {
    if (!(await fs.lstat(expected)).isDirectory()) return { kind: "linked", reason: "project-history (symbolic link or not a directory; unavailable in fallback mode)" };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw err;
  }
  if (historyFolder(canonicalRoot) !== expected) return { kind: "reserved", reason: "project-history (reserved skill folder; unavailable in fallback mode)" };
  return historyPath === null ? { kind: "unbound" } : { kind: "bound", dir: expected };
}

async function viewHistory(entry: LaptopFallbackProjectEntry) {
  const unavailable = (reason: string) => ({ records: [], skipped: [reason], historyUnavailableReason: reason });
  try {
    const hist = await inspectHistoryStatus(entry.historyPath, entry.root);
    if (hist.kind === "linked" || hist.kind === "reserved") return unavailable(hist.reason);
    if (hist.kind !== "bound") return { records: [], skipped: [] };
    return await loadRecords(entry.root);
  } catch (err) {
    // A mismatched trusted path is still an error. A local History I/O failure
    // leaves the independently stored Notes usable.
    if (err instanceof RegistryError) throw err;
    return unavailable("project-history (cannot read the folder; check its permissions and try again)");
  }
}

function validateWrittenSourcePath(written: unknown): string {
  if (typeof written !== "string" || !written.trim() || written.includes("\0") || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(written)) {
    throw new RegistryError(400, "path must be a file path");
  }
  if (written.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(written) || written.startsWith("~")) {
    throw new RegistryError(403, "only project-local file paths can be opened here");
  }
  return written;
}

function safeViewReason(err: unknown): string {
  if (err instanceof RegistryError) return err.message;
  if (err instanceof Error && err.message.startsWith("the map ")) return err.message;
  return "the project cannot be read";
}

function isAllowedHost(allowedHosts: ReadonlySet<string>, normalizedHost: string): boolean {
  if (allowedHosts.has(normalizedHost)) return true;
  for (const entry of allowedHosts) if (entry.trim().toLowerCase() === normalizedHost) return true;
  return false;
}

function checkOriginAndFetchSite(req: http.IncomingMessage, normalizedHost: string): string | null {
  const originHeader = req.headers.origin;
  if (originHeader !== undefined && (Array.isArray(originHeader) || originHeader.trim().toLowerCase() !== `http://${normalizedHost}`)) {
    return "untrusted origin";
  }
  const fetchSite = req.headers["sec-fetch-site"];
  if (fetchSite !== undefined) {
    if (Array.isArray(fetchSite)) return "cross-site request rejected";
    const value = fetchSite.trim().toLowerCase();
    if (value !== "same-origin" && value !== "none") return "cross-site request rejected";
  }
  return null;
}

class FallbackSealError extends RegistryError {
  readonly code = "legacy_registry_unsealed" as const;
  constructor(message: string) { super(503, message); }
}

const isSameSeal = (a: SealedLegacyProfile, b: SealedLegacyProfile): boolean =>
  a.kind === "sealed" && b.kind === "sealed" && a.holdId === b.holdId && a.backupSha256 === b.backupSha256 &&
  a.stateDigest === b.stateDigest && a.seedSha256 === b.seedSha256 && a.challenge === b.challenge && a.sourceMarker === b.sourceMarker;

function sameOrInsidePath(target: string, folder: string, caseInsensitive: boolean): boolean {
  const t = caseInsensitive ? target.toLowerCase() : target;
  const f = caseInsensitive ? folder.toLowerCase() : folder;
  return t === f || t.startsWith(f + path.sep);
}

async function assertNotUnboundHistoryTarget(real: string, canonicalRoot: string, platform: string): Promise<void> {
  const ci = platform === "darwin";
  const literalHistory = path.join(canonicalRoot, "project-history");
  if (sameOrInsidePath(real, literalHistory, ci)) throw new RegistryError(403, "project history is not bound for this project");
  try {
    const realHistory = await fs.realpath(literalHistory);
    if (sameOrInsidePath(real, realHistory, ci)) throw new RegistryError(403, "project history is not bound for this project");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw new RegistryError(403, "project history is not bound for this project");
  }
}

/** Isolated loopback HTTP handler for Phase 5 sealed-registry laptop fallback. */
export function createLaptopFallbackHandler(
  options: LaptopFallbackHandlerOptions,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  const realHome = realpathSync.native(options.home);
  const expectedToken = validateToken(options.token);
  const open = options.open ?? openInApp;
  const platform = options.platform ?? process.platform;
  const lockWaitMs = options.lockWaitMs;
  if (options.syntheticSealForTests && (options.inspectSeal || options.verifySeal)) {
    throw new Error("Cannot combine syntheticSealForTests with trusted seal checks");
  }
  const readSeal = options.syntheticSealForTests ?? options.inspectSeal ?? (() => inspectSealedLegacyProfile(realHome));
  const pinnedSeal = options.pinnedSeal;

  const sealFailure = (err: unknown) => {
    options.onSealFailure?.();
    return err instanceof FallbackSealError ? err : new FallbackSealError("legacy registry is no longer sealed; fallback stopped serving");
  };
  const assertIdenticalSeal = (expected: SealedLegacyProfile): SealedLegacyProfile => {
    let current: SealedLegacyProfile;
    try {
      current = readSeal();
      if (!isSameSeal(expected, current)) throw new FallbackSealError("legacy registry seal changed; fallback stopped serving");
      options.verifySeal?.(current);
    } catch (err) {
      throw sealFailure(err);
    }
    return current;
  };

  const lookupEntry = (projectId: string): LaptopFallbackProjectEntry => {
    const raw = options.projectIndex.get(projectId);
    if (!raw) throw new RegistryError(404, "unknown project");
    let entry: LaptopFallbackProjectEntry;
    try { entry = normalizeEntry(raw); } catch { throw new RegistryError(409, "project index binding is invalid"); }
    if (entry.projectId !== projectId) throw new RegistryError(409, "project index binding does not match requested projectId");
    return entry;
  };

  // The original folder may still exist after the index has been rebound.
  const assertCurrentBinding = (entry: LaptopFallbackProjectEntry, requireFolder = true) => {
    let current: LaptopFallbackProjectEntry;
    try { current = lookupEntry(entry.projectId); }
    catch { throw new RegistryError(409, "project binding is no longer available. Reload the project"); }
    if (current.root !== entry.root || current.rootIdentity.dev !== entry.rootIdentity.dev ||
        current.rootIdentity.ino !== entry.rootIdentity.ino || current.notePath !== entry.notePath ||
        current.historyPath !== entry.historyPath) {
      throw new RegistryError(409, "project binding changed. Reload the project");
    }
    if (requireFolder) assertRootIdentitySync(entry.root, entry.rootIdentity);
  };

  const resolveProject = async (projectId: string, shownRoot: unknown): Promise<LaptopFallbackProjectEntry> => {
    const entry = lookupEntry(projectId);
    if (typeof shownRoot !== "string") throw new RegistryError(400, "root must be the project folder that the page shows");
    if (shownRoot !== entry.root) throw new RegistryError(409, "stale project root: the trusted project binding changed. Nothing was changed");
    await assertRootIdentity(entry.root, entry.rootIdentity);
    if ((await projectRoot(entry.root, realHome)) !== entry.root) throw new RegistryError(409, "the project folder is now a link to another place");
    await assertRootIdentity(entry.root, entry.rootIdentity);
    return entry;
  };

  const resolveSourceRealPath = async (entry: LaptopFallbackProjectEntry, written: unknown, from: unknown): Promise<string> => {
    if (from !== undefined && from !== null && from !== "record") throw new RegistryError(400, 'from must be "record" or absent');
    const hist = await inspectHistoryStatus(entry.historyPath, entry.root);
    if (from === "record") {
      if (hist.kind === "linked" || hist.kind === "reserved") throw new RegistryError(409, hist.reason);
      if (hist.kind !== "bound") throw new RegistryError(404, "project history is not available for this project");
    }
    const real = await sourcePath(entry.root, validateWrittenSourcePath(written), from);
    if (hist.kind !== "bound") await assertNotUnboundHistoryTarget(real, entry.root, platform);
    return real;
  };

  const viewProject = async (entry: LaptopFallbackProjectEntry): Promise<LaptopFallbackAtlasView> => {
    try {
      await assertRootIdentity(entry.root, entry.rootIdentity);
      const canonical = await projectRoot(entry.root, realHome);
      if (canonical !== entry.root) throw new RegistryError(409, "the folder is now a link to another place");
      const noteFile = await verifyNoteLocation(entry.notePath, canonical, realHome);
      const [{ revision, map }, historyData] = await Promise.all([loadMap(noteFile), viewHistory(entry)]);
      await assertRootIdentity(entry.root, entry.rootIdentity);
      return {
        state: "ready", root: canonical, project: entry.name?.trim() || path.basename(canonical),
        revision, map, ...historyData, links: [],
      };
    } catch (err) {
      return { state: "unavailable", root: entry.root, reason: safeViewReason(err) };
    }
  };

  const buildHealth = (sealed: SealedLegacyProfile | null, error?: string): LaptopFallbackHealth => {
    const ok = sealed !== null;
    const onMac = platform === "darwin";
    let projectCount = 0;
    if (ok) { try { projectCount = options.projectIndex.list().length; } catch { projectCount = 0; } }
    return {
      ok,
      mode: "laptop-fallback",
      authority: "hub-sealed",
      hubRequired: false,
      legacyRegistry: { sealed: ok, writable: false, openedForWrite: false, holdId: sealed?.holdId ?? null, backupSha256: sealed?.backupSha256 ?? null },
      capabilities: { notesRead: ok, notesWrite: ok && onMac, historyRead: ok, sourceRead: ok, sourceOpen: ok && onMac, sharedCoordination: false, agentMutations: false, dispatch: false },
      projectCount,
      ...(error ? { error } : {}),
    };
  };

  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!LOOPBACK_REMOTE_ADDRS.has(req.socket?.remoteAddress ?? "")) return sendJson(res, 403, { error: "loopback access only" });
    const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
    if (!rawHost || !isAllowedHost(options.allowedHosts, rawHost)) return sendJson(res, 421, { error: "untrusted host" });
    const originError = checkOriginAndFetchSite(req, rawHost);
    if (originError) return sendJson(res, 403, { error: originError });
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") return sendJson(res, 405, { error: "method not allowed" });

    let url: URL;
    try { url = new URL(req.url ?? "/", `http://${rawHost}`); } catch { return sendJson(res, 400, { error: "invalid request URL" }); }
    if (!url.pathname.startsWith("/api/")) return sendJson(res, 404, { error: "not found" });
    if (url.searchParams.has("token") || url.searchParams.has("access_token")) {
      return sendJson(res, 401, { error: "tokens are not accepted in URL query strings; use Authorization: Bearer" }, { "www-authenticate": 'Bearer realm="agent-manager-fallback"' });
    }
    if (!tokenMatches(expectedToken, extractBearerToken(req.headers.authorization))) {
      return sendJson(res, 401, { error: "unauthorized" }, { "www-authenticate": 'Bearer realm="agent-manager-fallback"' });
    }

    // Fail closed if the legacy registry seal was lifted, tampered with, or replaced.
    let sealed: SealedLegacyProfile;
    try {
      const current = readSeal();
      if (pinnedSeal && !isSameSeal(pinnedSeal, current)) {
        throw new FallbackSealError("legacy registry seal changed; fallback stopped serving");
      }
      options.verifySeal?.(current);
      sealed = current;
    } catch (err) {
      options.onSealFailure?.();
      const message = err instanceof FallbackSealError ? err.message : "legacy registry is no longer sealed";
      if (url.pathname === "/api/fallback/health" && method === "GET") {
        return sendJson(res, 503, buildHealth(null, message));
      }
      return sendJson(res, 503, { error: "legacy registry is no longer sealed; fallback stopped serving", code: "legacy_registry_unsealed" });
    }

    try {
      if (url.pathname === "/api/fallback/health") {
        if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" }, { allow: "GET" });
        return sendJson(res, 200, buildHealth(sealed));
      }
      if (url.pathname === "/api/fallback/projects") {
        if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" }, { allow: "GET" });
        const projects: LaptopFallbackProjectSummary[] = options.projectIndex.list().map((raw) => {
          let entry: LaptopFallbackProjectEntry;
          try { entry = normalizeEntry(raw); } catch { throw new RegistryError(409, "project index binding is invalid"); }
          return { projectId: entry.projectId, name: entry.name?.trim() || path.basename(entry.root), root: entry.root, historyBound: entry.historyPath !== null };
        });
        assertIdenticalSeal(sealed);
        return sendJson(res, 200, { mode: "laptop-fallback", projects });
      }
      if (url.pathname === "/api/open-file") {
        return sendJson(res, 403, { error: "arbitrary file paths are disabled in laptop fallback mode; use project-scoped /api/fallback/atlas/:projectId/source/open", code: "fallback_open_restricted" });
      }

      const atlasMatch = /^\/api\/fallback\/atlas\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\/choices|\/project|\/map|\/links|\/source|\/source\/open)?$/.exec(url.pathname);
      if (atlasMatch && !atlasMatch[1]!.includes("..")) {
        const projectId = atlasMatch[1]!;
        const sub = atlasMatch[2] ?? "";
        if (sub === "/choices" || sub === "/project" || sub === "/links") {
          return sendJson(res, 403, { error: "registry-backed project choices, bindings, and note links are disabled while the legacy registry is sealed", code: "fallback_disabled" });
        }
        if (sub === "") {
          if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" }, { allow: "GET" });
          const entry = lookupEntry(projectId);
          const view = await viewProject(entry);
          assertIdenticalSeal(sealed);
          // An unavailable view can describe a missing folder, but only for the same binding.
          assertCurrentBinding(entry, view.state === "ready");
          return sendJson(res, 200, view);
        }
        if (sub === "/map") {
          if (method !== "PUT") return sendJson(res, 405, { error: "method not allowed" }, { allow: "PUT" });
          if (platform !== "darwin") throw new RegistryError(501, "a map can be saved only when the Agent Manager runs on a Mac");
          const body = await readJsonObject(req, MAX_MAP_BYTES * 2);
          assertIdenticalSeal(sealed);
          const entry = await resolveProject(projectId, body.root);
          const noteFile = await verifyNoteLocation(entry.notePath, entry.root, realHome);
          assertIdenticalSeal(sealed);
          const saved = await saveMapGuarded(noteFile, body.revision, body.map, lockWaitMs, {
            before: () => { assertIdenticalSeal(sealed); assertCurrentBinding(entry); },
            replace: (temp, target) => {
              const doReplace = () => {
                options.onBeforeMapReplace?.();
                assertCurrentBinding(entry);
                const dirStat = lstatSync(path.dirname(target));
                if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || realpathSync.native(path.dirname(target)) !== path.dirname(target)) {
                  throw new RegistryError(409, "note directory changed before save");
                }
                assertMapRevision(target, body.revision);
                renameSync(temp, target);
              };
              if (options.syntheticSealForTests) { assertIdenticalSeal(sealed); doReplace(); return; }
              let inReplace = false;
              let checkedExtra = false;
              try {
                withSealedProfileReadLock(realHome, (current) => {
                  if (!isSameSeal(sealed, current)) throw new FallbackSealError("legacy registry seal changed; fallback stopped serving");
                  if (options.inspectSeal) {
                    checkedExtra = true;
                    const extra = options.inspectSeal();
                    if (!isSameSeal(sealed, extra)) throw new FallbackSealError("legacy registry seal changed; fallback stopped serving");
                  }
                  if (options.verifySeal) {
                    checkedExtra = true;
                    options.verifySeal(current);
                  }
                  inReplace = true;
                  doReplace();
                });
              } catch (err) {
                if (!inReplace && !checkedExtra && options.inspectSeal) {
                  try { options.inspectSeal(); } catch { /* latch caller stop */ }
                }
                if (inReplace) throw err;
                throw sealFailure(err);
              }
            },
          });
          // A no-op save returns directly from the locked read, bypassing replace.
          if (saved.revision === body.revision) {
            assertIdenticalSeal(sealed);
            assertCurrentBinding(entry);
          }
          return sendJson(res, 200, saved);
        }
        if (sub === "/source") {
          if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" }, { allow: "GET" });
          const entry = await resolveProject(projectId, url.searchParams.get("root") ?? undefined);
          const real = await resolveSourceRealPath(entry, url.searchParams.get("path"), url.searchParams.get("from"));
          const src = await readSource(entry.root, real);
          assertIdenticalSeal(sealed);
          assertCurrentBinding(entry);
          return sendJson(res, 200, src);
        }
        if (sub === "/source/open") {
          if (method !== "POST") return sendJson(res, 405, { error: "method not allowed" }, { allow: "POST" });
          if (platform !== "darwin") throw new RegistryError(501, "files can be opened only when the Agent Manager runs on a Mac");
          const body = await readJsonObject(req);
          assertIdenticalSeal(sealed);
          const entry = await resolveProject(projectId, body.root);
          const real = await resolveSourceRealPath(entry, body.path, body.from);
          assertIdenticalSeal(sealed);
          // Re-verify the identical seal, directory identity, and unchanged real destination right before invoking open.
          const scopedOpen: OpenFileDeps["open"] = async (args) => {
            assertIdenticalSeal(sealed);
            await assertRootIdentity(entry.root, entry.rootIdentity);
            const target = args.at(-1);
            if (!target) throw new RegistryError(400, "missing target path");
            const lst = await fs.lstat(target);
            if (lst.isSymbolicLink() || !lst.isFile()) throw new RegistryError(409, "file path changed before opening");
            const resolved = await fs.realpath(target);
            if (resolved !== target || resolved !== real) throw new RegistryError(409, "file path changed before opening");
            if (!resolved.startsWith(entry.root + path.sep)) throw new RegistryError(403, "only files inside the project can be opened here");
            if ((await inspectHistoryStatus(entry.historyPath, entry.root)).kind !== "bound") {
              await assertNotUnboundHistoryTarget(resolved, entry.root, platform);
            }
            assertIdenticalSeal(sealed);
            assertCurrentBinding(entry);
            return open(args);
          };
          const result = await openFile(real, [], { home: realHome, open: scopedOpen });
          assertIdenticalSeal(sealed);
          assertCurrentBinding(entry);
          return sendJson(res, 200, result);
        }
      }

      // Fail closed for all coordination, agent mutation, dispatch, snapshot, and unknown /api/* routes.
      sendJson(res, 403, { error: "shared coordination, agent mutations, and dispatch are disabled in sealed-registry laptop fallback mode", code: "fallback_disabled" });
    } catch (err) {
      if (err instanceof FallbackSealError) {
        sendJson(res, 503, { error: err.message, code: err.code });
      } else if (err instanceof RegistryError) {
        sendJson(res, err.status, { error: err.message }, err.status === 413 ? { connection: "close" } : {});
      } else {
        console.error("laptop fallback route failed:", (err as NodeJS.ErrnoException).code ?? (err as Error).name);
        sendJson(res, 500, { error: "the project could not be read or saved" });
      }
    }
  };
}

/**
 * Isolated startup path for Phase 5 sealed-registry laptop fallback.
 * Refuses to start unless explicitly enabled, loopback-bound, backed by a verified
 * read-only sealed legacy profile, and given a fresh per-process bearer secret at
 * the launcher boundary (distinct from ~/.config/agent-manager/token).
 */
export async function startLaptopFallbackServer(options: LaptopFallbackServerOptions): Promise<LaptopFallbackServer> {
  if (options.enabled !== true) throw new Error("Laptop fallback server is disabled unless explicitly enabled");
  const host = (options.host ?? "127.0.0.1").trim();
  if (!LOOPBACK_BIND_HOSTS.has(host)) throw new Error("Laptop fallback server may bind only to a loopback address (127.0.0.1 or ::1)");
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Laptop fallback server port must be an integer between 0 and 65535");

  const realHome = realpathSync.native(options.home);
  const sealed = inspectSealedLegacyProfile(realHome);
  const token = validateToken(options.token);
  const normalTokenFile = path.join(realHome, ".config", "agent-manager", "token");
  let normalTokenPresent = false;
  try { lstatSync(normalTokenFile); normalTokenPresent = true; } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  if (normalTokenPresent && tokenMatches(readLocalAuthToken(realHome), token)) throw new Error("Laptop fallback server requires a fresh per-process secret distinct from the normal server token");
  const projectIndex: LaptopFallbackProjectIndex = isProjectIndex(options.projectIndex) ? options.projectIndex : createLaptopFallbackProjectIndex(options.projectIndex);
  const allowedHosts = new Set<string>();
  const handler = createLaptopFallbackHandler({ home: realHome, token, projectIndex, allowedHosts, open: options.open, platform: options.platform, lockWaitMs: options.lockWaitMs, pinnedSeal: sealed, onBeforeMapReplace: options.onBeforeMapReplace });
  const server = http.createServer((req, res) => { void handler(req, res).catch((err) => { console.error("laptop fallback error:", (err as NodeJS.ErrnoException).code ?? (err as Error).name); if (!res.headersSent) sendJson(res, 500, { error: "internal error" }); }); });
  let listening = false; let boundHost = host; let boundPort = port;
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => { server.off("listening", onListening); reject(err); };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo | null;
      boundHost = addr?.address ?? host; boundPort = addr?.port ?? port; listening = true;
      const hostLabel = boundHost.includes(":") ? `[${boundHost}]` : boundHost;
      allowedHosts.add(`${hostLabel}:${boundPort}`.toLowerCase()); allowedHosts.add(`localhost:${boundPort}`);
      resolve();
    };
    server.once("error", onError); server.once("listening", onListening); server.listen(port, host);
  });
  const urlHost = boundHost.includes(":") ? `[${boundHost}]` : boundHost;
  return {
    host: boundHost, port: boundPort, baseUrl: `http://${urlHost}:${boundPort}`, sealed,
    get isListening() { return listening; },
    close(): Promise<void> { if (!listening) return Promise.resolve(); listening = false; server.closeIdleConnections?.(); return new Promise((resolve) => server.close(() => resolve())); },
  };
}
