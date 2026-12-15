// Opt-in persistent machine-scoped registry copy for Phase 5 offline reconciliation.
// Default off: never touches the live registry.db or AM_REGISTRY. Every write runs on
// a separate operator-managed offline copy with atomic verified backup/restore.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { machineName, parseAgent, type HubAgent } from "../shared/hubProtocol.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { matchReportIdentity } from "./machineLookup.ts";
import {
  applyPersistentMachineReport,
  isMachineScopedSchema,
  type MachineReport,
  type MachineReportResult,
} from "./machineRegistry.ts";
import { herdrProduct } from "./snapshot.ts";

export const PERSISTENT_REGISTRY_SCHEMA_VERSION = 1;
const HEX64 = /^[a-f0-9]{64}$/;

export type RegistrySchemaKind = "single-machine" | "persistent-machine";

export interface BackupReceipt {
  backupFile: string;
  metaFile: string;
  kind: RegistrySchemaKind;
  sha256: string;
  stateDigest: string;
  size: number;
  localMachine: string | null;
  createdAt: number;
}

export interface BackupRegistryOptions {
  expectedKind?: RegistrySchemaKind;
  overwrite?: boolean;
  now?: number;
  beforePublish?: () => void;
}

export interface VerifyBackupOptions {
  expectedSha256?: string;
  expectedStateDigest?: string;
  expectedKind?: RegistrySchemaKind;
}

export interface RestoreRegistryOptions extends VerifyBackupOptions {
  beforeCommit?: () => void;
}

export interface RestoreRegistryResult {
  targetFile: string;
  kind: RegistrySchemaKind;
  sha256: string;
  stateDigest: string;
  localMachine: string | null;
}

export interface PreparePersistentRegistryOptions {
  sourceFile: string;
  targetFile: string;
  backupFile: string;
  localMachine: string;
  now?: number;
  beforePublish?: () => void;
}

export interface PreparePersistentRegistryResult {
  targetFile: string;
  localMachine: string;
  migratedAgents: number;
  backup: BackupReceipt;
  stateDigest: string;
}

export interface IntegritySummary {
  kind: RegistrySchemaKind;
  localMachine: string | null;
  agents: number;
  workstreams: number;
  coordinators: number;
  cursors: number;
}

export interface OpenPersistentRegistryOptions {
  optIn: boolean;
}

export interface PersistentAgentRecord {
  id: string;
  machine: string;
  global_key: string;
  local_key: string;
  source: string;
  kind: string | null;
  product: string | null;
  external_id: string | null;
  agent_session: string | null;
  pane_id: string | null;
  role: string;
  parent_id: string | null;
  created_at: number;
  last_seen_at: number;
  ended_at: number | null;
}

export interface PersistentCursorRecord {
  machine: string;
  received: number;
  fingerprint: string;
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

export const RECONCILE_PERSISTENT_REPORT = Symbol("reconcilePersistentReport");
const openHandles = new WeakSet<PersistentMachineRegistry>();

export function isPersistentMachineRegistryHandle(value: unknown): value is PersistentMachineRegistry {
  return value instanceof PersistentMachineRegistry && openHandles.has(value);
}

function backupMetaPath(backupFile: string): string {
  return backupFile + ".meta.json";
}

function quoteIdent(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

const SQLITE_SIDECARS = ["", "-wal", "-shm", "-journal"] as const;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");
const KNOWN_REGISTRY_TABLES = new Set([
  "agents",
  "messages",
  "status_events",
  "workstreams",
  "workstream_threads",
  "agent_tasks",
  "ideas",
  "idea_findings",
  "agent_ideas",
  "parent_changes",
  "dispatch_workers",
  "dispatch_profiles",
  "idea_links",
  "peer_exchanges",
  "peer_edge_cursors",
  "peer_wake_chains",
  "relay_peer_delivery",
  "todos",
  "workspace_undo",
  "human_read_cursors",
  "phone_credentials",
  "experiment_log_sources",
  "notification_deliveries",
  "router_sends",
  "hub_agent_keys",
  "hub_identity_origin",
  "hub_report_cursors",
  "hub_machine_registry",
]);
const REQUIRED_REGISTRY_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  agents: [
    "id",
    "source",
    "external_id",
    "agent_session",
    "pane_id",
    "kind",
    "role",
    "parent_id",
    "created_at",
    "last_seen_at",
    "ended_at",
  ],
  workstreams: ["id", "name", "main_agent_id", "coordinator_id", "created_at"],
  workstream_threads: ["agent_id", "workstream_id", "added_at"],
  ideas: ["id", "workstream_id", "parent_id", "name", "status", "created_at", "updated_at"],
  agent_ideas: ["agent_id", "idea_id", "by", "at"],
  dispatch_workers: ["agent_id", "workstream_id", "started_at", "last_task_at", "closed_at"],
  messages: ["id", "from_agent_id", "to_agent_id", "text", "sent_at", "via", "outcome"],
};

function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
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

function normalizePathForCompare(filePath: string): string {
  return filePath.toLowerCase();
}

function liveRegistryGuards(): { paths: Set<string>; inodes: Set<string> } {
  const bases: string[] = [];
  const home = process.env.HOME || os.homedir();
  if (home) bases.push(path.join(home, ".config", "agent-manager", "registry.db"));
  const envPath = process.env.AM_REGISTRY?.trim();
  if (envPath && envPath !== ":memory:") bases.push(envPath);

  const paths = new Set<string>();
  const inodes = new Set<string>();
  for (const base of bases) {
    const canonicalBase = canonicalPath(base);
    for (const suffix of SQLITE_SIDECARS) {
      const candidate = canonicalBase + suffix;
      paths.add(normalizePathForCompare(candidate));
      const idKey = pathIdentityKey(base + suffix) ?? pathIdentityKey(candidate);
      if (idKey) inodes.add(idKey);
    }
  }
  return { paths, inodes };
}

function rejectUnsafePathString(filePath: string, label: string): void {
  if (
    typeof filePath !== "string" ||
    !filePath.trim() ||
    filePath === ":memory:" ||
    filePath.startsWith("file:") ||
    filePath.includes("\0")
  ) {
    throw new Error(`Invalid ${label} path`);
  }
}

function assertNotSymlinkOrDirectory(filePath: string, label: string): void {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}`);
  if (st.isDirectory()) throw new Error(`Refusing directory for ${label}`);
  if (!st.isFile()) throw new Error(`Expected regular file for ${label}`);
}

function assertExistingRegularFile(filePath: string, label: string): string {
  rejectUnsafePathString(filePath, label);
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new Error(`Missing ${label}`);
  }
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}`);
  if (!st.isFile()) throw new Error(`Expected regular file for ${label}`);
  return canonicalPath(filePath);
}

