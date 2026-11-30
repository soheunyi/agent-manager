// Builds the "reports to" tree from parentKey links. Used by the web UI; pure, so it is unit-tested.

import type { AgentStatus, AgentView } from "./types.ts";
import { groupByProject } from "./grouping.ts";

export interface TreeNode {
  agent: AgentView;
  children: TreeNode[];
}

export interface ProjectTree {
  project: string;
  roots: TreeNode[];
}

/** Lower is more urgent. Used to sort siblings and to summarize a collapsed node. */
export const STATUS_URGENCY: Record<AgentStatus, number> = {
  blocked: 0,
  working: 1,
  active: 2,
  done: 3,
  idle: 4,
  unknown: 5,
  recent: 6,
};

/**
 * Turns parent links into a forest. A link to a missing parent, or a link that is part of a
 * cycle, is ignored and the agent becomes a root. Each agent appears once.
 */
export function buildForest(agents: AgentView[]): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const a of agents) nodes.set(a.key, { agent: a, children: [] });

  // An agent is a root when its parent is missing or when its parent chain loops.
  const parentOf = (key: string): string | null => {
    const p = nodes.get(key)?.agent.parentKey ?? null;
    return p && nodes.has(p) ? p : null;
  };
  const inCycle = (key: string): boolean => {
    const seen = new Set<string>();
    for (let cur: string | null = key; cur; cur = parentOf(cur)) {
      if (seen.has(cur)) return true;
      seen.add(cur);
    }
    return false;
  };

  const roots: TreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = parentOf(node.agent.key);
    if (parent && !inCycle(node.agent.key)) nodes.get(parent)!.children.push(node);
    else roots.push(node);
  }
  const sortRec = (list: TreeNode[]) => {
    list.sort(
      (x, y) =>
        STATUS_URGENCY[x.agent.status] - STATUS_URGENCY[y.agent.status] ||
        (y.agent.lastActivityAt ?? 0) - (x.agent.lastActivityAt ?? 0),
    );
    for (const n of list) sortRec(n.children);
  };
  sortRec(roots);
  return roots;
}

/** All statuses in a subtree, the node itself included. */
export function subtreeAgents(node: TreeNode): AgentView[] {
  return [node.agent, ...node.children.flatMap(subtreeAgents)];
}

/** Most urgent status among the node's descendants (not the node itself), or null if it has none. */
export function mostUrgentDescendant(node: TreeNode): AgentStatus | null {
  const desc = node.children.flatMap(subtreeAgents);
  if (desc.length === 0) return null;
  return desc.reduce((best, a) => (STATUS_URGENCY[a.status] < STATUS_URGENCY[best] ? a.status : best), desc[0]!.status);
}

/**
 * Groups trees by the project of their root. A child stays under its parent even when its own
 * project differs. A root with several projects (Antigravity) appears in each of its groups.
 * keep(root) decides which roots to show (for example: hide old sessions with no live child).
 */
export function projectTrees(agents: AgentView[], keep: (root: TreeNode) => boolean = () => true): ProjectTree[] {
  const roots = buildForest(agents).filter(keep);
  const byKey = new Map(roots.map((r) => [r.agent.key, r]));
  // Reuse the project ordering, scored on whole subtrees so a live child lifts its root's group.
  const groups = groupByProject(
    roots.map((r) => {
      const all = subtreeAgents(r);
      return {
        ...r.agent,
        source: all.some((a) => a.source === "herdr") ? "herdr" : r.agent.source,
        lastActivityAt: Math.max(0, ...all.map((a) => a.lastActivityAt ?? 0)) || null,
      };
    }),
  );
  return groups.map((g) => ({ project: g.project, roots: g.agents.map((a) => byKey.get(a.key)!) }));
}

export interface Workstream {
  /** The user-interface agent that leads this workstream, or null for agents in no workstream. */
  lead: AgentView | null;
  /** The lead's role note, else its title. Empty for the no-workstream lane. */
  name: string;
  roots: TreeNode[];
}

/**
 * Splits a project's roots into workstreams: one per top-level user-interface agent (with everything
 * below it), then one lane with lead null for the other roots. Membership follows the parent chain only.
 * A project with no user-interface agent gives one lane with lead null.
 */
export function workstreams(roots: TreeNode[]): Workstream[] {
  const lanes: Workstream[] = [];
  const rest: TreeNode[] = [];
  for (const r of roots) {
    if (r.agent.role === "user-interface") lanes.push({ lead: r.agent, name: r.agent.roleNote.trim() || r.agent.title, roots: [r] });
    else rest.push(r);
  }
  if (rest.length > 0 || lanes.length === 0) lanes.push({ lead: null, name: "", roots: rest });
  return lanes;
}

/** Most recent activity anywhere in a subtree, or 0. */
function lastActivity(node: TreeNode): number {
  return Math.max(0, ...subtreeAgents(node).map((a) => a.lastActivityAt ?? 0));
}

/**
 * Top-level groups for the whole page, independent of folders: one per top-level user-interface agent
 * (with everything that reports to it), then one group with lead null for all other roots.
 * Folders are not used, because one thread can span several folders and agents often start in ~.
 * Lead groups with a herdr agent come first, then by latest activity in the group.
 * keep(root) decides which roots to show (for example: hide old sessions with no live child).
 */
export function workstreamGroups(agents: AgentView[], keep: (root: TreeNode) => boolean = () => true): Workstream[] {
  const lanes = workstreams(buildForest(agents).filter(keep));
  const leads = lanes.filter((l) => l.lead);
  const rest = lanes.filter((l) => !l.lead && l.roots.length > 0);
  const hasHerdr = (l: Workstream) => (l.roots.some((r) => subtreeAgents(r).some((a) => a.source === "herdr")) ? 1 : 0);
  const last = (l: Workstream) => Math.max(0, ...l.roots.map(lastActivity));
  leads.sort((x, y) => hasHerdr(y) - hasHerdr(x) || last(y) - last(x) || x.name.localeCompare(y.name));
  return [...leads, ...rest];
}
