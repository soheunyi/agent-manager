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
 * Clears stale agent-join, attention, and working flags for a cached full-triage session omitted
 * by the current slim wire snapshot. The server omits a `bySessionId` entry only when it is clear,
 * idle (`!turnInProgress`), and unreferenced by `byAgentKey` (`agentKey: null`), so retaining the
 * row during a pending refetch or retry must never preserve an old agent title/status or Working dot.
 */
function clearOmittedSession(att: SessionAttentionView): SessionAttentionView {
  if (
    att.agentKey === null &&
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
    agentKey: null,
    state: "clear",
    unreadCount: 0,
    hasNew: false,
    turnInProgress: false,
    turn: undefined,
    ...(att.unseenAssistant !== undefined ? { unseenAssistant: false } : {}),
  };
}

function sameSessionAttention(a: SessionAttentionView, b: SessionAttentionView): boolean {
  return (
    a === b ||
    (a.sessionId === b.sessionId &&
      a.agentKey === b.agentKey &&
      a.coverage === b.coverage &&
      a.unreadCount === b.unreadCount &&
      a.hasNew === b.hasNew &&
      a.state === b.state &&
      a.latestAssistantSeq === b.latestAssistantSeq &&
      a.latestAssistantUid === b.latestAssistantUid &&
      a.humanSeenSeq === b.humanSeenSeq &&
      a.freshnessAt === b.freshnessAt &&
      a.latestAssistantAt === b.latestAssistantAt &&
      a.latestTurnRole === b.latestTurnRole &&
      a.latestTurnAt === b.latestTurnAt &&
      a.effectiveSeenAt === b.effectiveSeenAt &&
      a.unseenAssistant === b.unseenAssistant &&
      a.turnInProgress === b.turnInProgress &&
      a.turn?.state === b.turn?.state &&
      a.turn?.at === b.turn?.at)
  );
}

function isNewerSessionMetadata(candidate: SessionAttentionView, baseline: SessionAttentionView): boolean {
  return (
    (candidate.freshnessAt ?? 0) > (baseline.freshnessAt ?? 0) ||
    (candidate.latestTurnAt ?? 0) > (baseline.latestTurnAt ?? 0) ||
    (candidate.latestAssistantAt ?? 0) > (baseline.latestAssistantAt ?? 0) ||
    candidate.latestAssistantSeq > baseline.latestAssistantSeq ||
    candidate.humanSeenSeq > baseline.humanSeenSeq ||
    (candidate.effectiveSeenAt ?? 0) > (baseline.effectiveSeenAt ?? 0)
  );
}

function sameAgentMap(
  a: Record<string, SessionAttentionView>,
  b: Record<string, SessionAttentionView>,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const av = a[key];
    const bv = b[key];
    if (!av || !bv || !sameSessionAttention(av, bv)) return false;
  }
  return true;
}

/**
 * Synchronizes `cached` with `live` while "All sessions" is open:
 * - Records new and updated `bySessionId` entries from `live` (calling `onTouched` for each), so
 *   both SSE-introduced sessions and newer live metadata survive if slim SSE later omits them.
 * - Persists `clearOmittedSession` onto cached entries omitted by `live` (calling `onCleared` for
 *   each newly cleared entry), so a subsequent frame without `triage` cannot resurrect obsolete
 *   Working, attention, or `agentKey` flags.
 * - Copies live `byAgentKey` and top-level triage metadata (`revision`, `lastIndexedAt`,
 *   `indexing`, `totalUnread`, `totalNew`) so linked-chat dot resolution (which reads `byAgentKey`)
 *   cannot revert to an older GET state when live triage is temporarily omitted.
 * Returns `cached` unchanged when nothing differs.
 */
