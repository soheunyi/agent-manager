// Pure M2a identity join and canonical parent attention rollup logic.
// Explicit identity joins only (never fuzzy title joins); canonical descendants only (never M5 collab edges).

import type {
  AgentView,
  AttentionState,
  AttentionTriageSnapshot,
  IdeaView,
  MarkReadItem,
  SessionAttentionView,
  TranscriptCoverage,
  WorkstreamView,
} from "./types.ts";

export interface ExplicitSessionJoin {
  sessionId: string | null;
  provider: "codex" | "claude" | "agy" | "other";
  coverageHint: "eligible" | "metadata_only" | "unmatched";
}

/**
 * Resolves an agent's explicit transcript session join key.
 * - Codex: verified thread ID (`app.id` on codex-app, or `herdr.sessionId` on herdr codex)
 * - Claude: verified `cliSessionId` (`app.cliSessionId` on claude-app, or `herdr.sessionId` on herdr claude)
 * - Antigravity desktop: metadata-only. A Herdr pane can report its own lifecycle without a transcript.
 * Never uses title or fuzzy matching.
 */
export function resolveExplicitTranscriptSession(agent: AgentView): ExplicitSessionJoin {
  if (agent.source === "agy-app") {
    const id = agent.app?.id ?? agent.herdr?.agentSession ?? agent.key;
    return { sessionId: `agy:${id}`, provider: "agy", coverageHint: "metadata_only" };
  }
  if (agent.source === "codex-app") {
    const id = agent.app?.id?.trim();
    return id
      ? { sessionId: `codex:${id}`, provider: "codex", coverageHint: "eligible" }
      : { sessionId: null, provider: "codex", coverageHint: "unmatched" };
  }
  if (agent.source === "claude-app") {
    const cliId = agent.app?.cliSessionId?.trim();
    return cliId
      ? { sessionId: `claude:${cliId}`, provider: "claude", coverageHint: "eligible" }
      : { sessionId: null, provider: "claude", coverageHint: "unmatched" };
  }
  if (agent.source === "herdr") {
    const sid = agent.herdr?.agentSession?.trim();
    if (agent.kind === "agy") {
      return { sessionId: sid ? `agy:${sid}` : null, provider: "agy", coverageHint: sid ? "eligible" : "unmatched" };
    }
    if (agent.kind === "codex") {
      return sid
        ? { sessionId: `codex:${sid}`, provider: "codex", coverageHint: "eligible" }
        : { sessionId: null, provider: "codex", coverageHint: "unmatched" };
    }
    if (agent.kind === "claude") {
      return sid
        ? { sessionId: `claude:${sid}`, provider: "claude", coverageHint: "eligible" }
        : { sessionId: null, provider: "claude", coverageHint: "unmatched" };
    }
  }
  return { sessionId: null, provider: "other", coverageHint: "unmatched" };
}

/**
 * Resolves explicit session joins across all agents, marking any duplicate sessionId claims
 * across distinct non-stopped agents as `ambiguous` instead of silently picking one.
 */
export function resolveAgentSessionJoins(
  agents: readonly AgentView[],
): Map<string, { sessionId: string | null; coverage: Exclude<TranscriptCoverage, "indexed"> | "eligible" }> {
  const counts = new Map<string, number>();
  const raw = new Map<string, ExplicitSessionJoin>();
  for (const agent of agents) {
    const j = resolveExplicitTranscriptSession(agent);
    raw.set(agent.key, j);
    if (j.coverageHint === "eligible" && j.sessionId && !agent.stopped) {
      counts.set(j.sessionId, (counts.get(j.sessionId) ?? 0) + 1);
    }
  }
  const out = new Map<string, { sessionId: string | null; coverage: Exclude<TranscriptCoverage, "indexed"> | "eligible" }>();
  for (const agent of agents) {
    const j = raw.get(agent.key)!;
    if (j.coverageHint === "metadata_only") {
      out.set(agent.key, { sessionId: j.sessionId, coverage: "metadata_only" });
    } else if (j.coverageHint === "unmatched" || !j.sessionId) {
      out.set(agent.key, { sessionId: null, coverage: "unmatched" });
    } else if (!agent.stopped && (counts.get(j.sessionId) ?? 0) > 1) {
      out.set(agent.key, { sessionId: j.sessionId, coverage: "ambiguous" });
    } else {
      out.set(agent.key, { sessionId: j.sessionId, coverage: "eligible" });
    }
  }
  return out;
}

export interface RollupAttention {
  state: AttentionState;
  unreadCount: number;
  newCount: number;
  /** Displayed (sessionId, displayedHighWaterSeq) pairs for safe bulk Mark-as-read. */
  markReadItems: MarkReadItem[];
}

function mergeState(unreadCount: number, newCount: number): AttentionState {
  if (unreadCount > 0) return "unread";
  if (newCount > 0) return "new";
  return "clear";
}

