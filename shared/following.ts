// Following view: main threads the user follows, their workers, and search. Pure, so it is unit-tested.

import type { AgentSource, AgentView, WorkstreamView } from "./types.ts";
import { subtreeAgents, type TreeNode } from "./tree.ts";

/**
 * Sources whose status is a guess from the last activity time (Claude app, Codex app, Claude subagents).
 * For these the UI shows "last seen", never "working". herdr and Antigravity report a real run state.
 */
export const INFERRED_SOURCES: ReadonlySet<AgentSource> = new Set(["claude-app", "codex-app", "claude-subagent"]);

export function hasReliableStatus(a: AgentView): boolean {
  return !INFERRED_SOURCES.has(a.source);
}

export interface WorkerSummary {
  /** Workers whose source reports a real "working" state. */
  working: number;
  /** Workers waiting at an approval or question. */
  needsInput: number;
  /** Workers with a guessed status that showed activity in the last 10 minutes. Not counted as working. */
  seenRecently: number;
  /** All workers below the thread. */
  total: number;
}

/** Status counts over everything below the node (the node itself excluded). */
export function workerSummary(node: TreeNode): WorkerSummary {
  const workers = node.children.flatMap(subtreeAgents);
  const out: WorkerSummary = { working: 0, needsInput: 0, seenRecently: 0, total: workers.length };
  for (const w of workers) {
    if (w.status === "blocked") out.needsInput++;
    else if (w.status === "working" && hasReliableStatus(w)) out.working++;
    else if (w.status === "active" && !hasReliableStatus(w)) out.seenRecently++;
  }
  return out;
}

/** The node for a key anywhere in the forest. */
export function findNode(roots: TreeNode[], key: string): TreeNode | null {
  for (const r of roots) {
    if (r.agent.key === key) return r;
    const hit = findNode(r.children, key);
    if (hit) return hit;
  }
  return null;
}

/**
 * Followed threads as tree nodes (with their workers), most urgent first:
 * needs input, then working, then most recent activity in the subtree.
 */
export function followedThreads(roots: TreeNode[], agents: AgentView[]): TreeNode[] {
  const nodes = agents
    .filter((a) => a.followed)
    .map((a) => findNode(roots, a.key))
    .filter((n): n is TreeNode => n !== null);
  const latest = (n: TreeNode) => Math.max(0, ...subtreeAgents(n).map((a) => a.lastActivityAt ?? 0));
  const score = (n: TreeNode) => {
    const s = workerSummary(n);
    return [n.agent.status === "blocked" || s.needsInput > 0 ? 1 : 0, s.working > 0 ? 1 : 0, latest(n)] as const;
  };
  return nodes.sort((x, y) => {
    const a = score(x);
    const b = score(y);
    return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
  });
}

/** Unfollowed user-interface agents, newest first: candidates to follow. */
export function suggestions(agents: AgentView[]): AgentView[] {
  return agents
    .filter((a) => a.role === "user-interface" && !a.followed && a.id)
    .sort((x, y) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0));
}

/** Case-insensitive match on title, note, kind, role, source and project paths. Every word must match. */
export function matchesQuery(a: AgentView, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [a.title, a.roleNote, a.kind, a.role, a.source, a.nativeRole ?? "", ...a.projects].join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Ancestors that must be expanded to reveal every matching agent. */
export function matchingAncestors(roots: TreeNode[], matches: (a: AgentView) => boolean): Set<string> {
  const ancestors = new Set<string>();
  function visit(node: TreeNode): boolean {
    let descendantMatches = false;
    for (const child of node.children) {
      if (visit(child)) descendantMatches = true;
    }
    if (descendantMatches) ancestors.add(node.agent.key);
    return descendantMatches || matches(node.agent);
  }
  for (const root of roots) visit(root);
  return ancestors;
}

/** All branches containing blocked workers stay visible, even when they exceed the preview size. */
export function previewWorkers(children: TreeNode[], blockedAncestors: ReadonlySet<string>, limit: number): TreeNode[] {
  const blocked: TreeNode[] = [];
  const rest: TreeNode[] = [];
  for (const child of children) {
    if (child.agent.status === "blocked" || blockedAncestors.has(child.agent.key)) blocked.push(child);
    else rest.push(child);
  }
  return [...blocked, ...rest.slice(0, Math.max(0, limit - blocked.length))];
}

/** Keeps nodes that match, and the ancestors of matching nodes. A matching node keeps all its children. */
export function filterForest(roots: TreeNode[], keep: (a: AgentView) => boolean): TreeNode[] {
  const out: TreeNode[] = [];
  for (const r of roots) {
    if (keep(r.agent)) out.push(r);
    else {
      const children = filterForest(r.children, keep);
      if (children.length > 0) out.push({ agent: r.agent, children });
    }
  }
  return out;
}

export interface WorkstreamBranches {
  /** The Main thread, or null when it is not in the snapshot. */
  main: AgentView | null;
  /** Top-level branches: Main first, then the other threads, most recent first. */
  branches: TreeNode[];
  /** Threads of the workstream that are not in the snapshot. */
  missing: number;
  /** Synthetic node whose children are everything below Main plus the other branches, for workerSummary. */
  summary: TreeNode | null;
}

/**
 * The branches of a named workstream. Each thread is a sibling branch with its own workers, so switching
 * Main does not move any worker. A thread already inside another thread's branch is not repeated.
 */
export function workstreamBranches(ws: WorkstreamView, roots: TreeNode[], agents: AgentView[]): WorkstreamBranches {
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const nodes = ws.threadIds
    .map((id) => byId.get(id))
    .filter((a): a is AgentView => !!a)
    .map((a) => findNode(roots, a.key))
    .filter((n): n is TreeNode => n !== null);
  const missing = ws.threadIds.length - nodes.length;
  const nested = new Set<string>();
  for (const n of nodes) for (const d of n.children.flatMap(subtreeAgents)) nested.add(d.key);
  const latest = (n: TreeNode) => Math.max(0, ...subtreeAgents(n).map((a) => a.lastActivityAt ?? 0));
  const branches = nodes
    .filter((n) => !nested.has(n.agent.key))
    .sort((x, y) => Number(y.agent.id === ws.mainId) - Number(x.agent.id === ws.mainId) || latest(y) - latest(x));
  const main = byId.get(ws.mainId ?? "") ?? null;
  const head = branches[0];
  const summary = head
    ? { agent: head.agent, children: [...head.children, ...branches.slice(1)] }
    : null;
  return { main, branches, missing, summary };
}
