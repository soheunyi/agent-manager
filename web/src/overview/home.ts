// Where the logo at the top of the rail leads: to Main of the open project, and from there back to the last agent.

import type { IdeaView } from "../../../shared/types.ts";

export type HomeStep =
  | { to: "main" }
  | { to: "agent"; id: string; name: string }
  /** Main is on screen, and there is no agent to go back to. */
  | { to: "write" };

/** What the logo does now, and the words that say so. */
export interface Home {
  label: string;
  onGo: () => void;
}

/** `mainShown` is false behind the map and on Activity. `last` can be an agent that was deleted since. */
export function homeStep(mainShown: boolean, last: string | null, ideas: readonly Pick<IdeaView, "id" | "name">[]): HomeStep {
  if (!mainShown) return { to: "main" };
  const agent = ideas.find((i) => i.id === last);
  return agent ? { to: "agent", id: agent.id, name: agent.name } : { to: "write" };
}

export const homeLabel = (step: HomeStep): string =>
  step.to === "main" ? "Go to Main" : step.to === "agent" ? `Back to ${step.name}` : "Write to Main";