export function retainLiveSessions(
  cached: AttentionTriageSnapshot | null,
  live: AttentionTriageSnapshot | undefined,
  onTouched?: (sessionId: string) => void,
  onCleared?: (sessionId: string) => void,
): AttentionTriageSnapshot | null {
  if (!live) return cached;
  const liveEntries = Object.entries(live.bySessionId);
  if (!cached) {
    if (onTouched) {
      for (const [sid] of liveEntries) onTouched(sid);
    }
    return { ...live, bySessionId: { ...live.bySessionId } };
  }
  const touched: string[] = [];
  for (const [sid, att] of liveEntries) {
    const prev = cached.bySessionId[sid];
    if (!prev || !sameSessionAttention(prev, att)) {
      touched.push(sid);
    }
  }
  const cleared: Array<[string, SessionAttentionView]> = [];
  for (const [sid, prev] of Object.entries(cached.bySessionId)) {
    if (sid in live.bySessionId) continue;
    const next = clearOmittedSession(prev);
    if (next !== prev) cleared.push([sid, next]);
  }
  const metaChanged =
    cached.revision !== live.revision ||
    cached.lastIndexedAt !== live.lastIndexedAt ||
    cached.indexing !== live.indexing ||
    cached.totalUnread !== live.totalUnread ||
    cached.totalNew !== live.totalNew ||
    !sameAgentMap(cached.byAgentKey, live.byAgentKey);
  if (touched.length === 0 && cleared.length === 0 && !metaChanged) return cached;
  const bySessionId: Record<string, SessionAttentionView> = { ...cached.bySessionId };
  for (const [sid, next] of cleared) {
    bySessionId[sid] = next;
    onCleared?.(sid);
  }
  for (const [sid, att] of liveEntries) {
    bySessionId[sid] = att;
  }
  if (onTouched) {
    for (const sid of touched) onTouched(sid);
  }
  return { ...live, bySessionId };
}

/**
 * Merges a completed `GET /api/triage` response into the "All sessions" cache using a monotonic
 * request-ticket boundary (`resolvedTicket` vs per-session `observedAtTicket` / `clearedAtTicket`).
 *
 * - Pre-request cached rows (`observedAtTicket < resolvedTicket` or untracked) absent from `fetched`
 *   are discarded, so removed/rebuilt sessions disappear even when GET and SSE revision hashes
 *   differ (for example because SSE includes remembered Herdr focus).
 * - Rows introduced or updated by live SSE while this request was in flight
 *   (`observedAtTicket >= resolvedTicket`) are preserved across a delayed response (retaining
 *   cleared/omitted SSE-only rows, seen updates, and newer live metadata) until a newer GET lands.
 * - Rows present in a delayed `fetched` response that slim SSE already omitted after this request
 *   started (`clearedAtTicket >= resolvedTicket`) have stale Working/attention/agentKey flags
 *   cleared so a delayed GET cannot resurrect them while live triage is absent.
 * - Keeps `byAgentKey` aligned with live SSE (when present) or reconciled with the merged
 *   `bySessionId` (when live triage is absent).
 */
