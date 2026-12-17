// Workstreams view: named workstreams, their threads and workers, grouping, and search. Pure, so it is unit-tested.

import type { AgentSource, AgentView, IdeaView, WorkstreamView } from "./types.ts";
import { placeIndex, workstreamOrder, type PlaceIndex } from "./places.ts";
import { buildForest, STATUS_URGENCY, subtreeAgents, type TreeNode } from "./tree.ts";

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
 * Whether an agent is a native subagent (Claude subagent or Codex child thread).
 * Checks `parentSource` (`codex-spawn`, `claude-subagent`) and `source === "claude-subagent"`
 * (so orphaned Claude subagents stay classified even if a missing parent cleared `parentSource`).
 */
export function isNativeSubagent(a: Pick<AgentView, "parentSource" | "source">): boolean {
  return a.parentSource === "codex-spawn" || a.parentSource === "claude-subagent" || a.source === "claude-subagent";
}

/**
 * Whether an agent is a background helper hidden by default in Following and All sessions:
 * either a server-dispatched worker (`a.dispatch`) or a native subagent.
 */
export function isHiddenHelper(a: Pick<AgentView, "dispatch" | "parentSource" | "source">): boolean {
  return Boolean(a.dispatch) || isNativeSubagent(a);
}

/** Only top-level Desktop chats can receive server-managed Main exceptions. */
export function canBeServerMain(a: AgentView): boolean {
  return ["codex-app", "claude-app", "agy-app"].includes(a.source) && !!a.app?.id &&
    !a.key.startsWith("machine:") && !a.parentKey && !a.ideaId && !a.stopped && a.status !== "stopped" &&
    !isHiddenHelper(a) && (a.role === "unassigned" || a.role === "user-interface");
}

/** Filters out hidden helpers unless `showHelpers` is enabled. */
export function filterVisibleHelpers(agents: readonly AgentView[], showHelpers: boolean): AgentView[] {
  return showHelpers ? [...agents] : agents.filter((a) => !isHiddenHelper(a));
}

