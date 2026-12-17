import type { Snapshot } from "../../shared/types.ts";

// Keep the raw wire snapshot intact for incremental updates and keep the
// registered IDs reserved. A parked seat isn't a session the user can operate.
export function visibleSnapshot(snapshot: Snapshot | null) {
  if (!snapshot) return null;
  const parked = new Set(snapshot.workstreams?.flatMap(ws =>
    ws.workerRouting?.mode === "server" && ws.coordinatorId ? [ws.coordinatorId] : []));
  if (!parked.size) return snapshot;
  return { ...snapshot, agents: snapshot.agents.filter(a => !parked.has(a.id)) };
}