function collectMarkItems(sessions: Iterable<SessionAttentionView>): RollupAttention {
  let unreadCount = 0;
  let newCount = 0;
  const bySid = new Map<string, MarkReadItem>();
  for (const s of sessions) {
    if (s.coverage !== "indexed") continue;
    unreadCount += s.unreadCount;
    if (s.hasNew) newCount += 1;
    if (s.unreadCount > 0 || s.hasNew) {
      const prev = bySid.get(s.sessionId);
      if (!prev || s.latestAssistantSeq > prev.displayedHighWaterSeq) {
        bySid.set(s.sessionId, {
          sessionId: s.sessionId,
          displayedHighWaterSeq: s.latestAssistantSeq,
          ...(s.latestAssistantUid ? { displayedHighWaterUid: s.latestAssistantUid } : {}),
          markSeenNew: true,
        });
      }
    }
  }
  return {
    state: mergeState(unreadCount, newCount),
    unreadCount,
    newCount,
    markReadItems: [...bySid.values()],
  };
}

/**
 * Computes canonical red-before-blue attention rollup for every idea and workstream.
 * Strictly walks visible canonical parent->child idea descendants and linked agents;
 * NEVER walks M5 `ideaLinks` collab edges.
 */
export function computeCanonicalAttentionRollups(
  workstreams: readonly WorkstreamView[],
  ideas: readonly IdeaView[],
  agents: readonly AgentView[],
  triage: AttentionTriageSnapshot | undefined,
): {
  byIdeaId: Map<string, RollupAttention>;
  byWorkstreamId: Map<string, RollupAttention>;
  allMarkReadItems: MarkReadItem[];
} {
  const byIdeaId = new Map<string, RollupAttention>();
  const byWorkstreamId = new Map<string, RollupAttention>();
  if (!triage) {
    return { byIdeaId, byWorkstreamId, allMarkReadItems: [] };
  }

  const wsIds = new Set(workstreams.map((w) => w.id));
  const ideaById = new Map<string, IdeaView>();
  const childrenByParent = new Map<string, string[]>();
  for (const idea of ideas) {
    if (!wsIds.has(idea.workstreamId)) continue;
    ideaById.set(idea.id, idea);
  }
  for (const idea of ideaById.values()) {
    const parent = idea.parentId && ideaById.has(idea.parentId) && idea.parentId !== idea.id ? idea.parentId : idea.workstreamId;
    const list = childrenByParent.get(parent) ?? [];
    list.push(idea.id);
    childrenByParent.set(parent, list);
  }

  // Direct sessions attached to each node (workstream id or idea id).
  const directSessionsByNode = new Map<string, Map<string, SessionAttentionView>>();
  const addDirect = (nodeId: string, view: SessionAttentionView) => {
    let m = directSessionsByNode.get(nodeId);
    if (!m) {
      m = new Map();
      directSessionsByNode.set(nodeId, m);
    }
    m.set(view.sessionId, view);
  };

  const agentById = new Map<string, AgentView>();
  for (const a of agents) {
    if (a.id) agentById.set(a.id, a);
    const att = triage.byAgentKey[a.key];
    if (!att) continue;
    if (a.ideaId && (ideaById.has(a.ideaId) || wsIds.has(a.ideaId))) {
      addDirect(a.ideaId, att);
    }
  }
  // Workstream top-level threads & coordinator attach to the workstream root.
  for (const ws of workstreams) {
    const rootAgentIds = new Set<string>(ws.threadIds ?? []);
    if (ws.mainId) rootAgentIds.add(ws.mainId);
    if (ws.coordinatorId) rootAgentIds.add(ws.coordinatorId);
    for (const aid of rootAgentIds) {
      const a = agentById.get(aid);
      if (!a) continue;
      const att = triage.byAgentKey[a.key];
      if (att) addDirect(ws.id, att);
    }
  }

  // Recursive canonical subtree gather (cycle-safe, never touches ideaLinks).
  const subtreeCache = new Map<string, Map<string, SessionAttentionView>>();
  const gatherSubtree = (nodeId: string, visiting = new Set<string>()): Map<string, SessionAttentionView> => {
    const cached = subtreeCache.get(nodeId);
    if (cached) return cached;
    const merged = new Map<string, SessionAttentionView>();
    if (visiting.has(nodeId)) return merged;
    visiting.add(nodeId);
    const direct = directSessionsByNode.get(nodeId);
    if (direct) {
      for (const [sid, s] of direct) merged.set(sid, s);
    }
    for (const childId of childrenByParent.get(nodeId) ?? []) {
      for (const [sid, s] of gatherSubtree(childId, visiting)) merged.set(sid, s);
    }
    visiting.delete(nodeId);
    subtreeCache.set(nodeId, merged);
    return merged;
  };

  for (const idea of ideaById.values()) {
    byIdeaId.set(idea.id, collectMarkItems(gatherSubtree(idea.id).values()));
  }
  for (const ws of workstreams) {
    byWorkstreamId.set(ws.id, collectMarkItems(gatherSubtree(ws.id).values()));
  }

  const allMarkReadItems = collectMarkItems(Object.values(triage.bySessionId)).markReadItems;
  return { byIdeaId, byWorkstreamId, allMarkReadItems };
}