function assertSafeOfflineTarget(
  filePath: string,
  label: string,
  options: { disallow?: readonly string[]; mustExist?: boolean; mustNotExist?: boolean } = {},
): string {
  rejectUnsafePathString(filePath, label);
  const resolved = path.resolve(filePath);
  assertNotSymlinkOrDirectory(resolved, label);

  const live = liveRegistryGuards();
  const blockedPaths = new Set<string>();
  const blockedInodes = new Set<string>();
  for (const blocked of options.disallow ?? []) {
    if (!blocked) continue;
    const cBlocked = canonicalPath(blocked);
    for (const suffix of SQLITE_SIDECARS) {
      blockedPaths.add(normalizePathForCompare(cBlocked + suffix));
      const idKey = pathIdentityKey(blocked + suffix) ?? pathIdentityKey(cBlocked + suffix);
      if (idKey) blockedInodes.add(idKey);
    }
  }

  for (const suffix of SQLITE_SIDECARS) {
    const candidate = resolved + suffix;
    assertNotSymlinkOrDirectory(candidate, label + suffix);
    const canonical = canonicalPath(candidate);
    const norm = normalizePathForCompare(canonical);
    const idKey = pathIdentityKey(candidate);
    if (live.paths.has(norm) || (idKey !== null && live.inodes.has(idKey))) {
      throw new Error(`Refusing live registry path for ${label}; use a separate offline copy`);
    }
    if (blockedPaths.has(norm) || (idKey !== null && blockedInodes.has(idKey))) {
      throw new Error(`Refusing overlapping path for ${label}`);
    }
  }

  const exists = existsSync(resolved);
  if (options.mustExist && !exists) throw new Error(`Missing ${label}`);
  if (options.mustNotExist && exists) throw new Error(`${label} already exists`);
  return resolved;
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
    // Some filesystems do not allow fsync on read-only directory descriptors.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // Ignore missing cleanup files.
  }
}

function removeSqliteFilesQuietly(basePath: string): void {
  removeQuietly(basePath);
  removeQuietly(basePath + "-wal");
  removeQuietly(basePath + "-shm");
}

function chmodPrivate(filePath: string): void {
  chmodSync(filePath, 0o600);
}

function publishAtomically(stagingFile: string, targetFile: string, overwrite: boolean): void {
  if (overwrite) {
    renameSync(stagingFile, targetFile);
    return;
  }
  // linkSync + unlinkSync prevents overwriting an existing file without a TOCTOU race.
  linkSync(stagingFile, targetFile);
  unlinkSync(stagingFile);
}

function localKeyForRow(row: IdentityRow): string {
  if (row.source !== "herdr") return row.external_id ? row.source + ":" + row.external_id : "agent:" + row.id;
  const product = row.product ?? herdrProduct(row.kind);
  if (product && row.agent_session) return product + ":" + row.agent_session;
  if (row.pane_id && row.ended_at === null) return "pane:" + row.pane_id;
  return "herdr-stopped:" + row.id;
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
    // Historical fallback: preparePersistentMachineRegistry assigns herdr-stopped:<id>
    // when a stopped legacy row collides on native identity with another row.
    return row.ended_at !== null && localKey === "herdr-stopped:" + row.id;
  }
  if (row.ended_at === null) {
    if (row.pane_id) return localKey === "pane:" + row.pane_id;
    return localKey === "herdr-stopped:" + row.id;
  }
  return localKey === "herdr-stopped:" + row.id || (Boolean(row.pane_id) && localKey === "pane:" + row.pane_id);
}

/**
 * Inspects a SQLite database via an isolated temporary copy so SQLite never creates
 * -wal or -shm sidecars next to the caller's file, while still reading active -wal
 * or -journal frames without opening the database as immutable.
 */
function withIsolatedReadOnlyCopy<T>(filePath: string, label: string, run: (db: DatabaseSync) => T): T {
  assertSqliteFileHeader(filePath, label);
  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    assertNotSymlinkOrDirectory(filePath + suffix, label + suffix);
  }
  const isoDir = mkdtempSync(path.join(os.tmpdir(), "am-ro-"));
  try {
    chmodSync(isoDir, 0o700);
    const isoDb = path.join(isoDir, "inspect.db");
    copyFileSync(filePath, isoDb);
    chmodPrivate(isoDb);
    for (const suffix of ["-wal", "-journal"] as const) {
      const sidecar = filePath + suffix;
      if (existsSync(sidecar)) {
        copyFileSync(sidecar, isoDb + suffix);
        chmodPrivate(isoDb + suffix);
      }
    }
    const db = new DatabaseSync(isoDb, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      return run(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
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

/**
 * Deterministic digest of the logical database schema and table contents.
 * Orders each table by its columns so VACUUM INTO rowid compaction does not perturb it.
 */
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

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name));
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as { name: string }[]).map((c) => c.name),
  );
}