/** User-interface agents with a registry ID, newest first. Excludes helpers; the page leaves out workstream threads. */
export function suggestions(agents: AgentView[]): AgentView[] {
  return agents
    .filter((a) => a.role === "user-interface" && a.id && !isHiddenHelper(a))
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

export interface NamedGroup {
  /** The named workstream, or null for the "Not linked" group. */
  ws: WorkstreamView | null;
  /** Top-level rows: the workstream's threads (Main first), or the roots in no workstream. */
  roots: TreeNode[];
}

/**
 * Groups the page by named workstream, never by folder. Each workstream lists its threads as sibling
 * branches (workers below them through the tree); agents in no workstream go to one group with ws null,
 * last. keep(root) filters only the "Not linked" roots: workstream threads were chosen by the user.
 * Workstreams keep their creation order; one with no thread in the snapshot is left out.
 */
export function namedGroups(
  agents: AgentView[],
  workstreams: WorkstreamView[],
  keep: (root: TreeNode) => boolean = () => true,
): NamedGroup[] {
  const forest = buildForest(agents);
  const groups: NamedGroup[] = [];
  const covered = new Set<string>();
  for (const ws of workstreams) {
    const { branches } = workstreamBranches(ws, forest, agents);
    if (branches.length === 0) continue;
    for (const b of branches) for (const a of subtreeAgents(b)) covered.add(a.key);
    groups.push({ ws, roots: branches });
  }
  const rest = forest.filter((r) => !covered.has(r.agent.key) && keep(r));
  if (rest.length > 0) groups.push({ ws: null, roots: rest });
  return groups;
}

/** App sessions in no workstream stay in the default view for this long after their last activity. */
export const NOT_LINKED_RECENT_MS = 3 * 3600 * 1000;

const APP_SOURCES: ReadonlySet<AgentView["source"]> = new Set(["claude-app", "codex-app", "agy-app", "claude-subagent"]);

/**
 * Whether an agent keeps a "Not linked" tree in the default view: it works or needs input, it is a
 * live herdr agent, or it is an app session with activity in the last NOT_LINKED_RECENT_MS.
 * Stopped herdr agents do not (they show with "Show older sessions").
 */
export function isCurrent(a: AgentView, now: number): boolean {
  if (a.status === "working" || a.status === "blocked") return true;
  if (a.stopped) return false;
  if (a.herdr) return true;
  if (APP_SOURCES.has(a.source)) return a.lastActivityAt !== null && now - a.lastActivityAt <= NOT_LINKED_RECENT_MS;
  return false;
}

/** Keep workstream bindings visible when a newer session takes over the same pane. */
export function boundWorkstreamAgentIds(workstreams: readonly WorkstreamView[]): Set<string> {
  const ids = new Set(workstreams.flatMap((ws) => ws.threadIds));
  for (const ws of workstreams) if (ws.coordinatorId) ids.add(ws.coordinatorId);
  return ids;
}

/**
 * Drops stopped herdr agents that a newer agent replaced: same pane and same parent, and the other one
 * is live or stopped later. A stopped agent with agents below it is kept, so they keep their place.
 */
export function dropSuperseded(agents: AgentView[], keepIds: ReadonlySet<string> = new Set()): AgentView[] {
  const hasChildren = new Set(agents.map((a) => a.parentKey).filter((k): k is string => k !== null));
  const paneOf = (a: AgentView) => a.herdr?.paneId ?? a.stopped?.paneId ?? null;
  const rank = (a: AgentView) => (a.stopped ? a.stopped.stoppedAt : Number.POSITIVE_INFINITY);
  const newest = new Map<string, number>();
  for (const a of agents) {
    const pane = paneOf(a);
    if (a.source !== "herdr" || !pane) continue;
    const slot = `${pane}\0${a.parentKey ?? ""}`;
    newest.set(slot, Math.max(newest.get(slot) ?? Number.NEGATIVE_INFINITY, rank(a)));
  }
  return agents.filter((a) => {
    // keepIds: workstream threads (for example a stopped Main) always stay.
    if (!a.stopped || hasChildren.has(a.key) || keepIds.has(a.id)) return true;
    const pane = paneOf(a);
    return !pane || rank(a) >= (newest.get(`${pane}\0${a.parentKey ?? ""}`) ?? 0);
  });
}

/** All agents of a workstream: its threads and everything below them (one level of namedGroups). */
export function workstreamMembers(agents: AgentView[], workstreams: WorkstreamView[], wsId: string): AgentView[] {
  const group = namedGroups(agents, workstreams).find((g) => g.ws?.id === wsId);
  if (!group) return [];
  // A thread of another workstream nested below one of ours belongs to its own workstream, with
  // everything below it: each agent counts for the workstream of its nearest thread.
  return group.roots.flatMap(subtreeAgents).filter((a) => nearestWorkstream(a, agents, workstreams)?.id === wsId);
}

/** The workstream of the agent's nearest thread: itself or the closest ancestor that is a workstream thread. */
export function nearestWorkstream(agent: AgentView, agents: AgentView[], workstreams: WorkstreamView[]): WorkstreamView | null {
  const byKey = new Map(agents.map((a) => [a.key, a]));
  const seen = new Set<string>();
  for (let a: AgentView | undefined = agent; a && !seen.has(a.key); a = a.parentKey ? byKey.get(a.parentKey) : undefined) {
    seen.add(a.key);
    const ws = workstreams.find((w) => a!.id && w.threadIds.includes(a!.id));
    if (ws) return ws;
  }
  return null;
}

/** The workstream's coordinator: an agent with the coordinator role in it, a running one first. */
export function coordinatorOf(members: AgentView[]): AgentView | null {
  const orchs = members.filter((a) => a.role === "coordinator");
  return orchs.find((a) => a.herdr && !a.stopped) ?? orchs.find((a) => !a.stopped) ?? orchs[0] ?? null;
}

export interface WorkstreamWorkerStatus {
  workers: AgentView[];
  working: number;
  blocked: number;
  idle: number;
  stopped: number;
  /** Dispatch queue backlog for this workstream, or null when unavailable. Never conflates AgentView.queued (inbox). */
  queued: number | null;
  text: string;
}

/**
 * Workers belonging to a workstream: agents placed as `worker` in it, plus any unlinked
 * server-dispatched worker whose parent chain reaches a member of this workstream.
 */
export function workstreamWorkers(wsId: string, agents: readonly AgentView[], places: PlaceIndex): AgentView[] {
  const byKey = new Map(agents.map((a) => [a.key, a]));
  const belongsToWs = (a: AgentView): boolean => {
    const p = places.of(a);
    if (p.kind === "worker") return p.ws.id === wsId;
    if (!a.dispatch || p.kind !== "unlinked") return false;
    const seen = new Set<string>([a.key]);
    let cur = a.parentKey ? byKey.get(a.parentKey) : undefined;
    while (cur && !seen.has(cur.key)) {
      seen.add(cur.key);
      const cp = places.of(cur);
      if (cp.kind !== "unlinked") return cp.ws?.id === wsId;
      cur = cur.parentKey ? byKey.get(cur.parentKey) : undefined;
    }
    return false;
  };
  return agents
    .filter(belongsToWs)
    .sort(
      (x, y) =>
        STATUS_URGENCY[x.status] - STATUS_URGENCY[y.status] ||
        (y.lastActivityAt ?? y.dispatch?.at ?? 0) - (x.lastActivityAt ?? x.dispatch?.at ?? 0),
    );
}

/**
 * Summarizes a workstream's workers into one compact status line (for example "2 working, 1 queued").
 * Omits the queue count when `dispatchQueued` is unavailable; never reads `AgentView.queued` (inbox count).
 */
export function workstreamWorkerStatus(
  wsId: string,
  agents: readonly AgentView[],
  places: PlaceIndex,
  dispatchQueued?: number | null,
): WorkstreamWorkerStatus {
  const workers = workstreamWorkers(wsId, agents, places);
  let working = 0;
  let blocked = 0;
  let idle = 0;
  let stopped = 0;
  for (const w of workers) {
    if (w.stopped || w.status === "stopped") stopped++;
    else if (w.status === "blocked") blocked++;
    else if (w.status === "working" && hasReliableStatus(w)) working++;
    else idle++;
  }
  const queued =
    typeof dispatchQueued === "number" && Number.isFinite(dispatchQueued) && dispatchQueued > 0
      ? Math.floor(dispatchQueued)
      : null;
  const parts: string[] = [];
  if (working > 0) parts.push(`${working} working`);
  if (blocked > 0) parts.push(`${blocked} needs input`);
  if (queued !== null) parts.push(`${queued} queued`);
  if (idle > 0) parts.push(`${idle} idle`);
  if (parts.length === 0 && stopped > 0) parts.push(`${stopped} stopped`);
  return {
    workers,
    working,
    blocked,
    idle,
    stopped,
    queued,
    text: parts.length > 0 ? parts.join(", ") : "No workers",
  };
}

export interface AllSessionsGroup {
  ws: WorkstreamView | null;
  agents: AgentView[];
}

export interface AllSessionsGroupOptions {
  agents: readonly AgentView[];
  workstreams: readonly WorkstreamView[];
  ideas: readonly IdeaView[];
  query: string;
  showRecent: boolean;
  showHelpers: boolean;
  now: number;
}

/**
 * Computes the workstream and "Not linked" groups for All sessions (List mode),
 * hiding `a.dispatch` workers and native subagents unless `showHelpers` is true.
 */
export function allSessionsGroups(opts: AllSessionsGroupOptions): { groups: AllSessionsGroup[]; hiddenCount: number } {
  const { agents, workstreams, ideas, query, showRecent, showHelpers, now } = opts;
  const q = query.trim();
  const keepIds = boundWorkstreamAgentIds(workstreams);
  const helperPool = filterVisibleHelpers(agents, showHelpers);
  const visibleAgents = q || showRecent ? helperPool : dropSuperseded(helperPool, keepIds);
  const placeAgents = q || showRecent ? [...agents] : dropSuperseded([...agents], keepIds);
  const idx = placeIndex(placeAgents, [...workstreams], [...ideas]);
  const isMatch = (a: AgentView) => matchesQuery(a, q);
  const compare = workstreamOrder(idx);
  const recent = (x: AgentView, y: AgentView) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0);

  const groups: AllSessionsGroup[] = workstreams
    .map((ws) => ({
      ws,
      agents: idx
        .members(ws.id)
        .filter((a) => (showHelpers || !isHiddenHelper(a)) && isMatch(a))
        .sort(compare),
    }))
    .filter((g) => g.agents.length > 0);

  const rest = visibleAgents
    .filter((a) => idx.of(a).kind === "unlinked" && isMatch(a) && (q !== "" || showRecent || isCurrent(a, now)))
    .sort(recent);
  if (rest.length > 0) groups.push({ ws: null, agents: rest });

  const shownCount = new Set(groups.flatMap((g) => g.agents).map((a) => a.key)).size;
  return { groups, hiddenCount: Math.max(0, helperPool.length - shownCount) };
}

/**
 * Blocked server-dispatched workers in herdr panes that `Alerts.alertLines` would skip because
 * they are not placed as a workstream `worker` or `coordinator` (for example, unlinked workers).
 */
export function extraBlockedDispatchAlerts(agents: readonly AgentView[], places: PlaceIndex): AgentView[] {
  return agents.filter((a) => {
    if (!a.dispatch || a.status !== "blocked" || !a.herdr) return false;
    const p = places.of(a);
    return p.kind !== "worker" && p.kind !== "coordinator";
  });
}
