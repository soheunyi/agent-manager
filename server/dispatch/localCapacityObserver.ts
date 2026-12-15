// Only the coordinator that owns this registry and Herdr reader can supply local occupancy.
// A copied device report cannot establish whether a local worker has stopped.
import type { Registry } from "../registry.ts";
import { livePaneOf } from "../snapshot.ts";
import type { Snapshot } from "../../shared/types.ts";
import { paneName, uniqueId } from "../../shared/hubProtocol.ts";
import type { DispatchCoordinator } from "./coordinator.ts";
import type { createSharedDispatchPool } from "./sharedCapacity.ts";

type Observer = Parameters<typeof createSharedDispatchPool>[2];
const uuid = (id: unknown): id is string => typeof id === "string" && uniqueId.test(id);

function localPanes(snapshot: Snapshot) {
  const panes = new Map<string, string>();
  const ids = new Set<string>();
  for (const agent of snapshot.agents) {
    // A read-only coordinator can display "stopped" while its Herdr
    // pane is live. Only the retained exit record marks a historical row.
    if (agent.source !== "herdr" || agent.stopped) continue;
    const pane = livePaneOf(agent);
    if (
      !pane ||
      !paneName.test(pane) ||
      agent.key.startsWith("machine:") ||
      !uuid(agent.id) ||
      ids.has(agent.id) ||
      panes.has(pane)
    )
      return;
    panes.set(pane, agent.id);
    ids.add(agent.id);
  }
  for (const source of ["herdr", "registry"]) {
    const health = snapshot.health.filter((item) => item.source === source);
    if (
      health.length !== 1 ||
      health[0]!.ok !== true ||
      health[0]!.count !== (source === "herdr" ? panes.size : snapshot.agents.length)
    )
      return;
  }
  return panes;
}

export function localCapacityObserver(
  registry: Pick<Registry, "getDatabase">,
  coordinator: Pick<DispatchCoordinator, "reservations">,
  latest: () => Snapshot,
): Observer {
  return (workstream) => {
    if (!uuid(workstream)) return;
    try {
      const snapshot = latest();
      const received = snapshot.generatedAt;
      const now = Date.now();
      const age = now - received;
      if (!Number.isSafeInteger(received) || age < 0 || age >= 45000) return;
      const panes = localPanes(snapshot);
      if (!panes) return;
      const reservations = coordinator
        .reservations(workstream)
        .map(({ workstreamId, pane, agentId, status }) => ({ workstreamId, pane, agentId, status }));
      const db = registry.getDatabase();
      if (db.isTransaction) return;
      db.exec("BEGIN");
      try {
        if (!db.prepare("SELECT 1 FROM workstreams WHERE id=?").get(workstream)) return;
        // Require the same successful local reconciliation, including panes outside this workstream.
        const live = db
          .prepare("SELECT id,pane_id,last_seen_at FROM agents WHERE source='herdr' AND ended_at IS NULL")
          .all();
        if (
          live.length !== panes.size ||
          live.some(
            (row) =>
              typeof row.pane_id !== "string" || panes.get(row.pane_id) !== row.id || row.last_seen_at !== received,
          )
        )
          return;

        const rows = db
          .prepare(
            `SELECT w.agent_id,w.last_task_at,a.source,a.pane_id,a.ended_at
          FROM dispatch_workers w LEFT JOIN agents a ON a.id=w.agent_id
          WHERE w.workstream_id=? AND w.closed_at IS NULL`,
          )
          .all(workstream);
        const workers = [];
        const counted = new Set<string>();
        for (const row of rows) {
          if (
            row.source !== "herdr" ||
            !uuid(row.agent_id) ||
            typeof row.pane_id !== "string" ||
            !paneName.test(row.pane_id) ||
            typeof row.last_task_at !== "number" ||
            !Number.isSafeInteger(row.last_task_at) ||
            // A live worker can be assigned after its pane was reconciled.
            row.last_task_at > now
          )
            return;
          if (row.ended_at !== null) {
            if (
              typeof row.ended_at !== "number" ||
              !Number.isSafeInteger(row.ended_at) ||
              row.ended_at < row.last_task_at ||
              row.ended_at > received
            )
              return;
            continue;
          }
          if (panes.get(row.pane_id) !== row.agent_id) return;
          counted.add(row.agent_id);
          workers.push({ workstream_id: workstream, agent_id: row.agent_id, closed_at: null });
        }

        // A new session in a previously dispatched pane may still need link reconciliation.
        // Never infer a free slot from that replacement until its assignment is visible.
        for (const row of rows) {
          if (row.ended_at === null) continue;
          const occupant = panes.get(String(row.pane_id));
          if (occupant && !counted.has(occupant)) return;
        }
        for (const slot of reservations) {
          if (slot.agentId && counted.has(slot.agentId) && panes.get(slot.pane) !== slot.agentId) return;
        }
        return { workstream, received, workers, reservations };
      } finally {
        db.exec("ROLLBACK");
      }
    } catch {
      // The pool treats unavailable evidence as a refusal, never an empty workstream.
      return undefined;
    }
  };
}
