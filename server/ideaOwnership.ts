import { agyId } from "./agyIdea.ts";
// Optional local profile. Nothing here runs on ordinary Registry startup.
// In active local workstreams a verified user link is the grant. Pins record
// its generation so old commands cannot follow a replacement chat.
import type { DatabaseSync } from "node:sqlite";
import { ideaScope, type DeliveryTarget } from "./executionStore.ts";

export interface IdeaOwner {
  workstream: string;
  idea: string;
  threadId: string;
  agent: string;
}

export interface LocalPolicy {
  // Trusted profile identity. Runtime must refuse a mounted profile (including
  // an offline mount), disabled workstreams and ambiguous ownership.
  instance: string;
  enabledLocal(workstream: string): boolean;
  // Current primary native source, excluding workers and spawned child threads.
  primary(threadId: string, agent: string): boolean;
  agy?(threadId:string):boolean;
  claude?(threadId:string,agent:string):boolean;
}

// Invalidate inside the same transaction that changes the link. Even a switch
// away and back at the same timestamp, between polls, cannot reinstate a pin.
// The sequence survives deletion. Normal label and last-seen refreshes are safe.
const schema = [
  `CREATE TABLE idea_owner_pins(
    generation INTEGER PRIMARY KEY AUTOINCREMENT,
    instance TEXT NOT NULL, workstream TEXT NOT NULL, idea TEXT NOT NULL UNIQUE,
    agent TEXT NOT NULL UNIQUE, thread TEXT NOT NULL UNIQUE
  ) STRICT`,
  ...[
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
    // A proposed closure temporarily blocks lookup. Rejection keeps the pin.
    // Actual closure permanently revokes it, even on immediate reopen.
    ["ideas", "UPDATE OF id,workstream_id,status,pending", "idea=OLD.id",
      "OLD.id IS NOT NEW.id OR OLD.workstream_id IS NOT NEW.workstream_id OR NEW.status NOT IN ('open','active') OR NEW.pending='new'"],
    ["agents", "INSERT", "agent=NEW.id"],
    ["agents", "DELETE", "agent=OLD.id"],
    ["agents", "UPDATE OF id,source,external_id,kind,ended_at,role,parent_id", "agent=OLD.id",
      "OLD.id IS NOT NEW.id OR OLD.source IS NOT NEW.source OR OLD.external_id IS NOT NEW.external_id OR OLD.kind IS NOT NEW.kind OR NEW.ended_at IS NOT NULL OR NEW.role NOT IN ('user-interface','unassigned') OR NEW.parent_id IS NOT NULL"],
    ["dispatch_workers", "INSERT", "agent=NEW.agent_id"],
    ["dispatch_workers", "UPDATE OF agent_id,closed_at", "agent=NEW.agent_id"],
  ].map(([table, event, filter, when], i) =>
    `CREATE TRIGGER idea_pin_${i} AFTER ${event} ON ${table}${when ? " WHEN " + when : ""}
     BEGIN DELETE FROM idea_owner_pins WHERE ${filter}; END`),
];

function checked(db: DatabaseSync) {
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name=? COLLATE NOCASE");
  if (!schema.every((sql, i) => ddl.get(i ? "idea_pin_" + (i - 1) : "idea_owner_pins")?.sql === sql))
    throw Error("Missing or incompatible Idea ownership fences");
}