export function mergeFetchedTriage(
  prev: AttentionTriageSnapshot | null,
  fetched: AttentionTriageSnapshot,
  live: AttentionTriageSnapshot | undefined,
  resolvedTicket: number,
  observedAtTicket: ReadonlyMap<string, number>,
  clearedAtTicket?: ReadonlyMap<string, number>,
  lastLiveAtTicket?: number,
  lastLiveSessionIds?: ReadonlySet<string>,
): AttentionTriageSnapshot {
  const bySessionId: Record<string, SessionAttentionView> = { ...fetched.bySessionId };
  if (prev) {
    for (const [sid, att] of Object.entries(prev.bySessionId)) {
      const seenAt = observedAtTicket.get(sid);
      if (seenAt === undefined || seenAt < resolvedTicket) continue;
      const fromFetch = bySessionId[sid];
      if (!fromFetch || !isNewerSessionMetadata(fromFetch, att)) {
        bySessionId[sid] = att;
      }
    }
  }
  if (clearedAtTicket) {
    for (const [sid, clearedAt] of clearedAtTicket) {
      if (clearedAt < resolvedTicket) continue;
      const current = bySessionId[sid];
      if (current && (!live || !(sid in live.bySessionId))) {
        bySessionId[sid] = clearOmittedSession(current);
      }
    }
  }
  if (live) {
    for (const [sid, att] of Object.entries(bySessionId)) {
      if (!(sid in live.bySessionId) || (att.agentKey && live.byAgentKey[att.agentKey]?.sessionId !== sid)) {
        bySessionId[sid] = clearOmittedSession(att);
      }
    }
    for (const [sid, att] of Object.entries(live.bySessionId)) {
      bySessionId[sid] = att;
    }
    return { ...live, bySessionId };
  }
  // Live triage is currently absent: preserve the last coherent live metadata (byAgentKey,
  // lastIndexedAt, indexing, revision) when SSE ran at or after this delayed GET started.
  // Any fetched row absent from that newer slim live snapshot was omitted by slim SSE and must be
  // normalized via clearOmittedSession so stale links/flags are never restored (even when the cache
  // was initially empty during loading).
  const usePrevLiveMeta = Boolean(prev && lastLiveAtTicket !== undefined && lastLiveAtTicket >= resolvedTicket);
  if (usePrevLiveMeta) {
    for (const [sid, att] of Object.entries(bySessionId)) {
      const inNewerLive = lastLiveSessionIds
        ? lastLiveSessionIds.has(sid)
        : (observedAtTicket.get(sid) ?? -1) >= resolvedTicket;
      if (!inNewerLive) {
        bySessionId[sid] = clearOmittedSession(att);
      }
    }
  }
  const metaSource = usePrevLiveMeta ? prev! : fetched;
  const byAgentKey: Record<string, SessionAttentionView> = {};
  for (const [agentKey, att] of Object.entries(metaSource.byAgentKey)) {
    const mergedSession = bySessionId[att.sessionId];
    if (mergedSession) {
      if (mergedSession.agentKey === agentKey) {
        byAgentKey[agentKey] = mergedSession;
      }
    } else {
      byAgentKey[agentKey] = att;
    }
  }
  // Enforce one valid agent join via byAgentKey per row so no two rows can share an agentKey.
  for (const [sid, att] of Object.entries(bySessionId)) {
    if (att.agentKey && byAgentKey[att.agentKey]?.sessionId !== sid) {
      bySessionId[sid] = clearOmittedSession(att);
    }
  }
  let totalUnread = 0;
  let totalNew = 0;
  for (const att of Object.values(bySessionId)) {
    totalUnread += att.unreadCount;
    if (att.hasNew) totalNew += 1;
  }
  return {
    ...metaSource,
    byAgentKey,
    bySessionId,
    totalUnread,
    totalNew,
  };
}

/**
 * Triage for the Search & Triage list. The live snapshot carries a slim `bySessionId`
 * (server/snapshotWire.ts). "All sessions" lists every indexed session, so it adds the sessions of
 * the full triage (`GET /api/triage`) once fetched. When the live snapshot omits `triage` (for
 * example during temporary transcript cache contention), "All sessions" preserves the fetched full
 * triage instead of hiding rows. When both are present, the live entry wins and rows omitted by
 * the slim live snapshot stay listed with stale attention and working flags cleared.
 */
export function triageForScope(
  live: AttentionTriageSnapshot | undefined,
  full: AttentionTriageSnapshot | null,
  scope: TriageScope,
): AttentionTriageSnapshot | undefined {
  if (scope !== "all") return live;
  if (!full) return live;
  if (!live) return full;
  const bySessionId: Record<string, SessionAttentionView> = {};
  for (const [sid, att] of Object.entries(full.bySessionId)) {
    bySessionId[sid] = sid in live.bySessionId ? live.bySessionId[sid]! : clearOmittedSession(att);
  }
  for (const [sid, att] of Object.entries(live.bySessionId)) {
    bySessionId[sid] = att;
  }
  return { ...live, bySessionId };
}
