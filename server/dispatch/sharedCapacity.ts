// Optional accounting for a local coordinator and the relay authority sharing one ledger.
// No reporter, phone or device is allowed to create or release a local reservation.
import type { DatabaseSync } from "node:sqlite";
import { paneName, uniqueId } from "../../shared/hubProtocol.ts";
import { DEFAULT_DISPATCH_CAP } from "./decide.ts";
import type { DispatchedWorkerRow } from "./slots.ts";
import type { SlotReservation } from "./placement.ts";
import { createRelayAuthority } from "./relayAuthority.ts";
import { heldDispatchStates, type ApprovalContext } from "./remoteAuthority.ts";
import type { CurrentApproval } from "./remotePolicy.ts";

type LocalSnapshot = {
  workstream: string;
  received: number;
  workers: readonly Pick<DispatchedWorkerRow, "workstream_id" | "agent_id" | "closed_at">[];
  reservations: readonly Pick<SlotReservation, "workstreamId" | "pane" | "agentId" | "status">[];
};
type Approval = Omit<CurrentApproval, "owner" | "occupiedByOthers">;
const uuid = (value: unknown): value is string => typeof value === "string" && uniqueId.test(value);

function localSlots(workstream: string, snapshot: LocalSnapshot | undefined) {
  if (
    !snapshot ||
    snapshot.workstream !== workstream ||
    !Number.isSafeInteger(snapshot.received) ||
    !Array.isArray(snapshot.workers) ||
    !Array.isArray(snapshot.reservations)
  )
    return;
  const age = Date.now() - snapshot.received;
  if (age < 0 || age >= 45000) return;
  const agents = new Set<string>(),
    panes = new Set<string>(),
    assigned = new Set<string>();
  for (const row of snapshot.workers) {
    if (row.workstream_id !== workstream || row.closed_at !== null || !uuid(row.agent_id) || agents.has(row.agent_id))
      return;
    agents.add(row.agent_id);
  }
  let extra = 0;
  for (const slot of snapshot.reservations) {
    if (
      slot.workstreamId !== workstream ||
      typeof slot.pane !== "string" ||
      !paneName.test(slot.pane) ||
      panes.has(slot.pane) ||
      !["busy", "failed_occupied"].includes(slot.status)
    )
      return;
    panes.add(slot.pane);
    if (slot.agentId === null) {
      extra++;
      continue;
    }
    if (!uuid(slot.agentId) || assigned.has(slot.agentId)) return;
    assigned.add(slot.agentId);
    if (!agents.has(slot.agentId)) extra++;
  }
  return { agents, assigned, extra, received: snapshot.received };
}

