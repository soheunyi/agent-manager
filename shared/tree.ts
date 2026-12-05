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
  stopped: 7,
};

/**
 * Turns parent links into a forest. A link to a missing parent, or a link that is part of a
 * cycle, is ignored and the agent becomes a root. Each agent appears once.
 */
export function buildForest(
  agents: AgentView[],
  options: { compare?: (a: AgentView, b: AgentView) => number; parentKey?: (a: AgentView) => string | null } = {},
): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const a of agents) nodes.set(a.key, { agent: a, children: [] });

  // An agent is a root when its parent is missing or when its parent chain loops.
  const parentOf = (key: string): string | null => {
    const agent = nodes.get(key)!.agent;
    const p = options.parentKey ? options.parentKey(agent) : agent.parentKey;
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
  const compare = options.compare ?? ((a: AgentView, b: AgentView) =>
    STATUS_URGENCY[a.status] - STATUS_URGENCY[b.status] || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  const sortRec = (list: TreeNode[]) => {
    list.sort((x, y) => compare(x.agent, y.agent));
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
