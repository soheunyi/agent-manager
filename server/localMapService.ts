// Verified map operations (propose-idea, move-proposal, propose-child, record-finding,
// propose-status) for single-machine local workstreams that do not use Herdr workers.
// Uses connection-local TEMP tables/triggers for monotonic link generations so untouched
// registries keep their schema unchanged until a verified map write executes.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ActionContext } from "./actions.ts";
import { agyId, agySession } from "./agyIdea.ts";
import { claudeHost, claudeSession } from "./claudeIdea.ts";
import { ideaScope, type DeliveryTarget } from "./executionStore.ts";
import type { IdeaBinding } from "./ideaCaller.ts";
import { ideaMapRequests, type MapOwnerAuthority } from "./ideaMapRequests.ts";
import { IdeaRequests } from "./ideaRequests.ts";
import { localFileIdentity } from "./localFileIdentity.ts";
import { primaryIdeaThread } from "./localIdeaProfile.ts";
import { desktopCommands, type MainVerifier } from "./localTrialCore.ts";
import { watchMain, type MainChat } from "./mergeApproval.ts";
import type { Registry } from "./registry.ts";
import type { reserveModeAwareService } from "./registryWriter.ts";

const IDEA_PIN_TRIGGERS: readonly (readonly [string, string, string, string?])[] = [
  ["agent_ideas", "DELETE", "agent=OLD.agent_id"],
  ["agent_ideas", "UPDATE OF agent_id,idea_id,by",
    "agent=OLD.agent_id OR agent=NEW.agent_id OR (idea=NEW.idea_id AND NEW.by='user')",
    "OLD.agent_id IS NOT NEW.agent_id OR OLD.idea_id IS NOT NEW.idea_id OR OLD.by IS NOT NEW.by"],
  ["agent_ideas", "INSERT", "agent=NEW.agent_id OR (idea=NEW.idea_id AND NEW.by='user')"],
  ["workstream_threads", "INSERT", "agent=NEW.agent_id"],
  ["workstream_threads", "DELETE", "agent=OLD.agent_id"],
  ["workstream_threads", "UPDATE OF agent_id,workstream_id", "agent=OLD.agent_id"],
  ["workstreams", "INSERT", "workstream=NEW.id OR agent=NEW.main_agent_id OR agent=NEW.coordinator_id"],
  ["workstreams", "DELETE", "workstream=OLD.id"],
  ["workstreams", "UPDATE OF id,main_agent_id,coordinator_id",
    "(OLD.id IS NOT NEW.id AND workstream=OLD.id) OR agent=NEW.main_agent_id OR agent=NEW.coordinator_id"],
  ["ideas", "INSERT", "idea=NEW.id"],
  ["ideas", "DELETE", "idea=OLD.id"],
  ["ideas", "UPDATE OF id,workstream_id,status,pending", "idea=OLD.id",
    "OLD.id IS NOT NEW.id OR OLD.workstream_id IS NOT NEW.workstream_id OR NEW.status NOT IN ('open','active') OR NEW.pending='new'"],
  ["agents", "INSERT", "agent=NEW.id"],
  ["agents", "DELETE", "agent=OLD.id"],
  ["agents", "UPDATE OF id,source,external_id,kind,ended_at,role,parent_id", "agent=OLD.id",
    "OLD.id IS NOT NEW.id OR OLD.source IS NOT NEW.source OR OLD.external_id IS NOT NEW.external_id OR OLD.kind IS NOT NEW.kind OR NEW.ended_at IS NOT NULL OR NEW.role NOT IN ('user-interface','unassigned') OR NEW.parent_id IS NOT NULL"],
  ["dispatch_workers", "INSERT", "agent=NEW.agent_id"],
  ["dispatch_workers", "UPDATE OF agent_id,closed_at", "agent=NEW.agent_id"],
];