export function createSharedDispatchPool(
  db: DatabaseSync,
  approval: (context: ApprovalContext, digest: string) => Approval | undefined,
  observe: (workstream: string) => LocalSnapshot | undefined,
) {
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_local_slots (
    id TEXT PRIMARY KEY, workstream TEXT NOT NULL, agent TEXT, prior_agents TEXT NOT NULL, released INTEGER NOT NULL DEFAULT 0
  );
  CREATE UNIQUE INDEX IF NOT EXISTS dispatch_local_agent ON dispatch_local_slots(agent)
    WHERE agent IS NOT NULL AND released=0;
  CREATE INDEX IF NOT EXISTS dispatch_local_active ON dispatch_local_slots(workstream) WHERE released=0;`);

  // Called under the same SQLite writer lock as the reservation or transition.
  // Exclude only the remote operation being rechecked at claim and begin.
  function occupied(workstream: string, rechecking: string | null) {
    const slots = localSlots(workstream, observe(workstream));
    if (!slots) return;
    const holds = db
      .prepare("SELECT agent FROM dispatch_local_slots WHERE workstream=? AND released=0")
      .all(workstream);
    let local = slots.agents.size + slots.extra;
    for (const { agent } of holds) {
      if (typeof agent !== "string" || (!slots.agents.has(agent) && !slots.assigned.has(agent))) local++;
    }
    const remote = db
      .prepare(
        `SELECT count(*) AS n FROM dispatch_operations
      WHERE workstream=? AND state IN ${heldDispatchStates} AND id IS NOT ?`,
      )
      .get(workstream, rechecking);
    return { count: local + Number(remote!.n), slots };
  }

  const authority = createRelayAuthority(db, (context, digest) => {
    const usage = occupied(context.workstream, context.task.id);
    if (!usage) return;
    // The decision can expire during inventory collection.
    const approved = approval(context, digest);
    const age = Date.now() - usage.slots.received;
    if (approved && age >= 0 && age < 45_000) return { ...approved, occupiedByOthers: usage.count };
  });

  function write<T>(workstream: string, id: string, fn: () => T): T {
    if (!uuid(workstream) || !uuid(id)) throw new Error("Expected workstream and reservation UUIDs");
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // Only a newly committed hold permits a new local split. A retry or lost
  // reply never authorizes a second effect, even after release.
  function reserveLocal(workstream: string, id: string, replacing: string | null = null) {
    return write(workstream, id, () => {
      if (db.prepare("SELECT 1 FROM dispatch_local_slots WHERE id=?").get(id)) return false;
      const usage = occupied(workstream, null);
      if (!usage || usage.count > DEFAULT_DISPATCH_CAP) return false;
      if (replacing === null) {
        if (usage.count === DEFAULT_DISPATCH_CAP) return false;
      } else {
        // Reserve the existing slot before /exit. As the old worker disappears
        // its hold becomes an extra slot until the successor is in the registry.
        if (!uuid(replacing) || !usage.slots.agents.has(replacing) || usage.slots.assigned.has(replacing) ||
            db.prepare("SELECT 1 FROM dispatch_local_slots WHERE agent=? AND released=0").get(replacing)) return false;
      }
      // A split must produce a new worker. Merging this hold into an already
      // counted agent would admit another start while the new pane still runs.
      const prior = new Set([...usage.slots.agents, ...usage.slots.assigned]);
      db.prepare("INSERT INTO dispatch_local_slots(id,workstream,agent,prior_agents) VALUES(?,?,?,?)").run(
        id,
        workstream,
        replacing,
        JSON.stringify([...prior]),
      );
      return true;
    });
  }

  // A worker proven for one launch cannot satisfy a different, overlapping hold,
  // even after this one is retired. Future restores can still use its stable ID.
  function excludeClaimedAgent(id: string, agent: string) {
    db.prepare(`UPDATE dispatch_local_slots
      SET prior_agents=json_insert(prior_agents,'$[#]',?)
      WHERE released=0 AND id<>?
        AND NOT EXISTS (SELECT 1 FROM json_each(prior_agents) WHERE value=?)`).run(agent, id, agent);
  }

  // A successful prompt hands accounting to a newly visible registry row.
  // A hold that cannot be matched survives restart for explicit reconciliation.
  function confirmLocal(workstream: string, id: string, replacing: string | null, agent: string) {
    return write(workstream, id, () => {
      const slots = localSlots(workstream, observe(workstream));
      if (!uuid(agent) || !slots?.agents.has(agent)) return false;
      if (replacing !== null && (!uuid(replacing) || slots.agents.has(replacing) || slots.assigned.has(replacing)))
        return false;
      const confirmed = db.prepare(`
        UPDATE dispatch_local_slots SET released=1,agent=?,prior_agents='[]'
        WHERE id=? AND workstream=? AND released=0 AND agent IS ?
          AND (agent IS NULL OR EXISTS (SELECT 1 FROM json_each(prior_agents) WHERE value=agent))
          AND NOT EXISTS (SELECT 1 FROM json_each(prior_agents) WHERE value=?)
          AND NOT EXISTS (SELECT 1 FROM dispatch_local_slots other WHERE other.agent=? AND other.released=0)
      `).run(agent, id, workstream, replacing, agent, agent).changes === 1;
      if (confirmed) excludeClaimedAgent(id, agent);
      return confirmed;
    });
  }

  // The trusted coordinator supplies the exact agent from its successful assignment.
  // Until bound, count both the hold and any observed worker conservatively.
  function bindLocal(workstream: string, id: string, agent: string) {
    return write(workstream, id, () => {
      if (!uuid(agent) || !localSlots(workstream, observe(workstream))?.agents.has(agent)) return false;
      const bound = (
        db
          .prepare(
            `UPDATE dispatch_local_slots SET agent=?
        WHERE id=? AND workstream=? AND released=0 AND (agent IS NULL OR agent=?)
        AND NOT EXISTS (SELECT 1 FROM json_each(prior_agents) WHERE value=?)
        AND NOT EXISTS (SELECT 1 FROM dispatch_local_slots other WHERE other.agent=? AND other.id<>? AND other.released=0)`,
          )
          .run(agent, id, workstream, agent, agent, agent, id).changes === 1
      );
      if (bound) excludeClaimedAgent(id, agent);
      return bound;
    });
  }

  function releaseLocal(workstream: string, id: string, proof: "confirmed-stopped" | "confirmed-no-effect") {
    return write(workstream, id, () => {
      if (proof !== "confirmed-stopped" && proof !== "confirmed-no-effect") return false;
      const hold = db
        .prepare("SELECT agent,prior_agents FROM dispatch_local_slots WHERE id=? AND workstream=? AND released=0")
        .get(id, workstream);
      if (!hold) return false;
      if (typeof hold.agent === "string") {
        const slots = localSlots(workstream, observe(workstream));
        if (!slots) return false;
        const replacement = JSON.parse(String(hold.prior_agents)).includes(hold.agent);
        if (proof === "confirmed-no-effect") {
          // Only the verified predecessor may still be present. A newly bound
          // worker can never be released on the basis of a failed exit.
          if (!replacement || !slots.agents.has(hold.agent)) return false;
        } else if (slots.agents.has(hold.agent) || slots.assigned.has(hold.agent)) return false;
        if (!replacement) excludeClaimedAgent(id, hold.agent);
      }
      db.prepare("UPDATE dispatch_local_slots SET released=1,prior_agents='[]' WHERE id=?").run(id);
      return true;
    });
  }
  return { authority, reserveLocal, confirmLocal, bindLocal, releaseLocal };
}
