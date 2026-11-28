// Mirrors roles and declared parents onto herdr panes as display tokens, so the herdr TUI shows them.
// The registry stays the source of truth. Panes with no role and no declared parent get no tokens,
// so the manager writes nothing to panes the user has not touched.

import type { AgentView } from "../shared/types.ts";

export type PaneTokens = Record<string, string | null>;

export const TOKEN_NAMES = ["am_id", "am_role", "am_parent"] as const;

/** Tokens a herdr agent should carry, or null when it needs none. */
export function desiredTokens(agent: AgentView, byKey: Map<string, AgentView>): PaneTokens | null {
  if (agent.source !== "herdr" || !agent.id) return null;
  const declared = agent.parentSource === "declared" && agent.parentKey ? byKey.get(agent.parentKey) : undefined;
  if (agent.role === "unassigned" && !declared) return null;
  return {
    am_id: agent.id,
    am_role: agent.role,
    // A herdr parent is named by pane ID (readable in the TUI); other parents by manager ID.
    am_parent: declared ? (declared.herdr?.paneId ?? declared.id) : null,
  };
}

/**
 * Computes the writes needed to bring panes from `written` (what was last sent) to the desired state.
 * Panes that had tokens but need none get all manager tokens cleared.
 */
export function mirrorPlan(agents: AgentView[], written: Map<string, string>): Map<string, PaneTokens> {
  const byKey = new Map(agents.map((a) => [a.key, a]));
  const plan = new Map<string, PaneTokens>();
  const live = new Set<string>();
  for (const a of agents) {
    if (a.source !== "herdr" || !a.herdr) continue;
    live.add(a.herdr.paneId);
    const want = desiredTokens(a, byKey);
    const had = written.get(a.herdr.paneId);
    if (want) {
      if (had !== JSON.stringify(want)) plan.set(a.herdr.paneId, want);
    } else if (had !== undefined) {
      plan.set(a.herdr.paneId, Object.fromEntries(TOKEN_NAMES.map((n) => [n, null])));
    }
  }
  // Closed panes: forget them; there is nothing to clear.
  for (const pane of written.keys()) if (!live.has(pane)) written.delete(pane);
  return plan;
}