const eligibleIdeaSql = (closure?: "done" | "dropped") => `FROM main.agents a
  JOIN main.agent_ideas l ON l.agent_id=a.id AND l.by='user'
  JOIN main.ideas i ON i.id=l.idea_id
  JOIN main.workstream_threads t ON t.agent_id=a.id AND t.workstream_id=i.workstream_id
  JOIN main.workstreams w ON w.id=t.workstream_id
  WHERE a.ended_at IS NULL AND a.parent_id IS NULL
    AND ((a.source='codex-app' AND a.kind='codex') OR (a.source='claude-app' AND a.kind='claude')
      OR (a.source='agy-app' AND a.kind='agy'))
    AND a.role IN ('user-interface','unassigned') AND i.status IN ('open','active')
    AND ${closure ? "(i.pending=? AND i.proposed_by=a.id)" : "i.pending IS NULL"}
    AND NOT EXISTS (SELECT 1 FROM main.workstreams x WHERE x.main_agent_id=a.id OR x.coordinator_id=a.id)
    AND NOT EXISTS (SELECT 1 FROM main.dispatch_workers d WHERE d.agent_id=a.id)
    AND NOT EXISTS (SELECT 1 FROM main.agent_ideas other WHERE other.idea_id=i.id AND other.by='user' AND other.agent_id!=a.id)`;

function threadSource(thread: string) {
  const agy = agyId(thread);
  if (agy) return { source: "agy-app" as const, externalId: agy };
  if (claudeHost(thread)) return { source: "claude-app" as const, externalId: thread };
  return { source: "codex-app" as const, externalId: thread };
}

function nativeVerified(thread: string, source: "codex-app" | "claude-app" | "agy-app") {
  if (source === "agy-app") return agySession(thread);
  if (source === "claude-app") return !!claudeSession(thread);
  return primaryIdeaThread(thread);
}

export interface LocalMapServiceIo {
  context(): ActionContext;
  issue(reason: string): void;
  onChange?(): void;
  connect?: Parameters<typeof desktopCommands>[1];
  read?: ConstructorParameters<typeof IdeaRequests>[1];
  reply?: ConstructorParameters<typeof IdeaRequests>[0]["reply"];
}