function atomic<T>(db: DatabaseSync, fn: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function initializeIdeaPins(db: DatabaseSync) {
  atomic(db, () => {
    for (const sql of schema) db.exec(sql);
    checked(db);
  });
}

const matches = (closure?: "done" | "dropped") => `FROM agents a
  JOIN agent_ideas l ON l.agent_id=a.id AND l.by='user'
  JOIN ideas i ON i.id=l.idea_id
  JOIN workstream_threads t ON t.agent_id=a.id AND t.workstream_id=i.workstream_id
  JOIN workstreams w ON w.id=t.workstream_id
  WHERE a.source=? AND a.kind=? AND a.ended_at IS NULL AND a.parent_id IS NULL
    AND a.role IN ('user-interface','unassigned') AND i.status IN ('open','active')
    AND ${closure ? "(i.pending=? AND i.proposed_by=a.id)" : "i.pending IS NULL"}
    AND NOT EXISTS (SELECT 1 FROM workstreams x WHERE x.main_agent_id=a.id OR x.coordinator_id=a.id)
    AND NOT EXISTS (SELECT 1 FROM dispatch_workers d WHERE d.agent_id=a.id)
    AND NOT EXISTS (SELECT 1 FROM agent_ideas other WHERE other.idea_id=i.id AND other.by='user' AND other.agent_id!=a.id)`;

function eligible(db: DatabaseSync, policy: LocalPolicy, owner: IdeaOwner, closure?: "done" | "dropped") {
  const { workstream, idea, threadId, agent } = owner;
  const claude=threadId?.startsWith("local_")===true;
  const agy=typeof threadId==="string" && agyId(threadId);
  const verify=agy ? policy.agy : claude ? policy.claude : policy.primary;
  return [workstream, idea, threadId, agent, policy.instance].every(s => typeof s === "string" && !!s.trim() && !s.includes("\0")) &&
    policy.enabledLocal(workstream) === true && verify?.(threadId, agent) === true &&
    !!db.prepare("SELECT 1 " + matches(closure) +
      " AND a.id=? AND a.external_id=? AND i.id=? AND w.id=?")
      .get(agy?"agy-app":claude?"claude-app":"codex-app",agy?"agy":claude?"claude":"codex",...(closure ? [closure] : []), agent, agy || threadId, idea, workstream);
}

// Only trusted service/operator code may supply bindings. Never accept one from a request.
// Unlinking invalidates the old pin. Replacement requires a new exact pin.
export function pinIdeaOwner(db: DatabaseSync, policy: LocalPolicy, owner: IdeaOwner) {
  return atomic(db, () => insertPin(db,policy,owner));
}

function insertPin(db:DatabaseSync, policy:LocalPolicy, owner:IdeaOwner) {
  checked(db);
  if (!eligible(db, policy, owner)) throw Error("Unverified local Idea owner");
  return saveGeneration(db, policy.instance, owner);
}

function saveGeneration(db: DatabaseSync, instance: string, owner: IdeaOwner) {
  const row = db.prepare("INSERT INTO idea_owner_pins(instance,workstream,idea,agent,thread) VALUES(?,?,?,?,?)")
    .run(instance, owner.workstream, owner.idea, owner.agent, owner.threadId);
  return Number(row.lastInsertRowid);
}

// Discover bindings from the registry, never from caller-supplied agent or Idea IDs.
// Existing pins (including suspended and foreign pins) are never overwritten.
// A missing native record is retried on a later refresh, independently of other chats.
export function syncLinkedIdeas(db: DatabaseSync, policy: LocalPolicy, workstream: string, thread?: string) {
  const candidates = db.prepare(`
    WITH links AS (
      SELECT i.id AS idea, a.id AS agent, i.workstream_id AS workstream,
             CASE WHEN a.source='agy-app' THEN 'agy:' || a.external_id ELSE a.external_id END AS threadId
      FROM ideas i
      JOIN agent_ideas l ON l.idea_id=i.id AND l.by='user'
      JOIN agents a ON a.id=l.agent_id
      WHERE i.workstream_id=? AND i.status IN ('open','active') AND i.pending IS NULL
        AND a.source IN ('codex-app','claude-app','agy-app') AND a.external_id IS NOT NULL
    )
    SELECT * FROM links l WHERE (? IS NULL OR l.threadId=?) AND NOT EXISTS (
      SELECT 1 FROM idea_owner_pins p WHERE p.idea=l.idea OR p.agent=l.agent OR p.thread=l.threadId
    )
  `).all(workstream, thread ?? null, thread ?? null) as unknown as IdeaOwner[];
  if (!candidates.length) return;
  atomic(db, () => {
    checked(db);
    for (const owner of candidates) {
      // Recheck the exact current link and native identity inside the write transaction.
      if (!eligible(db, policy, owner)) continue;
      saveGeneration(db, policy.instance, owner);
    }
  });
}

// A retry after a lost authority commit may encounter a complete set of
// inert pins. Accept only the same recipients. Never leave a partial set.
export function enrollWorkstream(db:DatabaseSync, policy:LocalPolicy, ws:string, owners:readonly IdeaOwner[]) {
  atomic(db,()=>{
    const lookup=ideaOwners(db,policy);
    const seen=new Set<string>();
    for (const o of owners) {
      if (o.workstream!==ws || seen.has(o.idea)) throw Error("Invalid workstream roster");
      seen.add(o.idea);
      const prior=lookup.byThread(o.threadId);
      if (!prior) insertPin(db,policy,o);
      else if (prior.agent!==o.agent || prior.idea!==o.idea || prior.workstream!==ws)
        throw Error("Changed enrollment");
    }
    if (db.prepare("SELECT COUNT(*) AS n FROM idea_owner_pins WHERE workstream=?").get(ws)?.n!==seen.size)
      throw Error("Incomplete workstream roster");
  });
}

// A rollback revokes only the expected generation, never a replacement.
export function revokeIdeaOwner(db: DatabaseSync, instance: string, owner: IdeaOwner, generation: number) {
  return atomic(db, () => {
    checked(db);
    return db.prepare(`DELETE FROM idea_owner_pins
      WHERE instance=? AND workstream=? AND idea=? AND agent=? AND thread=? AND generation=?`)
      .run(instance, owner.workstream, owner.idea, owner.agent, owner.threadId, generation).changes === 1;
  });
}

export function ideaOwners(db: DatabaseSync, policy: LocalPolicy) {
  checked(db);
  const instance = policy.instance;
  const version = () => db.prepare("PRAGMA schema_version").get()?.schema_version;
  const original = version();
  function lookup(column: "thread" | "idea", value: string, closure?: "done" | "dropped") {
    if (policy.instance !== instance || version() !== original) return null;
    const row = db.prepare(`SELECT workstream,idea,agent,thread AS threadId,generation
      FROM idea_owner_pins WHERE instance=? AND ${column}=?`).get(instance, value) as
      (IdeaOwner & { generation: number }) | undefined;
    if (!row || !Number.isSafeInteger(row.generation) || row.generation < 1 || !eligible(db, policy, row, closure)) return null;
    return row;
  }
  function target(workstream: string, scope: string): DeliveryTarget | null {
    const row = scope.startsWith("idea:") && scope.length > 5 ? lookup("idea", scope.slice(5)) : null;
    return row && row.workstream === workstream && ideaScope(row.idea) === scope
      ? { workstream, scope, agent: row.agent, generation: row.generation } : null;
  }
  return {
    pendingClosure(b: IdeaOwner & { generation: number }, status: "done" | "dropped") {
      if (status !== "done" && status !== "dropped") return false;
      const row = lookup("thread", b.threadId, status);
      return !!row && row.agent === b.agent && row.generation === b.generation &&
        row.idea === b.idea && row.workstream === b.workstream;
    },
    byThread: (threadId: string) => lookup("thread", threadId),
    byIdea: (idea: string) => lookup("idea", idea),
    target,
    permits(owner: DeliveryTarget) {
      const live = target(owner.workstream, owner.scope);
      return !!live && live.agent === owner.agent && live.generation === owner.generation;
    },
  };
}
