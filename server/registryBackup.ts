// Minimal Phase 5 read-only SQLite online backup and verification.
// Creates one new exclusive private directory (0700) per backup and writes
// registry.backup.db (O_EXCL, 0600) via SQLite's online backup API from one
// read-only source connection, followed by manifest.json (O_EXCL, 0600) only
// after full verification passes. Never overwrites, renames, unlinks, hard-links,
// or recursively deletes any path; incomplete output is retained on failure
// without issuing manifest.json or a success receipt.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { backup as sqliteBackup, DatabaseSync } from "node:sqlite";
import { machineName } from "../shared/hubProtocol.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { herdrProduct } from "./snapshot.ts";

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_DB_FILENAME = "registry.backup.db";
export const BACKUP_MANIFEST_FILENAME = "manifest.json";

const HEX64 = /^[a-f0-9]{64}$/;
const SQLITE_SIDECARS = ["", "-wal", "-shm", "-journal"] as const;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");

// Every table and column that Registry creates and writes (server/registry.ts).
const REQUIRED_REGISTRY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  agents: [
    "id",
    "source",
    "external_id",
    "agent_session",
    "pane_id",
    "kind",
    "role",
    "role_note",
    "parent_id",
    "created_at",
    "last_seen_at",
    "ended_at",
    "title",
    "cwd",
    "product",
    "session_unknown",
    "terminal_title",
  ],
  messages: ["id", "from_agent_id", "to_agent_id", "text", "sent_at", "via", "outcome", "error", "read_at"],
  status_events: ["agent_id", "status", "at"],
  workstreams: ["id", "name", "main_agent_id", "created_at", "coordinator_id"],
  workstream_threads: ["agent_id", "workstream_id", "added_at", "title"],
  agent_tasks: ["id", "agent_id", "task", "at", "by"],
  ideas: [
    "id",
    "workstream_id",
    "parent_id",
    "name",
    "description",
    "status",
    "pending",
    "proposed_by",
    "created_at",
    "updated_at",
    "rationale",
    "plan",
    "pending_reason",
    "proposed_at",
  ],
  idea_findings: ["id", "idea_id", "text", "by", "at"],
  agent_ideas: ["agent_id", "idea_id", "by", "at", "label"],
  parent_changes: [
    "id",
    "agent_id",
    "old_parent_id",
    "new_parent_id",
    "actor",
    "kind",
    "at",
    "outcome",
    "error",
    "message_id",
  ],
  dispatch_workers: ["agent_id", "workstream_id", "task", "label", "started_at", "last_task_at", "closed_at"],
  dispatch_profiles: ["agent_id", "args"],
};

const REQUIRED_PERSISTENT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  hub_machine_registry: ["singleton", "version", "local_machine", "created_at", "source_digest", "backup_sha256"],
  hub_identity_origin: ["machine", "count", "digest"],
  hub_agent_keys: ["agent_id", "machine", "local_key", "global_key"],
  hub_report_cursors: ["machine", "enrollment", "received", "fingerprint"],
};

