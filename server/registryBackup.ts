// Minimal Phase 5 read-only SQLite snapshot backup and verification.
// Accepts only private, rollback-journal single-file offline copies with zero
// SQLite sidecars (-wal/-shm/-journal), pinned via O_NOFOLLOW file and parent
// directory descriptors through capture and verification.
// Creates one new exclusive private directory (0700) per backup and writes
// registry.backup.db (O_EXCL, 0600) from the pinned, standalone SQLite image.
// Both descriptors stay open through capture, followed by writing and fsyncing
// manifest.json (O_EXCL, 0600) only after full verification succeeds.
// Never overwrites, renames, unlinks, hard-links, or recursively deletes any path.
// A backup is complete only when backupRegistry returns a success receipt; failures
// before manifest creation leave no manifest.json, while I/O, sync, or final
// directory-check failures during manifest writing/syncing return no receipt and
// may leave a partial or unsynced manifest.json on disk.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

// Durable, lazily created tables. The router adds status to legacy tables on first use.
const OPTIONAL_DURABLE_TABLES: Readonly<Record<string, TableSchemaSpec>> = {
  // Optional, so a registry last opened before the free-form map can still be backed up.
  idea_canvas: {
    columns: ["workstream_id", "revision", "canvas", "updated_at"],
    primaryKey: ["workstream_id"],
  },
  // Created when the user first chooses a research project for a workstream.
  atlas_projects: {
    columns: ["workstream_id", "root", "chosen_at"],
    primaryKey: ["workstream_id"],
  },
  atlas_note_links: {
    columns: ["workstream_id", "root", "note_id", "place", "created_at"],
    primaryKey: ["workstream_id", "root", "note_id", "place"],
  },
  // Created when the user first connects a chat of another machine to an Idea.
  idea_remote_chats: {
    columns: ["idea_id", "link_id", "hub", "machine", "enrollment", "provider", "session", "title", "linked_at"],
    primaryKey: ["idea_id"],
    uniqueSets: [["hub", "machine", "provider", "session"]],
  },
  router_sends: {
    columns: [
      "draft_id", "target_agent_id", "target_title", "workstream_id", "workstream_name",
      "idea_id", "idea_name", "provider", "kind", "message_id", "delivery_state",
      "delivery_note", "sent_at",
    ],
    primaryKey: ["draft_id"],
  },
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
  /** Test-only hook invoked after source and destination pinning, before capture. */
  beforeSourceOpen?: () => void;
  /** Test-only hook invoked after file capture, before final verification/manifest write. */
  afterCapture?: () => void;
  /** Test-only hook overriding manifest payload write to simulate partial write / I/O failure. */
  writeManifest?: (fd: number, payload: Buffer) => void;
  /** Test-only hook overriding manifest fsync to simulate sync failure. */
  syncManifest?: (fd: number) => void;
  /** Fault injection for persisting the new directory entry. */
  syncParent?: (fd: number) => void;
}

