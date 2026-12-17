import type { AgentView } from "../shared/types.ts";
import { livePaneOf } from "../server/snapshot.ts";

export function applyReadOnlyCoordinators(agents: AgentView[], readOnly: ReadonlyMap<string, { pane: string; reason: string }>): AgentView[] {
  if (readOnly.size === 0) return agents;
  return agents.map((a) => {
    const entry = a.id ? readOnly.get(a.id) : undefined;
    return entry && !a.stopped && livePaneOf(a) === entry.pane ? { ...a, status: "stopped" } : a;
  });
}
