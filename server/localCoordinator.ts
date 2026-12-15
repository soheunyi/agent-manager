import type { AgentView } from "../shared/types.ts";
import { RegistryError } from "./registry.ts";
import { livePaneOf } from "./snapshot.ts";

// The absence of a local pane does not release a remote or unobserved seat.
// Compare with the authoritative binding immediately before each launch.
export function localPredecessor(
  expected: string | null, registered: string | null | undefined, agents: readonly AgentView[],
) {
  if (expected !== registered) throw new RegistryError(409, "coordinator binding changed");
  if (expected === null) return;
  const matches = agents.filter(a => a.id === expected);
  const current = matches[0];
  if (!expected || !current || matches.length !== 1 || current.key.startsWith("machine:"))
    throw new RegistryError(409, "verify and release the assigned coordinator before starting a local one");
  if (livePaneOf(current) && !current.stopped && current.status !== "stopped")
    throw new RegistryError(409, `this workstream already has a coordinator: ${current.title}`);
  return current;
}

export function verifiedLocalLaunch(agents: readonly AgentView[], pane: string, kind: string, name: string) {
  const candidates = agents.filter(a => livePaneOf(a) === pane);
  const agent = candidates[0];
  if (candidates.length === 1 && agent?.id && !agent.stopped && agent.status !== "stopped" &&
      agent.kind === kind && agent.herdr?.name === name) return agent;
}
