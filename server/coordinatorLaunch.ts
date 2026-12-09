import { startWorkerWithRetries } from "./dispatch.ts";
import { startAgent, startInFreshShell } from "./herdr.ts";
import { coordinatorLaunchArgs, roleContextArgs, type RoleDefaults } from "./roleDefaults.ts";

export async function launchCoordinator(
  mode: "start" | "rotate", pane: string, name: string, kind: string, defaults: RoleDefaults, socket: string,
): Promise<string> {
  const args = [...coordinatorLaunchArgs(defaults, kind), ...roleContextArgs(kind, "coordinator")];
  const start = (candidate: string) => startAgent(pane, candidate, kind, args, socket);
  if (mode === "rotate") return startWorkerWithRetries(start, name, pane);
  await startInFreshShell(() => start(name));
  return name;
}
