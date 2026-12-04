// Step 4 migration CLI: reports (default, strictly read-only) or applies (--apply)
// duplicate-session merges and junk-row cleanup on an agent-manager registry.db.
//
// Usage:
//   node scripts/identity-migrate.ts <path-to-registry.db>
//   node scripts/identity-migrate.ts <path-to-registry-copy.db> --apply
//   node scripts/identity-migrate.ts <live-registry.db> --apply --i-have-user-approval

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REGISTRY_FILE } from "../server/registry.ts";
import { herdrProduct } from "../server/snapshot.ts";

export interface AgentDbRow {
  id: string;
  source: string;
  external_id: string | null;
  agent_session: string | null;
  pane_id: string | null;
  kind: string | null;
  role: string;
  role_note: string;
  parent_id: string | null;
  created_at: number;
  last_seen_at: number;
  ended_at: number | null;
  title: string | null;
  cwd: string | null;
  product: string | null;
  session_unknown: number;
}

export interface IdeaLinkInfo {
  agent_id: string;
  idea_id: string;
  by: string;
  at: number;
  label: string | null;
}

export interface ThreadLinkInfo {
  agent_id: string;
  workstream_id: string;
  added_at: number;
  title: string | null;
}

export interface MessageInfo {
  id: number;
  from_agent_id: string | null;
  to_agent_id: string;
  sent_at: number;
  via: string;
  outcome: string;
}

export interface TaskInfo {
  id: number;
  agent_id: string;
  task: string;
  at: number;
  by: string;
}

export interface SeatInfo {
  id: string;
  board_id: string;
  name: string;
  label: string;
  active: number;
}

export interface ChildInfo {
  id: string;
  source: string;
  pane_id: string | null;
  kind: string | null;
  created_at: number;
}

export interface WorkstreamRoleInfo {
  id: string;
  name: string;
}

export interface RowReferences {
  ideaLink: IdeaLinkInfo | null;
  thread: ThreadLinkInfo | null;
  label: string | null;
  messagesIn: MessageInfo[];
  messagesOut: MessageInfo[];
  tasks: TaskInfo[];
  statusEventCount: number;
  seats: SeatInfo[];
  children: ChildInfo[];
  parentId: string | null;
  mainOfWorkstreams: WorkstreamRoleInfo[];
  orchestratorOfWorkstreams: WorkstreamRoleInfo[];
}

export interface DuplicateMember {
  row: AgentDbRow;
  refs: RowReferences;
}

export interface DuplicateGroup {
  product: string;
  agentSession: string;
  survivor: DuplicateMember;
  duplicates: DuplicateMember[];
  conflicts: string[];
}

export interface JunkRow {
  row: AgentDbRow;
  statusEventCount: number;
}

export interface MigrationCounts {
  totalAgents: number;
  duplicateGroups: number;
  mergeableGroups: number;
  conflictedGroups: number;
  duplicateRowsToMerge: number;
  junkRows: number;
  ideaLinksToMove: number;
  labelsToMove: number;
  threadsToMove: number;
  messagesInToMove: number;
  messagesOutToMove: number;
  tasksToMove: number;
  statusEventsToMove: number;
  seatsToMove: number;
  childrenToReparent: number;
  workstreamMainToMove: number;
  workstreamOrchestratorToMove: number;
}

export interface MigrationPlan {
  dbPath: string;
  groups: DuplicateGroup[];
  junk: JunkRow[];
  counts: MigrationCounts;
}

export interface MigrationResult {
  applied: boolean;
  plan: MigrationPlan;
  mergedGroups: number;
  mergedRows: number;
  deletedJunkRows: number;
  skippedConflictedGroups: number;
  conflicts: Array<{ product: string; agentSession: string; reasons: string[] }>;
}

export interface AnalyzeOptions {
  /** Test-only hook invoked after opening/copying the snapshot and before final consistency verification. */
  _onSnapshotRead?: () => void;
}

interface SchemaCaps {
  agentCols: Set<string>;
  hasSeats: boolean;
  hasParentChanges: boolean;
  hasOrchestratorId: boolean;
  hasIdeaLabel: boolean;
  hasThreadTitle: boolean;
}

