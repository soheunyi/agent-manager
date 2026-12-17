// Two-way sync of roles and declared parents with herdr pane tokens.
// Manager -> herdr: the herdr TUI shows the registry's roles and parents. Panes with no role and
// no declared parent get no tokens, so the manager writes nothing to panes the user has not touched.
// herdr -> manager: an agent that starts a worker can label it with
// `herdr pane report-metadata <pane> --source agent-manager --token am_role=... --token am_parent=...`,
// and the manager adopts those values (tokenAdoptions).
// Tokens stay on the pane, not on the agent. An agent is identified by its registry record (its own
// session ID when herdr knows it), so labels whose am_id names another record belong to an earlier
// agent in that pane: they are not adopted, and the mirror clears them.

import { ROLES, type AgentPatch, type AgentView, type Role } from "../shared/types.ts";
import type { RegistryRow } from "./registry.ts";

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
    const stale = !!a.herdr.tokens?.am_id && a.herdr.tokens.am_id !== a.id;
    if (want) {
      if (had !== JSON.stringify(want) || stale) plan.set(a.herdr.paneId, want);
    } else if (had !== undefined || stale) {
      plan.set(a.herdr.paneId, Object.fromEntries(TOKEN_NAMES.map((n) => [n, null])));
    }
  }
  // Closed panes: forget them; there is nothing to clear.
  for (const pane of written.keys()) if (!live.has(pane)) written.delete(pane);
  return plan;
}

export interface TokenAdoption {
  /** Registry id of the agent whose pane carries the tokens. */
  id: string;
  patch: AgentPatch;
}

/**
 * Finds the registry id that an am_parent value names. Accepted forms:
 * a manager id (UUID), a snapshot key (for example `claude-app:local_...` or `codex-app:<thread id>`),
 * or a herdr pane ID (for example `w1:p3`, as in $HERDR_PANE_ID).
 */
export function resolveParentToken(value: string, views: AgentView[], rows: Map<string, RegistryRow>): string | null {
  for (const row of rows.values()) if (row.id === value) return row.id;
  const byKey = rows.get(value);
  if (byKey) return byKey.id;
  const pane = views.find((v) => v.herdr?.paneId === value);
  return pane ? (rows.get(pane.key)?.id ?? null) : null;
}

/**
 * Registry changes to adopt from tokens that agents wrote on herdr panes.
 * A token is adopted only when it differs from what the manager last wrote on that pane
 * (so a stale token never undoes a change made in the web UI) and from the registry value.
 * An am_parent that names no agent in the snapshot is skipped; it is tried again on the next refresh.
 * Tokens whose am_id names another registry record are skipped (an earlier agent in the same pane).
 */
export function tokenAdoptions(
  views: AgentView[],
  rows: Map<string, RegistryRow>,
  written: Map<string, string>,
): TokenAdoption[] {
  const out: TokenAdoption[] = [];
  for (const v of views) {
    const tokens = v.herdr?.tokens;
    const row = rows.get(v.key);
    if (!tokens || !row || !v.herdr) continue;
    // Labels written for an earlier agent in this pane.
    if (tokens.am_id && tokens.am_id !== row.id) continue;
    const last = JSON.parse(written.get(v.herdr.paneId) ?? "{}") as PaneTokens;
    const patch: AgentPatch = {};
    const role = tokens.am_role;
    if (role && role !== "coordinator" && role !== last.am_role && role !== row.role && (ROLES as readonly string[]).includes(role)) {
      patch.role = role as Role;
    }
    const parent = tokens.am_parent;
    if (parent && parent !== last.am_parent) {
      const parentId = resolveParentToken(parent, views, rows);
      if (parentId && parentId !== row.id && parentId !== row.parent_id) patch.parentId = parentId;
    }
    if (Object.keys(patch).length > 0) out.push({ id: row.id, patch });
  }
  return out;
}