const REQUIRED_PERSISTENT_TRIGGERS: readonly {
  name: string;
  table: string;
  sqlPatterns: readonly RegExp[];
}[] = [
  {
    name: "require_machine_insert",
    table: "agents",
    sqlPatterns: [/before\s+insert\s+on\s+agents/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_machine_update",
    table: "agents",
    sqlPatterns: [/before\s+update\s+of\s+machine\s+on\s+agents/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_immutable_agent_machine",
    table: "agents",
    sqlPatterns: [/before\s+update\s+of\s+machine\s+on\s+agents/i, /old\.machine/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_single_coordinator_insert",
    table: "workstreams",
    sqlPatterns: [/before\s+insert\s+on\s+workstreams/i, /new\.coordinator_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_single_coordinator_update",
    table: "workstreams",
    sqlPatterns: [/before\s+update\s+of\s+coordinator_id/i, /new\.coordinator_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_main_not_coordinator_insert",
    table: "workstreams",
    sqlPatterns: [/before\s+insert\s+on\s+workstreams/i, /new\.main_agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_main_not_coordinator_update",
    table: "workstreams",
    sqlPatterns: [/before\s+update\s+of\s+main_agent_id\s+on\s+workstreams/i, /new\.main_agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_agent_delete",
    table: "agents",
    sqlPatterns: [/before\s+delete\s+on\s+agents/i, /coordinator_id\s*=\s*old\.id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_not_thread",
    table: "workstream_threads",
    sqlPatterns: [/before\s+insert\s+on\s+workstream_threads/i, /coordinator_id\s*=\s*new\.agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_not_thread_update",
    table: "workstream_threads",
    sqlPatterns: [/before\s+update\s+of\s+agent_id\s+on\s+workstream_threads/i, /coordinator_id\s*=\s*new\.agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_not_idea",
    table: "agent_ideas",
    sqlPatterns: [/before\s+insert\s+on\s+agent_ideas/i, /coordinator_id\s*=\s*new\.agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_not_idea_update",
    table: "agent_ideas",
    sqlPatterns: [/before\s+update\s+of\s+agent_id\s+on\s+agent_ideas/i, /coordinator_id\s*=\s*new\.agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_not_active_worker",
    table: "dispatch_workers",
    sqlPatterns: [/before\s+insert\s+on\s+dispatch_workers/i, /coordinator_id\s*=\s*new\.agent_id/i, /raise\s*\(\s*abort/i],
  },
  {
    name: "require_coordinator_not_active_worker_update",
    table: "dispatch_workers",
    sqlPatterns: [/before\s+update\s+of\s+agent_id/i, /coordinator_id\s*=\s*new\.agent_id/i, /raise\s*\(\s*abort/i],
  },
];

export type RegistrySchemaKind = "single-machine" | "persistent-machine";

export interface IntegritySummary {
  kind: RegistrySchemaKind;
  localMachine: string | null;
  agents: number;
  workstreams: number;
  coordinators: number;
  cursors: number;
}

export interface BackupReceipt {
  version: number;
  backupDir: string;
  backupFile: string;
  manifestFile: string;
  kind: RegistrySchemaKind;
  sha256: string;
  stateDigest: string;
  size: number;
  localMachine: string | null;
  createdAt: number;
}

export interface BackupRegistryOptions {
  expectedKind?: RegistrySchemaKind;
  now?: number;
  /** Test-only hook invoked after online backup capture, before final verification/manifest write. */
  afterCapture?: () => void;
}

export interface VerifyBackupOptions {
  expectedSha256: string;
  expectedStateDigest?: string;
  expectedKind?: RegistrySchemaKind;
}

interface IdentityRow {
  id: string;
  source: string;
  kind: string | null;
  product: string | null;
  agent_session: string | null;
  external_id: string | null;
  pane_id: string | null;
  ended_at: number | null;
}

function quoteIdent(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function rejectUnsafePathString(filePath: string, label: string): void {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath === ":memory:" ||
    filePath.startsWith("file:") ||
    filePath.includes("\0")
  ) {
    throw new Error(`Invalid ${label} path`);
  }
}

function isSqliteSidecarBasename(filePath: string): boolean {
  const lower = path.basename(filePath).toLowerCase();
  return lower.endsWith("-wal") || lower.endsWith("-shm") || lower.endsWith("-journal");
}

function normalizePathForCompare(filePath: string): string {
  return filePath.toLowerCase();
}

function lstatOrNull(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

function pathExistsNoFollow(filePath: string): boolean {
  return lstatOrNull(filePath) !== null;
}

function canonicalExistingOrAncestor(filePath: string): string {
  // Walk upward without lexically collapsing '..' across symlinks first.
  const raw = path.isAbsolute(filePath) ? filePath : `${process.cwd()}/${filePath}`;
  const tail: string[] = [];
  let cursor = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(filePath);
      const base = path.basename(cursor);
      if (base === "." || base === "..") return path.resolve(filePath);
      tail.push(base);
      cursor = parent;
    }
  }
}

function pathIdentityKey(filePath: string): string | null {
  try {
    const st = lstatSync(filePath);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

function liveRegistryGuards(): { paths: Set<string>; inodes: Set<string> } {
  const home = process.env.HOME;
  if (typeof home !== "string" || home.length === 0 || home.includes("\0")) {
    throw new Error("Cannot determine live registry path from HOME");
  }
  const bases: string[] = [path.join(home, ".config", "agent-manager", "registry.db")];

  // Preserve exact AM_REGISTRY spelling including trailing whitespace, matching server/main.ts.
  const envPath = process.env.AM_REGISTRY;
  if (envPath !== undefined && envPath.length > 0) {
    if (envPath === ":memory:" || envPath.startsWith("file:") || envPath.includes("\0")) {
      throw new Error("Ambiguous AM_REGISTRY path");
    }
    bases.push(envPath);
  }

  const paths = new Set<string>();
  const inodes = new Set<string>();
  const addBaseAndSidecars = (base: string) => {
    const lexical = path.resolve(base);
    const canonical = canonicalExistingOrAncestor(base);
    for (const root of [lexical, canonical]) {
      for (const suffix of SQLITE_SIDECARS) {
        const candidate = root + suffix;
        paths.add(normalizePathForCompare(candidate));
        const idKey = pathIdentityKey(candidate);
        if (idKey) inodes.add(idKey);
      }
    }
    // If the live path itself is a symlink, protect its resolved target too.
    try {
      const realTarget = realpathSync.native(base);
      for (const suffix of SQLITE_SIDECARS) {
        const candidate = realTarget + suffix;
        paths.add(normalizePathForCompare(candidate));
        const idKey = pathIdentityKey(candidate);
        if (idKey) inodes.add(idKey);
      }
    } catch {
      // Live file need not exist yet.
    }
  };
  for (const base of bases) addBaseAndSidecars(base);
  return { paths, inodes };
}

function assertNotLiveAlias(
  resolvedPath: string,
  label: string,
  live: { paths: Set<string>; inodes: Set<string> },
  checkSidecars: boolean,
): void {
  const suffixes = checkSidecars ? SQLITE_SIDECARS : ([""] as const);
  for (const suffix of suffixes) {
    const candidate = resolvedPath + suffix;
    const norm = normalizePathForCompare(canonicalExistingOrAncestor(candidate));
    const idKey = pathIdentityKey(candidate);
    if (live.paths.has(norm) || (idKey !== null && live.inodes.has(idKey))) {
      throw new Error(`Refusing live registry path for ${label}; use a separate offline copy`);
    }
  }
}

/**
 * Resolves an input file ONCE with realpathSync.native and validates that exact resolved
 * filesystem identity against symlinks, hard links, sidecar basenames, and live registry paths.
 * Callers must use ONLY the returned resolved path for all subsequent reads and sidecar checks.
 */
function resolveAndGuardInputFile(
  inputPath: string,
  label: string,
  options: { checkSidecars?: boolean } = {},
): string {
  rejectUnsafePathString(inputPath, label);
  const checkSidecars = options.checkSidecars !== false;
  const live = liveRegistryGuards();

  // Check the supplied leaf before realpath so symlinks at the leaf are rejected immediately.
  let leafStat;
  try {
    leafStat = lstatSync(inputPath);
  } catch {
    throw new Error(`Missing ${label}`);
  }
  if (leafStat.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}`);
  if (!leafStat.isFile()) throw new Error(`Expected regular file for ${label}`);

  // Resolve parent directory symlinks and '..' traversals ONCE via the OS kernel.
  const resolved = realpathSync.native(inputPath);
  const resolvedStat = lstatSync(resolved);
  if (resolvedStat.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}`);
  if (!resolvedStat.isFile()) throw new Error(`Expected regular file for ${label}`);

  // Guard both the supplied lexical path and the OS-resolved path against live registries.
  assertNotLiveAlias(path.resolve(inputPath), label, live, checkSidecars);
  assertNotLiveAlias(resolved, label, live, checkSidecars);

  if (checkSidecars && isSqliteSidecarBasename(resolved)) {
    throw new Error(`Refusing SQLite sidecar filename for ${label}`);
  }
  if (resolvedStat.nlink > 1) {
    throw new Error(`Refusing hard-linked ${label}; use a single unlinked offline file`);
  }

  if (checkSidecars) {
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      const sidecar = resolved + suffix;
      const sideStat = lstatOrNull(sidecar);
      if (!sideStat) continue;
      if (sideStat.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}${suffix}`);
      if (!sideStat.isFile()) throw new Error(`Expected regular file for ${label}${suffix}`);
      if (sideStat.nlink > 1) {
        throw new Error(`Refusing hard-linked ${label}${suffix}; use a single unlinked offline file`);
      }
    }
  }
  return resolved;
}

function resolveAndGuardNewBackupDir(destinationDir: string, resolvedSource: string): string {
  rejectUnsafePathString(destinationDir, "backup directory");
  const trimmedTrailing = destinationDir.length > 1 ? destinationDir.replace(/\/+$/, "") : destinationDir;
  const leafName = path.basename(trimmedTrailing);
  if (!leafName || leafName === "." || leafName === ".." || leafName === "/") {
    throw new Error("Invalid backup directory name");
  }
  if (isSqliteSidecarBasename(leafName)) {
    throw new Error("Refusing SQLite sidecar filename for backup directory");
  }

  // Resolve the parent directory ONCE via OS kernel (never lexically collapsing '..' across symlinks).
  const rawParent = path.dirname(trimmedTrailing);
  let parentStat;
  try {
    parentStat = statSync(rawParent);
  } catch {
    throw new Error("Parent directory of backup destination does not exist");
  }
  if (!parentStat.isDirectory()) throw new Error("Parent of backup destination is not a directory");

  const resolvedParent = realpathSync.native(rawParent);
  const resolvedDir = path.join(resolvedParent, leafName);

  const live = liveRegistryGuards();
  assertNotLiveAlias(resolvedDir, "backup directory", live, true);
  assertNotLiveAlias(path.join(resolvedDir, BACKUP_DB_FILENAME), "backup file", live, true);
  assertNotLiveAlias(path.join(resolvedDir, BACKUP_MANIFEST_FILENAME), "backup manifest", live, false);

  const srcNorm = normalizePathForCompare(resolvedSource);
  if (
    normalizePathForCompare(resolvedDir) === srcNorm ||
    normalizePathForCompare(path.join(resolvedDir, BACKUP_DB_FILENAME)) === srcNorm
  ) {
    throw new Error("Backup destination overlaps source database");
  }

  for (const candidate of [trimmedTrailing, resolvedDir]) {
    let leafStat;
    try {
      leafStat = lstatSync(candidate);
    } catch {
      leafStat = null;
    }
    if (leafStat) {
      if (leafStat.isSymbolicLink()) throw new Error("Refusing symlink for backup directory");
      throw new Error("Backup directory already exists; choose a new private destination directory");
    }
  }
  return resolvedDir;
}

function readSqliteHeader(filePath: string, label: string): Buffer {
  const header = Buffer.alloc(100);
  const fd = openSync(filePath, "r");
  try {
    const bytes = readSync(fd, header, 0, 100, 0);
    if (bytes < 100 || !header.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
      throw new Error(`Expected a valid SQLite database for ${label}`);
    }
  } finally {
    closeSync(fd);
  }
  return header;
}

function sqliteReadOnlyImmutableUri(resolvedPath: string): string {
  const encoded = resolvedPath.split("/").map(encodeURIComponent).join("/");
  return `file:${encoded}?mode=ro&immutable=1`;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function fsyncFile(filePath: string): void {
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fsyncDir(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems disallow fsync on read-only directory descriptors.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as { name: string }[]).map((c) => c.name),
  );
}

function hasMachineScopedSchema(db: DatabaseSync): boolean {
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('hub_machine_registry','hub_report_cursors') LIMIT 1",
      )
      .get()
  ) {
    return true;
  }
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE name='machine' LIMIT 1").get());
}

function assertIndexSchema(
  db: DatabaseSync,
  table: string,
  indexName: string,
  expectedColumns: readonly string[],
  requireUnique: boolean,
  wherePattern: RegExp,
): void {
  const list = db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all() as {
    name: string;
    unique: number;
  }[];
  const meta = list.find((item) => item.name === indexName);
  if (!meta) throw new Error(`Missing required index ${indexName}`);
  if (requireUnique && meta.unique !== 1) throw new Error(`Expected unique index ${indexName}`);
  const cols = (
    db.prepare(`PRAGMA index_info(${quoteIdent(indexName)})`).all() as { seqno: number; name: string }[]
  )
    .sort((a, b) => a.seqno - b.seqno)
    .map((c) => c.name);
  if (cols.length !== expectedColumns.length || cols.some((col, i) => col !== expectedColumns[i])) {
    throw new Error(`Unexpected columns on index ${indexName}`);
  }
  const master = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND name=?")
    .get(table, indexName) as { sql: string | null } | undefined;
  if (!master?.sql || !wherePattern.test(master.sql)) {
    throw new Error(`Unexpected predicate on index ${indexName}`);
  }
}

function assertTriggerSchema(
  db: DatabaseSync,
  name: string,
  table: string,
  patterns: readonly RegExp[],
): void {
  const row = db
    .prepare("SELECT tbl_name, sql FROM sqlite_master WHERE type='trigger' AND name=?")
    .get(name) as { tbl_name: string; sql: string | null } | undefined;
  if (!row || row.tbl_name !== table || typeof row.sql !== "string") {
    throw new Error(`Missing required enforcement trigger ${name}`);
  }
  for (const pattern of patterns) {
    if (!pattern.test(row.sql)) {
      throw new Error(`Invalid enforcement trigger definition for ${name}`);
    }
  }
}

function assertNoCycles(edges: ReadonlyMap<string, string | null>, label: string): void {
  const state = new Map<string, 1 | 2>();
  for (const start of edges.keys()) {
    if (state.has(start)) continue;
    let current: string | null = start;
    const pathNodes: string[] = [];
    while (current !== null) {
      const seen = state.get(current);
      if (seen === 1) throw new Error(`Cycle detected in ${label}`);
      if (seen === 2) break;
      state.set(current, 1);
      pathNodes.push(current);
      current = edges.get(current) ?? null;
    }
    for (const node of pathNodes) state.set(node, 2);
  }
}

function isValidMappedLocalKey(row: IdentityRow, localKey: string): boolean {
  if (row.source !== "herdr") {
    if (row.product !== null && row.product !== row.source) return false;
    if (row.external_id !== null && row.external_id !== "") {
      return localKey === row.source + ":" + row.external_id;
    }
    return localKey === "agent:" + row.id;
  }
  const kindProduct = row.kind !== null ? herdrProduct(row.kind) : null;
  if (row.product !== null && kindProduct !== null && row.product !== kindProduct) return false;
  const effectiveProduct = row.product ?? kindProduct;
  if (effectiveProduct && row.agent_session) {
    if (localKey === effectiveProduct + ":" + row.agent_session) return true;
    return row.ended_at !== null && localKey === "herdr-stopped:" + row.id;
  }
  if (row.ended_at === null) {
    if (row.pane_id) return localKey === "pane:" + row.pane_id;
    return localKey === "herdr-stopped:" + row.id;
  }
  return localKey === "herdr-stopped:" + row.id || (Boolean(row.pane_id) && localKey === "pane:" + row.pane_id);
}

function originMappingDigest(db: DatabaseSync): string {
  const hash = createHash("sha256");
  const entries = db.prepare(
    `SELECT a.id,a.source,a.kind,a.product,a.agent_session,a.external_id,a.pane_id,a.ended_at,
      k.machine,k.local_key,k.global_key
     FROM agents a LEFT JOIN hub_agent_keys k ON k.agent_id=a.id ORDER BY a.id`,
  );
  for (const entry of entries.iterate()) hash.update(JSON.stringify(entry));
  return hash.digest("hex");
}

export function logicalStateDigest(db: DatabaseSync): string {
  const hash = createHash("sha256");
  const schema = db
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all();
  hash.update(JSON.stringify(["schema", schema]));
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  for (const { name } of tables) {
    const cols = (db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as { name: string }[]).map((c) => c.name);
    hash.update(JSON.stringify(["table", name, cols]));
    if (!cols.length) continue;
    const colList = cols.map(quoteIdent).join(", ");
    const stmt = db.prepare(`SELECT ${colList} FROM ${quoteIdent(name)} ORDER BY ${colList}`);
    for (const row of stmt.iterate()) {
      const record = row as Record<string, unknown>;
      hash.update(JSON.stringify(cols.map((col) => record[col] ?? null)));
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get()) {
    const seq = db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all();
    hash.update(JSON.stringify(["sqlite_sequence", seq]));
  }
  return hash.digest("hex");
}

export function verifyRegistryIntegrity(
  db: DatabaseSync,
  options: { expectedKind?: RegistrySchemaKind } = {},
): IntegritySummary {
  const attached = db.prepare("PRAGMA database_list").all();
  if (attached.some((row) => !["main", "temp"].includes(String(row.name)))) {
    throw new Error("Unexpected attached database");
  }
  const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
    throw new Error("SQLite integrity check failed");
  }
  if (db.prepare("PRAGMA foreign_key_check").get()) {
    throw new Error("Broken registry foreign key");
  }

  for (const [table, requiredCols] of Object.entries(REQUIRED_REGISTRY_COLUMNS)) {
    if (!tableExists(db, table)) throw new Error(`Missing registry table ${table}`);
    const cols = tableColumns(db, table);
    for (const col of requiredCols) {
      if (!cols.has(col)) throw new Error(`Missing ${table}.${col} column`);
    }
  }

  const hasPersistentTable = tableExists(db, "hub_machine_registry");
  const hasScopedSchema = hasMachineScopedSchema(db);
  if (hasPersistentTable !== hasScopedSchema) {
    throw new Error("Incomplete persistent machine registry schema");
  }
  const kind: RegistrySchemaKind = hasPersistentTable ? "persistent-machine" : "single-machine";
  if (options.expectedKind && kind !== options.expectedKind) {
    throw new Error(`Expected ${options.expectedKind} registry, found ${kind}`);
  }

  // Verify workstreams schema has no unmigrated legacy column.
  if (tableColumns(db, "workstreams").has("orchestrator_id")) {
    throw new Error("Unmigrated legacy orchestrator_id column");
  }

  // Verify agents parent_id links and acyclicity.
  const agentRows = db.prepare("SELECT id, parent_id FROM agents").all() as {
    id: string;
    parent_id: string | null;
  }[];
  const agentIds = new Set<string>();
  const parentEdges = new Map<string, string | null>();
  for (const row of agentRows) {
    if (typeof row.id !== "string" || !row.id) throw new Error("Invalid agent ID");
    agentIds.add(row.id);
    parentEdges.set(row.id, row.parent_id);
  }
  for (const row of agentRows) {
    if (row.parent_id !== null && (row.parent_id === row.id || !agentIds.has(row.parent_id))) {
      throw new Error("Broken agent parent link");
    }
  }
  assertNoCycles(parentEdges, "agents.parent_id");

  // Verify workstreams and single-coordinator invariants.
  const workstreams = db
    .prepare("SELECT id, main_agent_id, coordinator_id FROM workstreams")
    .all() as { id: string; main_agent_id: string | null; coordinator_id: string | null }[];
  const wsIds = new Set<string>();
  const mainWsByAgent = new Map<string, string>();
  const coordinatorWsByAgent = new Map<string, string>();
  for (const ws of workstreams) {
    wsIds.add(ws.id);
    if (ws.main_agent_id !== null) {
      if (!agentIds.has(ws.main_agent_id)) throw new Error("Broken workstream main_agent_id link");
      const existingMain = mainWsByAgent.get(ws.main_agent_id);
      if (existingMain && existingMain !== ws.id) throw new Error("Duplicate workstream main agent");
      mainWsByAgent.set(ws.main_agent_id, ws.id);
    }
    if (ws.coordinator_id !== null) {
      if (!agentIds.has(ws.coordinator_id)) throw new Error("Broken workstream coordinator_id link");
      if (coordinatorWsByAgent.has(ws.coordinator_id)) throw new Error("Duplicate workstream coordinator");
      coordinatorWsByAgent.set(ws.coordinator_id, ws.id);
    }
  }
  for (const [coordId] of coordinatorWsByAgent) {
    if (mainWsByAgent.has(coordId)) throw new Error("Coordinator conflicts with main agent");
  }

  // Verify dispatch_workers links; preserve closed history after workstream deletion.
  const activeWorkerWs = new Map<string, string>();
  const workers = db.prepare("SELECT agent_id, workstream_id, closed_at FROM dispatch_workers").all() as {
    agent_id: string;
    workstream_id: string;
    closed_at: number | null;
  }[];
  for (const w of workers) {
    if (!agentIds.has(w.agent_id)) throw new Error("Broken dispatch_workers agent link");
    if (w.closed_at === null) {
      if (!wsIds.has(w.workstream_id)) throw new Error("Broken dispatch_workers workstream link");
      if (coordinatorWsByAgent.has(w.agent_id)) throw new Error("Coordinator conflicts with active dispatch worker");
      if (mainWsByAgent.has(w.agent_id)) throw new Error("Main agent conflicts with active dispatch worker");
      activeWorkerWs.set(w.agent_id, w.workstream_id);
    }
  }
  if (
    db
      .prepare("SELECT 1 FROM dispatch_profiles p LEFT JOIN agents a ON a.id=p.agent_id WHERE a.id IS NULL LIMIT 1")
      .get()
  ) {
    throw new Error("Broken dispatch_profiles agent link");
  }

  // Verify workstream_threads links.
  const threadWsByAgent = new Map<string, string>();
  const threads = db.prepare("SELECT agent_id, workstream_id FROM workstream_threads").all() as {
    agent_id: string;
    workstream_id: string;
  }[];
  for (const t of threads) {
    if (!agentIds.has(t.agent_id)) throw new Error("Broken workstream_threads agent link");
    if (!wsIds.has(t.workstream_id)) throw new Error("Broken workstream_threads workstream link");
    if (coordinatorWsByAgent.has(t.agent_id)) throw new Error("Coordinator conflicts with workstream thread");
    if (activeWorkerWs.has(t.agent_id)) throw new Error("Active dispatch worker conflicts with workstream thread");
    const mainWs = mainWsByAgent.get(t.agent_id);
    if (mainWs && mainWs !== t.workstream_id) throw new Error("Workstream main agent thread mismatch");
    threadWsByAgent.set(t.agent_id, t.workstream_id);
  }
  for (const [mainId, wsId] of mainWsByAgent) {
    if (threadWsByAgent.get(mainId) !== wsId) throw new Error("Workstream main agent missing thread link");
  }

  // Verify ideas tree links and acyclicity.
  const ideas = db.prepare("SELECT id, workstream_id, parent_id FROM ideas").all() as {
    id: string;
    workstream_id: string;
    parent_id: string | null;
  }[];
  const ideaWs = new Map<string, string>();
  const ideaParents = new Map<string, string | null>();
  for (const idea of ideas) {
    if (!wsIds.has(idea.workstream_id)) throw new Error("Broken idea workstream link");
    ideaWs.set(idea.id, idea.workstream_id);
    ideaParents.set(idea.id, idea.parent_id);
  }
  for (const idea of ideas) {
    if (idea.parent_id !== null) {
      const parentWs = ideaWs.get(idea.parent_id);
      if (!parentWs || parentWs !== idea.workstream_id || idea.parent_id === idea.id) {
        throw new Error("Broken idea parent link");
      }
    }
  }
  assertNoCycles(ideaParents, "ideas.parent_id");

  // Verify agent_ideas links.
  const agentIdeas = db.prepare("SELECT agent_id, idea_id FROM agent_ideas").all() as {
    agent_id: string;
    idea_id: string;
  }[];
  for (const link of agentIdeas) {
    if (!agentIds.has(link.agent_id)) throw new Error("Broken agent_ideas agent link");
    if (coordinatorWsByAgent.has(link.agent_id)) throw new Error("Coordinator conflicts with idea link");
    const targetWs = ideaWs.get(link.idea_id) ?? (wsIds.has(link.idea_id) ? link.idea_id : null);
    if (!targetWs) throw new Error("Broken agent_ideas target link");
    const threadWs = threadWsByAgent.get(link.agent_id);
    if (threadWs && threadWs !== targetWs) throw new Error("agent_ideas workstream mismatch with thread");
    const mainWs = mainWsByAgent.get(link.agent_id);
    if (mainWs && mainWs !== targetWs) throw new Error("agent_ideas workstream mismatch with main agent");
    const workerWs = activeWorkerWs.get(link.agent_id);
    if (workerWs && workerWs !== targetWs) throw new Error("agent_ideas workstream mismatch with active worker");
  }

  // Verify messages, status_events, agent_tasks links.
  if (db.prepare("SELECT 1 FROM messages m LEFT JOIN agents a ON a.id=m.to_agent_id WHERE a.id IS NULL LIMIT 1").get()) {
    throw new Error("Broken messages recipient link");
  }
  if (
    db
      .prepare(
        "SELECT 1 FROM messages m LEFT JOIN agents a ON a.id=m.from_agent_id WHERE m.from_agent_id IS NOT NULL AND a.id IS NULL LIMIT 1",
      )
      .get()
  ) {
    throw new Error("Broken messages sender link");
  }
  if (
    db.prepare("SELECT 1 FROM status_events s LEFT JOIN agents a ON a.id=s.agent_id WHERE a.id IS NULL LIMIT 1").get()
  ) {
    throw new Error("Broken status_events agent link");
  }
  if (
    db.prepare("SELECT 1 FROM agent_tasks t LEFT JOIN agents a ON a.id=t.agent_id WHERE a.id IS NULL LIMIT 1").get()
  ) {
    throw new Error("Broken agent_tasks agent link");
  }

  let localMachine: string | null = null;
  let cursors = 0;

  if (kind === "single-machine") {
    assertIndexSchema(db, "agents", "agents_external", ["source", "external_id"], true, /where\s+external_id\s+is\s+not\s+null/i);
    assertIndexSchema(
      db,
      "agents",
      "agents_product_session",
      ["product", "agent_session"],
      true,
      /where\s+product\s+is\s+not\s+null\s+and\s+agent_session\s+is\s+not\s+null/i,
    );
    assertIndexSchema(db, "agents", "agents_pane", ["source", "pane_id"], false, /where\s+ended_at\s+is\s+null/i);
  } else {
    if (!tableColumns(db, "agents").has("machine")) throw new Error("Missing agents.machine column");
    for (const [table, requiredCols] of Object.entries(REQUIRED_PERSISTENT_COLUMNS)) {
      if (!tableExists(db, table)) throw new Error(`Missing persistent table ${table}`);
      const cols = tableColumns(db, table);
      for (const col of requiredCols) {
        if (!cols.has(col)) throw new Error(`Missing ${table}.${col} column`);
      }
    }

    assertIndexSchema(
      db,
      "agents",
      "agents_external",
      ["machine", "source", "external_id"],
      true,
      /where\s+external_id\s+is\s+not\s+null/i,
    );
    assertIndexSchema(
      db,
      "agents",
      "agents_product_session",
      ["machine", "product", "agent_session"],
      true,
      /where\s+product\s+is\s+not\s+null\s+and\s+agent_session\s+is\s+not\s+null/i,
    );
    assertIndexSchema(
      db,
      "agents",
      "agents_pane",
      ["machine", "source", "pane_id"],
      false,
      /where\s+ended_at\s+is\s+null/i,
    );
    assertIndexSchema(
      db,
      "workstreams",
      "workstreams_single_coordinator",
      ["coordinator_id"],
      true,
      /where\s+coordinator_id\s+is\s+not\s+null/i,
    );

    for (const trigger of REQUIRED_PERSISTENT_TRIGGERS) {
      assertTriggerSchema(db, trigger.name, trigger.table, trigger.sqlPatterns);
    }

    const metaRows = db.prepare("SELECT * FROM hub_machine_registry").all() as {
      singleton: number;
      version: number;
      local_machine: string;
      created_at: number;
      source_digest: string;
      backup_sha256: string;
    }[];
    const meta = metaRows[0];
    if (
      metaRows.length !== 1 ||
      !meta ||
      meta.singleton !== 1 ||
      meta.version !== BACKUP_FORMAT_VERSION ||
      typeof meta.local_machine !== "string" ||
      !machineName.test(meta.local_machine) ||
      typeof meta.source_digest !== "string" ||
      !HEX64.test(meta.source_digest) ||
      typeof meta.backup_sha256 !== "string" ||
      !HEX64.test(meta.backup_sha256)
    ) {
      throw new Error("Invalid persistent machine registry metadata");
    }
    localMachine = meta.local_machine;

    const origins = db.prepare("SELECT machine, count, digest FROM hub_identity_origin").all() as {
      machine: string;
      count: number;
      digest: string;
    }[];
    const origin = origins[0];
    if (
      origins.length !== 1 ||
      !origin ||
      origin.machine !== localMachine ||
      !Number.isSafeInteger(origin.count) ||
      origin.count < 0 ||
      typeof origin.digest !== "string" ||
      !HEX64.test(origin.digest)
    ) {
      throw new Error("Invalid hub_identity_origin metadata");
    }

    const mapped = db
      .prepare(
        `SELECT a.id, a.machine, a.source, a.kind, a.product, a.external_id, a.agent_session, a.pane_id, a.ended_at,
                k.agent_id AS key_agent, k.machine AS key_machine, k.local_key, k.global_key
         FROM agents a LEFT JOIN hub_agent_keys k ON k.agent_id = a.id`,
      )
      .all() as unknown as (IdentityRow & {
      machine: string | null;
      key_agent: string | null;
      key_machine: string | null;
      local_key: string | null;
      global_key: string | null;
    })[];
    for (const row of mapped) {
      if (
        typeof row.machine !== "string" ||
        !machineName.test(row.machine) ||
        row.key_agent !== row.id ||
        row.key_machine !== row.machine ||
        typeof row.local_key !== "string" ||
        !row.local_key ||
        !isValidMappedLocalKey(row, row.local_key) ||
        row.global_key !== machineKey(row.machine, row.local_key)
      ) {
        throw new Error("Damaged machine identity mapping");
      }
    }
    if (
      db
        .prepare("SELECT 1 FROM hub_agent_keys k LEFT JOIN agents a ON a.id=k.agent_id WHERE a.id IS NULL LIMIT 1")
        .get()
    ) {
      throw new Error("Orphan hub_agent_keys mapping");
    }

    const cursorRows = db
      .prepare("SELECT machine, enrollment, received, fingerprint FROM hub_report_cursors")
      .all() as { machine: string; enrollment: string; received: number; fingerprint: string }[];
    for (const cursor of cursorRows) {
      if (
        typeof cursor.machine !== "string" ||
        !machineName.test(cursor.machine) ||
        typeof cursor.enrollment !== "string" ||
        !HEX64.test(cursor.enrollment) ||
        !Number.isSafeInteger(cursor.received) ||
        cursor.received < 0 ||
        typeof cursor.fingerprint !== "string" ||
        !HEX64.test(cursor.fingerprint)
      ) {
        throw new Error("Invalid hub_report_cursors entry");
      }
    }
    cursors = cursorRows.length;

    const localKeyCount = Number(
      (db.prepare("SELECT count(*) AS n FROM hub_agent_keys WHERE machine = ?").get(origin.machine) as { n: number })
        .n,
    );
    if (cursors === 0) {
      const foreignKey = db.prepare("SELECT 1 FROM hub_agent_keys WHERE machine <> ? LIMIT 1").get(origin.machine);
      if (foreignKey || localKeyCount !== origin.count || originMappingDigest(db) !== origin.digest) {
        throw new Error("Origin mapping count or digest mismatch");
      }
    } else if (localKeyCount < origin.count) {
      throw new Error("Origin mapping count mismatch");
    }
  }

  return {
    kind,
    localMachine,
    agents: agentRows.length,
    workstreams: workstreams.length,
    coordinators: coordinatorWsByAgent.size,
    cursors,
  };
}

/**
 * Backs up an offline registry database using SQLite's online backup API from one
 * read-only source connection into a NEW exclusively created private directory (0700)
 * and NEW exclusive private file (O_EXCL, 0600). Retains incomplete output on failure
 * without issuing manifest.json or returning a success receipt.
 */
export async function backupRegistry(
  sourceFile: string,
  destinationDir: string,
  options: BackupRegistryOptions = {},
): Promise<BackupReceipt> {
  // Resolve source ONCE and use that exact resolved identity for every guard and read.
  const resolvedSource = resolveAndGuardInputFile(sourceFile, "source registry", { checkSidecars: true });
  const header = readSqliteHeader(resolvedSource, "source registry");
  const isWalHeader = header[18] === 2 || header[19] === 2;
  const hasWal = pathExistsNoFollow(resolvedSource + "-wal");
  const hasShm = pathExistsNoFollow(resolvedSource + "-shm");
  const hasJournal = pathExistsNoFollow(resolvedSource + "-journal");

  // Reject unsafe detached journals before creating any destination directory or opening SQLite.
  if (hasJournal) {
    throw new Error("Refusing source with hot rollback journal; close or recover source before backup");
  }
  if (!isWalHeader && (hasWal || hasShm)) {
    throw new Error("Refusing rollback-journal source with unexpected WAL/SHM sidecars");
  }
  if (isWalHeader && hasWal !== hasShm) {
    throw new Error("Refusing source with detached WAL/SHM journal");
  }

  const closedWalMode = isWalHeader && !hasWal && !hasShm;
  const beforeStat = closedWalMode ? lstatSync(resolvedSource) : null;
  const beforeSha = closedWalMode ? sha256File(resolvedSource) : null;

  // Validate destination directory path and create ONE new private directory exclusively (no recursive).
  const resolvedDir = resolveAndGuardNewBackupDir(destinationDir, resolvedSource);
  try {
    mkdirSync(resolvedDir, { mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      throw new Error("Backup directory already exists; choose a new private destination directory");
    }
    throw error;
  }
  chmodSync(resolvedDir, 0o700);

  const backupFile = path.join(resolvedDir, BACKUP_DB_FILENAME);
  const manifestFile = path.join(resolvedDir, BACKUP_MANIFEST_FILENAME);

  // Create the destination database file exclusively (O_CREAT | O_EXCL | O_NOFOLLOW, 0600).
  const dstFd = openSync(
    backupFile,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  let dstInode: { dev: number; ino: number };
  try {
    const st = fstatSync(dstFd);
    dstInode = { dev: st.dev, ino: st.ino };
    chmodSync(backupFile, 0o600);
  } finally {
    closeSync(dstFd);
  }

  // Capture via SQLite online backup API from ONE read-only source connection.
  const srcOpenTarget = closedWalMode ? sqliteReadOnlyImmutableUri(resolvedSource) : resolvedSource;
  const srcDb = new DatabaseSync(srcOpenTarget, { readOnly: true });
  try {
    if (!closedWalMode) srcDb.exec("PRAGMA busy_timeout = 5000;");
    await sqliteBackup(srcDb, backupFile);
  } finally {
    srcDb.close();
  }

  options.afterCapture?.();

  // For cleanly closed WAL sources, prove no concurrent writer touched the source during capture.
  if (closedWalMode) {
    if (
      pathExistsNoFollow(resolvedSource + "-wal") ||
      pathExistsNoFollow(resolvedSource + "-shm") ||
      pathExistsNoFollow(resolvedSource + "-journal")
    ) {
      throw new Error("Source WAL/journal activity appeared during closed-WAL backup; capture not proven safe");
    }
    const afterStat = lstatSync(resolvedSource);
    if (
      !beforeStat ||
      !beforeSha ||
      afterStat.dev !== beforeStat.dev ||
      afterStat.ino !== beforeStat.ino ||
      afterStat.size !== beforeStat.size ||
      afterStat.mtimeMs !== beforeStat.mtimeMs ||
      sha256File(resolvedSource) !== beforeSha
    ) {
      throw new Error("Source database changed during closed-WAL backup; capture not proven safe");
    }
  }

  // Confirm backupFile is still our exclusively created inode before normalizing journal mode.
  const postCaptureStat = lstatSync(backupFile);
  if (
    postCaptureStat.isSymbolicLink() ||
    !postCaptureStat.isFile() ||
    postCaptureStat.nlink !== 1 ||
    postCaptureStat.dev !== dstInode.dev ||
    postCaptureStat.ino !== dstInode.ino
  ) {
    throw new Error("Backup file identity changed during capture");
  }

  // Normalize the newly created backup to rollback-journal DELETE mode if captured from WAL
  // so subsequent read-only verification never creates -wal or -shm sidecars.
  const preNormHeader = readSqliteHeader(backupFile, "backup file");
  if (preNormHeader[18] !== 1 || preNormHeader[19] !== 1) {
    const normalizeDb = new DatabaseSync(backupFile);
    try {
      normalizeDb.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;");
    } finally {
      normalizeDb.close();
    }
  }
  chmodSync(backupFile, 0o600);
  fsyncFile(backupFile);

  // Fail closed if any unexpected file or SQLite sidecar exists in the backup directory.
  const dirEntries = readdirSync(resolvedDir).sort();
  if (dirEntries.length !== 1 || dirEntries[0] !== BACKUP_DB_FILENAME) {
    throw new Error(`Unexpected files in backup directory: ${dirEntries.join(", ")}`);
  }

  // Verify the backup read-only (header must now be rollback-journal DELETE so zero sidecars are created).
  const backupHeader = readSqliteHeader(backupFile, "backup file");
  if (backupHeader[18] !== 1 || backupHeader[19] !== 1) {
    throw new Error("Backup database is not in clean rollback-journal mode");
  }
  let summary: IntegritySummary;
  let stateDigest: string;
  const verifyDb = new DatabaseSync(backupFile, { readOnly: true });
  try {
    verifyDb.exec("PRAGMA busy_timeout = 5000;");
    summary = verifyRegistryIntegrity(verifyDb, { expectedKind: options.expectedKind });
    stateDigest = logicalStateDigest(verifyDb);
  } finally {
    verifyDb.close();
  }

  const finalStat = lstatSync(backupFile);
  if (
    finalStat.isSymbolicLink() ||
    !finalStat.isFile() ||
    finalStat.nlink !== 1 ||
    finalStat.dev !== dstInode.dev ||
    finalStat.ino !== dstInode.ino
  ) {
    throw new Error("Backup file identity changed before manifest write");
  }
  const sha256 = sha256File(backupFile);
  const size = finalStat.size;
  const createdAt = options.now ?? Date.now();

  const manifestPayload = {
    version: BACKUP_FORMAT_VERSION,
    file: BACKUP_DB_FILENAME,
    kind: summary.kind,
    sha256,
    stateDigest,
    size,
    localMachine: summary.localMachine,
    createdAt,
  };
  writeFileSync(manifestFile, JSON.stringify(manifestPayload, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(manifestFile, 0o600);
  fsyncFile(manifestFile);
  fsyncDir(resolvedDir);

  // Confirm final directory contains strictly registry.backup.db and manifest.json.
  const finalEntries = readdirSync(resolvedDir).sort();
  if (
    finalEntries.length !== 2 ||
    finalEntries[0] !== BACKUP_MANIFEST_FILENAME ||
    finalEntries[1] !== BACKUP_DB_FILENAME
  ) {
    throw new Error(`Unexpected files in completed backup directory: ${finalEntries.join(", ")}`);
  }

  return {
    version: BACKUP_FORMAT_VERSION,
    backupDir: resolvedDir,
    backupFile,
    manifestFile,
    kind: summary.kind,
    sha256,
    stateDigest,
    size,
    localMachine: summary.localMachine,
    createdAt,
  };
}

/**
 * Verifies a backup directory strictly read-only against a caller-supplied expected SHA-256
 * hash, full schema (every column Registry writes, index predicates, and persistent triggers),
 * and logical state digest. Creates no files or sidecars.
 */
export function verifyBackup(backupDir: string, options: VerifyBackupOptions): BackupReceipt {
  rejectUnsafePathString(backupDir, "backup directory");
  if (!options || typeof options.expectedSha256 !== "string" || !HEX64.test(options.expectedSha256)) {
    throw new Error("Expected a 64-character lowercase hex expectedSha256 for verification");
  }
  if (options.expectedStateDigest !== undefined && !HEX64.test(options.expectedStateDigest)) {
    throw new Error("Expected a 64-character lowercase hex expectedStateDigest");
  }

  let dirLeaf;
  try {
    dirLeaf = lstatSync(backupDir);
  } catch {
    throw new Error("Missing backup directory");
  }
  if (dirLeaf.isSymbolicLink()) throw new Error("Refusing symlink for backup directory");
  if (!dirLeaf.isDirectory()) throw new Error("Expected directory for backup verification");

  const resolvedDir = realpathSync.native(backupDir);
  const live = liveRegistryGuards();
  assertNotLiveAlias(resolvedDir, "backup directory", live, true);

  const entries = readdirSync(resolvedDir).sort();
  if (
    entries.length !== 2 ||
    entries[0] !== BACKUP_MANIFEST_FILENAME ||
    entries[1] !== BACKUP_DB_FILENAME
  ) {
    throw new Error(`Backup directory is incomplete or contains unexpected files: ${entries.join(", ")}`);
  }

  const resolvedBackup = resolveAndGuardInputFile(path.join(resolvedDir, BACKUP_DB_FILENAME), "backup file", {
    checkSidecars: true,
  });
  const resolvedManifest = resolveAndGuardInputFile(path.join(resolvedDir, BACKUP_MANIFEST_FILENAME), "backup manifest", {
    checkSidecars: false,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolvedManifest, "utf8"));
  } catch {
    throw new Error("Corrupted backup manifest");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Corrupted backup manifest");
  }
  const meta = parsed as Record<string, unknown>;
  const kind = meta.kind;
  const sha256 = meta.sha256;
  const stateDigest = meta.stateDigest;
  const size = meta.size;
  const localMachine = meta.localMachine;
  const createdAt = meta.createdAt;
  if (
    meta.version !== BACKUP_FORMAT_VERSION ||
    meta.file !== BACKUP_DB_FILENAME ||
    (kind !== "single-machine" && kind !== "persistent-machine") ||
    typeof sha256 !== "string" ||
    !HEX64.test(sha256) ||
    typeof stateDigest !== "string" ||
    !HEX64.test(stateDigest) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    (localMachine !== null && (typeof localMachine !== "string" || !machineName.test(localMachine))) ||
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt)
  ) {
    throw new Error("Invalid backup manifest fields");
  }

  if (options.expectedKind && kind !== options.expectedKind) {
    throw new Error(`Backup kind mismatch: expected ${options.expectedKind}, got ${kind}`);
  }
  if (sha256 !== options.expectedSha256) {
    throw new Error("Backup manifest SHA-256 does not match expected hash");
  }
  if (options.expectedStateDigest && stateDigest !== options.expectedStateDigest) {
    throw new Error("Backup manifest state digest does not match expected digest");
  }

  const beforeBackupStat = lstatSync(resolvedBackup);
  if (beforeBackupStat.size !== size) throw new Error("Backup file size mismatch");
  const actualSha = sha256File(resolvedBackup);
  if (actualSha !== options.expectedSha256) throw new Error("Backup file SHA-256 mismatch");

  // Confirm backup.db is rollback-journal DELETE mode so read-only open creates zero sidecars.
  const header = readSqliteHeader(resolvedBackup, "backup file");
  if (header[18] !== 1 || header[19] !== 1) {
    throw new Error("Refusing backup file not in rollback-journal mode");
  }
  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    if (pathExistsNoFollow(resolvedBackup + suffix)) {
      throw new Error(`Unexpected SQLite sidecar ${BACKUP_DB_FILENAME}${suffix} in backup directory`);
    }
  }

  const db = new DatabaseSync(resolvedBackup, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const summary = verifyRegistryIntegrity(db, { expectedKind: kind });
    if (summary.localMachine !== localMachine) throw new Error("Backup local machine mismatch");
    const actualDigest = logicalStateDigest(db);
    if (actualDigest !== stateDigest) throw new Error("Backup logical state digest mismatch");
  } finally {
    db.close();
  }

  // Confirm the verified file did not change between hashing and closing SQLite.
  const afterBackupStat = lstatSync(resolvedBackup);
  if (
    afterBackupStat.isSymbolicLink() ||
    !afterBackupStat.isFile() ||
    afterBackupStat.nlink !== 1 ||
    afterBackupStat.dev !== beforeBackupStat.dev ||
    afterBackupStat.ino !== beforeBackupStat.ino ||
    afterBackupStat.size !== size ||
    afterBackupStat.mtimeMs !== beforeBackupStat.mtimeMs ||
    sha256File(resolvedBackup) !== options.expectedSha256
  ) {
    throw new Error("Backup file changed during verification");
  }

  // Confirm verification created no sidecars or extra files.
  const afterEntries = readdirSync(resolvedDir).sort();
  if (
    afterEntries.length !== 2 ||
    afterEntries[0] !== BACKUP_MANIFEST_FILENAME ||
    afterEntries[1] !== BACKUP_DB_FILENAME
  ) {
    throw new Error("Unexpected files appeared in backup directory during verification");
  }

  return {
    version: BACKUP_FORMAT_VERSION,
    backupDir: resolvedDir,
    backupFile: resolvedBackup,
    manifestFile: resolvedManifest,
    kind,
    sha256: actualSha,
    stateDigest,
    size,
    localMachine,
    createdAt,
  };
}
