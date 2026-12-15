import { isAbsolute } from "node:path";
import type { AgentView } from "../shared/types.ts";

// Reports can contain an absolute path that also exists on this machine.
// Only native local views supply paths to local Herdr and Git operations.
export function localProject(agent: AgentView | undefined | null): string | null {
  if (!agent || agent.key.startsWith("machine:")) return null;
  const path = agent.projects[0];
  return path && isAbsolute(path) && !path.includes("\0") ? path : null;
}

export function localWorkstreamProject(main: AgentView | null | undefined, members: readonly AgentView[]) {
  const preferred = localProject(main);
  if (preferred) return preferred;
  for (const member of members) {
    const path = localProject(member);
    if (path) return path;
  }
  return null;
}