/** Expands a leading `~/` to the user's home directory. */
function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function normCase(p: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const dir = path.dirname(p);
    try {
      return path.join(fs.realpathSync(dir), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

/** True when `targetPath` points to `livePath` (including relative paths, symlinks, and hardlinks). */
export function isLiveRegistryPath(targetPath: string, livePath = REGISTRY_FILE): boolean {
  const resolvedTarget = path.resolve(expandHome(targetPath));
  const resolvedLive = path.resolve(expandHome(livePath));
  if (normCase(resolvedTarget) === normCase(resolvedLive)) return true;
  if (normCase(safeRealpath(resolvedTarget)) === normCase(safeRealpath(resolvedLive))) return true;
  try {
    const stTarget = fs.statSync(resolvedTarget);
    const stLive = fs.statSync(resolvedLive);
    if (stTarget.dev === stLive.dev && stTarget.ino === stLive.ino) return true;
  } catch {
    // One or both paths do not exist on disk.
  }
  return false;
}

/** Derives canonical product for an agent row while keeping desktop apps separate from herdr (Q6). */
export function deriveAgentProduct(row: Pick<AgentDbRow, "product" | "source" | "kind">): string | null {
  if (row.product && row.product.trim() !== "") return row.product;
  if (row.source === "herdr") return herdrProduct(row.kind);
  return row.source;
}

interface FileStamp {
  exists: boolean;
  size: number;
  mtimeMs: number;
  ino: number;
}

function statStamp(p: string): FileStamp {
  try {
    const st = fs.statSync(p);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, ino: 0 };
  }
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.exists === b.exists && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;
}

/** Opens a SQLite DB strictly read-only without running schema init or creating WAL/SHM sidecars. */
function openStrictlyReadOnly(dbPath: string): { db: DatabaseSync; verifyConsistency: () => void; cleanup: () => void } {
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const dbBefore = statStamp(dbPath);
  const walBefore = statStamp(walPath);
  const hasNonEmptyWal = walBefore.exists && walBefore.size > 0;

  if (!hasNonEmptyWal) {
    const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
    const db = new DatabaseSync(uri, { readOnly: true });
    const verifyConsistency = () => {
      const dbAfter = statStamp(dbPath);
      const walAfter = statStamp(walPath);
      if (!sameStamp(dbBefore, dbAfter) || (walAfter.exists && walAfter.size > 0)) {
        throw new Error(
          `Consistent read snapshot failed: source database or WAL changed concurrently during read-only inspection (${dbPath}).`,
        );
      }
    };
    return { db, verifyConsistency, cleanup: () => db.close() };
  }

  if (fs.existsSync(shmPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    // SQLite's read transaction (`BEGIN` ... `COMMIT`) pins a single consistent WAL snapshot.
    return { db, verifyConsistency: () => {}, cleanup: () => db.close() };
  }

  // Copy db + wal to a temp dir so SQLite never creates a -shm sidecar in the source directory.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-migrate-ro-"));
  const tmpDb = path.join(tmpDir, path.basename(dbPath));
  try {
    fs.copyFileSync(dbPath, tmpDb);
    fs.copyFileSync(walPath, `${tmpDb}-wal`);
    const dbAfterCopy = statStamp(dbPath);
    const walAfterCopy = statStamp(walPath);
    if (!sameStamp(dbBefore, dbAfterCopy) || !sameStamp(walBefore, walAfterCopy) || fs.existsSync(shmPath)) {
      throw new Error(
        `Consistent read snapshot failed: source database or WAL changed during copy (${dbPath}).`,
      );
    }
    const db = new DatabaseSync(tmpDb, { readOnly: true });
    return {
      db,
      verifyConsistency: () => {
        const dbAfter = statStamp(dbPath);
        const walAfter = statStamp(walPath);
        if (!sameStamp(dbBefore, dbAfter) || !sameStamp(walBefore, walAfter)) {
          throw new Error(
            `Consistent read snapshot failed: source database or WAL changed during read-only inspection (${dbPath}).`,
          );
        }
      },
      cleanup: () => {
        try {
          db.close();
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function inspectSchema(db: DatabaseSync): SchemaCaps {
  const tableSet = new Set(
    (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((r) => r.name),
  );
  const colsOf = (table: string): Set<string> => {
    if (!tableSet.has(table)) return new Set();
    return new Set((db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  };
  const agentCols = colsOf("agents");
  const wsCols = colsOf("workstreams");
  const ideaCols = colsOf("agent_ideas");
  const threadCols = colsOf("workstream_threads");
  return {
    agentCols,
    hasSeats: tableSet.has("seats"),
    hasParentChanges: tableSet.has("parent_changes"),
    hasOrchestratorId: wsCols.has("orchestrator_id"),
    hasIdeaLabel: ideaCols.has("label"),
    hasThreadTitle: threadCols.has("title"),
  };
}

function loadReferences(db: DatabaseSync, row: AgentDbRow, caps: SchemaCaps): RowReferences {
  const ideaLink =
    (db
      .prepare(
        `select agent_id, idea_id, by, at, ${caps.hasIdeaLabel ? "label" : "null as label"} from agent_ideas where agent_id = ?`,
      )
      .get(row.id) as IdeaLinkInfo | undefined) ?? null;

  const thread =
    (db
      .prepare(
        `select agent_id, workstream_id, added_at, ${caps.hasThreadTitle ? "title" : "null as title"} from workstream_threads where agent_id = ?`,
      )
      .get(row.id) as ThreadLinkInfo | undefined) ?? null;

  const messagesIn = db
    .prepare("select id, from_agent_id, to_agent_id, sent_at, via, outcome from messages where to_agent_id = ? order by sent_at, id")
    .all(row.id) as unknown as MessageInfo[];

  const messagesOut = db
    .prepare("select id, from_agent_id, to_agent_id, sent_at, via, outcome from messages where from_agent_id = ? order by sent_at, id")
    .all(row.id) as unknown as MessageInfo[];

  const tasks = db
    .prepare("select id, agent_id, task, at, by from agent_tasks where agent_id = ? order by at, id")
    .all(row.id) as unknown as TaskInfo[];

  const statusRow = db.prepare("select count(*) as cnt from status_events where agent_id = ?").get(row.id) as { cnt: number };

  const seats = caps.hasSeats
    ? (db
        .prepare("select id, board_id, name, label, active from seats where agent_id = ? order by created_at, id")
        .all(row.id) as unknown as SeatInfo[])
    : [];

  const children = db
    .prepare("select id, source, pane_id, kind, created_at from agents where parent_id = ? order by created_at, id")
    .all(row.id) as unknown as ChildInfo[];

  const mainOfWorkstreams = db
    .prepare("select id, name from workstreams where main_agent_id = ? order by created_at, id")
    .all(row.id) as unknown as WorkstreamRoleInfo[];

  const orchestratorOfWorkstreams = caps.hasOrchestratorId
    ? (db
        .prepare("select id, name from workstreams where orchestrator_id = ? order by created_at, id")
        .all(row.id) as unknown as WorkstreamRoleInfo[])
    : [];

  return {
    ideaLink,
    thread,
    label: ideaLink?.label ?? null,
    messagesIn,
    messagesOut,
    tasks,
    statusEventCount: statusRow.cnt,
    seats,
    children,
    parentId: row.parent_id,
    mainOfWorkstreams,
    orchestratorOfWorkstreams,
  };
}

function detectGroupConflicts(members: DuplicateMember[]): string[] {
  const conflicts: string[] = [];
  const memberIds = new Set(members.map((m) => m.row.id));

  // Idea links & labels
  const ideaLinks = members.map((m) => m.refs.ideaLink).filter((x): x is IdeaLinkInfo => x !== null);
  const distinctIdeas = new Set(ideaLinks.map((x) => x.idea_id));
  if (distinctIdeas.size > 1) {
    conflicts.push(`conflicting agent_ideas: ${[...distinctIdeas].join(", ")}`);
  }
  const distinctLabels = new Set(ideaLinks.map((x) => x.label).filter((l): l is string => l !== null && l !== ""));
  if (distinctLabels.size > 1) {
    conflicts.push(`conflicting labels: ${[...distinctLabels].join(", ")}`);
  }

  // Workstream threads
  const threads = members.map((m) => m.refs.thread).filter((x): x is ThreadLinkInfo => x !== null);
  const distinctWs = new Set(threads.map((x) => x.workstream_id));
  if (distinctWs.size > 1) {
    conflicts.push(`conflicting workstream_threads: ${[...distinctWs].join(", ")}`);
  }

  // Active board seats
  const activeSeats = members.flatMap((m) => m.refs.seats.filter((s) => s.active === 1));
  if (activeSeats.length > 1) {
    conflicts.push(`multiple active board seats: ${activeSeats.map((s) => `${s.board_id}:${s.name}`).join(", ")}`);
  }

  // Workstream orchestrator role (an agent can orchestrate at most one workstream, and cannot also be a thread or seat)
  const orchWs = members.flatMap((m) => m.refs.orchestratorOfWorkstreams);
  const distinctOrchWs = new Set(orchWs.map((w) => w.id));
  if (distinctOrchWs.size > 1) {
    conflicts.push(`conflicting workstream orchestrator roles: ${[...distinctOrchWs].join(", ")}`);
  }
  if (orchWs.length > 0 && threads.length > 0) {
    conflicts.push("cannot combine workstream orchestrator role with workstream_threads membership");
  }
  if (orchWs.length > 0 && activeSeats.length > 0) {
    conflicts.push("cannot combine workstream orchestrator role with active board seat");
  }
  if (threads.length > 0 && activeSeats.length > 0) {
    conflicts.push("cannot combine workstream_threads membership with active board seat");
  }

  // External parent links (ignore intra-group parent pointers)
  const externalParents = new Set(
    members
      .map((m) => m.row.parent_id)
      .filter((p): p is string => p !== null && p !== "" && !memberIds.has(p)),
  );
  if (externalParents.size > 1) {
    conflicts.push(`conflicting parent_id values: ${[...externalParents].join(", ")}`);
  }

  // Multiple live panes
  const livePanes = new Set(
    members.filter((m) => m.row.ended_at === null).map((m) => m.row.pane_id ?? "(none)"),
  );
  if (livePanes.size > 1) {
    conflicts.push(`multiple live panes for one session: ${[...livePanes].join(", ")}`);
  }

  // Conflicting non-unassigned roles
  const roles = new Set(members.map((m) => m.row.role).filter((r) => r && r !== "unassigned"));
  if (roles.size > 1) {
    conflicts.push(`conflicting roles: ${[...roles].join(", ")}`);
  }

  return conflicts;
}

function hasAnyNonStatusReference(refs: RowReferences): boolean {
  return (
    refs.ideaLink !== null ||
    refs.thread !== null ||
    refs.messagesIn.length > 0 ||
    refs.messagesOut.length > 0 ||
    refs.tasks.length > 0 ||
    refs.seats.length > 0 ||
    refs.children.length > 0 ||
    refs.mainOfWorkstreams.length > 0 ||
    refs.orchestratorOfWorkstreams.length > 0
  );
}

/** Computes the migration plan from an already-open DB handle (caller controls transaction). */
function buildPlanFromDb(db: DatabaseSync, dbPath: string): { plan: MigrationPlan; caps: SchemaCaps } {
  const caps = inspectSchema(db);
  const selectCols = [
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
    caps.agentCols.has("title") ? "title" : "null as title",
    caps.agentCols.has("cwd") ? "cwd" : "null as cwd",
    caps.agentCols.has("product") ? "product" : "null as product",
    caps.agentCols.has("session_unknown") ? "session_unknown" : "0 as session_unknown",
  ];
  const rows = db
    .prepare(`select ${selectCols.join(", ")} from agents order by created_at asc, id asc`)
    .all() as unknown as AgentDbRow[];

  const byKey = new Map<string, { product: string; session: string; rows: AgentDbRow[] }>();
  const junk: JunkRow[] = [];

  for (const row of rows) {
    const session = row.agent_session?.trim() ? row.agent_session : null;
    const product = deriveAgentProduct(row);

    if (product && session) {
      const key = `${product}\0${session}`;
      let entry = byKey.get(key);
      if (!entry) {
        entry = { product, session, rows: [] };
        byKey.set(key, entry);
      }
      entry.rows.push(row);
      continue;
    }

    if (row.source === "herdr" && row.ended_at !== null && !session) {
      const refs = loadReferences(db, row, caps);
      if (!hasAnyNonStatusReference(refs)) {
        junk.push({ row, statusEventCount: refs.statusEventCount });
      }
    }
  }

  const groups: DuplicateGroup[] = [];
  for (const entry of byKey.values()) {
    if (entry.rows.length <= 1) continue;
    const sorted = [...entry.rows].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    const members = sorted.map((row) => ({ row, refs: loadReferences(db, row, caps) }));
    const [survivor, ...duplicates] = members;
    if (!survivor) continue;
    const conflicts = detectGroupConflicts(members);
    groups.push({
      product: entry.product,
      agentSession: entry.session,
      survivor,
      duplicates,
      conflicts,
    });
  }

  groups.sort((a, b) => a.product.localeCompare(b.product) || a.agentSession.localeCompare(b.agentSession));

  const counts: MigrationCounts = {
    totalAgents: rows.length,
    duplicateGroups: groups.length,
    mergeableGroups: groups.filter((g) => g.conflicts.length === 0).length,
    conflictedGroups: groups.filter((g) => g.conflicts.length > 0).length,
    duplicateRowsToMerge: groups
      .filter((g) => g.conflicts.length === 0)
      .reduce((acc, g) => acc + g.duplicates.length, 0),
    junkRows: junk.length,
    ideaLinksToMove: 0,
    labelsToMove: 0,
    threadsToMove: 0,
    messagesInToMove: 0,
    messagesOutToMove: 0,
    tasksToMove: 0,
    statusEventsToMove: 0,
    seatsToMove: 0,
    childrenToReparent: 0,
    workstreamMainToMove: 0,
    workstreamOrchestratorToMove: 0,
  };

  for (const g of groups) {
    if (g.conflicts.length > 0) continue;
    for (const d of g.duplicates) {
      if (d.refs.ideaLink) counts.ideaLinksToMove += 1;
      if (d.refs.label) counts.labelsToMove += 1;
      if (d.refs.thread) counts.threadsToMove += 1;
      counts.messagesInToMove += d.refs.messagesIn.length;
      counts.messagesOutToMove += d.refs.messagesOut.length;
      counts.tasksToMove += d.refs.tasks.length;
      counts.statusEventsToMove += d.refs.statusEventCount;
      counts.seatsToMove += d.refs.seats.length;
      counts.childrenToReparent += d.refs.children.length;
      counts.workstreamMainToMove += d.refs.mainOfWorkstreams.length;
      counts.workstreamOrchestratorToMove += d.refs.orchestratorOfWorkstreams.length;
    }
  }

  return { plan: { dbPath, groups, junk, counts }, caps };
}

/** Reads `dbPath` strictly read-only in a consistent snapshot and returns the exact migration plan. */
export function analyzeMigration(dbPath: string, options: AnalyzeOptions = {}): MigrationPlan {
  const { db, verifyConsistency, cleanup } = openStrictlyReadOnly(dbPath);
  try {
    db.exec("begin");
    try {
      const { plan } = buildPlanFromDb(db, dbPath);
      options._onSnapshotRead?.();
      db.exec("commit");
      verifyConsistency();
      return plan;
    } catch (err) {
      try {
        db.exec("rollback");
      } catch {
        // Ignore rollback failure.
      }
      throw err;
    }
  } finally {
    cleanup();
  }
}

function mergeGroupInTx(db: DatabaseSync, group: DuplicateGroup, caps: SchemaCaps): void {
  const survivorId = group.survivor.row.id;
  const allMembers = [group.survivor, ...group.duplicates];
  const memberIds = new Set(allMembers.map((m) => m.row.id));

  for (const dup of group.duplicates) {
    const dupId = dup.row.id;

    // 1. agent_ideas (1:1 primary key on agent_id)
    if (dup.refs.ideaLink) {
      const survivorIdea = db.prepare("select agent_id from agent_ideas where agent_id = ?").get(survivorId);
      if (!survivorIdea) {
        db.prepare("update agent_ideas set agent_id = ? where agent_id = ?").run(survivorId, dupId);
      } else {
        if (caps.hasIdeaLabel && dup.refs.label) {
          db.prepare("update agent_ideas set label = ? where agent_id = ? and (label is null or label = '')").run(
            dup.refs.label,
            survivorId,
          );
        }
        db.prepare("delete from agent_ideas where agent_id = ?").run(dupId);
      }
    }

    // 2. workstream_threads (1:1 primary key on agent_id)
    if (dup.refs.thread) {
      const survivorThread = db.prepare("select agent_id from workstream_threads where agent_id = ?").get(survivorId);
      if (!survivorThread) {
        db.prepare("update workstream_threads set agent_id = ? where agent_id = ?").run(survivorId, dupId);
      } else {
        if (caps.hasThreadTitle && dup.refs.thread.title) {
          db.prepare("update workstream_threads set title = ? where agent_id = ? and (title is null or title = '')").run(
            dup.refs.thread.title,
            survivorId,
          );
        }
        db.prepare("update workstream_threads set added_at = min(added_at, ?) where agent_id = ?").run(
          dup.refs.thread.added_at,
          survivorId,
        );
        db.prepare("delete from workstream_threads where agent_id = ?").run(dupId);
      }
    }

    // 3. messages (both directions)
    db.prepare("update messages set to_agent_id = ? where to_agent_id = ?").run(survivorId, dupId);
    db.prepare("update messages set from_agent_id = ? where from_agent_id = ?").run(survivorId, dupId);

    // 4. agent_tasks
    db.prepare("update agent_tasks set agent_id = ? where agent_id = ?").run(survivorId, dupId);

    // 5. status_events
    db.prepare("update status_events set agent_id = ? where agent_id = ?").run(survivorId, dupId);

    // 6. board seats
    if (caps.hasSeats) {
      db.prepare("update seats set agent_id = ? where agent_id = ?").run(survivorId, dupId);
    }

    // 7. children (agents.parent_id)
    db.prepare("update agents set parent_id = ? where parent_id = ?").run(survivorId, dupId);

    // 8. workstream main & orchestrator roles
    db.prepare("update workstreams set main_agent_id = ? where main_agent_id = ?").run(survivorId, dupId);
    if (caps.hasOrchestratorId) {
      db.prepare("update workstreams set orchestrator_id = ? where orchestrator_id = ?").run(survivorId, dupId);
    }

    // 9. parent_changes audit log
    if (caps.hasParentChanges) {
      db.prepare("update parent_changes set agent_id = ? where agent_id = ?").run(survivorId, dupId);
      db.prepare("update parent_changes set old_parent_id = ? where old_parent_id = ?").run(survivorId, dupId);
      db.prepare("update parent_changes set new_parent_id = ? where new_parent_id = ?").run(survivorId, dupId);
    }

    // 10. Remove duplicate agent row
    db.prepare("delete from agents where id = ?").run(dupId);
  }

  // Update survivor metadata from the merged group (live state, timestamps, parent, role, title, cwd).
  const liveMembers = allMembers.filter((m) => m.row.ended_at === null);
  const newestLive = liveMembers.sort((a, b) => b.row.last_seen_at - a.row.last_seen_at)[0];
  const maxLastSeen = Math.max(...allMembers.map((m) => m.row.last_seen_at));
  const endedAt = newestLive
    ? null
    : Math.max(...allMembers.map((m) => m.row.ended_at ?? 0));
  const paneId = newestLive ? newestLive.row.pane_id : group.survivor.row.pane_id;

  const nonUnassigned = allMembers.find((m) => m.row.role && m.row.role !== "unassigned");
  const role = nonUnassigned ? nonUnassigned.row.role : group.survivor.row.role;
  const roleNote =
    allMembers.find((m) => m.row.role_note && m.row.role_note.trim() !== "")?.row.role_note ??
    group.survivor.row.role_note;

  const externalParent =
    allMembers
      .map((m) => m.row.parent_id)
      .find((p): p is string => p !== null && p !== "" && !memberIds.has(p)) ?? null;

  db.prepare(
    "update agents set last_seen_at = ?, ended_at = ?, pane_id = ?, role = ?, role_note = ?, parent_id = ? where id = ?",
  ).run(maxLastSeen, endedAt, paneId, role, roleNote, externalParent, survivorId);

  if (caps.agentCols.has("title")) {
    const title = [...allMembers].reverse().find((m) => m.row.title && m.row.title.trim() !== "")?.row.title ?? null;
    if (title) db.prepare("update agents set title = ? where id = ? and (title is null or title = '')").run(title, survivorId);
  }
  if (caps.agentCols.has("cwd")) {
    const cwd = [...allMembers].reverse().find((m) => m.row.cwd && m.row.cwd.trim() !== "")?.row.cwd ?? null;
    if (cwd) db.prepare("update agents set cwd = ? where id = ? and (cwd is null or cwd = '')").run(cwd, survivorId);
  }
}

/**
 * Plans and applies all non-conflicting merges and junk deletions inside a single
 * `BEGIN IMMEDIATE` transaction on one connection so no concurrent write can race
 * between planning and mutation. Refuses the live registry path unless `iHaveUserApproval` is true.
 */
export function applyMigration(
  dbPath: string,
  options: { iHaveUserApproval?: boolean; livePath?: string } = {},
): MigrationResult {
  if (isLiveRegistryPath(dbPath, options.livePath)) {
    if (!options.iHaveUserApproval) {
      throw new Error(
        `Refusing --apply on live registry path (${dbPath}). Copy the file first or pass --i-have-user-approval.`,
      );
    }
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("pragma busy_timeout = 5000");
    db.exec("begin immediate");
    try {
      const { plan, caps } = buildPlanFromDb(db, dbPath);
      const mergeable = plan.groups.filter((g) => g.conflicts.length === 0);
      const conflicted = plan.groups.filter((g) => g.conflicts.length > 0);

      for (const group of mergeable) {
        mergeGroupInTx(db, group, caps);
      }
      for (const j of plan.junk) {
        db.prepare("delete from status_events where agent_id = ?").run(j.row.id);
        if (caps.hasParentChanges) {
          db.prepare("delete from parent_changes where agent_id = ?").run(j.row.id);
          db.prepare("update parent_changes set old_parent_id = null where old_parent_id = ?").run(j.row.id);
          db.prepare("update parent_changes set new_parent_id = null where new_parent_id = ?").run(j.row.id);
        }
        db.prepare("delete from agents where id = ?").run(j.row.id);
      }
      db.exec("commit");

      return {
        applied: true,
        plan,
        mergedGroups: mergeable.length,
        mergedRows: mergeable.reduce((acc, g) => acc + g.duplicates.length, 0),
        deletedJunkRows: plan.junk.length,
        skippedConflictedGroups: conflicted.length,
        conflicts: conflicted.map((g) => ({
          product: g.product,
          agentSession: g.agentSession,
          reasons: g.conflicts,
        })),
      };
    } catch (err) {
      try {
        db.exec("rollback");
      } catch {
        // Ignore rollback failure after failed transaction.
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

function formatRefs(refs: RowReferences): string[] {
  const parts: string[] = [];
  if (refs.ideaLink) {
    parts.push(`idea=${refs.ideaLink.idea_id}${refs.label ? ` label=${JSON.stringify(refs.label)}` : ""}`);
  }
  if (refs.thread) {
    parts.push(`thread=${refs.thread.workstream_id}${refs.thread.title ? ` (${JSON.stringify(refs.thread.title)})` : ""}`);
  }
  if (refs.messagesIn.length > 0) parts.push(`messages_in=${refs.messagesIn.length}`);
  if (refs.messagesOut.length > 0) parts.push(`messages_out=${refs.messagesOut.length}`);
  if (refs.tasks.length > 0) parts.push(`tasks=${refs.tasks.length}`);
  if (refs.statusEventCount > 0) parts.push(`status_events=${refs.statusEventCount}`);
  if (refs.seats.length > 0) {
    parts.push(`seats=${refs.seats.map((s) => `${s.name}(active=${s.active})`).join(",")}`);
  }
  if (refs.children.length > 0) parts.push(`children=${refs.children.map((c) => c.id).join(",")}`);
  if (refs.parentId) parts.push(`parent=${refs.parentId}`);
  if (refs.mainOfWorkstreams.length > 0) {
    parts.push(`main_of=${refs.mainOfWorkstreams.map((w) => `${w.id}:${w.name}`).join(",")}`);
  }
  if (refs.orchestratorOfWorkstreams.length > 0) {
    parts.push(`orchestrator_of=${refs.orchestratorOfWorkstreams.map((w) => `${w.id}:${w.name}`).join(",")}`);
  }
  return parts;
}

/** Formats a human-readable dry-run or apply report with counts and individual rows. */
export function formatReport(plan: MigrationPlan, result?: MigrationResult): string {
  const lines: string[] = [];
  const c = plan.counts;
  lines.push(`Identity Migration ${result?.applied ? "APPLIED" : "DRY RUN (read-only)"}: ${plan.dbPath}`);
  lines.push(
    `Agents: ${c.totalAgents} | Duplicate groups: ${c.duplicateGroups} (mergeable: ${c.mergeableGroups}, conflicted: ${c.conflictedGroups}) | Duplicate rows to merge: ${c.duplicateRowsToMerge} | Junk rows: ${c.junkRows}`,
  );
  lines.push(
    `Links to move: ideas=${c.ideaLinksToMove}, labels=${c.labelsToMove}, threads=${c.threadsToMove}, messages_in=${c.messagesInToMove}, messages_out=${c.messagesOutToMove}, tasks=${c.tasksToMove}, status_events=${c.statusEventsToMove}, seats=${c.seatsToMove}, children=${c.childrenToReparent}, ws_main=${c.workstreamMainToMove}, ws_orch=${c.workstreamOrchestratorToMove}`,
  );

  if (plan.groups.length > 0) {
    lines.push("");
    lines.push("Duplicate session groups:");
    for (const g of plan.groups) {
      const status = g.conflicts.length > 0 ? "SKIPPED (CONFLICT)" : result?.applied ? "MERGED" : "MERGE";
      lines.push(`- [${status}] ${g.product}:${g.agentSession}`);
      const sRefs = formatRefs(g.survivor.refs);
      lines.push(
        `  keep   ${g.survivor.row.id} (source=${g.survivor.row.source} kind=${g.survivor.row.kind ?? "-"} pane=${g.survivor.row.pane_id ?? "-"} created=${g.survivor.row.created_at} ended=${g.survivor.row.ended_at ?? "live"})${sRefs.length ? ` [${sRefs.join("; ")}]` : ""}`,
      );
      for (const d of g.duplicates) {
        const dRefs = formatRefs(d.refs);
        lines.push(
          `  merge  ${d.row.id} (source=${d.row.source} kind=${d.row.kind ?? "-"} pane=${d.row.pane_id ?? "-"} created=${d.row.created_at} ended=${d.row.ended_at ?? "live"})${dRefs.length ? ` [${dRefs.join("; ")}]` : ""}`,
        );
      }
      for (const conflict of g.conflicts) {
        lines.push(`  CONFLICT: ${conflict}`);
      }
    }
  }

  if (plan.junk.length > 0) {
    lines.push("");
    lines.push("Junk rows (ended herdr, no session, no links):");
    for (const j of plan.junk) {
      lines.push(
        `- [${result?.applied ? "DELETED" : "DELETE"}] ${j.row.id} (kind=${j.row.kind ?? "-"} pane=${j.row.pane_id ?? "-"} created=${j.row.created_at} ended=${j.row.ended_at} status_events=${j.statusEventCount})`,
      );
    }
  }

  if (result) {
    lines.push("");
    lines.push(
      `Applied: mergedGroups=${result.mergedGroups}, mergedRows=${result.mergedRows}, deletedJunkRows=${result.deletedJunkRows}, skippedConflictedGroups=${result.skippedConflictedGroups}`,
    );
  }

  return lines.join("\n");
}

function parseCliArgs(argv: string[]): {
  dbPath: string | null;
  apply: boolean;
  iHaveUserApproval: boolean;
  json: boolean;
  help: boolean;
} {
  let dbPath: string | null = null;
  let apply = false;
  let iHaveUserApproval = false;
  let json = false;
  let help = false;

  for (const arg of argv) {
    if (arg === "--apply") apply = true;
    else if (arg === "--i-have-user-approval") iHaveUserApproval = true;
    else if (arg === "--json") json = true;
    else if (arg === "-h" || arg === "--help") help = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown flag: ${arg}`);
    else if (dbPath === null) dbPath = arg;
    else throw new Error(`Unexpected extra argument: ${arg}`);
  }
  return { dbPath, apply, iHaveUserApproval, json, help };
}

function runCli(): void {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || !args.dbPath) {
    console.log(
      "Usage: node scripts/identity-migrate.ts <path-to-registry.db> [--apply] [--i-have-user-approval] [--json]",
    );
    process.exit(args.help ? 0 : 1);
  }

  const target = path.resolve(expandHome(args.dbPath));
  if (!fs.existsSync(target)) {
    console.error(`File not found: ${target}`);
    process.exit(1);
  }

  if (args.apply) {
    const result = applyMigration(target, { iHaveUserApproval: args.iHaveUserApproval });
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(formatReport(result.plan, result));
  } else {
    const plan = analyzeMigration(target);
    if (args.json) console.log(JSON.stringify(plan, null, 2));
    else console.log(formatReport(plan));
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isEntrypoint) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