/** What Search & Triage covers: idea chats only (the default in the page) or every indexed session. */
export type TriageScope = "ideas" | "all";

/**
 * Agent ids of the idea chats: each workstream's Main and its linked idea threads.
 * Workers also carry an ideaId, so ideaId alone does not mark an idea chat.
 */
export function ideaChatAgentIds(workstreams: readonly WorkstreamView[]): Set<string> {
  const ids = new Set<string>();
  for (const ws of workstreams) {
    if (ws.mainId) ids.add(ws.mainId);
    for (const tid of ws.threadIds ?? []) ids.add(tid);
  }
  return ids;
}

/** Agent keys of the idea chats among the given agents. */
export function ideaChatAgentKeys(agents: readonly AgentView[], workstreams: readonly WorkstreamView[]): Set<string> {
  const ids = ideaChatAgentIds(workstreams);
  const keys = new Set<string>();
  for (const a of agents) {
    if (a.id && ids.has(a.id)) keys.add(a.key);
  }
  return keys;
}

export interface ScopedTriage extends RollupAttention {
  /** Sessions in scope (any coverage), unsorted. */
  sessions: SessionAttentionView[];
}

/**
 * Sessions of the triage snapshot in the given scope, with their unread and new totals and the
 * displayed high-water items for a safe bulk Mark-as-read of exactly those sessions.
 */
export function scopeTriageSessions(
  triage: AttentionTriageSnapshot | undefined,
  agents: readonly AgentView[],
  workstreams: readonly WorkstreamView[],
  scope: TriageScope,
): ScopedTriage {
  const all = triage ? Object.values(triage.bySessionId) : [];
  let sessions = all;
  if (scope === "ideas") {
    const keys = ideaChatAgentKeys(agents, workstreams);
    sessions = all.filter((s) => s.agentKey !== null && keys.has(s.agentKey));
  }
  return { ...collectMarkItems(sessions), sessions };
}

/**
 * Clears stale attention and working flags for a cached full-triage session omitted by the current
 * slim wire snapshot. The server omits a `bySessionId` entry only when it is clear, idle
 * (`!turnInProgress`), and unreferenced by `byAgentKey`, so retaining the row during a pending
 * refetch or retry must never preserve a stale Working dot or unread/new counts.
 */
function clearOmittedSession(att: SessionAttentionView): SessionAttentionView {
  if (
    att.state === "clear" &&
    att.unreadCount === 0 &&
    !att.hasNew &&
    !att.turnInProgress &&
    !att.unseenAssistant
  ) {
    return att;
  }
  return {
    ...att,
    state: "clear",
    unreadCount: 0,
    hasNew: false,
    turnInProgress: false,
    ...(att.unseenAssistant !== undefined ? { unseenAssistant: false } : {}),
  };
}

/**
 * Records any `bySessionId` entries present in `live` into `cached` while "All sessions" is open,
 * so a newly indexed session introduced by SSE alone stays visible (with stale flags cleared by
 * `triageForScope`) if it clears before the next `GET /api/triage` response arrives.
 * Returns `cached` unchanged when `live` adds no new session IDs.
 */
export function retainLiveSessions(
  cached: AttentionTriageSnapshot | null,
  live: AttentionTriageSnapshot | undefined,
): AttentionTriageSnapshot | null {
  if (!live) return cached;
  const liveEntries = Object.entries(live.bySessionId);
  if (liveEntries.length === 0) return cached;
  if (!cached) {
    return { ...live, bySessionId: { ...live.bySessionId } };
  }
  let missing = false;
  for (const [sid] of liveEntries) {
    if (!(sid in cached.bySessionId)) {
      missing = true;
      break;
    }
  }
  if (!missing) return cached;
  return { ...cached, bySessionId: { ...cached.bySessionId, ...live.bySessionId } };
}

/**
 * Triage for the Search & Triage list. The live snapshot carries a slim `bySessionId`
 * (server/snapshotWire.ts). "All sessions" lists every indexed session, so it adds the sessions of
 * the full triage (`GET /api/triage`) once fetched. The live entry wins when both have a session.
 * A session the full triage holds stays listed when the live triage has since dropped it (for
 * example unread-to-clear or working-to-idle), with stale attention and working flags cleared so
 * no row disappears or shows stale status while a newer fetch is pending.
 * Everything except `bySessionId` comes from the live triage.
 */
export function triageForScope(
  live: AttentionTriageSnapshot | undefined,
  full: AttentionTriageSnapshot | null,
  scope: TriageScope,
): AttentionTriageSnapshot | undefined {
  if (!live || scope !== "all" || !full) return live;
  const bySessionId: Record<string, SessionAttentionView> = {};
  for (const [sid, att] of Object.entries(full.bySessionId)) {
    bySessionId[sid] = sid in live.bySessionId ? live.bySessionId[sid]! : clearOmittedSession(att);
  }
  for (const [sid, att] of Object.entries(live.bySessionId)) {
    bySessionId[sid] = att;
  }
  return { ...live, bySessionId };
}