function assertIndexColumns(
  db: DatabaseSync,
  table: string,
  indexName: string,
  expectedColumns: readonly string[],
  requireUnique: boolean,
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

export function verifyRegistryIntegrity(
  db: DatabaseSync,
  options: { persistent?: boolean } = {},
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
  const hasScopedSchema = isMachineScopedSchema(db);
  if (options.persistent === true && (!hasPersistentTable || !hasScopedSchema)) {
    throw new Error("Not a persistent machine-scoped registry");
  }
  if (options.persistent === false && (hasPersistentTable || hasScopedSchema)) {
    throw new Error("Expected a single-machine registry");
  }
  if (hasPersistentTable !== hasScopedSchema) {
    throw new Error("Incomplete persistent machine registry schema");
  }
  const kind: RegistrySchemaKind = hasPersistentTable ? "persistent-machine" : "single-machine";

  // Verify agents parent_id links and acyclicity.
  const agentRows = db.prepare("SELECT id, parent_id, role, ended_at FROM agents").all() as {
    id: string;
    parent_id: string | null;
    role: string;
    ended_at: number | null;
  }[];
  const agentIds = new Set<string>();
  const parentEdges = new Map<string, string | null>();
  for (const row of agentRows) {
    if (typeof row.id !== "string" || !row.id) throw new Error("Invalid agent ID");
    agentIds.add(row.id);
    parentEdges.set(row.id, row.parent_id);
  }
  for (const row of agentRows) {
    if (row.parent_id !== null) {
      if (row.parent_id === row.id || !agentIds.has(row.parent_id)) {
        throw new Error("Broken agent parent link");
      }
    }
  }
  assertNoCycles(parentEdges, "agents.parent_id");

  // Verify workstreams and single-coordinator invariants.
  const wsCols = tableColumns(db, "workstreams");
  if (!wsCols.has("coordinator_id")) throw new Error("Missing workstreams.coordinator_id column");
  if (wsCols.has("orchestrator_id")) throw new Error("Unmigrated legacy orchestrator_id column");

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
      if (coordinatorWsByAgent.has(ws.coordinator_id)) {
        throw new Error("Duplicate workstream coordinator");
      }
      coordinatorWsByAgent.set(ws.coordinator_id, ws.id);
    }
  }
  for (const [coordId] of coordinatorWsByAgent) {
    if (mainWsByAgent.has(coordId)) throw new Error("Coordinator conflicts with main agent");
  }
  // Coordinator authority is determined solely by workstreams.coordinator_id (shared/places.ts).
  // Registry.setCoordinator replaces workstreams.coordinator_id without demoting legacy agents.role,
  // so historical rows with role='coordinator' that are not bound in workstreams are allowed.

  // Verify dispatch_workers links and active role exclusivity.
  const activeWorkerWs = new Map<string, string>();
  if (tableExists(db, "dispatch_workers")) {
    const workers = db.prepare("SELECT agent_id, workstream_id, closed_at FROM dispatch_workers").all() as {
      agent_id: string;
      workstream_id: string;
      closed_at: number | null;
    }[];
    for (const w of workers) {
      if (!agentIds.has(w.agent_id)) throw new Error("Broken dispatch_workers agent link");
      if (!wsIds.has(w.workstream_id)) throw new Error("Broken dispatch_workers workstream link");
      if (w.closed_at === null) {
        if (coordinatorWsByAgent.has(w.agent_id)) throw new Error("Coordinator conflicts with active dispatch worker");
        if (mainWsByAgent.has(w.agent_id)) throw new Error("Main agent conflicts with active dispatch worker");
        activeWorkerWs.set(w.agent_id, w.workstream_id);
      }
    }
  }
  if (tableExists(db, "dispatch_profiles")) {
    const badProfile = db
      .prepare("SELECT p.agent_id FROM dispatch_profiles p LEFT JOIN agents a ON a.id=p.agent_id WHERE a.id IS NULL LIMIT 1")
      .get();
    if (badProfile) throw new Error("Broken dispatch_profiles agent link");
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

  // Verify agent_ideas links and workstream consistency.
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
  if (
    db
      .prepare("SELECT 1 FROM messages m LEFT JOIN agents a ON a.id=m.to_agent_id WHERE a.id IS NULL LIMIT 1")
      .get()
  ) {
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
    tableExists(db, "status_events") &&
    db
      .prepare("SELECT 1 FROM status_events s LEFT JOIN agents a ON a.id=s.agent_id WHERE a.id IS NULL LIMIT 1")
      .get()
  ) {
    throw new Error("Broken status_events agent link");
  }
  if (
    tableExists(db, "agent_tasks") &&
    db
      .prepare("SELECT 1 FROM agent_tasks t LEFT JOIN agents a ON a.id=t.agent_id WHERE a.id IS NULL LIMIT 1")
      .get()
  ) {
    throw new Error("Broken agent_tasks agent link");
  }

  let localMachine: string | null = null;
  let cursors = 0;

  if (kind === "persistent-machine") {
    for (const required of ["hub_machine_registry", "hub_identity_origin", "hub_agent_keys", "hub_report_cursors"]) {
      if (!tableExists(db, required)) throw new Error(`Missing persistent table ${required}`);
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
      meta.version !== PERSISTENT_REGISTRY_SCHEMA_VERSION ||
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

    assertIndexColumns(db, "agents", "agents_external", ["machine", "source", "external_id"], true);
    assertIndexColumns(db, "agents", "agents_product_session", ["machine", "product", "agent_session"], true);
    assertIndexColumns(db, "agents", "agents_pane", ["machine", "source", "pane_id"], false);
    assertIndexColumns(db, "workstreams", "workstreams_single_coordinator", ["coordinator_id"], true);

    const mapped = db
      .prepare(
        `SELECT a.id, a.machine, a.source, a.kind, a.product, a.external_id, a.agent_session, a.pane_id, a.ended_at,
                k.agent_id AS key_agent, k.machine AS key_machine, k.local_key, k.global_key
         FROM agents a LEFT JOIN hub_agent_keys k ON k.agent_id = a.id`,
      )
      .all() as {
      id: string;
      machine: string | null;
      source: string;
      kind: string | null;
      product: string | null;
      external_id: string | null;
      agent_session: string | null;
      pane_id: string | null;
      ended_at: number | null;
      key_agent: string | null;
      key_machine: string | null;
      local_key: string | null;
      global_key: string | null;
    }[];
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
    const orphanKey = db
      .prepare("SELECT k.agent_id FROM hub_agent_keys k LEFT JOIN agents a ON a.id=k.agent_id WHERE a.id IS NULL LIMIT 1")
      .get();
    if (orphanKey) throw new Error("Orphan hub_agent_keys mapping");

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
 * Creates an atomic, verified SQLite backup using VACUUM INTO from a read-only handle
 * so the source database is never modified and active WAL frames are captured consistently.
 */
export function backupRegistry(
  sourceFile: string,
  backupFile: string,
  options: BackupRegistryOptions = {},
): BackupReceipt {
  const sourceCanonical = assertExistingRegularFile(sourceFile, "source registry");
  const resolvedBackup = assertSafeOfflineTarget(backupFile, "backup file", {
    disallow: [sourceCanonical],
    mustNotExist: !options.overwrite,
  });
  const metaFile = backupMetaPath(resolvedBackup);
  assertSafeOfflineTarget(metaFile, "backup metadata file", {
    disallow: [sourceCanonical, resolvedBackup],
    mustNotExist: !options.overwrite,
  });

  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    assertNotSymlinkOrDirectory(sourceFile + suffix, "source registry" + suffix);
  }
  const dir = path.dirname(resolvedBackup);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const nonce = randomUUID();
  const stagingDb = path.join(dir, `.am-backup-${nonce}.db.tmp`);
  const stagingMeta = path.join(dir, `.am-backup-${nonce}.meta.tmp`);

  let srcDb: DatabaseSync | undefined;
  let verifyDb: DatabaseSync | undefined;
  let publishedDb = false;
  try {
    const expectedPersistent =
      options.expectedKind === undefined ? undefined : options.expectedKind === "persistent-machine";
    let srcSummary: IntegritySummary;
    let sourceStateDigest: string;
    if (!existsSync(sourceFile + "-wal") && !existsSync(sourceFile + "-shm")) {
      // Closed DB (including closed WAL): inspect and VACUUM INTO from an isolated copy
      // so SQLite never creates -wal or -shm sidecars next to sourceFile.
      ({ srcSummary, sourceStateDigest } = withIsolatedReadOnlyCopy(sourceFile, "source registry", (isoSrc) => {
        const summary = verifyRegistryIntegrity(isoSrc, { persistent: expectedPersistent });
        const digest = logicalStateDigest(isoSrc);
        isoSrc.prepare("VACUUM INTO ?").run(stagingDb);
        return { srcSummary: summary, sourceStateDigest: digest };
      }));
    } else {
      // Active WAL DB with existing sidecars: use SQLite's live read-only WAL snapshot.
      srcDb = new DatabaseSync(sourceFile, { readOnly: true });
      srcDb.exec("PRAGMA busy_timeout = 5000;");
      srcSummary = verifyRegistryIntegrity(srcDb, { persistent: expectedPersistent });
      sourceStateDigest = logicalStateDigest(srcDb);
      srcDb.prepare("VACUUM INTO ?").run(stagingDb);
      srcDb.close();
      srcDb = undefined;
    }

    chmodPrivate(stagingDb);
    verifyDb = new DatabaseSync(stagingDb, { readOnly: true });
    const backupSummary = verifyRegistryIntegrity(verifyDb, {
      persistent: srcSummary.kind === "persistent-machine",
    });
    const backupStateDigest = logicalStateDigest(verifyDb);
    verifyDb.close();
    verifyDb = undefined;

    if (backupStateDigest !== sourceStateDigest || backupSummary.kind !== srcSummary.kind) {
      throw new Error("Backup verification digest mismatch");
    }

    fsyncFile(stagingDb);
    const sha256 = sha256File(stagingDb);
    const size = statSync(stagingDb).size;
    const createdAt = options.now ?? Date.now();
    const metaPayload = {
      version: PERSISTENT_REGISTRY_SCHEMA_VERSION,
      kind: backupSummary.kind,
      sha256,
      stateDigest: backupStateDigest,
      size,
      localMachine: backupSummary.localMachine,
      createdAt,
    };
    writeFileSync(stagingMeta, JSON.stringify(metaPayload, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    chmodPrivate(stagingMeta);
    fsyncFile(stagingMeta);

    options.beforePublish?.();

    publishAtomically(stagingDb, resolvedBackup, Boolean(options.overwrite));
    publishedDb = true;
    publishAtomically(stagingMeta, metaFile, Boolean(options.overwrite));
    fsyncDir(dir);

    return {
      backupFile: resolvedBackup,
      metaFile,
      kind: backupSummary.kind,
      sha256,
      stateDigest: backupStateDigest,
      size,
      localMachine: backupSummary.localMachine,
      createdAt,
    };
  } catch (error) {
    srcDb?.close();
    verifyDb?.close();
    removeSqliteFilesQuietly(stagingDb);
    removeQuietly(stagingMeta);
    if (publishedDb && !options.overwrite) removeQuietly(resolvedBackup);
    throw error;
  }
}

export function verifyRegistryBackup(backupFile: string, options: VerifyBackupOptions = {}): BackupReceipt {
  assertExistingRegularFile(backupFile, "backup file");
  const resolvedBackup = path.resolve(backupFile);
  const metaFile = backupMetaPath(resolvedBackup);
  assertExistingRegularFile(metaFile, "backup metadata file");

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(metaFile, "utf8"));
  } catch {
    throw new Error("Corrupted backup metadata");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Corrupted backup metadata");
  }
  const meta = parsed as Record<string, unknown>;
  const kind = meta.kind;
  const sha256 = meta.sha256;
  const stateDigest = meta.stateDigest;
  const size = meta.size;
  const localMachine = meta.localMachine;
  const createdAt = meta.createdAt;
  if (
    meta.version !== PERSISTENT_REGISTRY_SCHEMA_VERSION ||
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
    throw new Error("Invalid backup metadata fields");
  }
  if (options.expectedKind && kind !== options.expectedKind) {
    throw new Error(`Backup kind mismatch: expected ${options.expectedKind}, got ${kind}`);
  }
  if (options.expectedSha256 && sha256 !== options.expectedSha256) {
    throw new Error("Backup SHA-256 does not match expected checksum");
  }
  if (options.expectedStateDigest && stateDigest !== options.expectedStateDigest) {
    throw new Error("Backup state digest does not match expected digest");
  }

  const actualSize = statSync(resolvedBackup).size;
  if (actualSize !== size) throw new Error("Backup size mismatch");
  const actualSha = sha256File(resolvedBackup);
  if (actualSha !== sha256) throw new Error("Backup checksum mismatch");

  withIsolatedReadOnlyCopy(resolvedBackup, "backup file", (db) => {
    const summary = verifyRegistryIntegrity(db, { persistent: kind === "persistent-machine" });
    if (summary.localMachine !== localMachine) throw new Error("Backup local machine mismatch");
    const actualDigest = logicalStateDigest(db);
    if (actualDigest !== stateDigest) throw new Error("Backup logical state mismatch");
  });

  return {
    backupFile: resolvedBackup,
    metaFile,
    kind,
    sha256,
    stateDigest,
    size,
    localMachine,
    createdAt,
  };
}

function assertSqliteFileHeader(filePath: string, label: string): void {
  const fd = openSync(filePath, "r");
  const header = Buffer.alloc(SQLITE_HEADER.length);
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  if (bytesRead < SQLITE_HEADER.length || !header.equals(SQLITE_HEADER)) {
    throw new Error(`Expected a SQLite database for ${label}`);
  }
}

function assertExistingRestoreTargetIsRegistry(targetFile: string): void {
  if (!existsSync(targetFile)) return;
  try {
    assertSqliteFileHeader(targetFile, "restore target");
  } catch {
    throw new Error("Refusing to overwrite non-registry file");
  }
  try {
    withIsolatedReadOnlyCopy(targetFile, "restore target", (db) => {
      verifyRegistryIntegrity(db);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      for (const { name } of tables) {
        if (!KNOWN_REGISTRY_TABLES.has(name)) {
          throw new Error(`Refusing to overwrite non-registry database (unexpected table ${name})`);
        }
      }
    });
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith("Refusing ") || error.message.startsWith("Expected "))) {
      throw error;
    }
    throw new Error(
      `Refusing to overwrite unverified or non-registry database: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Atomically verifies and restores a backup to a separate offline target path.
 * Preflights the existing target and all SQLite sidecars before any file move,
 * moves existing files into a rescue prefix, and rolls back only files this
 * invocation moved or created on failure.
 */
export function restoreRegistryBackup(
  backupFile: string,
  targetFile: string,
  options: RestoreRegistryOptions = {},
): RestoreRegistryResult {
  const verified = verifyRegistryBackup(backupFile, options);
  const resolvedTarget = assertSafeOfflineTarget(targetFile, "restore target", {
    disallow: [verified.backupFile, verified.metaFile],
  });
  for (const suffix of SQLITE_SIDECARS) {
    assertNotSymlinkOrDirectory(resolvedTarget + suffix, "existing restore target" + suffix);
  }
  assertExistingRestoreTargetIsRegistry(resolvedTarget);
  const dir = path.dirname(resolvedTarget);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const nonce = randomUUID();
  const stagingFile = path.join(dir, `.am-restore-${nonce}.db.tmp`);
  const rescueBase = path.join(dir, `.am-rescue-${nonce}`);
  const moved: { from: string; to: string }[] = [];
  let placedTarget = false;

  try {
    copyFileSync(verified.backupFile, stagingFile);
    chmodPrivate(stagingFile);
    fsyncFile(stagingFile);

    if (sha256File(stagingFile) !== verified.sha256) {
      throw new Error("Staged restore checksum mismatch");
    }
    withIsolatedReadOnlyCopy(stagingFile, "staged restore", (stagedDb) => {
      verifyRegistryIntegrity(stagedDb, { persistent: verified.kind === "persistent-machine" });
      if (logicalStateDigest(stagedDb) !== verified.stateDigest) {
        throw new Error("Staged restore state mismatch");
      }
    });

    // Re-preflight the entire target set before moving any file.
    const toMove: { from: string; to: string }[] = [];
    for (const suffix of SQLITE_SIDECARS) {
      const currentPath = resolvedTarget + suffix;
      assertNotSymlinkOrDirectory(currentPath, "existing restore target" + suffix);
      if (existsSync(currentPath)) {
        toMove.push({ from: currentPath, to: rescueBase + (suffix || "-db") });
      }
    }
    for (const entry of toMove) {
      renameSync(entry.from, entry.to);
      moved.push(entry);
    }

    options.beforeCommit?.();

    renameSync(stagingFile, resolvedTarget);
    placedTarget = true;
    chmodPrivate(resolvedTarget);

    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      if (existsSync(resolvedTarget + suffix)) {
        throw new Error("Unexpected SQLite sidecar present after restore");
      }
    }
    if (sha256File(resolvedTarget) !== verified.sha256) {
      throw new Error("Restored target checksum verification failed");
    }
    withIsolatedReadOnlyCopy(resolvedTarget, "restored target", (checkDb) => {
      verifyRegistryIntegrity(checkDb, { persistent: verified.kind === "persistent-machine" });
      if (logicalStateDigest(checkDb) !== verified.stateDigest) {
        throw new Error("Restored target state verification failed");
      }
    });

    fsyncDir(dir);
    for (const entry of moved) removeQuietly(entry.to);
    return {
      targetFile: resolvedTarget,
      kind: verified.kind,
      sha256: verified.sha256,
      stateDigest: verified.stateDigest,
      localMachine: verified.localMachine,
    };
  } catch (error) {
    removeQuietly(stagingFile);
    if (placedTarget) {
      removeQuietly(resolvedTarget);
    }
    if (moved.length > 0) {
      for (const entry of moved.slice().reverse()) {
        if (existsSync(entry.to)) {
          try {
            renameSync(entry.to, entry.from);
          } catch {
            // Preserve rescue file if rollback rename fails unexpectedly.
          }
        }
      }
      fsyncDir(dir);
    }
    throw error;
  }
}

/**
 * Prepares a separate, operator-managed persistent machine-scoped registry copy
 * from a single-machine source registry, creating an atomic verified backup first.
 * The source registry is only ever opened read-only.
 */
export function preparePersistentMachineRegistry(
  options: PreparePersistentRegistryOptions,
): PreparePersistentRegistryResult {
  const { sourceFile, targetFile, backupFile, localMachine } = options;
  if (typeof localMachine !== "string" || !machineName.test(localMachine)) {
    throw new Error("Invalid local machine name");
  }
  const sourceCanonical = assertExistingRegularFile(sourceFile, "source registry");
  const resolvedTarget = assertSafeOfflineTarget(targetFile, "persistent registry copy", {
    disallow: [sourceCanonical, backupFile],
    mustNotExist: true,
  });
  const resolvedBackup = assertSafeOfflineTarget(backupFile, "backup file", {
    disallow: [sourceCanonical, resolvedTarget],
    mustNotExist: true,
  });

  const now = options.now ?? Date.now();
  const backup = backupRegistry(sourceFile, resolvedBackup, {
    expectedKind: "single-machine",
    now,
  });

  const targetDir = path.dirname(resolvedTarget);
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const stagingFile = path.join(targetDir, `.am-prepare-${randomUUID()}.db.tmp`);
  let db: DatabaseSync | undefined;

  try {
    copyFileSync(backup.backupFile, stagingFile);
    chmodPrivate(stagingFile);
    if (sha256File(stagingFile) !== backup.sha256) {
      throw new Error("Staged copy checksum mismatch");
    }

    db = new DatabaseSync(stagingFile);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE");
    let migratedAgents = 0;
    try {
      verifyRegistryIntegrity(db, { persistent: false });
      const rows = db
        .prepare(
          `SELECT id,source,kind,product,agent_session,external_id,pane_id,ended_at FROM agents
           ORDER BY ended_at IS NOT NULL, created_at DESC, id`,
        )
        .all() as unknown as IdentityRow[];

      db.exec(`
        CREATE TABLE hub_agent_keys (
          agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
          machine TEXT NOT NULL,
          local_key TEXT NOT NULL,
          global_key TEXT UNIQUE NOT NULL,
          UNIQUE(machine, local_key)
        );
        CREATE TABLE hub_identity_origin (
          machine TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          digest TEXT NOT NULL
        );
      `);

      const assign = db.prepare("INSERT INTO hub_agent_keys(agent_id, machine, local_key, global_key) VALUES(?,?,?,?)");
      const seen = new Set<string>();
      for (const row of rows) {
        let key = localKeyForRow(row);
        if (seen.has(key)) {
          if (row.ended_at === null) throw new Error("Ambiguous live identity");
          key = "herdr-stopped:" + row.id;
        }
        seen.add(key);
        assign.run(row.id, localMachine, key, machineKey(localMachine, key));
      }
      migratedAgents = rows.length;
      db.prepare("INSERT INTO hub_identity_origin(machine, count, digest) VALUES(?,?,?)").run(
        localMachine,
        migratedAgents,
        originMappingDigest(db),
      );

      db.exec(`
        ALTER TABLE agents ADD COLUMN machine TEXT;
        UPDATE agents SET machine = (SELECT machine FROM hub_agent_keys WHERE agent_id = agents.id);
      `);
      if (db.prepare("SELECT 1 FROM agents WHERE machine IS NOT ?").get(localMachine)) {
        throw new Error("Incomplete machine mapping");
      }

      db.exec(`
        DROP INDEX IF EXISTS agents_external;
        DROP INDEX IF EXISTS agents_product_session;
        DROP INDEX IF EXISTS agents_pane;
        CREATE INDEX agents_pane ON agents(machine, source, pane_id) WHERE ended_at IS NULL;
        CREATE UNIQUE INDEX agents_external ON agents(machine, source, external_id)
          WHERE external_id IS NOT NULL;
        CREATE UNIQUE INDEX agents_product_session ON agents(machine, product, agent_session)
          WHERE product IS NOT NULL AND agent_session IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS workstreams_single_coordinator
          ON workstreams(coordinator_id) WHERE coordinator_id IS NOT NULL;

        CREATE TRIGGER require_machine_insert BEFORE INSERT ON agents
          WHEN NEW.machine IS NULL OR NEW.machine = ''
          BEGIN SELECT RAISE(ABORT, 'Missing machine'); END;
        CREATE TRIGGER require_machine_update BEFORE UPDATE OF machine ON agents
          WHEN NEW.machine IS NULL OR NEW.machine = ''
          BEGIN SELECT RAISE(ABORT, 'Missing machine'); END;
        CREATE TRIGGER require_immutable_agent_machine BEFORE UPDATE OF machine ON agents
          WHEN OLD.machine IS NOT NULL AND NEW.machine <> OLD.machine
          BEGIN SELECT RAISE(ABORT, 'Immutable agent machine'); END;

        CREATE TRIGGER require_single_coordinator_insert BEFORE INSERT ON workstreams
          WHEN NEW.coordinator_id IS NOT NULL
          BEGIN
            SELECT CASE
              WHEN NOT EXISTS (SELECT 1 FROM agents WHERE id = NEW.coordinator_id)
                THEN RAISE(ABORT, 'Unknown coordinator agent')
              WHEN NEW.main_agent_id = NEW.coordinator_id
                OR EXISTS (SELECT 1 FROM workstreams WHERE main_agent_id = NEW.coordinator_id AND id <> NEW.id)
                THEN RAISE(ABORT, 'Coordinator conflicts with main agent')
              WHEN EXISTS (SELECT 1 FROM workstream_threads WHERE agent_id = NEW.coordinator_id)
                THEN RAISE(ABORT, 'Coordinator conflicts with workstream thread')
              WHEN EXISTS (SELECT 1 FROM agent_ideas WHERE agent_id = NEW.coordinator_id)
                THEN RAISE(ABORT, 'Coordinator conflicts with idea link')
              WHEN EXISTS (SELECT 1 FROM dispatch_workers WHERE agent_id = NEW.coordinator_id AND closed_at IS NULL)
                THEN RAISE(ABORT, 'Coordinator conflicts with active dispatch worker')
            END;
          END;
        CREATE TRIGGER require_single_coordinator_update BEFORE UPDATE OF coordinator_id, main_agent_id ON workstreams
          WHEN NEW.coordinator_id IS NOT NULL
          BEGIN
            SELECT CASE
              WHEN NOT EXISTS (SELECT 1 FROM agents WHERE id = NEW.coordinator_id)
                THEN RAISE(ABORT, 'Unknown coordinator agent')
              WHEN NEW.main_agent_id = NEW.coordinator_id
                OR EXISTS (SELECT 1 FROM workstreams WHERE main_agent_id = NEW.coordinator_id AND id <> NEW.id)
                THEN RAISE(ABORT, 'Coordinator conflicts with main agent')
              WHEN EXISTS (SELECT 1 FROM workstream_threads WHERE agent_id = NEW.coordinator_id)
                THEN RAISE(ABORT, 'Coordinator conflicts with workstream thread')
              WHEN EXISTS (SELECT 1 FROM agent_ideas WHERE agent_id = NEW.coordinator_id)
                THEN RAISE(ABORT, 'Coordinator conflicts with idea link')
              WHEN EXISTS (SELECT 1 FROM dispatch_workers WHERE agent_id = NEW.coordinator_id AND closed_at IS NULL)
                THEN RAISE(ABORT, 'Coordinator conflicts with active dispatch worker')
            END;
          END;
        CREATE TRIGGER require_coordinator_agent_delete BEFORE DELETE ON agents
          WHEN EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = OLD.id)
          BEGIN SELECT RAISE(ABORT, 'Cannot delete bound coordinator'); END;
        CREATE TRIGGER require_coordinator_not_thread BEFORE INSERT ON workstream_threads
          WHEN EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = NEW.agent_id)
          BEGIN SELECT RAISE(ABORT, 'Coordinator conflicts with workstream thread'); END;
        CREATE TRIGGER require_coordinator_not_thread_update BEFORE UPDATE OF agent_id ON workstream_threads
          WHEN EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = NEW.agent_id)
          BEGIN SELECT RAISE(ABORT, 'Coordinator conflicts with workstream thread'); END;
        CREATE TRIGGER require_coordinator_not_idea BEFORE INSERT ON agent_ideas
          WHEN EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = NEW.agent_id)
          BEGIN SELECT RAISE(ABORT, 'Coordinator conflicts with idea link'); END;
        CREATE TRIGGER require_coordinator_not_idea_update BEFORE UPDATE OF agent_id ON agent_ideas
          WHEN EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = NEW.agent_id)
          BEGIN SELECT RAISE(ABORT, 'Coordinator conflicts with idea link'); END;
        CREATE TRIGGER require_coordinator_not_active_worker BEFORE INSERT ON dispatch_workers
          WHEN NEW.closed_at IS NULL AND EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = NEW.agent_id)
          BEGIN SELECT RAISE(ABORT, 'Coordinator conflicts with active dispatch worker'); END;
        CREATE TRIGGER require_coordinator_not_active_worker_update BEFORE UPDATE OF agent_id, closed_at ON dispatch_workers
          WHEN NEW.closed_at IS NULL AND EXISTS (SELECT 1 FROM workstreams WHERE coordinator_id = NEW.agent_id)
          BEGIN SELECT RAISE(ABORT, 'Coordinator conflicts with active dispatch worker'); END;

        CREATE TABLE hub_report_cursors (
          machine TEXT PRIMARY KEY,
          enrollment TEXT NOT NULL,
          received INTEGER NOT NULL,
          fingerprint TEXT NOT NULL
        );
        CREATE TABLE hub_machine_registry (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          version INTEGER NOT NULL,
          local_machine TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          source_digest TEXT NOT NULL,
          backup_sha256 TEXT NOT NULL
        );
      `);

      db.prepare(
        `INSERT INTO hub_machine_registry(singleton, version, local_machine, created_at, source_digest, backup_sha256)
         VALUES(1, ?, ?, ?, ?, ?)`,
      ).run(PERSISTENT_REGISTRY_SCHEMA_VERSION, localMachine, now, backup.stateDigest, backup.sha256);

      verifyRegistryIntegrity(db, { persistent: true });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }

    const stateDigest = logicalStateDigest(db);
    db.close();
    db = undefined;

    chmodPrivate(stagingFile);
    fsyncFile(stagingFile);
    options.beforePublish?.();

    publishAtomically(stagingFile, resolvedTarget, false);
    fsyncDir(targetDir);

    return {
      targetFile: resolvedTarget,
      localMachine,
      migratedAgents,
      backup,
      stateDigest,
    };
  } catch (error) {
    db?.close();
    removeSqliteFilesQuietly(stagingFile);
    throw error;
  }
}

export function verifyPersistentMachineRegistryFile(file: string): IntegritySummary {
  const resolved = assertSafeOfflineTarget(file, "persistent machine registry", { mustExist: true });
  return withIsolatedReadOnlyCopy(resolved, "persistent machine registry", (db) =>
    verifyRegistryIntegrity(db, { persistent: true }),
  );
}

function readCommittedDeviceReportReadOnly(devicesFile: string, machine: string): MachineReport {
  return withIsolatedReadOnlyCopy(devicesFile, "devices database", (db) => {
    const attached = db.prepare("PRAGMA database_list").all();
    if (attached.some((row) => !["main", "temp"].includes(String(row.name)))) {
      throw new Error("Unexpected attached database in devices store");
    }
    const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error("Devices database integrity check failed");
    }
    if (
      tableExists(db, "agents") ||
      tableExists(db, "workstreams") ||
      tableExists(db, "hub_machine_registry")
    ) {
      throw new Error("Refusing registry database as devices database");
    }
    for (const required of ["devices", "grants", "commands"]) {
      if (!tableExists(db, required)) {
        throw new Error(`Expected a HubStore devices database (missing table ${required})`);
      }
    }
    const cols = tableColumns(db, "devices");
    for (const col of ["machine", "digest", "received", "agents"]) {
      if (!cols.has(col)) {
        throw new Error(`Invalid HubStore devices schema (missing column ${col})`);
      }
    }
    const row = db
      .prepare("SELECT machine, digest, received, agents FROM devices WHERE machine = ?")
      .get(machine) as
      | { machine: string; digest: string; received: number | null; agents: string }
      | undefined;
    if (!row) throw new Error("Machine is not enrolled");
    if (typeof row.digest !== "string" || !HEX64.test(row.digest) || typeof row.agents !== "string") {
      throw new Error("Invalid saved device record");
    }
    const parsed: unknown = JSON.parse(row.agents);
    if (!Array.isArray(parsed) || parsed.length > 256) throw new Error("Invalid saved report");
    const agents = parsed.map(parseAgent);
    const enrollment = createHash("sha256")
      .update("registry:" + row.digest)
      .digest("hex");
    return {
      machine: row.machine,
      enrollment,
      received: row.received,
      agents,
    };
  });
}

/**
 * Reconciles one machine's committed report from a HubStore devices database opened
 * strictly read-only into an opt-in persistent machine-scoped registry copy.
 * Validates both files read-only and rejects live-registry or overlapping aliases
 * before any write, WAL switch, chmod, or sidecar creation occurs.
 */
export function syncPersistentRegistryFromDevicesFile(
  devicesFile: string,
  copyFile: string,
  machine: string,
  options: OpenPersistentRegistryOptions & { now?: number },
): MachineReportResult {
  if (!options || options.optIn !== true) {
    throw new Error("Persistent machine registry is opt-in and disabled by default");
  }
  if (typeof machine !== "string" || !machineName.test(machine)) {
    throw new Error("Invalid machine");
  }
  const resolvedDevices = assertSafeOfflineTarget(devicesFile, "devices database", {
    disallow: [copyFile],
    mustExist: true,
  });
  const resolvedCopy = assertSafeOfflineTarget(copyFile, "persistent machine registry", {
    disallow: [resolvedDevices],
    mustExist: true,
  });
  // Validate COPY_DB and DEVICES_DB strictly read-only before any target mutation.
  const report = readCommittedDeviceReportReadOnly(resolvedDevices, machine);
  const target = PersistentMachineRegistry.open(resolvedCopy, { optIn: true });
  try {
    return target[RECONCILE_PERSISTENT_REPORT](report, options.now ?? Date.now());
  } finally {
    target.close();
  }
}

export class PersistentMachineRegistry {
  readonly file: string;
  readonly localMachine: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private constructor(file: string, db: DatabaseSync, localMachine: string) {
    this.file = file;
    this.db = db;
    this.localMachine = localMachine;
    openHandles.add(this);
  }

  static open(file: string, options: OpenPersistentRegistryOptions): PersistentMachineRegistry {
    if (!options || options.optIn !== true) {
      throw new Error("Persistent machine registry is opt-in and disabled by default");
    }
    const resolved = assertSafeOfflineTarget(file, "persistent machine registry", { mustExist: true });
    // Validate as a scoped persistent registry on an isolated read-only copy before any
    // read-write open, WAL mode change, chmod, or sidecar creation can touch the target file.
    withIsolatedReadOnlyCopy(resolved, "persistent machine registry", (probe) => {
      const preSummary = verifyRegistryIntegrity(probe, { persistent: true });
      if (!preSummary.localMachine) throw new Error("Missing local machine identity");
    });

    const db = new DatabaseSync(resolved);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      for (const p of [resolved, resolved + "-wal", resolved + "-shm"]) {
        if (existsSync(p)) chmodPrivate(p);
      }
      const summary = verifyRegistryIntegrity(db, { persistent: true });
      if (!summary.localMachine) throw new Error("Missing local machine identity");
      return new PersistentMachineRegistry(resolved, db, summary.localMachine);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Persistent machine registry is closed");
  }

  verify(): IntegritySummary {
    this.assertOpen();
    return verifyRegistryIntegrity(this.db, { persistent: true });
  }

  matchReport(machine: string, report: HubAgent): string | undefined {
    this.assertOpen();
    return matchReportIdentity(this.db, machine, report);
  }

  getAgent(id: string): PersistentAgentRecord | undefined {
    this.assertOpen();
    return this.db
      .prepare(
        `SELECT a.id, a.machine, k.global_key, k.local_key, a.source, a.kind, a.product,
                a.external_id, a.agent_session, a.pane_id, a.role, a.parent_id,
                a.created_at, a.last_seen_at, a.ended_at
         FROM agents a JOIN hub_agent_keys k ON k.agent_id = a.id
         WHERE a.id = ?`,
      )
      .get(id) as PersistentAgentRecord | undefined;
  }

  listMachineAgents(machine: string): PersistentAgentRecord[] {
    this.assertOpen();
    if (typeof machine !== "string" || !machineName.test(machine)) throw new Error("Invalid machine");
    return this.db
      .prepare(
        `SELECT a.id, a.machine, k.global_key, k.local_key, a.source, a.kind, a.product,
                a.external_id, a.agent_session, a.pane_id, a.role, a.parent_id,
                a.created_at, a.last_seen_at, a.ended_at
         FROM agents a JOIN hub_agent_keys k ON k.agent_id = a.id
         WHERE a.machine = ?
         ORDER BY a.created_at, a.id`,
      )
      .all(machine) as unknown as PersistentAgentRecord[];
  }

  getCursor(machine: string): PersistentCursorRecord | undefined {
    this.assertOpen();
    if (typeof machine !== "string" || !machineName.test(machine)) throw new Error("Invalid machine");
    return this.db
      .prepare("SELECT machine, received, fingerprint FROM hub_report_cursors WHERE machine = ?")
      .get(machine) as PersistentCursorRecord | undefined;
  }

  getWorkstream(id: string): { id: string; name: string; main_agent_id: string | null; coordinator_id: string | null } | undefined {
    this.assertOpen();
    return this.db
      .prepare("SELECT id, name, main_agent_id, coordinator_id FROM workstreams WHERE id = ?")
      .get(id) as { id: string; name: string; main_agent_id: string | null; coordinator_id: string | null } | undefined;
  }

  statusHistory(agentId: string): { agent_id: string; status: string; at: number }[] {
    this.assertOpen();
    return this.db
      .prepare("SELECT agent_id, status, at FROM status_events WHERE agent_id = ? ORDER BY at, rowid")
      .all(agentId) as unknown as { agent_id: string; status: string; at: number }[];
  }

  stateDigest(): string {
    this.assertOpen();
    return logicalStateDigest(this.db);
  }

  backup(backupFile: string, options: BackupRegistryOptions = {}): BackupReceipt {
    this.assertOpen();
    return backupRegistry(this.file, backupFile, {
      ...options,
      expectedKind: "persistent-machine",
    });
  }

  [RECONCILE_PERSISTENT_REPORT](report: MachineReport, now = Date.now()): MachineReportResult {
    this.assertOpen();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = applyPersistentMachineReport(this.db, report, now);
      verifyRegistryIntegrity(this.db, { persistent: true });
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    openHandles.delete(this);
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort checkpoint before close.
    }
    this.db.close();
  }
}