export interface VerifyBackupOptions {
  expectedSha256: string;
  expectedStateDigest?: string;
  /** Test-only hook invoked after pinning/hashing backup files, before opening SQLite on the pinned fd. */
  beforeDbOpen?: () => void;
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

function lstatOrNull(filePath: string): Stats | null {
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

interface PinnedInputFile {
  resolvedDir: string;
  resolvedPath: string;
  dirFd: number;
  fileFd: number;
  dirStat: Stats;
  fileStat: Stats;
}

function closePinnedInput(pinned: PinnedInputFile | undefined): void {
  if (!pinned) return;
  try {
    closeSync(pinned.fileFd);
  } catch {
    // Ignore close error on cleanup.
  }
  try {
    closeSync(pinned.dirFd);
  } catch {
    // Ignore close error on cleanup.
  }
}

function assertPrivateOwnerAndMode(st: Stats, label: string, expectedModeDesc: string): void {
  if (typeof process.geteuid === "function" && st.uid !== process.geteuid()) {
    throw new Error(`Refusing ${label} not owned by current user`);
  }
  if ((st.mode & 0o077) !== 0) {
    const octal = (st.mode & 0o777).toString(8).padStart(4, "0");
    throw new Error(
      `Refusing non-private ${label} (mode ${octal}; expected ${expectedModeDesc} with no group/other permissions)`,
    );
  }
}

function pinnedFdPath(fd: number): string {
  const candidates =
    process.platform === "linux" ? [`/proc/self/fd/${fd}`, `/dev/fd/${fd}`] : [`/dev/fd/${fd}`, `/proc/self/fd/${fd}`];
  for (const candidate of candidates) {
    try {
      statSync(candidate);
      return candidate;
    } catch {
      // Try next platform fd path.
    }
  }
  throw new Error("Platform does not expose /dev/fd or /proc/self/fd for identity-pinned SQLite open");
}

function rejectAnySidecars(resolvedPath: string, label: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"] as const) {
    const sidecar = resolvedPath + suffix;
    const sideStat = lstatOrNull(sidecar);
    if (!sideStat) continue;
    if (sideStat.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}${suffix}`);
    if (!sideStat.isFile()) throw new Error(`Expected regular file for ${label}${suffix}`);
    if (sideStat.nlink > 1) {
      throw new Error(`Refusing hard-linked ${label}${suffix}; use a single unlinked offline file`);
    }
    if (suffix === "-journal") {
      throw new Error(`Refusing ${label} with hot rollback journal; close or recover source before backup`);
    }
    throw new Error(
      `Refusing ${label} with SQLite sidecar ${path.basename(resolvedPath)}${suffix}; ` +
        "acquire a private rollback-journal single-file copy through SQLite (umask 077 + private 0700 directory + VACUUM INTO)",
    );
  }
}

/**
 * Resolves an input file ONCE with realpathSync.native, pins both its private parent
 * directory and the regular file with O_NOFOLLOW descriptors, and validates that exact
 * pinned filesystem identity against symlinks, hard links, non-private permissions,
 * sidecars, and live registry paths/inodes. Callers must keep the returned descriptors
 * open and read/open SQLite solely through the pinned fd.
 */
function pinAndGuardInputFile(
  inputPath: string,
  label: string,
  options: { checkSidecars?: boolean } = {},
): PinnedInputFile {
  rejectUnsafePathString(inputPath, label);
  const checkSidecars = options.checkSidecars !== false;
  const live = liveRegistryGuards();

  // Check lexical path before touching the filesystem so live paths and case variants
  // are refused immediately even on case-sensitive volumes.
  assertNotLiveAlias(path.resolve(inputPath), label, live, checkSidecars);

  // Check the supplied leaf before realpath so symlinks at the leaf are rejected immediately.
  let leafStat: Stats;
  try {
    leafStat = lstatSync(inputPath);
  } catch {
    throw new Error(`Missing ${label}`);
  }
  if (leafStat.isSymbolicLink()) throw new Error(`Refusing symlink for ${label}`);
  if (!leafStat.isFile()) throw new Error(`Expected regular file for ${label}`);

  // Resolve parent directory symlinks and '..' traversals ONCE via the OS kernel.
  const resolvedPath = realpathSync.native(inputPath);
  const resolvedDir = path.dirname(resolvedPath);

  // Guard the OS-resolved path against live registries and sidecar filenames.
  assertNotLiveAlias(resolvedPath, label, live, checkSidecars);
  if (checkSidecars && isSqliteSidecarBasename(resolvedPath)) {
    throw new Error(`Refusing SQLite sidecar filename for ${label}`);
  }

  let dirFd: number | undefined;
  let fileFd: number | undefined;
  try {
    try {
      dirFd = openSync(resolvedDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") throw new Error(`Refusing symlink for ${label} parent directory`);
      throw error;
    }
    const dirStat = fstatSync(dirFd);
    if (!dirStat.isDirectory()) throw new Error(`Expected directory for ${label} parent`);
    assertPrivateOwnerAndMode(dirStat, `${label} parent directory`, "0700/0500");

    const dirPathStat = lstatSync(resolvedDir);
    if (
      dirPathStat.isSymbolicLink() ||
      !dirPathStat.isDirectory() ||
      dirPathStat.dev !== dirStat.dev ||
      dirPathStat.ino !== dirStat.ino ||
      realpathSync.native(resolvedDir) !== resolvedDir
    ) {
      throw new Error(`${label} parent directory changed during validation`);
    }

    try {
      fileFd = openSync(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") throw new Error(`Refusing symlink for ${label}`);
      if (code === "ENOENT") throw new Error(`Missing ${label}`);
      throw error;
    }
    const fileStat = fstatSync(fileFd);
    if (!fileStat.isFile()) throw new Error(`Expected regular file for ${label}`);
    if (live.inodes.has(`${fileStat.dev}:${fileStat.ino}`)) {
      throw new Error(`Refusing live registry path for ${label}; use a separate offline copy`);
    }
    if (fileStat.nlink > 1) {
      throw new Error(`Refusing hard-linked ${label}; use a single unlinked offline file`);
    }
    assertPrivateOwnerAndMode(fileStat, label, "0600/0400");

    const filePathStat = lstatSync(resolvedPath);
    if (
      fileStat.dev !== leafStat.dev ||
      fileStat.ino !== leafStat.ino ||
      filePathStat.isSymbolicLink() ||
      !filePathStat.isFile() ||
      filePathStat.nlink !== 1 ||
      filePathStat.dev !== fileStat.dev ||
      filePathStat.ino !== fileStat.ino ||
      realpathSync.native(resolvedPath) !== resolvedPath
    ) {
      throw new Error(`${label} changed during validation`);
    }

    const dirAfterStat = lstatSync(resolvedDir);
    if (
      dirAfterStat.isSymbolicLink() ||
      !dirAfterStat.isDirectory() ||
      dirAfterStat.dev !== dirStat.dev ||
      dirAfterStat.ino !== dirStat.ino
    ) {
      throw new Error(`${label} parent directory changed during validation`);
    }

    if (checkSidecars) {
      rejectAnySidecars(resolvedPath, label);
    }

    return { resolvedDir, resolvedPath, dirFd, fileFd, dirStat, fileStat };
  } catch (error) {
    if (fileFd !== undefined) {
      try {
        closeSync(fileFd);
      } catch {
        // Ignore close error on unwind.
      }
    }
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {
        // Ignore close error on unwind.
      }
    }
    throw error;
  }
}

function assertPinnedInputStable(
  pinned: PinnedInputFile,
  expectedSha256: string,
  label: string,
  checkSidecars: boolean,
): void {
  const curDirStat = lstatOrNull(pinned.resolvedDir);
  if (
    !curDirStat ||
    curDirStat.isSymbolicLink() ||
    !curDirStat.isDirectory() ||
    curDirStat.dev !== pinned.dirStat.dev ||
    curDirStat.ino !== pinned.dirStat.ino
  ) {
    throw new Error(`${label} parent directory changed during operation`);
  }
  assertPrivateOwnerAndMode(curDirStat, `${label} parent directory`, "0700/0500");

  const curPathStat = lstatOrNull(pinned.resolvedPath);
  if (
    !curPathStat ||
    curPathStat.isSymbolicLink() ||
    !curPathStat.isFile() ||
    curPathStat.nlink !== 1 ||
    curPathStat.dev !== pinned.fileStat.dev ||
    curPathStat.ino !== pinned.fileStat.ino
  ) {
    throw new Error(`${label} changed or was replaced during operation`);
  }
  assertPrivateOwnerAndMode(curPathStat, label, "0600/0400");

  const curFdStat = fstatSync(pinned.fileFd);
  if (
    !curFdStat.isFile() ||
    curFdStat.nlink !== 1 ||
    curFdStat.dev !== pinned.fileStat.dev ||
    curFdStat.ino !== pinned.fileStat.ino ||
    curFdStat.size !== pinned.fileStat.size ||
    curFdStat.mtimeMs !== pinned.fileStat.mtimeMs
  ) {
    throw new Error(`${label} modified during operation`);
  }
  assertPrivateOwnerAndMode(curFdStat, label, "0600/0400");

  if (checkSidecars) {
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      if (pathExistsNoFollow(pinned.resolvedPath + suffix)) {
        throw new Error(
          `Unexpected SQLite sidecar ${path.basename(pinned.resolvedPath)}${suffix} appeared during operation`,
        );
      }
    }
  }

  if (sha256Fd(pinned.fileFd) !== expectedSha256) {
    throw new Error(`${label} contents changed during operation`);
  }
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

// Only fixed filenames chosen by the operator implementation are accepted.
export function hubRecoveryDestination(target: string, input: string) {
  const source = realpathSync.native(input);
  const dir = resolveAndGuardNewBackupDir(target, source);
  const live = liveRegistryGuards();
  const normalize = (s: string) => normalizePathForCompare(s.normalize("NFD"));
  const config = canonicalExistingOrAncestor(path.join(process.env.HOME!, ".config", "agent-manager"));
  for (const root of [source, config]) {
    if (normalize(dir) === normalize(root) || normalize(dir).startsWith(normalize(root) + path.sep))
      throw new Error("Choose a separate recovery directory outside the active profile");
  }
  for (const file of ["registry.db", "devices.db", "relay-owners.db", "workstreams.db", "hub-checkpoint.json"])
    assertNotLiveAlias(path.join(dir,file), "hub recovery file", live, true);
  return dir;
}

function readSqliteHeaderFromFd(fd: number, label: string): Buffer {
  const header = Buffer.alloc(100);
  const bytes = readSync(fd, header, 0, 100, 0);
  if (bytes < 100 || !header.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new Error(`Expected a valid SQLite database for ${label}`);
  }
  return header;
}

// Never reopen the destination path for writing. The operator has already
// used SQLite to acquire a standalone image, so its bytes must match exactly.
function copyImage(source: number, destination: number, size: number): void {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (let offset = 0; offset < size;) {
    const n = readSync(source, buffer, 0, Math.min(size - offset, buffer.length), offset);
    if (n === 0) throw new Error("Source shortened during capture");
    writeAllSync(destination, buffer.subarray(0, n));
    offset += n;
  }
}

function sha256Fd(fd: number): string {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  while (true) {
    const bytesRead = readSync(fd, chunk, 0, chunk.length, offset);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex");
}

function readUtf8Fd(fd: number, label: string, maxBytes = 1024 * 1024): string {
  const chunks: Buffer[] = [];
  let total = 0;
  let offset = 0;
  while (true) {
    const buf = Buffer.allocUnsafe(16 * 1024);
    const bytesRead = readSync(fd, buf, 0, buf.length, offset);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) throw new Error(`${label} exceeds maximum allowed size`);
    chunks.push(buf.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function writeAllSync(fd: number, data: Buffer): void {
  let written = 0;
  while (written < data.length) {
    const chunk = writeSync(fd, data, written, data.length - written);
    if (chunk <= 0) {
      throw new Error("Short write while writing backup");
    }
    written += chunk;
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? COLLATE NOCASE LIMIT 1").get(name));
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
        "SELECT 1 FROM sqlite_master WHERE type='table' AND (lower(name) GLOB 'hub_*' OR lower(name)='relay_peer_delivery') LIMIT 1",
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

interface IndexKeySpec {
  name: string | null;
  cid: number;
  desc: number;
  coll: string;
}

function indexKeySpecs(db: DatabaseSync, indexName: string): IndexKeySpec[] {
  return (
    db.prepare(`PRAGMA index_xinfo(${quoteIdent(indexName)})`).all() as {
      seqno: number;
      cid: number;
      name: string | null;
      desc: number;
      coll: string;
      key: number;
    }[]
  )
    .filter((row) => row.key === 1)
    .sort((a, b) => a.seqno - b.seqno)
    .map((row) => ({
      name: row.name,
      cid: row.cid,
      desc: row.desc,
      coll: row.coll,
    }));
}

function sameColumns(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((col, i) => col === expected[i]);
}

function matchesBinaryAscColumns(keys: readonly IndexKeySpec[], expected: readonly string[]): boolean {
  return (
    keys.length === expected.length &&
    keys.every(
      (key, i) =>
        key.cid >= 0 && key.name === expected[i] && key.desc === 0 && key.coll.toUpperCase() === "BINARY",
    )
  );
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
  const fullUniqueKeySpecs = indexes
    .filter((idx) => idx.unique === 1 && idx.partial === 0)
    .map((idx) => indexKeySpecs(db, idx.name));

  // Confirm rowid INTEGER PRIMARY KEY semantics for generated-ID tables, and non-partial unique
  // index backing (BINARY collation, ASC order) for non-rowid primary keys used by ON CONFLICT upserts.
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
    } else if (!isDeclaredIntegerPk && !fullUniqueKeySpecs.some((keys) => matchesBinaryAscColumns(keys, spec.primaryKey))) {
      throw new Error(`Missing unique primary key index on ${table}`);
    }
  }

  for (const requiredUnique of spec.uniqueSets ?? []) {
    if (!fullUniqueKeySpecs.some((keys) => matchesBinaryAscColumns(keys, requiredUnique))) {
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
  const keySpecs = indexKeySpecs(db, indexName);
  const cols = keySpecs.map((k) => (k.cid >= 0 && k.name !== null ? k.name : ""));
  if (!sameColumns(cols, expectedColumns)) {
    throw new Error(`Unexpected columns on index ${indexName}`);
  }
  if (keySpecs.some((k) => k.coll.toUpperCase() !== "BINARY")) {
    throw new Error(`Unexpected collation on index ${indexName}`);
  }
  if (keySpecs.some((k) => k.desc !== 0)) {
    throw new Error(`Unexpected sort order on index ${indexName}`);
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

function sqliteValue(_key: string, value: unknown) {
  if (typeof value !== "bigint") return value;
  return Number.isSafeInteger(Number(value)) ? Number(value) : { integer: value.toString() };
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
    stmt.setReadBigInts(true);
    for (const row of stmt.iterate()) {
      const record = row as Record<string, unknown>;
      hash.update(JSON.stringify(cols.map((col) => record[col] ?? null), sqliteValue));
    }
  }
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get()) {
    const seq = db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name");
    seq.setReadBigInts(true);
    hash.update(JSON.stringify(["sqlite_sequence", seq.all()], sqliteValue));
  }
  return hash.digest("hex");
}

// Shared structural checks only. Callers must also enforce their own
// registry kind, SQLite integrity and foreign keys.
export function verifyRegistryCore(db: DatabaseSync) {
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
  if ([...tableColumns(db, "workstreams")].some((c) => c.toLowerCase() === "orchestrator_id")) {
    throw new Error("Unmigrated legacy orchestrator_id column");
  }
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

  verifyRegistryCore(db);

  // Verify required non-empty primary IDs and summarize counts without enforcing
  // hand-written application business-rule cross-checks that Registry APIs can violate.
  const agentRows = db.prepare("SELECT id FROM agents").all() as { id: unknown }[];
  for (const row of agentRows) {
    if (typeof row.id !== "string" || !row.id) throw new Error("Invalid agent ID");
  }
  const workstreams = db.prepare("SELECT id, coordinator_id FROM workstreams").all() as {
    id: unknown;
    coordinator_id: string | null;
  }[];
  let coordinators = 0;
  for (const ws of workstreams) {
    if (typeof ws.id !== "string" || !ws.id) throw new Error("Invalid workstream ID");
    if (ws.coordinator_id !== null) coordinators++;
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
    coordinators,
  };
}

/**
 * Backs up a private, SQLite-acquired rollback-journal offline registry database using
 * an exact copy between pinned file descriptors into a NEW
 * exclusively created private directory (0700) and NEW exclusive private file (O_EXCL, 0600).
 * Rejects all WAL-mode sources and all SQLite sidecars. Never overwrites, renames, unlinks,
 * hard-links, or recursively deletes any path; only a returned BackupReceipt marks completion.
 */
export async function backupRegistry(
  sourceFile: string,
  destinationDir: string,
  options: BackupRegistryOptions = {},
): Promise<BackupReceipt> {
  // Pin source and its private parent directory ONCE via O_NOFOLLOW descriptors.
  const pinnedSource = pinAndGuardInputFile(sourceFile, "source registry", { checkSidecars: true });
  let parentFd: number | undefined;
  let dstDirFd: number | undefined;
  let imageFd: number | undefined;
  try {
    const header = readSqliteHeaderFromFd(pinnedSource.fileFd, "source registry");
    const isRollbackHeader = header[18] === 1 && header[19] === 1;
    const isWalHeader = header[18] === 2 || header[19] === 2;
    if (isWalHeader) {
      throw new Error(
        "Refusing WAL-mode source registry; acquire a private rollback-journal offline copy through SQLite " +
          '(for example: umask 077 && mkdir -m 0700 PRIVATE_DIR && sqlite3 SOURCE "VACUUM INTO \'PRIVATE_DIR/offline.db\'") ' +
          "or run a clean shutdown with PRAGMA wal_checkpoint(TRUNCATE) and PRAGMA journal_mode = DELETE",
      );
    }
    if (!isRollbackHeader) {
      throw new Error("Refusing source with unsupported SQLite journal format");
    }

    const sourceSha256 = sha256Fd(pinnedSource.fileFd);

    // Validate destination directory path and create ONE new private directory exclusively (no recursive).
    const resolvedDir = resolveAndGuardNewBackupDir(destinationDir, pinnedSource.resolvedPath);
    const parent = path.dirname(resolvedDir);
    parentFd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const originalParent = fstatSync(parentFd);
    try {
      mkdirSync(resolvedDir, { mode: 0o700 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        throw new Error("Backup directory already exists; choose a new private destination directory");
      }
      throw error;
    }
    dstDirFd = openSync(resolvedDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const dstDirStat = fstatSync(dstDirFd);
    assertPrivateOwnerAndMode(dstDirStat, "backup directory", "0700");

    const backupFile = path.join(resolvedDir, BACKUP_DB_FILENAME);
    const manifestFile = path.join(resolvedDir, BACKUP_MANIFEST_FILENAME);

    imageFd = openSync(
      backupFile,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    fchmodSync(imageFd, 0o600);
    const dstInode = fstatSync(imageFd);
    options.beforeSourceOpen?.();
    copyImage(pinnedSource.fileFd, imageFd, fstatSync(pinnedSource.fileFd).size);
    options.afterCapture?.();

    // Confirm the pinned source and its parent directory remained unchanged with zero sidecars.
    assertPinnedInputStable(pinnedSource, sourceSha256, "source registry", true);

    // Only the exclusively created descriptor has been written or chmodded.
    const postCaptureFdStat = fstatSync(imageFd);
    const postCapturePathStat = lstatSync(backupFile);
    if (
      postCapturePathStat.isSymbolicLink() ||
      !postCapturePathStat.isFile() ||
      postCapturePathStat.nlink !== 1 ||
      postCapturePathStat.dev !== dstInode.dev ||
      postCapturePathStat.ino !== dstInode.ino ||
      postCaptureFdStat.dev !== dstInode.dev ||
      postCaptureFdStat.ino !== dstInode.ino ||
      postCaptureFdStat.nlink !== 1
    ) {
      throw new Error("Backup file identity changed during capture");
    }
    fsyncSync(imageFd);
    if (sha256Fd(imageFd) !== sourceSha256) throw new Error("Captured image differs from source");

    // Fail closed if any unexpected file or SQLite sidecar exists in the backup directory.
    const dirEntries = readdirSync(resolvedDir).sort();
    if (dirEntries.length !== 1 || dirEntries[0] !== BACKUP_DB_FILENAME) {
      throw new Error(`Unexpected files in backup directory: ${dirEntries.join(", ")}`);
    }

    // Verify the backup read-only via the pinned fd (header must be clean rollback-journal mode).
    const backupHeader = readSqliteHeaderFromFd(imageFd, "backup file");
    if (backupHeader[18] !== 1 || backupHeader[19] !== 1) {
      throw new Error("Backup database is not in clean rollback-journal mode");
    }
    let summary: IntegritySummary;
    let stateDigest: string;
    const verifyDb = new DatabaseSync(pinnedFdPath(imageFd), { readOnly: true });
    try {
      verifyDb.exec("PRAGMA busy_timeout = 5000;");
      summary = verifyRegistryIntegrity(verifyDb);
      stateDigest = logicalStateDigest(verifyDb);
    } finally {
      verifyDb.close();
    }

    const sha256 = sourceSha256;
    const finalFdStat = fstatSync(imageFd);
    const finalPathStat = lstatSync(backupFile);
    const finalDirStat = lstatSync(resolvedDir);
    if (
      finalDirStat.isSymbolicLink() ||
      !finalDirStat.isDirectory() ||
      finalDirStat.dev !== dstDirStat.dev ||
      finalDirStat.ino !== dstDirStat.ino ||
      finalPathStat.isSymbolicLink() ||
      !finalPathStat.isFile() ||
      finalPathStat.nlink !== 1 ||
      finalPathStat.dev !== dstInode.dev ||
      finalPathStat.ino !== dstInode.ino ||
      finalFdStat.dev !== dstInode.dev ||
      finalFdStat.ino !== dstInode.ino ||
      finalFdStat.size !== postCaptureFdStat.size ||
      finalFdStat.mtimeMs !== postCaptureFdStat.mtimeMs ||
      sha256Fd(imageFd) !== sha256
    ) {
      throw new Error("Backup file identity changed before manifest write");
    }
    assertPrivateOwnerAndMode(finalFdStat, "backup file", "0600");

    // Confirm source is still untouched and registry.backup.db is durable before creating manifest.json.
    assertPinnedInputStable(pinnedSource, sourceSha256, "source registry", true);
    fsyncSync(dstDirFd);

    const preManifestEntries = readdirSync(resolvedDir).sort();
    if (preManifestEntries.length !== 1 || preManifestEntries[0] !== BACKUP_DB_FILENAME) {
      throw new Error(`Unexpected files in backup directory: ${preManifestEntries.join(", ")}`);
    }

    const size = finalFdStat.size;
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
    const manifestBytes = Buffer.from(JSON.stringify(manifestPayload, null, 2) + "\n", "utf8");

    // Create, lock permissions, write, and fsync manifest.json on one exclusive O_NOFOLLOW fd.
    const manifestFd = openSync(
      manifestFile,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    let manifestInode: { dev: number; ino: number };
    try {
      fchmodSync(manifestFd, 0o600);
      const st = fstatSync(manifestFd);
      manifestInode = { dev: st.dev, ino: st.ino };
      if (options.writeManifest) {
        options.writeManifest(manifestFd, manifestBytes);
      } else {
        writeAllSync(manifestFd, manifestBytes);
      }
      if (options.syncManifest) {
        options.syncManifest(manifestFd);
      } else {
        fsyncSync(manifestFd);
      }
    } finally {
      closeSync(manifestFd);
    }
    fsyncSync(dstDirFd);

    // Confirm manifest identity and final directory contain strictly registry.backup.db and manifest.json.
    const manifestStat = lstatSync(manifestFile);
    if (
      manifestStat.isSymbolicLink() ||
      !manifestStat.isFile() ||
      manifestStat.nlink !== 1 ||
      manifestStat.dev !== manifestInode.dev ||
      manifestStat.ino !== manifestInode.ino ||
      manifestStat.size !== manifestBytes.length
    ) {
      throw new Error("Backup manifest identity changed during completion");
    }
    assertPrivateOwnerAndMode(manifestStat, "backup manifest", "0600");

    const completedDirStat = lstatSync(resolvedDir);
    if (
      completedDirStat.isSymbolicLink() ||
      !completedDirStat.isDirectory() ||
      completedDirStat.dev !== dstDirStat.dev ||
      completedDirStat.ino !== dstDirStat.ino
    ) {
      throw new Error("Backup directory identity changed during completion");
    }

    const finalEntries = readdirSync(resolvedDir).sort();
    if (
      finalEntries.length !== 2 ||
      finalEntries[0] !== BACKUP_MANIFEST_FILENAME ||
      finalEntries[1] !== BACKUP_DB_FILENAME
    ) {
      throw new Error(`Unexpected files in completed backup directory: ${finalEntries.join(", ")}`);
    }

    // Only issue a receipt after the new directory entry and both files are
    // durable and a standalone verification of the published paths succeeds.
    (options.syncParent ?? fsyncSync)(parentFd);
    const receipt = verifyBackup(resolvedDir, { expectedSha256: sourceSha256, expectedStateDigest: stateDigest });
    for (const [name, original] of [
      [parent, originalParent],
      [resolvedDir, dstDirStat],
      [backupFile, dstInode],
      [manifestFile, manifestInode],
    ] as const) {
      const current = lstatSync(name);
      if (current.dev !== original.dev || current.ino !== original.ino) {
        throw new Error("Backup path changed during completion");
      }
    }
    if (receipt.createdAt !== createdAt || receipt.size !== size || receipt.kind !== summary.kind) {
      throw new Error("Backup manifest changed during completion");
    }
    assertPinnedInputStable(pinnedSource, sourceSha256, "source registry", true);
    return receipt;
  } finally {
    if (imageFd !== undefined) {
      try {
        closeSync(imageFd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    if (dstDirFd !== undefined) {
      try {
        closeSync(dstDirFd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
    if (parentFd !== undefined) {
      try {
        closeSync(parentFd);
      } catch {
        // Continue unwinding the pinned source without masking a sync failure.
      }
    }
    closePinnedInput(pinnedSource);
  }
}

/**
 * Verifies a single-machine private backup directory strictly read-only via pinned O_NOFOLLOW
 * descriptors against a caller-supplied expected SHA-256 hash, full durable Registry schema,
 * exact index predicates/collations/sort order, and logical state digest. Creates no files or sidecars.
 */
export function verifyBackup(backupDir: string, options: VerifyBackupOptions): BackupReceipt {
  rejectUnsafePathString(backupDir, "backup directory");
  // A trailing slash makes lstat follow a directory symlink on POSIX.
  // Preserve parent traversal for the kernel rather than collapsing it.
  backupDir = backupDir.replace(/\/+$/, "");
  if (!backupDir || [".", ".."].includes(path.basename(backupDir))) {
    throw new Error("Invalid backup directory name");
  }
  if (!options || typeof options.expectedSha256 !== "string" || !HEX64.test(options.expectedSha256)) {
    throw new Error("Expected a 64-character lowercase hex expectedSha256 for verification");
  }
  if (options.expectedStateDigest !== undefined && !HEX64.test(options.expectedStateDigest)) {
    throw new Error("Expected a 64-character lowercase hex expectedStateDigest");
  }

  const live = liveRegistryGuards();
  assertNotLiveAlias(path.resolve(backupDir), "backup directory", live, true);

  let dirLeaf: Stats;
  try {
    dirLeaf = lstatSync(backupDir);
  } catch {
    throw new Error("Missing backup directory");
  }
  if (dirLeaf.isSymbolicLink()) throw new Error("Refusing symlink for backup directory");
  if (!dirLeaf.isDirectory()) throw new Error("Expected directory for backup verification");

  const resolvedDir = realpathSync.native(backupDir);
  assertNotLiveAlias(resolvedDir, "backup directory", live, true);

  let dirFd: number | undefined;
  let pinnedBackup: PinnedInputFile | undefined;
  let pinnedManifest: PinnedInputFile | undefined;
  try {
    dirFd = openSync(resolvedDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const dirStat = fstatSync(dirFd);
    if (!dirStat.isDirectory()) throw new Error("Expected directory for backup verification");
    assertPrivateOwnerAndMode(dirStat, "backup directory", "0700/0500");
    if (dirStat.dev !== dirLeaf.dev || dirStat.ino !== dirLeaf.ino) {
      throw new Error("Backup directory changed during validation");
    }

    const entries = readdirSync(resolvedDir).sort();
    if (
      entries.length !== 2 ||
      entries[0] !== BACKUP_MANIFEST_FILENAME ||
      entries[1] !== BACKUP_DB_FILENAME
    ) {
      throw new Error(`Backup directory is incomplete or contains unexpected files: ${entries.join(", ")}`);
    }

    pinnedBackup = pinAndGuardInputFile(path.join(resolvedDir, BACKUP_DB_FILENAME), "backup file", {
      checkSidecars: true,
    });
    pinnedManifest = pinAndGuardInputFile(path.join(resolvedDir, BACKUP_MANIFEST_FILENAME), "backup manifest", {
      checkSidecars: false,
    });

    if (
      pinnedBackup.dirStat.dev !== dirStat.dev ||
      pinnedBackup.dirStat.ino !== dirStat.ino ||
      pinnedManifest.dirStat.dev !== dirStat.dev ||
      pinnedManifest.dirStat.ino !== dirStat.ino
    ) {
      throw new Error("Backup directory changed during verification");
    }

    const manifestSha = sha256Fd(pinnedManifest.fileFd);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readUtf8Fd(pinnedManifest.fileFd, "backup manifest"));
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

    if (pinnedBackup.fileStat.size !== size) throw new Error("Backup file size mismatch");
    const actualSha = sha256Fd(pinnedBackup.fileFd);
    if (actualSha !== options.expectedSha256) throw new Error("Backup file SHA-256 mismatch");

    // Confirm backup.db is rollback-journal DELETE mode so read-only open creates zero sidecars.
    const header = readSqliteHeaderFromFd(pinnedBackup.fileFd, "backup file");
    if (header[18] !== 1 || header[19] !== 1) {
      throw new Error("Refusing backup file not in rollback-journal mode");
    }

    options.beforeDbOpen?.();

    const db = new DatabaseSync(pinnedFdPath(pinnedBackup.fileFd), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      verifyRegistryIntegrity(db);
      const actualDigest = logicalStateDigest(db);
      if (actualDigest !== stateDigest) throw new Error("Backup logical state digest mismatch");
    } finally {
      db.close();
    }

    // Confirm the verified backup file, manifest, and directory stayed stable through SQLite close.
    assertPinnedInputStable(pinnedBackup, options.expectedSha256, "backup file", true);
    assertPinnedInputStable(pinnedManifest, manifestSha, "backup manifest", false);

    const afterDirStat = lstatOrNull(resolvedDir);
    if (
      !afterDirStat ||
      afterDirStat.isSymbolicLink() ||
      !afterDirStat.isDirectory() ||
      afterDirStat.dev !== dirStat.dev ||
      afterDirStat.ino !== dirStat.ino
    ) {
      throw new Error("Backup directory changed during verification");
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
      backupFile: pinnedBackup.resolvedPath,
      manifestFile: pinnedManifest.resolvedPath,
      kind,
      sha256: actualSha,
      stateDigest,
      size,
      createdAt,
    };
  } finally {
    closePinnedInput(pinnedManifest);
    closePinnedInput(pinnedBackup);
    if (dirFd !== undefined) {
      try {
        closeSync(dirFd);
      } catch {
        // Ignore close error on cleanup.
      }
    }
  }
}

export interface RestoreReceipt {
  restoredFile: string;
  sha256: string;
  size: number;
  stateDigest: string;
}

/** Extract one verified single-machine image, without installing it or opening it for live use. */
export function restoreRegistryCopy(
  backupDir: string,
  newDirectory: string,
  options: VerifyBackupOptions & { afterCopy?: () => void },
): RestoreReceipt {
  const verified = verifyBackup(backupDir, options);
  const restoredFile = writePrivateImage(verified.backupFile, verified.sha256, newDirectory, {
    name: "registry.restored.db", size: verified.size, sha256: verified.sha256,
    write: (input, output) => {
      copyImage(input, output, verified.size);
      options.afterCopy?.();
    },
    recheck: () => verifyBackup(verified.backupDir, {
      expectedSha256: verified.sha256, expectedStateDigest: verified.stateDigest,
    }),
  });
  return { restoredFile, sha256: verified.sha256, size: verified.size, stateDigest: verified.stateDigest };
}

export const machineImageLimit = 256 * 1024 * 1024;

// Input is either a verified backup image or a previously issued generation.
// The expected digest must come from a retained success receipt.
export function readOfflineImage(file: string, sha256: string) {
  if (!HEX64.test(sha256)) throw new Error("Expected generation digest");
  const source = pinAndGuardInputFile(file, "offline image");
  try {
    const size = source.fileStat.size;
    if (!size || size > machineImageLimit) throw new Error("Invalid offline image size");
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size;) {
      const n = readSync(source.fileFd, bytes, i, size - i, i);
      if (!n) throw new Error("Short offline image");
      i += n;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Offline image checksum mismatch");
    assertPinnedInputStable(source, sha256, "offline image", true);
    return bytes;
  } finally { closePinnedInput(source); }
}

export function writeMachineImage(file: string, expected: string, newDirectory: string, bytes: Buffer) {
  return writeOfflineBytes(file, expected, newDirectory, bytes, "machine-registry.sqlite.gz");
}

export function writePeerImage(file: string, expected: string, newDirectory: string, bytes: Buffer) {
  return writeOfflineBytes(file, expected, newDirectory, bytes, "registry.peer.db");
}

export function writeDirectoryImage(file: string, expected: string, newDirectory: string, bytes: Buffer) {
  return writeOfflineBytes(file, expected, newDirectory, bytes, "machine-directory.json");
}

function writeOfflineBytes(file: string, expected: string, newDirectory: string, bytes: Buffer,
    name: "machine-registry.sqlite.gz" | "registry.peer.db" | "machine-directory.json") {
  if (!bytes.length || bytes.length > machineImageLimit) throw new Error("Invalid generation size");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const image = writePrivateImage(file, expected, newDirectory, {
    name, size: bytes.length, sha256,
    write: (_, fd) => writeAllSync(fd, bytes),
  });
  return { image, sha256 };
}

function writePrivateImage(input: string, expected: string, newDirectory: string, output: {
  name: "registry.restored.db" | "machine-registry.sqlite.gz" | "registry.peer.db" | "machine-directory.json";
  sha256: string;
  size: number;
  write: (source: number, destination: number) => void;
  recheck?: () => void;
}) {
  const destination = resolveAndGuardNewBackupDir(newDirectory, input);
  const restoredFile = path.join(destination, output.name);
  assertNotLiveAlias(restoredFile, "restored image", liveRegistryGuards(), true);
  const parent = path.dirname(destination);
  const source = pinAndGuardInputFile(input, "backup image");
  const descriptors: number[] = [];
  function pin(file: string, flags: number): number {
    const fd = openSync(file, flags | constants.O_NOFOLLOW, 0o600);
    descriptors.push(fd);
    return fd;
  }
  function checkIdentity(name: string, fd: number): Stats {
    const current = lstatSync(name);
    const pinned = fstatSync(fd);
    if (current.isSymbolicLink() || current.dev !== pinned.dev || current.ino !== pinned.ino) {
      throw new Error("Restore path changed during extraction");
    }
    return pinned;
  }
  try {
    assertPinnedInputStable(source, expected, "backup image", true);
    const parentFd = pin(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    const parentStat = checkIdentity(parent, parentFd);
    if (parentStat.dev === source.dirStat.dev && parentStat.ino === source.dirStat.ino) {
      throw new Error("Choose a destination outside the backup directory");
    }
    for (const name of [BACKUP_DB_FILENAME, "machine-registry.sqlite.gz", "registry.peer.db", "machine-directory.json"]) {
      if (pathExistsNoFollow(path.join(parent, name))) throw new Error("Choose a destination outside prior packages");
    }
    mkdirSync(destination, { mode: 0o700 });
    const dirFd = pin(destination, constants.O_RDONLY | constants.O_DIRECTORY);
    assertPrivateOwnerAndMode(checkIdentity(destination, dirFd), "restore directory", "0700");
    const fd = pin(restoredFile, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL);
    fchmodSync(fd, 0o600);
    output.write(source.fileFd, fd);
    fsyncSync(fd);
    fsyncSync(dirFd);
    fsyncSync(parentFd);

    output.recheck?.();
    assertPinnedInputStable(source, expected, "backup image", true);
    if (sha256Fd(fd) !== output.sha256) throw new Error("Restored image checksum mismatch");
    checkIdentity(parent, parentFd);
    assertPrivateOwnerAndMode(checkIdentity(destination, dirFd), "restore directory", "0700");
    const entries = readdirSync(destination);
    if (entries.length !== 1 || entries[0] !== path.basename(restoredFile)) {
      throw new Error("Unexpected files in restore directory");
    }
    const fileStat = checkIdentity(restoredFile, fd);
    if (fileStat.nlink !== 1 || fileStat.size !== output.size || (fileStat.mode & 0o777) !== 0o600) {
      throw new Error("Restored file identity or permissions changed");
    }
    assertNotLiveAlias(restoredFile, "restored image", liveRegistryGuards(), true);
    return restoredFile;
  } finally {
    for (const fd of descriptors.reverse()) {
      try { closeSync(fd); } catch { /* Close the rest without masking an earlier failure. */ }
    }
    closePinnedInput(source);
  }
}