export function createLocalMapService(
  reservation: ReturnType<typeof reserveModeAwareService>,
  registry: Registry,
  excludedWorkstreams: ReadonlySet<string>,
  io: LocalMapServiceIo,
) {
  const writer = reservation.db;
  const db = registry.getDatabase();
  const base = join(homedir(), ".config", "agent-manager");
  const original = join(base, "registry.db");
  const authority = join(base, "writer", "authority.db");
  const identity = (path: string) => {
    const s = lstatSync(path, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid!())) throw Error("Invalid local database");
    return localFileIdentity(s);
  };
  const sameFile = (conn: DatabaseSync, file: string) => {
    const loc = conn.location();
    return !!loc && identity(loc) === identity(file);
  };
  let lock: string;
  let originalId: string;
  try {
    if (!writer.isOpen || !writer.isTransaction || !db.isOpen ||
        process.env.AM_REGISTRY !== undefined || process.env.AM_HUB_MODE === "1" ||
        process.env.AM_HUB_WORKSTREAMS_SHA256 !== undefined ||
        lstatSync(join(base, "hub", "workstreams"), { throwIfNoEntry: false }) ||
        writer.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('workstream_binding','hub_seat_pin','outgoing')").get() ||
        !sameFile(writer, authority) || !sameFile(db, original)) return undefined;
    lock = identity(authority);
    originalId = identity(original);
  } catch { return undefined; }

  const profileAllowed = () => {
    try {
      return writer.isOpen && writer.isTransaction && db.isOpen &&
        process.env.AM_REGISTRY === undefined && process.env.AM_HUB_MODE !== "1" &&
        process.env.AM_HUB_WORKSTREAMS_SHA256 === undefined &&
        !lstatSync(join(base, "hub", "workstreams"), { throwIfNoEntry: false }) &&
        !writer.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('workstream_binding','hub_seat_pin','outgoing')").get() &&
        identity(authority) === lock && identity(original) === originalId &&
        sameFile(writer, authority) && sameFile(db, original);
    } catch { return false; }
  };

  let registryHealthy = false;
  const enabledWorkstream = (ws: string) =>
    registryHealthy && !excludedWorkstreams.has(ws) && profileAllowed() && !!registry.getWorkstream(ws);

  // Connection-local TEMP pins keep Idea generations strictly monotonic within this process
  // without altering registry.db until a verified map write runs.
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS local_map_idea_pins(
      generation INTEGER PRIMARY KEY AUTOINCREMENT,
      workstream TEXT NOT NULL, idea TEXT NOT NULL UNIQUE,
      agent TEXT NOT NULL UNIQUE, thread TEXT NOT NULL UNIQUE
    ) STRICT;
    ${IDEA_PIN_TRIGGERS.map(([table, event, filter, when], i) =>
      `CREATE TEMP TRIGGER IF NOT EXISTS local_map_pin_${i} AFTER ${event} ON main.${table}${when ? " WHEN " + when : ""}
       BEGIN DELETE FROM local_map_idea_pins WHERE ${filter}; END;`).join("\n")}
    CREATE TEMP TABLE IF NOT EXISTS main_since(workstream TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TEMP TABLE IF NOT EXISTS main_changes(workstream TEXT PRIMARY KEY, n INTEGER NOT NULL);
    CREATE TEMP TRIGGER IF NOT EXISTS main_changed AFTER UPDATE ON temp.main_since
      BEGIN UPDATE main_changes SET n=n+1 WHERE workstream=NEW.workstream; END;`);

  const dataVersion = () => db.prepare("PRAGMA data_version").get()?.data_version;
  let seenDataVersion = dataVersion();
  function syncExternalCommits() {
    const version = dataVersion();
    if (version === seenDataVersion) return;
    db.exec("DELETE FROM temp.local_map_idea_pins");
    seenDataVersion = version;
  }

  function eligibleRow(binding: Omit<IdeaBinding, "generation">, closure?: "done" | "dropped") {
    const { workstream, idea, threadId, agent } = binding;
    if (![workstream, idea, threadId, agent].every(s => typeof s === "string" && !!s.trim() && !s.includes("\0")))
      return false;
    if (!enabledWorkstream(workstream)) return false;
    const { source, externalId } = threadSource(threadId);
    return !!db.prepare("SELECT 1 " + eligibleIdeaSql(closure) +
      " AND a.source=? AND a.id=? AND a.external_id=? AND i.id=? AND w.id=?")
      .get(...(closure ? [closure] : []), source, agent, externalId, idea, workstream) &&
      nativeVerified(threadId, source);
  }

  function lookupIdea(thread: string, closure?: "done" | "dropped"): IdeaBinding | null {
    if (!registryHealthy || !profileAllowed() || !thread.trim() || thread.includes("\0")) return null;
    syncExternalCommits();
    const existing = db.prepare(
      "SELECT workstream,idea,agent,thread AS threadId,generation FROM temp.local_map_idea_pins WHERE thread=?",
    ).get(thread) as IdeaBinding | undefined;
    if (existing) {
      if (Number.isSafeInteger(existing.generation) && existing.generation >= 1 && eligibleRow(existing, closure)) {
        return existing;
      }
      // Keep the row intact on temporary suspension (e.g., pending closure); triggers remove revoked pins.
      return null;
    }
    if (closure) return null;
    const { source, externalId } = threadSource(thread);
    const candidate = db.prepare(
      "SELECT w.id AS workstream, i.id AS idea, a.id AS agent " + eligibleIdeaSql() +
      " AND a.source=? AND a.external_id=? LIMIT 2",
    ).all(source, externalId) as { workstream: string; idea: string; agent: string }[];
    if (candidate.length !== 1) return null;
    const row = candidate[0]!;
    if (!enabledWorkstream(row.workstream) || !nativeVerified(thread, source)) return null;
    db.prepare("DELETE FROM temp.local_map_idea_pins WHERE idea=? OR agent=? OR thread=?")
      .run(row.idea, row.agent, thread);
    const inserted = db.prepare(
      "INSERT INTO temp.local_map_idea_pins(workstream,idea,agent,thread) VALUES(?,?,?,?)",
    ).run(row.workstream, row.idea, row.agent, thread);
    return { ...row, threadId: thread, generation: Number(inserted.lastInsertRowid) };
  }

  const owners: MapOwnerAuthority = {
    byThread: thread => lookupIdea(thread),
    permits(owner: DeliveryTarget) {
      if (!owner.scope.startsWith("idea:") || owner.scope.length <= 5) return false;
      syncExternalCommits();
      const row = db.prepare(
        "SELECT workstream,idea,agent,thread AS threadId,generation FROM temp.local_map_idea_pins WHERE idea=?",
      ).get(owner.scope.slice(5)) as IdeaBinding | undefined;
      return !!row && row.workstream === owner.workstream && row.agent === owner.agent &&
        row.generation === owner.generation && eligibleRow(row);
    },
    pendingClosure(b: IdeaBinding, status: "done" | "dropped") {
      if (status !== "done" && status !== "dropped") return false;
      const row = lookupIdea(b.threadId, status);
      return !!row && row.agent === b.agent && row.generation === b.generation &&
        row.idea === b.idea && row.workstream === b.workstream;
    },
  };

  const mainVerifier: MainVerifier = (ws, agent, thread) => {
    if (!enabledWorkstream(ws) || registry.getWorkstream(ws)?.main_agent_id !== agent) return false;
    const row = registry.get(agent);
    return !!row && row.ended_at === null && row.external_id === thread && !row.parent_id &&
      (row.source === "codex-app" ? primaryIdeaThread(thread) : ["claude-app", "agy-app"].includes(row.source));
  };
  const mains = new Map<string, () => MainChat | null>();
  const mainChanges = db.prepare("SELECT n FROM temp.main_changes WHERE workstream=?");

  function mainChat(thread: string): IdeaBinding | null {
    if (!registryHealthy || !profileAllowed() || !thread.trim() || thread.includes("\0")) return null;
    const { source, externalId } = threadSource(thread);
    const rows = db.prepare(
      `SELECT w.id AS workstream FROM main.workstreams w
       JOIN main.agents a ON a.id=w.main_agent_id
       WHERE a.source=? AND a.external_id=? AND a.ended_at IS NULL LIMIT 2`,
    ).all(source, externalId) as { workstream: string }[];
    if (rows.length !== 1) return null;
    const ws = rows[0]!.workstream;
    if (!enabledWorkstream(ws)) return null;
    let watch = mains.get(ws);
    if (!watch) {
      watch = watchMain(db, ws, mainVerifier);
      db.prepare("INSERT OR IGNORE INTO temp.main_changes VALUES(?,1)").run(ws);
      mains.set(ws, watch);
    }
    const chat = watch();
    if (!chat || chat.threadId !== thread) return null;
    const row = registry.get(chat.agent);
    if (row?.source !== source || (row.role !== "user-interface" && row.role !== "unassigned") ||
        registry.dispatchedWorkers(undefined, true).some(w => w.agent_id === chat.agent) ||
        !nativeVerified(thread, source)) return null;
    return {
      threadId: thread,
      agent: chat.agent,
      workstream: ws,
      idea: ws,
      generation: Number(mainChanges.get(ws)!.n),
    };
  }

  const lookup = (thread: string) => lookupIdea(thread) ?? mainChat(thread);
  const commands = desktopCommands(io.context, io.connect);
  const map = ideaMapRequests(
    registry,
    (ws, idea) => {
      const ideas = registry.agentIdeas();
      return registry.dispatchedWorkers(ws).some(w => w.closed_at == null && ideas.get(w.agent_id) === idea);
    },
    owners,
    mainChat,
    { lazyTable: true, ephemeralIdeaGeneration: true, onChange: io.onChange },
  );

  const requests = new IdeaRequests({
    lookup,
    map,
    workersAvailable: () => "unavailable",
    schedule: () => {},
    reply: io.reply ?? commands.reply,
    issue: io.issue,
  }, io.read ?? commands.read);

  return {
    requests,
    setRegistryHealthy(ok: boolean) {
      registryHealthy = ok;
    },
    handlesThread(thread: string) {
      return lookup(thread) !== null;
    },
  };
}
