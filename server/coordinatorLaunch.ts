import { startWorkerWithRetries } from "./dispatch.ts";
import { startAgent, startInFreshShell } from "./herdr.ts";
import { coordinatorLaunchArgs, roleContextArgs, type RoleDefaults } from "./roleDefaults.ts";

/** One launch attempt. Placement and rotation recheck the pane or binding before each retry. */
export function startCoordinatorAgent(pane: string, name: string, kind: string, defaults: RoleDefaults, socket: string): Promise<void> {
  const args = [...coordinatorLaunchArgs(defaults, kind), ...roleContextArgs(kind, "coordinator")];
  return startAgent(pane, name, kind, args, socket);
}

export async function launchCoordinator(
  mode: "start" | "rotate", pane: string, name: string, kind: string, defaults: RoleDefaults, socket: string,
): Promise<string> {
  const start = (candidate: string) => startCoordinatorAgent(pane, candidate, kind, defaults, socket);
  if (mode === "rotate") return startWorkerWithRetries(start, name, pane);
  await startInFreshShell(() => start(name));
  return name;
}
