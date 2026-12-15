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

export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_DB_FILENAME = "registry.backup.db";
export const BACKUP_MANIFEST_FILENAME = "manifest.json";

const HEX64 = /^[a-f0-9]{64}$/;
const SQLITE_SIDECARS = ["", "-wal", "-shm", "-journal"] as const;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");

interface ForeignKeySpec {
  from: string;
  table: string;
  to: string;
  onDelete?: string;
}

interface TableSchemaSpec {
  columns: readonly string[];
  primaryKey: readonly string[];
  rowidPrimaryKey?: boolean;
  uniqueSets?: readonly (readonly string[])[];
  foreignKeys?: readonly ForeignKeySpec[];
}

// Every durable table, column, primary key, unique constraint, and foreign key
// initialized by Registry (server/registry.ts:222-366).
const REQUIRED_REGISTRY_TABLES: Readonly<Record<string, TableSchemaSpec>> = {
  agents: {
    columns: [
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
    primaryKey: ["id"],
    foreignKeys: [{ from: "parent_id", table: "agents", to: "id", onDelete: "SET NULL" }],
  },
  messages: {
    columns: ["id", "from_agent_id", "to_agent_id", "text", "sent_at", "via", "outcome", "error", "read_at"],
    primaryKey: ["id"],
    rowidPrimaryKey: true,
  },
  status_events: {
    columns: ["agent_id", "status", "at"],
    primaryKey: [],
  },
  workstreams: {
    columns: ["id", "name", "main_agent_id", "created_at", "coordinator_id"],
    primaryKey: ["id"],
  },
  workstream_threads: {
    columns: ["agent_id", "workstream_id", "added_at", "title"],
    primaryKey: ["agent_id"],
  },
  agent_tasks: {
    columns: ["id", "agent_id", "task", "at", "by"],
    primaryKey: ["id"],
    rowidPrimaryKey: true,
  },
  ideas: {
    columns: [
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
    primaryKey: ["id"],
  },
  idea_findings: {
    columns: ["id", "idea_id", "text", "by", "at"],
    primaryKey: ["id"],
    rowidPrimaryKey: true,
  },
  agent_ideas: {
    columns: ["agent_id", "idea_id", "by", "at", "label"],
    primaryKey: ["agent_id"],
  },
  parent_changes: {
    columns: [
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
    primaryKey: ["id"],
    rowidPrimaryKey: true,
  },
  dispatch_workers: {
    columns: ["agent_id", "workstream_id", "task", "label", "started_at", "last_task_at", "closed_at"],
    primaryKey: ["agent_id"],
  },
  dispatch_profiles: {
    columns: ["agent_id", "args"],
    primaryKey: ["agent_id"],
  },
  idea_links: {
    columns: [
      "id",
      "workstream_id",
      "idea_a_id",
      "idea_b_id",
      "status",
      "rationale",
      "proposed_by",
      "proposed_at",
      "approved_by",
      "approved_at",
      "revoked_by",
      "revoked_at",
      "revision",
      "created_at",
      "updated_at",
    ],
    primaryKey: ["id"],
    uniqueSets: [["idea_a_id", "idea_b_id"]],
  },
  peer_exchanges: {
    columns: [
      "id",
      "workstream_id",
      "edge_key",
      "relationship",
      "link_id",
      "link_revision",
      "from_idea_id",
      "to_idea_id",
      "from_agent_id",
      "to_agent_id",
      "from_idea_name",
      "to_idea_name",
      "text",
      "no_reply",
      "wake",
      "delivery_mode",
      "message_id",
      "created_at",
      "exchange_id",
      "idempotency_key",
      "status",
      "paused_revision",
      "wake_outcome",
      "wake_error",
      "released_at",
      "released_by",
    ],
    primaryKey: ["id"],
  },
  peer_edge_cursors: {
    columns: ["edge_key", "workstream_id", "last_read_at", "last_exchange_id", "updated_at"],
    primaryKey: ["edge_key"],
  },
  peer_wake_chains: {
    columns: [
      "exchange_id",
      "workstream_id",
      "wake_count",
      "total_wakes",
      "wake_limit",
      "paused_revision",
      "created_at",
      "updated_at",
    ],
    primaryKey: ["exchange_id"],
  },
  todos: {
    columns: [
      "id",
      "workstream_id",
      "owner_id",
      "owner_kind",
      "body",
      "completed",
      "position",
      "revision",
      "created_at",
      "updated_at",
    ],
    primaryKey: ["id"],
  },
  workspace_undo: {
    columns: ["seq", "workstream_id", "action", "payload", "created_at"],
    primaryKey: ["seq"],
    rowidPrimaryKey: true,
  },
  phone_credentials: {
    columns: [
      "id",
      "label",
      "token_hash",
      "created_at",
      "revoked_at",
      "last_used_at",
      "allow_sensitive_details",
    ],
    primaryKey: ["id"],
    uniqueSets: [["token_hash"]],
  },
  experiment_log_sources: {
    columns: [
      "source_id",
      "workstream_id",
      "idea_id",
      "host_id",
      "root_id",
      "rel_path",
      "kind",
      "label",
      "created_at",
      "updated_at",
      "created_by",
    ],
    primaryKey: ["source_id"],
    uniqueSets: [["workstream_id", "host_id", "root_id", "rel_path", "kind"]],
  },
  notification_deliveries: {
    columns: [
      "id",
      "episode_id",
      "episode_key",
      "event_ref",
      "kind",
      "channel",
      "status",
      "attempts",
      "next_retry_at",
      "last_error",
      "summary",
      "navigate_url",
      "active",
      "created_at",
      "updated_at",
      "delivered_at",
      "recovered_at",
    ],
    primaryKey: ["id"],
    rowidPrimaryKey: true,
    uniqueSets: [["episode_id", "channel"]],
  },
};

// Durable table lazily created by TranscriptStore.ensureMigrated() inside registry.db.
const OPTIONAL_DURABLE_TABLES: Readonly<Record<string, TableSchemaSpec>> = {
  human_read_cursors: {
    columns: [
      "session_id",
      "provider",
      "source_session_id",
      "human_seen_new",
      "human_seen_seq",
      "human_seen_uid",
      "human_seen_at",
      "seen_through_at",
      "human_seen_offset",
      "seeded",
      "updated_at",
    ],
    primaryKey: ["session_id"],
  },
};

export type RegistrySchemaKind = "single-machine";

export interface IntegritySummary {
  kind: RegistrySchemaKind;
  agents: number;
  workstreams: number;
  coordinators: number;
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
  createdAt: number;
}

export interface BackupRegistryOptions {
  now?: number;
  /** Test-only hook invoked after online backup capture, before final verification/manifest write. */
  afterCapture?: () => void;
}

export interface VerifyBackupOptions {
  expectedSha256: string;
  expectedStateDigest?: string;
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
        "SELECT 1 FROM sqlite_master WHERE type='table' AND LOWER(name) IN ('hub_machine_registry','hub_identity_origin','hub_agent_keys','hub_report_cursors') LIMIT 1",
      )
      .get()
  ) {
    return true;
  }
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE LOWER(name) = 'machine' LIMIT 1").get());
}

function normalizeSqlText(sql: string): string {
  // Reject comments so hidden clauses or disabled checks cannot slip past normalization.
  if (/--|\/\*/.test(sql)) {
    throw new Error("Unexpected SQL comment in schema definition");
  }
  return sql
    .trim()
    .replace(/;+$/, "")
    .replace(/"([a-zA-Z_][a-zA-Z0-9_]*)"/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)/g, ")")
    .replace(/\)(?=[a-z0-9_])/gi, ") ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s*;\s*/g, "; ")
    .replace(/\s*!=\s*/g, " <> ")
    .replace(/\s*<>\s*/g, " <> ")
    .replace(/\s*=\s*/g, " = ")
    .trim()
    .toLowerCase();
}

function stripOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < current.length; i++) {
      if (current[i] === "(") depth++;
      else if (current[i] === ")") {
        depth--;
        if (depth === 0 && i < current.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function indexColumns(db: DatabaseSync, indexName: string): string[] {
  return (db.prepare(`PRAGMA index_info(${quoteIdent(indexName)})`).all() as { seqno: number; name: string }[])
    .sort((a, b) => a.seqno - b.seqno)
    .map((c) => c.name);
}

function sameColumns(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((col, i) => col === expected[i]);
}

function assertTableSchema(db: DatabaseSync, table: string, spec: TableSchemaSpec): void {
  if (!tableExists(db, table)) throw new Error(`Missing registry table ${table}`);
  const colRows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as {
    name: string;
    type: string;
    pk: number;
  }[];
  const colByName = new Map(colRows.map((c) => [c.name, c]));
  for (const col of spec.columns) {
    if (!colByName.has(col)) throw new Error(`Missing ${table}.${col} column`);
  }

  const actualPk = colRows
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name);
  if (!sameColumns(actualPk, spec.primaryKey)) {
    throw new Error(`Missing or mismatched primary key on ${table}`);
  }

  const indexes = db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all() as {
    name: string;
    unique: number;
    origin: string;
    partial: number;
  }[];
  const fullUniqueColSets = indexes
    .filter((idx) => idx.unique === 1 && idx.partial === 0)
    .map((idx) => indexColumns(db, idx.name));

  // Confirm rowid INTEGER PRIMARY KEY semantics for generated-ID tables, and non-partial unique
  // index backing for non-rowid primary keys used by ON CONFLICT upserts.
  if (spec.primaryKey.length > 0) {
    const singlePkCol = spec.primaryKey.length === 1 ? spec.primaryKey[0] : undefined;
    const isDeclaredIntegerPk =
      singlePkCol !== undefined &&
      (colByName.get(singlePkCol)?.type ?? "").trim().toUpperCase() === "INTEGER";
    if (spec.rowidPrimaryKey) {
      let hasRowid = true;
      try {
        db.prepare(`SELECT _rowid_ FROM ${quoteIdent(table)} LIMIT 0`);
      } catch {
        hasRowid = false;
      }
      const hasPkAutoIndex = indexes.some((idx) => idx.origin === "pk");
      if (!isDeclaredIntegerPk || hasPkAutoIndex || !hasRowid) {
        throw new Error(`Expected INTEGER PRIMARY KEY rowid alias on ${table}.${singlePkCol ?? ""}`);
      }
    } else if (!isDeclaredIntegerPk && !fullUniqueColSets.some((cols) => sameColumns(cols, spec.primaryKey))) {
      throw new Error(`Missing unique primary key index on ${table}`);
    }
  }

  for (const requiredUnique of spec.uniqueSets ?? []) {
    if (!fullUniqueColSets.some((cols) => sameColumns(cols, requiredUnique))) {
      throw new Error(`Missing unique constraint (${requiredUnique.join(", ")}) on ${table}`);
    }
  }

  if (spec.foreignKeys?.length) {
    const fkRows = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(table)})`).all() as {
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }[];
    for (const fk of spec.foreignKeys) {
      const matched = fkRows.some(
        (row) =>
          row.from === fk.from &&
          row.table === fk.table &&
          row.to === fk.to &&
          (!fk.onDelete || row.on_delete.toUpperCase() === fk.onDelete.toUpperCase()),
      );
      if (!matched) {
        throw new Error(`Missing required foreign key ${table}.${fk.from} -> ${fk.table}(${fk.to})`);
      }
    }
  }
}

function assertIndexSchema(
  db: DatabaseSync,
  table: string,
  indexName: string,
  expectedColumns: readonly string[],
  requireUnique: boolean,
  expectedWhere: readonly string[] | null,
): void {
  const list = db.prepare(`PRAGMA index_list(${quoteIdent(table)})`).all() as {
    name: string;
    unique: number;
    partial: number;
  }[];
  const meta = list.find((item) => item.name === indexName);
  if (!meta) throw new Error(`Missing required index ${indexName}`);
  if (requireUnique && meta.unique !== 1) throw new Error(`Expected unique index ${indexName}`);
  if ((meta.partial === 1) !== (expectedWhere !== null)) {
    throw new Error(`Unexpected partial index flag on ${indexName}`);
  }
  const cols = indexColumns(db, indexName);
  if (!sameColumns(cols, expectedColumns)) {
    throw new Error(`Unexpected columns on index ${indexName}`);
  }
  const master = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND name=?")
    .get(table, indexName) as { sql: string | null } | undefined;
  if (!master?.sql) {
    throw new Error(`Missing SQL definition for index ${indexName}`);
  }
  const normalized = normalizeSqlText(master.sql);
  const parsed = /^create (unique )?index ([a-z0-9_]+) on ([a-z0-9_]+)\(([^)]+)\)(?: where (.+))?$/.exec(normalized);
  if (
    !parsed ||
    Boolean(parsed[1]) !== requireUnique ||
    parsed[2] !== indexName.toLowerCase() ||
    parsed[3] !== table.toLowerCase()
  ) {
    throw new Error(`Unexpected definition on index ${indexName}`);
  }
  const actualWhere = parsed[5] !== undefined ? stripOuterParens(parsed[5]) : null;
  if (expectedWhere === null) {
    if (actualWhere !== null) throw new Error(`Unexpected predicate on index ${indexName}`);
  } else if (actualWhere === null || !expectedWhere.includes(actualWhere)) {
    throw new Error(`Unexpected predicate on index ${indexName}`);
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

export function verifyRegistryIntegrity(db: DatabaseSync): IntegritySummary {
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
  if (hasMachineScopedSchema(db)) {
    throw new Error("Refusing persistent or machine-scoped registry; only single-machine registries are supported");
  }

  for (const [table, spec] of Object.entries(REQUIRED_REGISTRY_TABLES)) {
    assertTableSchema(db, table, spec);
  }
  for (const [table, spec] of Object.entries(OPTIONAL_DURABLE_TABLES)) {
    if (tableExists(db, table)) assertTableSchema(db, table, spec);
  }

  // Verify partial unique indexes relied on by durable stores.
  assertIndexSchema(
    db,
    "peer_exchanges",
    "peer_exchanges_idempotency",
    ["workstream_id", "idempotency_key"],
    true,
    ["idempotency_key is not null"],
  );
  assertIndexSchema(
    db,
    "notification_deliveries",
    "notification_deliveries_active_key",
    ["episode_key", "channel"],
    true,
    ["active = 1", "1 = active"],
  );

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

  // Verify dispatch_workers links; Registry.deleteWorkstream and Registry.setCoordinator
  // can leave open dispatch_workers rows without closing them.
  const activeWorkerWs = new Map<string, string>();
  const workers = db.prepare("SELECT agent_id, workstream_id, closed_at FROM dispatch_workers").all() as {
    agent_id: string;
    workstream_id: string;
    closed_at: number | null;
  }[];
  for (const w of workers) {
    if (!agentIds.has(w.agent_id)) throw new Error("Broken dispatch_workers agent link");
    if (typeof w.workstream_id !== "string" || !w.workstream_id) {
      throw new Error("Invalid dispatch_workers workstream_id");
    }
    if (w.closed_at === null) {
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

  assertIndexSchema(db, "agents", "agents_external", ["source", "external_id"], true, ["external_id is not null"]);
  assertIndexSchema(db, "agents", "agents_product_session", ["product", "agent_session"], true, [
    "product is not null and agent_session is not null",
    "agent_session is not null and product is not null",
  ]);
  assertIndexSchema(db, "agents", "agents_pane", ["source", "pane_id"], false, ["ended_at is null"]);

  return {
    kind: "single-machine",
    agents: agentRows.length,
    workstreams: workstreams.length,
    coordinators: coordinatorWsByAgent.size,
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
  const isRollbackHeader = header[18] === 1 && header[19] === 1;
  const isWalHeader = header[18] === 2 && header[19] === 2;
  if (!isRollbackHeader && !isWalHeader) {
    throw new Error("Refusing source with unsupported SQLite journal format");
  }
  const hasWal = pathExistsNoFollow(resolvedSource + "-wal");
  const hasShm = pathExistsNoFollow(resolvedSource + "-shm");
  const hasJournal = pathExistsNoFollow(resolvedSource + "-journal");

  // Reject unsafe or ambiguous journal states before creating any destination directory or opening SQLite.
  if (hasJournal) {
    throw new Error("Refusing source with hot rollback journal; close or recover source before backup");
  }
  if (isRollbackHeader && (hasWal || hasShm)) {
    throw new Error("Refusing rollback-journal source with unexpected WAL/SHM sidecars");
  }
  if (isWalHeader && !hasWal && !hasShm) {
    throw new Error(
      "Refusing bare WAL-mode source without -wal/-shm; a main-file-only copy of a WAL database can lose pending commits. " +
        "Acquire an offline copy through SQLite (for example: sqlite3 SOURCE \"VACUUM INTO 'OFFLINE'\") or run a clean shutdown with PRAGMA wal_checkpoint(TRUNCATE) and PRAGMA journal_mode = DELETE",
    );
  }
  if (isWalHeader && hasWal !== hasShm) {
    throw new Error("Refusing source with detached WAL/SHM journal");
  }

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

  // Capture via SQLite online backup API from ONE read-only source connection (never immutable=1).
  const srcDb = new DatabaseSync(resolvedSource, { readOnly: true });
  try {
    srcDb.exec("PRAGMA busy_timeout = 5000;");
    await sqliteBackup(srcDb, backupFile);
  } finally {
    srcDb.close();
  }

  options.afterCapture?.();

  // For rollback-journal sources, confirm no stray WAL/journal sidecars appeared on the source.
  if (isRollbackHeader) {
    if (
      pathExistsNoFollow(resolvedSource + "-wal") ||
      pathExistsNoFollow(resolvedSource + "-shm") ||
      pathExistsNoFollow(resolvedSource + "-journal")
    ) {
      throw new Error("Unexpected WAL/journal sidecar appeared on rollback-journal source during backup");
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
    summary = verifyRegistryIntegrity(verifyDb);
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
    createdAt,
  };
}

/**
 * Verifies a single-machine backup directory strictly read-only against a caller-supplied
 * expected SHA-256 hash, full durable Registry schema, exact index predicates, and logical
 * state digest. Creates no files or sidecars.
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
  const createdAt = meta.createdAt;
  if (kind === "persistent-machine") {
    throw new Error("Refusing persistent or machine-scoped backup; only single-machine backups are supported");
  }
  if (
    meta.version !== BACKUP_FORMAT_VERSION ||
    meta.file !== BACKUP_DB_FILENAME ||
    kind !== "single-machine" ||
    typeof sha256 !== "string" ||
    !HEX64.test(sha256) ||
    typeof stateDigest !== "string" ||
    !HEX64.test(stateDigest) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    typeof createdAt !== "number" ||
    !Number.isSafeInteger(createdAt)
  ) {
    throw new Error("Invalid backup manifest fields");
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
    verifyRegistryIntegrity(db);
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
    createdAt,
  };
}
