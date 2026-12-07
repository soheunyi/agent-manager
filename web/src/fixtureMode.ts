// Fail-closed fixture-only runtime for M1a preview and browser tests.
// When fixture mode is active, all API calls resolve in memory and zero requests reach live endpoints.

import type {
  AgentPatch,
  AttentionState,
  AttentionTriageSnapshot,
  BoardEnsureRequest,
  BoardMessageView,
  BoardReadView,
  BoardSeatInput,
  BoardSeatView,
  BoardTopicCreateRequest,
  BoardTopicDetailView,
  BoardTopicView,
  BoardUserMessageRequest,
  EdgeActivityResponse,
  ExperimentLogKind,
  ExperimentLogMetricsResponse,
  ExperimentLogSourceView,
  ExperimentLogTailResponse,
  ExperimentRunRootView,
  FindingView,
  IdeaDetail,
  IdeaLinkStatus,
  IdeaLinkView,
  IdeaStatus,
  IdeaView,
  MarkReadRequest,
  MessageDetailView,
  MessageView,
  RouterDeliveryState,
  RouterFindRequest,
  RouterFindResponse,
  RouterSendRequest,
  RouterSendResponse,
  RouterStatusResponse,
  SessionAttentionView,
  PeerDeliveryMode,
  PeerEdgeCountSummary,
  PeerEdgeCursorView,
  PeerEdgeMarkReadRequest,
  PeerEdgeMarkReadResponse,
  PeerEdgeRelationship,
  PeerEdgeSummaryView,
  PeerExchangeContinueRequest,
  PeerExchangeContinueResponse,
  PeerExchangeView,
  PeerHeldSummaryView,
  PeerSendRequest,
  PeerSendResponse,
  PeerWakeOutcome,
  PhoneCredentialCreateRequest,
  PhoneCredentialCreateResponse,
  PhoneCredentialRevokeResponse,
  PhoneCredentialView,
  PhoneStatusView,
  RegisterExperimentLogRequest,
  NotificationChannel,
  NotificationDeliveriesResponse,
  NotificationDeliveryStatus,
  NotificationDeliveryView,
  NotificationStatusView,
  Snapshot,
  TodoCreateRequest,
  TodoDeleteRequest,
  TodoMoveRequest,
  TodoOwnerKind,
  TodoPatchRequest,
  TodoSummaryView,
  TodoUndoRequest,
  TodoUndoResult,
  TodoView,
  TranscriptHistoryResponse,
  TranscriptMessageView,
  TranscriptSearchHit,
  TranscriptSearchResponse,
  WorkstreamPeerEdgesResponse,
  WorkstreamExperimentLogsResponse,
  WorkstreamTodosView,
} from "../../shared/types.ts";
import { buildPhoneHandoffGuide, buildPhoneSetupInstructions } from "../../shared/phoneProjection.ts";
import {
  BOARD_PRESET_ROLES,
  EXPERIMENT_LOG_BOUNDS,
  EXPERIMENT_LOG_KINDS,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_DELIVERY_STATUSES,
  PEER_WAKE_LIMIT,
  TODO_UNDO_LIMIT,
} from "../../shared/types.ts";
import { parseMetricsJsonl } from "../../shared/experimentMetrics.ts";
import { ideaChatAgentIds, resolveAgentSessionJoins } from "../../shared/triage.ts";
import { listEligibleRouterDestinations, scoreRouterCandidates } from "../../shared/router.ts";
import type { TimelineResponse } from "../../shared/timeline.ts";
import { loadFixtureDataset, type FixtureDataset } from "./fixtures/m1aFixtures.ts";

export interface CapturedWrite {
  at: number;
  method: string;
  path: string;
  body: unknown;
}

export interface FixtureInitResult {
  active: boolean;
  error: string | null;
  store: FixtureStore | null;
}

export function validateFixtureDataset(raw: unknown): raw is FixtureDataset {
  if (!raw || typeof raw !== "object") return false;
  const d = raw as Partial<FixtureDataset>;
  if (typeof d.name !== "string" || !d.name.trim()) return false;
  if (!d.snapshot || typeof d.snapshot !== "object") return false;
  if (typeof d.snapshot.generatedAt !== "number") return false;
  if (!Array.isArray(d.snapshot.agents) || !Array.isArray(d.snapshot.health)) return false;
  if (!Array.isArray(d.snapshot.workstreams) || !Array.isArray(d.snapshot.ideas)) return false;
  if (!d.details || typeof d.details !== "object") return false;
  if (!d.findings || typeof d.findings !== "object") return false;
  if (!d.messages || typeof d.messages !== "object") return false;
  if (!d.outputs || typeof d.outputs !== "object") return false;
  if (!d.timeline || typeof d.timeline !== "object" || typeof d.timeline.since !== "number") return false;
  if (!d.boards || typeof d.boards !== "object") return false;
  if (!d.boardTopics || typeof d.boardTopics !== "object") return false;
  return true;
}

function parseFixtureExpectedRevision(body: unknown, searchParams: URLSearchParams): number | undefined {
  let bodyRev: number | undefined;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const raw = (body as Record<string, unknown>).expectedRevision;
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
        throw new Error("expectedRevision must be a positive integer");
      }
      bodyRev = raw;
    }
  }
  let queryRev: number | undefined;
  const qRaw = searchParams.get("expectedRevision");
  if (qRaw !== null) {
    if (!/^[1-9]\d*$/.test(qRaw)) {
      throw new Error("expectedRevision must be a positive integer");
    }
    const n = Number(qRaw);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new Error("expectedRevision must be a positive integer");
    }
    queryRev = n;
  }
  if (bodyRev !== undefined && queryRev !== undefined && bodyRev !== queryRev) {
    throw new Error("conflicting expectedRevision values");
  }
  return bodyRev ?? queryRev;
}

interface FixtureUndoEntry {
  seq: number;
  workstreamId: string;
  restore: TodoView[];
  removeIds: string[];
}

interface FixtureWakeChain {
  exchangeId: string;
  workstreamId: string;
  wakeCount: number;
  totalWakes: number;
  wakeLimit: number;
  pausedRevision: number;
  createdAt: number;
  updatedAt: number;
}

function stableHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `v1:${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function canonicalFixtureEdgeKey(a: string, b: string): string {
  const ca = a.trim();
  const cb = b.trim();
  if (!ca || !cb || ca === cb || ca.includes("::") || cb.includes("::")) {
    throw new Error("two distinct endpoint IDs are required for a peer edge");
  }
  return ca < cb ? `${ca}::${cb}` : `${cb}::${ca}`;
}

function parseFixtureEdgeKey(raw: string): { edgeKey: string; aId: string; bId: string } {
  const parts = raw.trim().split("::");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) {
    throw new Error("edgeKey must be two distinct IDs separated by '::'");
  }
  const [aId, bId] = parts[0] < parts[1] ? [parts[0], parts[1]] : [parts[1], parts[0]];
  return { edgeKey: `${aId}::${bId}`, aId, bId };
}

function countFixtureUnread(
  exchangesAsc: readonly PeerExchangeView[],
  cursor: PeerEdgeCursorView | null,
): number {
  if (exchangesAsc.length === 0) return 0;
  if (!cursor) return exchangesAsc.length;
  const cursorIdx = cursor.lastExchangeId
    ? exchangesAsc.findIndex((e) => e.id === cursor.lastExchangeId)
    : -1;
  let unread = 0;
  for (let i = 0; i < exchangesAsc.length; i++) {
    const ex = exchangesAsc[i]!;
    if (cursorIdx >= 0) {
      if (i > cursorIdx && ex.createdAt >= cursor.lastReadAt) unread++;
      else if (ex.createdAt > cursor.lastReadAt) unread++;
    } else if (ex.createdAt > cursor.lastReadAt) {
      unread++;
    }
  }
  return unread;
}

export class FixtureStore {
  readonly datasetName: string;
  readonly capturedWrites: CapturedWrite[] = [];
  private snapshot: Snapshot;
  private details: Record<string, IdeaDetail>;
  private findings: Record<string, FindingView[]>;
  private messages: Record<string, MessageView[]>;
  private outputs: Record<string, string>;
  private timeline: TimelineResponse;
  private boards: Record<string, BoardReadView>;
  private boardTopics: Record<string, BoardTopicDetailView>;
  private todos: TodoView[];
  private transcripts: TranscriptMessageView[];
  private readCursors: Map<string, { humanSeenNew: boolean; humanSeenSeq: number }>;
  private peerExchanges: PeerExchangeView[];
  private peerEdgeCursors: Record<string, PeerEdgeCursorView>;
  private notificationDeliveries: NotificationDeliveryView[] = [];
  private peerWakeChains: Record<string, FixtureWakeChain> = {};
  private routerSends = new Map<string, RouterSendResponse>();
  private undoStack: FixtureUndoEntry[] = [];
  private nextUndoSeq = 1;
  private phoneCredentials: PhoneCredentialView[] = [];
  private experimentRoots: ExperimentRunRootView[] = [];
  private experimentLogSources: ExperimentLogSourceView[] = [];
  private experimentLogContents: Record<string, string> = {};
  private listeners = new Set<(snapshot: Snapshot) => void>();
  private nextId = 1;

  constructor(dataset: FixtureDataset) {
    if (!validateFixtureDataset(dataset)) {
      throw new Error("Fixture mode failed closed: invalid fixture dataset");
    }
    this.datasetName = dataset.name;
    const cloned = structuredClone(dataset);
    this.snapshot = cloned.snapshot;
    this.details = cloned.details;
    this.findings = cloned.findings;
    this.messages = cloned.messages;
    this.outputs = cloned.outputs;
    this.timeline = cloned.timeline;
    this.boards = cloned.boards;
    this.boardTopics = cloned.boardTopics;
    this.todos = cloned.todos ?? [];
    this.transcripts = cloned.transcripts ?? [];
    this.readCursors = new Map(Object.entries(cloned.readCursors ?? {}));
    this.peerExchanges = cloned.peerExchanges ?? [];
    this.peerEdgeCursors = Object.fromEntries((cloned.peerEdgeCursors ?? []).map((c) => [c.edgeKey, c]));
    this.seedExperimentLogs();
    this.syncTodoCounts();
    this.syncPeerEdgeCounts();
    this.syncTriage();
  }

  private buildTriageSnapshot(): AttentionTriageSnapshot {
    const bySessionId: Record<string, SessionAttentionView> = {};
    const latestUserAtBySession = new Map<string, number>();
    const latestAssistantAtBySession = new Map<string, number>();
    const latestTurnBySession = new Map<string, { role: "user" | "assistant"; at: number; seq: number }>();

    for (const m of this.transcripts) {
      const cur = bySessionId[m.sessionId] ?? {
        sessionId: m.sessionId,
        agentKey: null,
        coverage: "indexed" as const,
        unreadCount: 0,
        hasNew: false,
        state: "clear" as AttentionState,
        latestAssistantSeq: 0,
        humanSeenSeq: this.readCursors.get(m.sessionId)?.humanSeenSeq ?? 0,
        freshnessAt: null,
      };
      if (m.role === "assistant") {
        if (m.seq > cur.latestAssistantSeq) cur.latestAssistantSeq = m.seq;
        if (m.seq > cur.humanSeenSeq) cur.unreadCount += 1;
        if (m.at > (latestAssistantAtBySession.get(m.sessionId) ?? 0)) {
          latestAssistantAtBySession.set(m.sessionId, m.at);
        }
      } else if (m.role === "user") {
        const trimmed = m.body.trimStart();
        if (
          !trimmed.startsWith("[Agent Manager]") &&
          !trimmed.startsWith("[agent-manager]") &&
          !trimmed.startsWith("<cross-session") &&
          !trimmed.startsWith("<system-reminder") &&
          !trimmed.startsWith("Another Claude session") &&
          m.at > (latestUserAtBySession.get(m.sessionId) ?? 0)
        ) {
          latestUserAtBySession.set(m.sessionId, m.at);
        }
      }
      const prevTurn = latestTurnBySession.get(m.sessionId);
      if (!prevTurn || m.at > prevTurn.at || (m.at === prevTurn.at && m.seq > prevTurn.seq)) {
        latestTurnBySession.set(m.sessionId, { role: m.role, at: m.at, seq: m.seq });
      }
      if (!cur.freshnessAt || m.at > cur.freshnessAt) cur.freshnessAt = m.at;
      const cursor = this.readCursors.get(m.sessionId);
      cur.hasNew = cursor ? !cursor.humanSeenNew : true;
      cur.state = cur.unreadCount > 0 ? "unread" : cur.hasNew ? "new" : "clear";
      bySessionId[m.sessionId] = cur;
    }

    for (const [sid, s] of Object.entries(bySessionId)) {
      const latestAssistantAt = latestAssistantAtBySession.get(sid) ?? 0;
      const latestTurn = latestTurnBySession.get(sid);
      const userAt = latestUserAtBySession.get(sid) ?? 0;
      s.latestAssistantAt = latestAssistantAt > 0 ? latestAssistantAt : null;
      s.latestTurnRole = latestTurn?.role ?? null;
      s.latestTurnAt = latestTurn ? latestTurn.at : null;
      s.effectiveSeenAt = userAt;
      s.unseenAssistant = s.unreadCount > 0 && (latestAssistantAt === 0 || latestAssistantAt > userAt);
      s.turnInProgress = latestTurn?.role === "user";
    }

    const joins = resolveAgentSessionJoins(this.snapshot.agents);
    const byAgentKey: Record<string, SessionAttentionView> = {};
    for (const a of this.snapshot.agents) {
      const j = joins.get(a.key)!;
      if (j.coverage === "eligible" && j.sessionId && bySessionId[j.sessionId]) {
        const s = bySessionId[j.sessionId]!;
        s.agentKey = a.key;
        if (a.source === "agy-app" || a.kind === "agy") {
          s.unseenAssistant = false;
          s.turnInProgress = false;
        } else if (a.source === "herdr") {
          s.turnInProgress = a.status === "working";
          if (a.status === "idle") s.unseenAssistant = false;
        }
        byAgentKey[a.key] = s;
      } else {
        byAgentKey[a.key] = {
          sessionId: j.sessionId ?? `unmatched:${a.key}`,
          agentKey: a.key,
          coverage: j.coverage === "eligible" ? "unmatched" : j.coverage,
          unreadCount: 0,
          hasNew: false,
          state: "clear",
          latestAssistantSeq: 0,
          humanSeenSeq: 0,
          freshnessAt: a.lastActivityAt,
          latestAssistantAt: null,
          latestTurnRole: null,
          latestTurnAt: null,
          effectiveSeenAt: 0,
          unseenAssistant: a.source === "herdr" && a.kind !== "agy" && a.status === "done",
          turnInProgress: a.source === "herdr" && a.kind !== "agy" && a.status === "working",
        };
      }
    }

    let totalUnread = 0;
    let totalNew = 0;
    const parts: string[] = [];
    for (const sid of Object.keys(bySessionId).sort()) {
      const s = bySessionId[sid]!;
      totalUnread += s.unreadCount;
      if (s.hasNew) totalNew += 1;
      parts.push(
        `${sid}:${s.latestAssistantSeq}:${s.humanSeenSeq}:${s.hasNew ? 1 : 0}:${s.unreadCount}:${s.unseenAssistant ? 1 : 0}:${s.turnInProgress ? 1 : 0}`,
      );
    }
    return {
      revision: stableHash(parts.join("|")),
      lastIndexedAt: this.snapshot.generatedAt,
      indexing: false,
      byAgentKey,
      bySessionId,
      totalUnread,
      totalNew,
    };
  }

  private syncTriage(): void {
    this.snapshot.triage = this.buildTriageSnapshot();
  }

  private seedExperimentLogs(): void {
    const now = this.snapshot.generatedAt || Date.now();
    const workstreams = this.snapshot.workstreams ?? [];
    for (let i = 0; i < workstreams.length; i++) {
      const ws = workstreams[i]!;
      this.experimentRoots.push({
        rootId: "local-runs",
        workstreamId: ws.id,
        hostId: "local",
        label: "Local runs",
        enabled: true,
      });
      if (i === 0) {
        const wsIdea = (this.snapshot.ideas ?? []).find((idea) => idea.workstreamId === ws.id);
        const textId = `11111111-1111-4111-8111-${String(i + 1).padStart(12, "0")}`;
        const metricsId = `22222222-2222-4222-8222-${String(i + 1).padStart(12, "0")}`;
        this.experimentLogSources.push(
          {
            sourceId: textId,
            workstreamId: ws.id,
            ideaId: wsIdea?.id ?? null,
            hostId: "local",
            rootId: "local-runs",
            relPath: "exp-01/train.log",
            kind: "text",
            label: "exp-01 train.log",
            createdAt: now - 600_000,
            updatedAt: now - 600_000,
            createdBy: "user",
          },
          {
            sourceId: metricsId,
            workstreamId: ws.id,
            ideaId: wsIdea?.id ?? null,
            hostId: "local",
            rootId: "local-runs",
            relPath: "exp-01/metrics.jsonl",
            kind: "metrics_jsonl",
            label: "exp-01 metrics.jsonl",
            createdAt: now - 590_000,
            updatedAt: now - 590_000,
            createdBy: "user",
          },
        );
        this.experimentLogContents[textId] =
          "[00:00:01] init seed=42 batch_size=32\n" +
          "[00:00:12] step=10 loss=1.4210 acc=0.58\n" +
          "[00:00:24] step=20 loss=0.8920 acc=0.79\n";
        this.experimentLogContents[metricsId] =
          JSON.stringify({
            runId: "exp-01",
            attempt: 1,
            step: 10,
            timestamp: now - 120_000,
            metrics: { loss: 1.421, acc: 0.58 },
            units: { loss: "nll", acc: "ratio" },
          }) +
          "\n" +
          JSON.stringify({
            runId: "exp-01",
            attempt: 1,
            step: 20,
            timestamp: now - 60_000,
            metrics: { loss: 0.892, acc: 0.79 },
            units: { loss: "nll", acc: "ratio" },
          }) +
          "\n";
      }
    }
  }

  private ownerExistsInWorkstream(wsId: string, ownerId: string, ownerKind: TodoOwnerKind): boolean {
    if (ownerKind === "workstream") {
      return ownerId === wsId && (this.snapshot.workstreams ?? []).some((w) => w.id === wsId);
    }
    return (this.snapshot.ideas ?? []).some((i) => i.id === ownerId && i.workstreamId === wsId);
  }

  private liveWorkstreamTodos(wsId: string): TodoView[] {
    return this.todos
      .filter((t) => t.workstreamId === wsId && this.ownerExistsInWorkstream(wsId, t.ownerId, t.ownerKind))
      .sort(
        (a, b) =>
          a.ownerKind.localeCompare(b.ownerKind) ||
          a.ownerId.localeCompare(b.ownerId) ||
          Number(a.completed) - Number(b.completed) ||
          a.position - b.position ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      );
  }

  private workstreamTodoState(wsId: string): WorkstreamTodosView {
    const rows = this.liveWorkstreamTodos(wsId);
    const stack = this.undoStack.filter((u) => u.workstreamId === wsId);
    const undoHeadSeq = stack.length > 0 ? stack[stack.length - 1]!.seq : null;
    const revision = stableHash(
      JSON.stringify({
        ws: wsId,
        head: undoHeadSeq,
        rows: rows.map((r) => [r.id, r.ownerKind, r.ownerId, r.completed ? 1 : 0, r.position, r.revision, r.body]),
      }),
    );
    return {
      workstreamId: wsId,
      revision,
      undoHeadSeq,
      undoCount: stack.length,
      todos: structuredClone(rows),
    };
  }

  private syncTodoCounts(): void {
    const counts: Record<string, TodoSummaryView> = {};
    for (const ws of this.snapshot.workstreams ?? []) {
      const state = this.workstreamTodoState(ws.id);
      counts[ws.id] = {
        open: state.todos.filter((t) => !t.completed).length,
        total: state.todos.length,
        revision: state.revision,
      };
    }
    this.snapshot.todoCounts = counts;
  }

  private syncPeerEdgeCounts(): void {
    const byWsEdge = new Map<string, Map<string, PeerExchangeView[]>>();
    for (const ex of this.peerExchanges) {
      let wsMap = byWsEdge.get(ex.workstreamId);
      if (!wsMap) {
        wsMap = new Map();
        byWsEdge.set(ex.workstreamId, wsMap);
      }
      const list = wsMap.get(ex.edgeKey) ?? [];
      list.push(ex);
      wsMap.set(ex.edgeKey, list);
    }
    const counts: Record<string, PeerEdgeCountSummary> = {};
    for (const [wsId, edgeMap] of byWsEdge) {
      let total = 0;
      let unread = 0;
      let held = 0;
      for (const [edgeKey, list] of edgeMap) {
        const sorted = [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        total += sorted.length;
        unread += countFixtureUnread(sorted, this.peerEdgeCursors[edgeKey] ?? null);
        for (const item of sorted) if (item.status === "held") held++;
      }
      counts[wsId] = held > 0 ? { total, unread, edges: edgeMap.size, held } : { total, unread, edges: edgeMap.size };
    }
    this.snapshot.peerEdgeCounts = counts;
    const heldSummaries = this.listFixtureHeldExchanges();
    if (heldSummaries.length > 0) {
      this.snapshot.peerHeldExchanges = heldSummaries;
    } else {
      delete this.snapshot.peerHeldExchanges;
    }
  }

  private listFixtureHeldExchanges(workstreamId?: string, edgeKey?: string): PeerHeldSummaryView[] {
    return this.peerExchanges
      .filter(
        (ex) =>
          ex.status === "held" &&
          Boolean(ex.exchangeId) &&
          (!workstreamId || ex.workstreamId === workstreamId) &&
          (!edgeKey || ex.edgeKey === edgeKey),
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((ex) => {
        const chain = ex.exchangeId ? this.peerWakeChains[ex.exchangeId] : undefined;
        return {
          id: ex.id,
          exchangeId: ex.exchangeId!,
          workstreamId: ex.workstreamId,
          edgeKey: ex.edgeKey,
          fromIdeaId: ex.fromIdeaId,
          toIdeaId: ex.toIdeaId,
          fromIdeaName: ex.fromIdeaName,
          toIdeaName: ex.toIdeaName,
          toAgentId: ex.toAgentId,
          wakeCount: chain?.wakeCount ?? ex.wakeCount ?? PEER_WAKE_LIMIT,
          wakeLimit: chain?.wakeLimit ?? ex.wakeLimit ?? PEER_WAKE_LIMIT,
          pausedRevision: chain?.pausedRevision ?? ex.pausedRevision ?? 1,
          createdAt: ex.createdAt,
        };
      });
  }

  private hydrateFixtureExchange(ex: PeerExchangeView): PeerExchangeView {
    const chain = ex.exchangeId ? this.peerWakeChains[ex.exchangeId] : undefined;
    if (!chain) return ex;
    return {
      ...ex,
      wakeCount: chain.wakeCount,
      wakeLimit: chain.wakeLimit,
      pausedRevision: ex.status === "held" ? chain.pausedRevision : (ex.pausedRevision ?? null),
    };
  }

  private inspectFixtureEdge(aId: string, bId: string): {
    workstreamId: string | null;
    aCurrentName: string | null;
    bCurrentName: string | null;
    currentRelationship: PeerEdgeRelationship | null;
    currentLinkStatus: IdeaLinkStatus | "canonical" | "detached" | null;
    currentLinkRevision: number | null;
    linkId: string | null;
  } {
    const resolveNode = (id: string) => {
      const idea = (this.snapshot.ideas ?? []).find((i) => i.id === id);
      if (idea) return { workstreamId: idea.workstreamId, name: idea.name, idea };
      const ws = (this.snapshot.workstreams ?? []).find((w) => w.id === id);
      if (ws) return { workstreamId: ws.id, name: ws.name, idea: null };
      return null;
    };
    const nodeA = resolveNode(aId);
    const nodeB = resolveNode(bId);
    const aCurrentName = nodeA?.name ?? null;
    const bCurrentName = nodeB?.name ?? null;
    if (!nodeA || !nodeB || nodeA.workstreamId !== nodeB.workstreamId) {
      return {
        workstreamId: nodeA?.workstreamId ?? nodeB?.workstreamId ?? null,
        aCurrentName,
        bCurrentName,
        currentRelationship: null,
        currentLinkStatus: "detached",
        currentLinkRevision: null,
        linkId: null,
      };
    }
    const wsId = nodeA.workstreamId;
    const isParentChild =
      (nodeA.idea === null && nodeB.idea !== null && nodeB.idea.parentId === null) ||
      (nodeB.idea === null && nodeA.idea !== null && nodeA.idea.parentId === null) ||
      (nodeA.idea !== null && nodeB.idea !== null && (nodeA.idea.parentId === bId || nodeB.idea.parentId === aId));
    if (isParentChild) {
      return {
        workstreamId: wsId,
        aCurrentName,
        bCurrentName,
        currentRelationship: nodeA.idea === null || nodeB.idea?.parentId === aId ? "child" : "parent",
        currentLinkStatus: "canonical",
        currentLinkRevision: null,
        linkId: null,
      };
    }
    const [ca, cb] = aId < bId ? [aId, bId] : [bId, aId];
    const link = (this.snapshot.ideaLinks ?? []).find((l) => l.ideaAId === ca && l.ideaBId === cb);
    if (link) {
      return {
        workstreamId: wsId,
        aCurrentName,
        bCurrentName,
        currentRelationship: "collab",
        currentLinkStatus: link.status,
        currentLinkRevision: link.revision,
        linkId: link.id,
      };
    }
    return {
      workstreamId: wsId,
      aCurrentName,
      bCurrentName,
      currentRelationship: null,
      currentLinkStatus: "detached",
      currentLinkRevision: null,
      linkId: null,
    };
  }

  private fixturePeerDigest(wsId: string): string {
    const rows = this.peerExchanges.filter((e) => e.workstreamId === wsId);
    const edges = new Set(rows.map((e) => e.edgeKey)).size;
    const wakes = rows.filter((e) => e.wake && e.status !== "held").length;
    const held = rows.filter((e) => e.status === "held").length;
    if (wakes === 0 && held === 0) {
      return `${rows.length} passive peer ${rows.length === 1 ? "update" : "updates"} across ${edges} ${edges === 1 ? "edge" : "edges"} (0 wakes)`;
    }
    const heldSuffix = held > 0 ? `, ${held} held` : "";
    return `${rows.length} peer ${rows.length === 1 ? "update" : "updates"} across ${edges} ${edges === 1 ? "edge" : "edges"} (${wakes} ${wakes === 1 ? "wake" : "wakes"}${heldSuffix})`;
  }

  private pushUndoEntry(wsId: string, restore: TodoView[], removeIds: string[]): void {
    if (restore.length === 0 && removeIds.length === 0) return;
    this.undoStack.push({
      seq: this.nextUndoSeq++,
      workstreamId: wsId,
      restore: structuredClone(restore),
      removeIds: [...removeIds],
    });
    const wsEntries = this.undoStack.filter((u) => u.workstreamId === wsId);
    if (wsEntries.length > TODO_UNDO_LIMIT) {
      const dropSeqs = new Set(wsEntries.slice(0, wsEntries.length - TODO_UNDO_LIMIT).map((u) => u.seq));
      this.undoStack = this.undoStack.filter((u) => !dropSeqs.has(u.seq));
    }
  }

  private cleanupIdeaTodos(ideaId: string): void {
    const removedIds = new Set(
      this.todos.filter((t) => t.ownerKind === "idea" && t.ownerId === ideaId).map((t) => t.id),
    );
    this.todos = this.todos.filter((t) => !(t.ownerKind === "idea" && t.ownerId === ideaId));
    this.undoStack = this.undoStack
      .map((u) => ({
        ...u,
        restore: u.restore.filter((r) => !(r.ownerKind === "idea" && r.ownerId === ideaId)),
        removeIds: u.removeIds.filter((id) => !removedIds.has(id)),
      }))
      .filter((u) => u.restore.length > 0 || u.removeIds.length > 0);
    this.syncTodoCounts();
  }

  /** Simulates another tab editing a workstream's to-dos without pushing a reload (for stale-tab 409 browser tests). */
  simulateExternalTodoEdit(wsId: string, body = "External tab edit"): WorkstreamTodosView {
    const now = Date.now();
    const openRoot = this.todos.filter((t) => t.workstreamId === wsId && t.ownerKind === "workstream" && !t.completed);
    const created: TodoView = {
      id: this.uid("todo-ext"),
      workstreamId: wsId,
      ownerId: wsId,
      ownerKind: "workstream",
      body,
      completed: false,
      position: openRoot.reduce((m, t) => Math.max(m, t.position), 0) + 1,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.todos.push(created);
    this.pushUndoEntry(wsId, [], [created.id]);
    return this.workstreamTodoState(wsId);
  }

  getSnapshot(): Snapshot {
    return structuredClone(this.snapshot);
  }

  subscribe(listener: (snapshot: Snapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Simulates an SSE snapshot refresh without losing UI selection, focus, or unsent drafts. */
  pushRefresh(mutator?: (snap: Snapshot) => void): Snapshot {
    const next = structuredClone(this.snapshot);
    next.generatedAt = Date.now();
    mutator?.(next);
    this.snapshot = next;
    this.emit();
    return this.getSnapshot();
  }

  private emit(): void {
    const copy = this.getSnapshot();
    for (const listener of this.listeners) listener(copy);
  }

  private recordWrite(method: string, path: string, body: unknown): void {
    this.capturedWrites.push({ at: Date.now(), method, path, body: body === undefined ? null : structuredClone(body) });
  }

  private uid(prefix: string): string {
    return `${prefix}-fixture-${this.nextId++}`;
  }

  async request<T>(method: string, rawPath: string, body?: unknown): Promise<T> {
    const url = new URL(rawPath, "http://fixture.invalid");
    const pathname = url.pathname;
    if (method !== "GET") this.recordWrite(method, rawPath, body);

    // Timeline
    if (method === "GET" && pathname === "/api/timeline") {
      const hours = Number(url.searchParams.get("hours") ?? "24") || 24;
      const until = this.snapshot.generatedAt;
      const since = until - hours * 3600 * 1000;
      return structuredClone({ ...this.timeline, since, until }) as T;
    }

    // M3: Read-only push notification status & delivery log (all channels disabled by default in fixture mode)
    if (pathname === "/api/notifications/status" || pathname === "/api/notifications/deliveries") {
      if (method !== "GET") {
        throw new Error("notification endpoints are read-only");
      }
      if (pathname === "/api/notifications/status") {
        const counts = {
          pending: 0,
          delivered: 0,
          failed: 0,
          suppressed: 0,
          recovered: 0,
          total: this.notificationDeliveries.length,
        };
        for (const d of this.notificationDeliveries) counts[d.status] += 1;
        const status: NotificationStatusView = {
          enabled: false,
          privacy: {
            pushEnabled: false,
            includeTitles: false,
            redactedByDefault: true,
            clickAction: "navigate_only",
          },
          channels: [
            {
              channel: "telegram",
              enabled: false,
              configured: false,
              outbound: true,
              cooldownMs: 60_000,
              lastAttemptAt: null,
              lastDeliveredAt: null,
              lastError: null,
              reason: "disabled by default (fixture mode never sends outbound notifications)",
            },
            {
              channel: "webhook",
              enabled: false,
              configured: false,
              outbound: true,
              cooldownMs: 60_000,
              lastAttemptAt: null,
              lastDeliveredAt: null,
              lastError: null,
              reason: "disabled by default (fixture mode never sends outbound notifications)",
            },
            {
              channel: "macos",
              enabled: false,
              configured: false,
              outbound: false,
              cooldownMs: 60_000,
              lastAttemptAt: null,
              lastDeliveredAt: null,
              lastError: null,
              reason: "disabled by default (set AM_MACOS_NOTIFICATIONS=1)",
            },
          ],
          counts,
          activeEpisodes: this.notificationDeliveries.filter((d) => d.active).length,
          updatedAt: this.snapshot.generatedAt,
        };
        return structuredClone(status) as T;
      }
      const rawLimit = url.searchParams.get("limit");
      let limit = 50;
      if (rawLimit !== null && rawLimit.trim() !== "") {
        const n = Number(rawLimit);
        if (!Number.isInteger(n) || n < 1 || n > 200) {
          throw new Error("limit must be an integer between 1 and 200");
        }
        limit = n;
      }
      const rawChannel = url.searchParams.get("channel")?.trim();
      if (rawChannel && !(NOTIFICATION_CHANNELS as readonly string[]).includes(rawChannel)) {
        throw new Error("channel must be telegram, webhook, or macos");
      }
      const rawStatus = url.searchParams.get("status")?.trim();
      if (rawStatus && !(NOTIFICATION_DELIVERY_STATUSES as readonly string[]).includes(rawStatus)) {
        throw new Error("status must be pending, delivered, failed, suppressed, or recovered");
      }
      const filtered = this.notificationDeliveries
        .filter((d) => (!rawChannel || d.channel === (rawChannel as NotificationChannel)))
        .filter((d) => (!rawStatus || d.status === (rawStatus as NotificationDeliveryStatus)))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
      const out: NotificationDeliveriesResponse = {
        deliveries: filtered.slice(0, limit),
        total: filtered.length,
      };
      return structuredClone(out) as T;
    }

    // One message by number (the link in the inbox notice).
    const messageMatch = pathname.match(/^\/api\/messages\/(\d+)$/);
    if (method === "GET" && messageMatch) {
      const id = Number(messageMatch[1]);
      for (const [toAgentId, list] of Object.entries(this.messages)) {
        const message = list.find((m) => m.id === id);
        if (!message) continue;
        const title = (agentId: string) => this.snapshot.agents.find((a) => a.id === agentId)?.title ?? agentId.slice(0, 8);
        const from = message.fromAgentId ? title(message.fromAgentId) : message.via === "web" ? "the user" : "the Agent Manager";
        const out: MessageDetailView = { message, toAgentId, from, to: title(toAgentId) };
        return structuredClone(out) as T;
      }
      throw new Error("no message has that number");
    }

    // Agents
    const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)(?:\/(output|messages|open|prompt))?$/);
    if (agentMatch) {
      const agentId = decodeURIComponent(agentMatch[1]!);
      const sub = agentMatch[2];
      const agent = this.snapshot.agents.find((a) => a.id === agentId);
      if (!agent) throw new Error(`Fixture agent not found: ${agentId}`);
      if (method === "PATCH" && !sub) {
        const patch = (body ?? {}) as AgentPatch;
        if (patch.roleNote !== undefined) agent.roleNote = patch.roleNote;
        if (patch.task !== undefined) {
          agent.task = patch.task ? { text: patch.task, at: Date.now(), by: "user" } : undefined;
        }
        if (patch.ideaId !== undefined) {
          agent.ideaId = patch.ideaId ?? undefined;
        }
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (method === "GET" && sub === "output") {
        return { text: this.outputs[agentId] ?? "[fixture] No terminal output recorded." } as T;
      }
      if (method === "GET" && sub === "messages") {
        return structuredClone(this.messages[agentId] ?? []) as T;
      }
      if (method === "POST" && sub === "open") {
        return { opened: `[fixture] ${agent.title}` } as T;
      }
      if (method === "POST" && sub === "prompt") {
        const text = String((body as { text?: unknown } | undefined)?.text ?? "");
        const msg: MessageView = {
          id: 1000 + this.nextId++,
          fromAgentId: null,
          text,
          sentAt: Date.now(),
          via: "web",
          outcome: agent.herdr ? "submitted" : "queued",
          error: null,
          readAt: null,
        };
        this.messages[agentId] = [...(this.messages[agentId] ?? []), msg];
        return structuredClone(msg) as T;
      }
    }

    // Workstreams
    if (method === "POST" && pathname === "/api/workstreams") {
      const { name, mainAgentId } = (body ?? {}) as { name?: string; mainAgentId?: string | null };
      const trimmed = String(name ?? "").trim();
      if (!trimmed) throw new Error("Workstream name is required");
      const id = this.uid("ws");
      const ws = {
        id,
        name: trimmed,
        mainId: mainAgentId ?? null,
        threadIds: mainAgentId ? [mainAgentId] : [],
        coordinatorId: null,
      };
      this.snapshot.workstreams = [...(this.snapshot.workstreams ?? []), ws];
      this.snapshot.generatedAt = Date.now();
      this.emit();
      return { id, name: trimmed } as T;
    }
    const wsMatch = pathname.match(/^\/api\/workstreams\/([^/]+)(?:\/(threads|coordinator|main-handoff|board)(?:\/([^/]+))?)?$/);
    if (wsMatch) {
      const wsId = decodeURIComponent(wsMatch[1]!);
      const sub = wsMatch[2];
      const sub2 = wsMatch[3] ? decodeURIComponent(wsMatch[3]) : undefined;
      const ws = (this.snapshot.workstreams ?? []).find((w) => w.id === wsId);
      if (!ws) throw new Error(`Fixture workstream not found: ${wsId}`);

      if (!sub && method === "PATCH") {
        const patch = (body ?? {}) as { name?: string; mainAgentId?: string | null; coordinatorId?: string | null };
        if (patch.name !== undefined) ws.name = patch.name;
        if (patch.mainAgentId !== undefined) {
          ws.mainId = patch.mainAgentId;
          if (patch.mainAgentId && !ws.threadIds.includes(patch.mainAgentId)) ws.threadIds.push(patch.mainAgentId);
        }
        if (patch.coordinatorId !== undefined) ws.coordinatorId = patch.coordinatorId;
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (!sub && method === "DELETE") {
        this.snapshot.workstreams = (this.snapshot.workstreams ?? []).filter((w) => w.id !== wsId);
        this.snapshot.ideas = (this.snapshot.ideas ?? []).filter((i) => i.workstreamId !== wsId);
        this.snapshot.ideaLinks = (this.snapshot.ideaLinks ?? []).filter((l) => l.workstreamId !== wsId);
        this.todos = this.todos.filter((t) => t.workstreamId !== wsId);
        this.undoStack = this.undoStack.filter((u) => u.workstreamId !== wsId);
        this.peerExchanges = this.peerExchanges.filter((e) => e.workstreamId !== wsId);
        for (const [k, c] of Object.entries(this.peerEdgeCursors)) {
          if (c.workstreamId === wsId) delete this.peerEdgeCursors[k];
        }
        const removedSources = this.experimentLogSources.filter((s) => s.workstreamId === wsId);
        for (const s of removedSources) delete this.experimentLogContents[s.sourceId];
        this.experimentLogSources = this.experimentLogSources.filter((s) => s.workstreamId !== wsId);
        this.experimentRoots = this.experimentRoots.filter((r) => r.workstreamId !== wsId);
        for (const [k, ch] of Object.entries(this.peerWakeChains)) {
          if (ch.workstreamId === wsId) delete this.peerWakeChains[k];
        }
        this.syncTodoCounts();
        this.syncPeerEdgeCounts();
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (sub === "threads" && method === "POST") {
        const agentId = String((body as { agentId?: unknown } | undefined)?.agentId ?? "");
        if (agentId && !ws.threadIds.includes(agentId)) ws.threadIds.push(agentId);
        if (!ws.mainId && agentId) ws.mainId = agentId;
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (sub === "threads" && sub2 && method === "DELETE") {
        ws.threadIds = ws.threadIds.filter((t) => t !== sub2);
        if (ws.mainId === sub2) ws.mainId = ws.threadIds[0] ?? null;
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (sub === "coordinator" && sub2 === "rotate" && method === "POST") {
        const reason = String((body as { reason?: unknown } | undefined)?.reason ?? "manual rotation");
        return {
          rotated: `[fixture] simulated coordinator rotation for ${ws.name} (${reason})`,
          pane: "w1:p1",
          reason,
          handoffLines: 6,
        } as T;
      }
      if (sub === "coordinator" && method === "POST") {
        const kind = String((body as { kind?: unknown } | undefined)?.kind ?? "claude");
        return { opened: `[fixture] simulated ${kind} coordinator for ${ws.name}` } as T;
      }
      if (sub === "main-handoff" && method === "GET") {
        const main = ws.mainId ? this.snapshot.agents.find((a) => a.id === ws.mainId) : null;
        return {
          workstreamId: ws.id,
          workstreamName: ws.name,
          mainTitle: main?.title ?? null,
          handoff: `# Main Handoff: ${ws.name}\n\n[fixture] Ready to paste into a new Main chat.`,
          turnCount: 0,
          generatedAt: Date.now(),
        } as T;
      }
      if (sub === "board" && !sub2 && method === "GET") {
        const existing = this.boards[wsId];
        if (existing) return structuredClone(existing) as T;
        const empty: BoardReadView = {
          board: null,
          workstreamId: wsId,
          presets: BOARD_PRESET_ROLES,
          seats: [],
          topics: [],
          activeTopic: null,
          messages: [],
          thoughts: [],
          activeRound: null,
          openRequests: [],
          roundRequests: [],
        };
        return empty as T;
      }
      if (sub === "board" && !sub2 && method === "POST") {
        const req = (body ?? {}) as BoardEnsureRequest;
        const now = Date.now();
        const boardId = this.uid("board");
        const seats: BoardSeatView[] = (req.seedPresets ? BOARD_PRESET_ROLES : []).map((preset, idx) => ({
          id: this.uid("seat"),
          boardId,
          workstreamId: wsId,
          name: preset.name,
          label: preset.label,
          roleText: preset.roleText,
          kind: preset.defaultKind,
          model: null,
          paneId: null,
          agentId: null,
          position: idx,
          active: true,
          state: "unstarted",
          lastSeenMessageId: null,
          lastRepliedAt: null,
          createdAt: now,
          updatedAt: now,
        }));
        const created: BoardReadView = {
          board: { id: boardId, workstreamId: wsId, createdAt: now, updatedAt: now },
          workstreamId: wsId,
          presets: BOARD_PRESET_ROLES,
          seats,
          topics: [],
          activeTopic: null,
          messages: [],
          thoughts: [],
          activeRound: null,
          openRequests: [],
          roundRequests: [],
        };
        this.boards[wsId] = created;
        return structuredClone(created) as T;
      }
      if (sub === "board" && sub2 === "seats" && method === "POST") {
        const seatIn = (body ?? {}) as BoardSeatInput;
        const board = this.boards[wsId];
        if (!board?.board) throw new Error("Board not initialized");
        const now = Date.now();
        const seat: BoardSeatView = {
          id: this.uid("seat"),
          boardId: board.board.id,
          workstreamId: wsId,
          name: seatIn.name,
          label: seatIn.label ?? seatIn.name,
          roleText: seatIn.roleText ?? "",
          kind: seatIn.kind,
          model: seatIn.model ?? null,
          paneId: null,
          agentId: null,
          position: board.seats.length,
          active: true,
          state: "unstarted",
          lastSeenMessageId: null,
          lastRepliedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        board.seats.push(seat);
        return structuredClone(seat) as T;
      }
      if (sub === "board" && sub2 === "topics" && method === "POST") {
        const req = (body ?? {}) as BoardTopicCreateRequest;
        const board = this.boards[wsId];
        if (!board?.board) throw new Error("Board not initialized");
        const now = Date.now();
        const topic: BoardTopicView = {
          id: this.uid("topic"),
          boardId: board.board.id,
          workstreamId: wsId,
          title: req.title,
          mode: req.mode ?? "around",
          flowState: "waiting_user",
          activeRoundId: null,
          activeSeatId: null,
          chainCount: 0,
          archived: false,
          createdAt: now,
          updatedAt: now,
          lastMessageAt: null,
          messageCount: 0,
        };
        board.topics.push(topic);
        board.activeTopic = topic;
        this.boardTopics[topic.id] = {
          board: board.board,
          topic,
          seats: board.seats,
          messages: [],
          thoughts: [],
          activeRound: null,
          openRequests: [],
          roundRequests: [],
          rounds: [],
        };
        return structuredClone(topic) as T;
      }
    }

    // Board seats / topics
    const boardSeatStart = pathname.match(/^\/api\/board\/seats\/([^/]+)\/start$/);
    if (boardSeatStart && method === "POST") {
      const seatId = decodeURIComponent(boardSeatStart[1]!);
      for (const b of Object.values(this.boards)) {
        const seat = b.seats.find((s) => s.id === seatId);
        if (seat) {
          seat.state = "idle";
          return { seat: structuredClone(seat), paneId: "w1:p9", agentId: null, message: "[fixture] Seat started" } as T;
        }
      }
      throw new Error(`Fixture seat not found: ${seatId}`);
    }
    const boardTopicMatch = pathname.match(/^\/api\/board\/topics\/([^/]+)(?:\/(messages))?$/);
    if (boardTopicMatch) {
      const topicId = decodeURIComponent(boardTopicMatch[1]!);
      const sub = boardTopicMatch[2];
      const detail = this.boardTopics[topicId];
      if (!detail) throw new Error(`Fixture topic not found: ${topicId}`);
      if (!sub && method === "GET") return structuredClone(detail) as T;
      if (sub === "messages" && method === "POST") {
        const req = (body ?? {}) as BoardUserMessageRequest;
        const msg: BoardMessageView = {
          id: this.uid("bmsg"),
          boardId: detail.board.id,
          topicId,
          roundId: null,
          requestId: null,
          speakerType: "user",
          seatId: null,
          seatName: null,
          seatLabel: null,
          text: req.text,
          kind: "say",
          stance: null,
          replyToMessageId: req.replyToMessageId ?? null,
          askedSeatIds: [],
          createdAt: Date.now(),
        };
        detail.messages.push(msg);
        detail.topic.messageCount = detail.messages.length;
        detail.topic.lastMessageAt = msg.createdAt;
        return structuredClone({ message: msg, topic: detail.topic }) as T;
      }
    }

    // Ideas
    if (method === "POST" && pathname === "/api/ideas") {
      const { parent, name, description = "" } = (body ?? {}) as { parent?: string; name?: string; description?: string };
      const trimmed = String(name ?? "").trim();
      if (!trimmed) throw new Error("Idea name is required");
      const allIdeas = this.snapshot.ideas ?? [];
      const parentIdea = allIdeas.find((i) => i.id === parent);
      const ws = parentIdea
        ? (this.snapshot.workstreams ?? []).find((w) => w.id === parentIdea.workstreamId)
        : (this.snapshot.workstreams ?? []).find((w) => w.id === parent);
      if (!ws) throw new Error(`Fixture parent not found: ${String(parent)}`);
      const id = this.uid("idea");
      const created: IdeaView = {
        id,
        workstreamId: ws.id,
        parentId: parentIdea ? parentIdea.id : null,
        name: trimmed,
        description,
        status: "open",
        pending: null,
        latestFinding: null,
        rationale: null,
        pendingReason: null,
        proposedBy: null,
        proposedAt: null,
        hasPlan: false,
      };
      this.snapshot.ideas = [...allIdeas, created];
      this.snapshot.generatedAt = Date.now();
      this.emit();
      return { id } as T;
    }

    const ideaMatch = pathname.match(/^\/api\/ideas\/([^/]+)(?:\/(resolve|send|findings))?$/);
    if (ideaMatch) {
      const id = decodeURIComponent(ideaMatch[1]!);
      const sub = ideaMatch[2];
      const allIdeas = this.snapshot.ideas ?? [];
      const idea = allIdeas.find((i) => i.id === id);

      if (sub === "findings" && method === "GET") {
        return structuredClone(this.findings[id] ?? []) as T;
      }
      if (sub === "send" && method === "POST") {
        const msg: MessageView = {
          id: 2000 + this.nextId++,
          fromAgentId: null,
          text: `[fixture] Sent idea ${id} to coordinator`,
          sentAt: Date.now(),
          via: "web",
          outcome: "submitted",
          error: null,
          readAt: null,
        };
        return msg as T;
      }
      if (!idea) throw new Error(`Fixture idea not found: ${id}`);

      if (!sub && method === "GET") {
        return structuredClone(
          this.details[id] ?? {
            id: idea.id,
            name: idea.name,
            description: idea.description,
            rationale: idea.rationale,
            plan: null,
            pendingReason: idea.pendingReason,
            proposedBy: idea.proposedBy,
            proposedAt: idea.proposedAt,
          },
        ) as T;
      }
      if (!sub && method === "PATCH") {
        const patch = (body ?? {}) as { name?: string; description?: string; status?: IdeaStatus };
        if (patch.name !== undefined && patch.name.trim()) idea.name = patch.name.trim();
        if (patch.description !== undefined) idea.description = patch.description;
        if (patch.status !== undefined) idea.status = patch.status;
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (!sub && method === "DELETE") {
        if (allIdeas.some((child) => child.parentId === id)) {
          throw new Error("Delete or move sub-ideas before deleting this idea");
        }
        this.snapshot.ideas = allIdeas.filter((i) => i.id !== id);
        this.snapshot.ideaLinks = (this.snapshot.ideaLinks ?? []).filter((l) => l.ideaAId !== id && l.ideaBId !== id);
        for (const src of this.experimentLogSources) {
          if (src.ideaId === id) src.ideaId = null;
        }
        this.cleanupIdeaTodos(id);
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (sub === "resolve" && method === "POST") {
        const { accept, expect } = (body ?? {}) as { accept?: boolean; expect?: string };
        if (expect && idea.pending !== expect) {
          throw new Error(`Proposal changed before resolution (expected ${expect}, saw ${String(idea.pending)})`);
        }
        if (accept) {
          if (idea.pending === "done") idea.status = "done";
          else if (idea.pending === "dropped") idea.status = "dropped";
          idea.pending = null;
          idea.pendingReason = null;
        } else if (idea.pending === "new") {
          this.snapshot.ideas = allIdeas.filter((i) => i.id !== id);
          this.snapshot.ideaLinks = (this.snapshot.ideaLinks ?? []).filter((l) => l.ideaAId !== id && l.ideaBId !== id);
          for (const src of this.experimentLogSources) {
            if (src.ideaId === id) src.ideaId = null;
          }
          this.cleanupIdeaTodos(id);
        } else {
          idea.pending = null;
          idea.pendingReason = null;
        }
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
    }

    // Idea collab links (M5a)
    if (pathname === "/api/idea-links") {
      const links = this.snapshot.ideaLinks ?? [];
      if (method === "GET") {
        const wsId = url.searchParams.get("workstreamId");
        return structuredClone(wsId ? links.filter((l) => l.workstreamId === wsId) : links) as T;
      }
      if (method === "POST") {
        const { ideaA, ideaB, rationale } = (body ?? {}) as { ideaA?: string; ideaB?: string; rationale?: string };
        if (!ideaA || !ideaB || ideaA === ideaB) throw new Error("Two distinct ideas are required");
        const allIdeas = this.snapshot.ideas ?? [];
        const aRow = allIdeas.find((i) => i.id === ideaA);
        const bRow = allIdeas.find((i) => i.id === ideaB);
        if (!aRow || !bRow) throw new Error("Unknown idea");
        if (aRow.workstreamId !== bRow.workstreamId) throw new Error("Collab links must connect ideas in the same workstream");
        const [ca, cb] = ideaA < ideaB ? [ideaA, ideaB] : [ideaB, ideaA];
        const existing = links.find((l) => l.ideaAId === ca && l.ideaBId === cb);
        const now = Date.now();
        if (existing) {
          if (existing.status !== "approved") {
            existing.status = "approved";
            existing.approvedBy = "user";
            existing.approvedAt = now;
            existing.revokedBy = null;
            existing.revokedAt = null;
            if (rationale?.trim()) existing.rationale = rationale.trim();
            existing.revision += 1;
          }
          this.snapshot.generatedAt = now;
          this.emit();
          return structuredClone({ link: existing, created: false }) as T;
        }
        const created: IdeaLinkView = {
          id: this.uid("link"),
          workstreamId: aRow.workstreamId,
          ideaAId: ca,
          ideaBId: cb,
          status: "approved",
          rationale: rationale?.trim() || null,
          proposedBy: null,
          proposedAt: null,
          approvedBy: "user",
          approvedAt: now,
          revokedBy: null,
          revokedAt: null,
          revision: 1,
        };
        this.snapshot.ideaLinks = [...links, created];
        this.snapshot.generatedAt = now;
        this.emit();
        return structuredClone({ link: created, created: true }) as T;
      }
    }
    const linkMatch = pathname.match(/^\/api\/idea-links\/([^/]+)(?:\/(approve|revoke))?$/);
    if (linkMatch) {
      const id = decodeURIComponent(linkMatch[1]!);
      const op = linkMatch[2];
      const links = this.snapshot.ideaLinks ?? [];
      const link = links.find((l) => l.id === id);
      const now = Date.now();
      if (!op && method === "DELETE") {
        if (body && typeof body === "object" && !Array.isArray(body) && (body as Record<string, unknown>).expectedRevision === null) {
          throw new Error("expectedRevision must be a positive integer");
        }
        const expectedRevision = parseFixtureExpectedRevision(body, url.searchParams);
        if (expectedRevision === undefined) {
          throw new Error("expectedRevision is required");
        }
        if (!link) throw new Error(`Fixture idea link not found: ${id}`);
        if (link.revision !== expectedRevision) {
          throw new Error("idea link changed since the page showed it; look again");
        }
        if (link.status !== "revoked") {
          throw new Error("only revoked idea links can be removed");
        }
        this.snapshot.ideaLinks = links.filter((l) => l.id !== id);
        this.snapshot.generatedAt = now;
        this.emit();
        return { id } as T;
      }
      if (!link) throw new Error(`Fixture idea link not found: ${id}`);
      if (op === "approve" && method === "POST") {
        const expectedRevision = parseFixtureExpectedRevision(body, url.searchParams);
        if (expectedRevision !== undefined && link.revision !== expectedRevision) {
          throw new Error("idea link changed since the page showed it; look again");
        }
        if (link.status !== "approved") {
          link.status = "approved";
          link.approvedBy = "user";
          link.approvedAt = now;
          link.revokedBy = null;
          link.revokedAt = null;
          link.revision += 1;
        }
        this.snapshot.generatedAt = now;
        this.emit();
        return structuredClone(link) as T;
      }
      if (op === "revoke" && method === "POST") {
        const expectedRevision = parseFixtureExpectedRevision(body, url.searchParams);
        if (expectedRevision !== undefined && link.revision !== expectedRevision) {
          throw new Error("idea link changed since the page showed it; look again");
        }
        if (link.status !== "revoked") {
          link.status = "revoked";
          link.revokedBy = "user";
          link.revokedAt = now;
          link.revision += 1;
        }
        this.snapshot.generatedAt = now;
        this.emit();
        return structuredClone(link) as T;
      }
    }

    // M5b Passive peer mailbox & M5c Auto-wake with durable 6-wake breaker
    if (method === "POST" && pathname === "/api/act/peer-send") {
      const req = (body ?? {}) as Partial<PeerSendRequest>;
      const isWake = req.wake === true;
      let idempotencyKey: string | null = null;
      if (isWake) {
        if (typeof req.idempotencyKey !== "string" || !req.idempotencyKey.trim()) {
          throw new Error("wake: true is not supported without a per-send idempotencyKey");
        }
        idempotencyKey = req.idempotencyKey.trim();
      } else if (req.idempotencyKey !== undefined && req.idempotencyKey !== null) {
        idempotencyKey = String(req.idempotencyKey).trim() || null;
      }

      const senderRef = String(req.actor ?? req.from ?? "").trim();
      const toNodeId = String(req.toIdea ?? req.idea ?? "").trim();
      const text = String(req.text ?? "").trim();
      if (!senderRef) throw new Error("actor (sender agent ref) is required");
      if (!toNodeId) throw new Error("toIdea (target idea ID) is required");
      if (!text) throw new Error("text must be 1 to 20000 characters");

      const actor = this.snapshot.agents.find((a) => a.id === senderRef || a.key === senderRef || a.herdr?.paneId === senderRef);
      if (!actor || actor.stopped) throw new Error(`actor is not in the current snapshot: ${senderRef}`);
      const ws = (this.snapshot.workstreams ?? []).find((w) => w.threadIds.includes(actor.id) || w.mainId === actor.id);
      if (!ws) throw new Error("sender thread is detached or not in a workstream");
      const fromNodeId = ws.mainId === actor.id ? ws.id : (actor.ideaId ?? "");
      if (!fromNodeId) throw new Error("sender thread is detached from its idea");
      if (req.fromIdea && req.fromIdea.trim() !== fromNodeId) {
        throw new Error("fromIdea does not match sender's live linked idea");
      }
      if (fromNodeId === toNodeId) throw new Error("cannot peer-send to the same idea");

      const allIdeas = this.snapshot.ideas ?? [];
      const fromIdea = fromNodeId === ws.id ? null : allIdeas.find((i) => i.id === fromNodeId) ?? null;
      if (fromIdea && fromIdea.pending === "new") throw new Error("sender idea is still waiting for the user's approval");
      const targetIdea = toNodeId === ws.id ? null : allIdeas.find((i) => i.id === toNodeId) ?? null;
      if (toNodeId !== ws.id && !targetIdea) throw new Error("unknown target idea");
      if (targetIdea && targetIdea.workstreamId !== ws.id) throw new Error("cross-workstream peer-send is not allowed");
      if (targetIdea && targetIdea.pending === "new") throw new Error("cannot peer-send to an idea that is still waiting for the user's approval");

      let relationship: PeerEdgeRelationship;
      let linkId: string | null = null;
      let linkRevision: number | null = null;
      if (!fromIdea) {
        if (targetIdea && targetIdea.parentId === null) relationship = "child";
        else throw new Error("target idea is not a direct canonical child of the workstream root");
      } else if ((fromIdea.parentId === null && toNodeId === ws.id) || fromIdea.parentId === toNodeId) {
        relationship = "parent";
      } else if (targetIdea && targetIdea.parentId === fromIdea.id) {
        relationship = "child";
      } else if (!targetIdea) {
        throw new Error("workstream root is not the canonical parent of this idea");
      } else {
        const [ca, cb] = fromIdea.id < targetIdea.id ? [fromIdea.id, targetIdea.id] : [targetIdea.id, fromIdea.id];
        const link = (this.snapshot.ideaLinks ?? []).find((l) => l.ideaAId === ca && l.ideaBId === cb && l.workstreamId === ws.id);
        if (!link) throw new Error("ideas are not linked by a canonical parent-child relationship or an approved collab link");
        if (link.status === "proposed") throw new Error("collab link is pending user approval");
        if (link.status === "revoked") throw new Error("collab link has been revoked");
        relationship = "collab";
        linkId = link.id;
        linkRevision = link.revision;
      }

      const targetCandidates =
        toNodeId === ws.id
          ? this.snapshot.agents.filter((a) => a.id === ws.mainId && !a.stopped)
          : this.snapshot.agents.filter((a) => a.ideaId === toNodeId && ws.threadIds.includes(a.id) && !a.stopped);
      if (targetCandidates.length === 0) throw new Error("target idea has no user-linked thread");
      if (targetCandidates.length > 1) throw new Error("target idea has multiple user-linked threads (ambiguous target)");
      const targetAgent = targetCandidates[0]!;
      const isApp = targetAgent.source === "claude-app" || targetAgent.source === "codex-app" || targetAgent.source === "agy-app";

      // Per-send idempotency replay check
      if (idempotencyKey) {
        const existing = this.peerExchanges.find((e) => e.workstreamId === ws.id && e.idempotencyKey === idempotencyKey);
        if (existing) {
          if (
            existing.wake !== isWake ||
            existing.fromIdeaId !== fromNodeId ||
            existing.toIdeaId !== toNodeId ||
            existing.text !== text
          ) {
            throw new Error("idempotencyKey was already used with a different peer-send payload");
          }
          const chain = existing.exchangeId ? this.peerWakeChains[existing.exchangeId] : undefined;
          const existingMsg =
            existing.messageId !== null
              ? ((this.messages[existing.toAgentId] ?? []).find((m) => m.id === existing.messageId) ?? null)
              : null;
          const replay: PeerSendResponse = {
            exchange: this.hydrateFixtureExchange(existing),
            message: existingMsg,
            wake: isWake,
            ...(isWake
              ? {
                  held: existing.status === "held",
                  exchangeId: existing.exchangeId ?? null,
                  wakeCount: chain?.wakeCount ?? existing.wakeCount ?? 0,
                  wakeLimit: chain?.wakeLimit ?? PEER_WAKE_LIMIT,
                  pausedRevision: chain?.pausedRevision ?? existing.pausedRevision ?? 0,
                  wakeOutcome: existing.wakeOutcome ?? "queued",
                  noticeError: existing.wakeError ?? null,
                  idempotentReplay: true,
                }
              : {}),
          };
          return structuredClone(replay) as T;
        }
      }

      const now = Date.now();

      if (!isWake) {
        let deliveryMode: PeerDeliveryMode;
        if (isApp) {
          deliveryMode = "inbox_queued";
        } else if (targetAgent.herdr) {
          if (req.allowPaneMailbox !== true) {
            throw new Error("target thread runs in a herdr pane; passive peer-send never prompts panes");
          }
          deliveryMode = "pane_mailbox";
        } else {
          throw new Error("target thread has no reachable location");
        }

        let msg: MessageView | null = null;
        if (deliveryMode === "inbox_queued") {
          msg = {
            id: 7100 + this.nextId++,
            fromAgentId: actor.id,
            text,
            sentAt: now,
            via: "peer-mailbox",
            outcome: "queued",
            error: null,
            readAt: null,
          };
          this.messages[targetAgent.id] = [...(this.messages[targetAgent.id] ?? []), msg];
          targetAgent.queued = (targetAgent.queued ?? 0) + 1;
        }
        const exchange: PeerExchangeView = {
          id: this.uid("peer"),
          workstreamId: ws.id,
          edgeKey: canonicalFixtureEdgeKey(fromNodeId, toNodeId),
          relationship,
          linkId,
          linkRevision,
          fromIdeaId: fromNodeId,
          toIdeaId: toNodeId,
          fromAgentId: actor.id,
          toAgentId: targetAgent.id,
          fromIdeaName: fromIdea ? fromIdea.name : ws.name,
          toIdeaName: targetIdea ? targetIdea.name : ws.name,
          text,
          noReply: req.noReply === true,
          wake: false,
          deliveryMode,
          messageId: msg?.id ?? null,
          createdAt: now,
          exchangeId: null,
          idempotencyKey,
          status: "delivered",
          pausedRevision: null,
          wakeOutcome: "none",
          wakeError: null,
          releasedAt: null,
          releasedBy: null,
        };
        this.peerExchanges.push(exchange);
        this.syncPeerEdgeCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        const out: PeerSendResponse = { exchange, message: msg, wake: false };
        return structuredClone(out) as T;
      }

      // M5c auto-wake path (`wake: true` + `idempotencyKey`)
      const deliveryMode: "inbox_queued" | "pane_prompt" = isApp
        ? "inbox_queued"
        : targetAgent.herdr
          ? "pane_prompt"
          : (() => {
              throw new Error("target thread has no reachable location");
            })();

      let chain: FixtureWakeChain | undefined;
      if (req.exchangeId) {
        const candidate = this.peerWakeChains[req.exchangeId.trim()];
        if (!candidate || candidate.workstreamId !== ws.id) {
          throw new Error("unknown exchangeId; exchangeId is server-issued within this workstream");
        }
        chain = candidate;
      } else {
        const activeWake = [...this.peerExchanges]
          .filter(
            (e) =>
              e.workstreamId === ws.id &&
              e.wake &&
              Boolean(e.exchangeId) &&
              (e.status === "delivered" || e.status === "released") &&
              (e.toIdeaId === fromNodeId || e.toAgentId === actor.id),
          )
          .sort((a, b) => (b.releasedAt ?? b.createdAt) - (a.releasedAt ?? a.createdAt));
        let inheritedId = activeWake[0]?.exchangeId ?? null;
        if (!inheritedId) {
          const outbound = [...this.peerExchanges]
            .filter(
              (e) =>
                e.workstreamId === ws.id &&
                e.wake &&
                Boolean(e.exchangeId) &&
                e.fromIdeaId === fromNodeId &&
                e.toIdeaId === toNodeId,
            )
            .sort((a, b) => b.createdAt - a.createdAt);
          inheritedId = outbound[0]?.exchangeId ?? null;
        }
        if (inheritedId) chain = this.peerWakeChains[inheritedId];
        if (!chain) {
          const exchangeId = this.uid("exch");
          chain = {
            exchangeId,
            workstreamId: ws.id,
            wakeCount: 0,
            totalWakes: 0,
            wakeLimit: PEER_WAKE_LIMIT,
            pausedRevision: 0,
            createdAt: now,
            updatedAt: now,
          };
          this.peerWakeChains[exchangeId] = chain;
        }
      }

      if (chain.wakeCount >= chain.wakeLimit) {
        chain.pausedRevision += 1;
        chain.updatedAt = now;
        const exchange: PeerExchangeView = {
          id: this.uid("peer"),
          workstreamId: ws.id,
          edgeKey: canonicalFixtureEdgeKey(fromNodeId, toNodeId),
          relationship,
          linkId,
          linkRevision,
          fromIdeaId: fromNodeId,
          toIdeaId: toNodeId,
          fromAgentId: actor.id,
          toAgentId: targetAgent.id,
          fromIdeaName: fromIdea ? fromIdea.name : ws.name,
          toIdeaName: targetIdea ? targetIdea.name : ws.name,
          text,
          noReply: req.noReply === true,
          wake: true,
          deliveryMode,
          messageId: null,
          createdAt: now,
          exchangeId: chain.exchangeId,
          idempotencyKey,
          status: "held",
          pausedRevision: chain.pausedRevision,
          wakeCount: chain.wakeCount,
          wakeLimit: chain.wakeLimit,
          wakeOutcome: "held",
          wakeError: null,
          releasedAt: null,
          releasedBy: null,
        };
        this.peerExchanges.push(exchange);
        this.syncPeerEdgeCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        const out: PeerSendResponse = {
          exchange,
          message: null,
          wake: true,
          held: true,
          exchangeId: chain.exchangeId,
          wakeCount: chain.wakeCount,
          wakeLimit: chain.wakeLimit,
          pausedRevision: chain.pausedRevision,
          wakeOutcome: "held",
          noticeError: null,
        };
        return structuredClone(out) as T;
      }

      chain.wakeCount += 1;
      chain.totalWakes += 1;
      chain.updatedAt = now;

      let msg: MessageView | null = null;
      let wakeOutcome: PeerWakeOutcome;
      if (deliveryMode === "inbox_queued") {
        msg = {
          id: 7100 + this.nextId++,
          fromAgentId: actor.id,
          text,
          sentAt: now,
          via: "peer-mailbox",
          outcome: "queued",
          error: null,
          readAt: null,
        };
        this.messages[targetAgent.id] = [...(this.messages[targetAgent.id] ?? []), msg];
        targetAgent.queued = (targetAgent.queued ?? 0) + 1;
        wakeOutcome =
          targetAgent.source === "codex-app"
            ? "codex_queued"
            : targetAgent.source === "claude-app"
              ? "claude_delivered"
              : "queued";
      } else {
        msg = {
          id: 7100 + this.nextId++,
          fromAgentId: actor.id,
          text,
          sentAt: now,
          via: "peer-mailbox",
          outcome: "submitted",
          error: null,
          readAt: null,
        };
        this.messages[targetAgent.id] = [...(this.messages[targetAgent.id] ?? []), msg];
        wakeOutcome = "pane_submitted";
      }

      const exchange: PeerExchangeView = {
        id: this.uid("peer"),
        workstreamId: ws.id,
        edgeKey: canonicalFixtureEdgeKey(fromNodeId, toNodeId),
        relationship,
        linkId,
        linkRevision,
        fromIdeaId: fromNodeId,
        toIdeaId: toNodeId,
        fromAgentId: actor.id,
        toAgentId: targetAgent.id,
        fromIdeaName: fromIdea ? fromIdea.name : ws.name,
        toIdeaName: targetIdea ? targetIdea.name : ws.name,
        text,
        noReply: req.noReply === true,
        wake: true,
        deliveryMode,
        messageId: msg?.id ?? null,
        createdAt: now,
        exchangeId: chain.exchangeId,
        idempotencyKey,
        status: "delivered",
        pausedRevision: null,
        wakeCount: chain.wakeCount,
        wakeLimit: chain.wakeLimit,
        wakeOutcome,
        wakeError: null,
        releasedAt: null,
        releasedBy: null,
      };
      this.peerExchanges.push(exchange);
      this.syncPeerEdgeCounts();
      this.snapshot.generatedAt = now;
      this.emit();
      const out: PeerSendResponse = {
        exchange,
        message: msg,
        wake: true,
        held: false,
        exchangeId: chain.exchangeId,
        wakeCount: chain.wakeCount,
        wakeLimit: chain.wakeLimit,
        pausedRevision: chain.pausedRevision,
        wakeOutcome,
        noticeError: null,
      };
      return structuredClone(out) as T;
    }

    // M5c Authenticated human Continue (`POST /api/peer-exchanges/:exchangeId/continue`)
    const continueMatch = pathname.match(/^\/api\/peer-exchanges\/([^/]+)\/continue$/);
    if (continueMatch && method === "POST") {
      const param = decodeURIComponent(continueMatch[1]!).trim();
      if (!param) throw new Error("exchangeId is required");
      const req = (body ?? {}) as Partial<PeerExchangeContinueRequest>;
      if (
        typeof req.expectedPausedRevision !== "number" ||
        !Number.isInteger(req.expectedPausedRevision) ||
        req.expectedPausedRevision < 1
      ) {
        throw new Error("expectedPausedRevision must be a positive integer");
      }

      let bodyRowId: string | null = null;
      if (req.peerExchangeId !== undefined && req.peerExchangeId !== null) {
        if (typeof req.peerExchangeId !== "string" || !req.peerExchangeId.trim()) {
          throw new Error("peerExchangeId must be a non-empty string when supplied");
        }
        bodyRowId = req.peerExchangeId.trim();
      }
      let bodyChainId: string | null = null;
      if (req.exchangeId !== undefined && req.exchangeId !== null) {
        if (typeof req.exchangeId !== "string" || !req.exchangeId.trim()) {
          throw new Error("exchangeId must be a non-empty string when supplied");
        }
        bodyChainId = req.exchangeId.trim();
      }

      const rowByParam = this.peerExchanges.find((e) => e.id === param);
      let chain: FixtureWakeChain | undefined;
      let targetedRowId: string | null = null;

      if (rowByParam) {
        if (!rowByParam.exchangeId) {
          throw new Error("peer exchange is not a held auto-wake exchange");
        }
        chain = this.peerWakeChains[rowByParam.exchangeId];
        if (!chain) throw new Error("unknown peer exchange");
        if (rowByParam.workstreamId !== chain.workstreamId) {
          throw new Error("held peer exchange does not belong to this workstream chain");
        }
        if (bodyRowId && bodyRowId !== rowByParam.id) {
          throw new Error("conflicting peerExchangeId in path and body");
        }
        if (bodyChainId && bodyChainId !== chain.exchangeId) {
          throw new Error("held peer exchange does not belong to the specified exchange chain");
        }
        targetedRowId = rowByParam.id;
      } else {
        chain = this.peerWakeChains[param];
        if (!chain) throw new Error("unknown peer exchange");
        if (bodyChainId && bodyChainId !== chain.exchangeId) {
          throw new Error("conflicting exchangeId in path and body");
        }
        if (bodyRowId) {
          const targetRow = this.peerExchanges.find((e) => e.id === bodyRowId);
          if (!targetRow) throw new Error("unknown peer exchange");
          if (targetRow.exchangeId !== chain.exchangeId || targetRow.workstreamId !== chain.workstreamId) {
            throw new Error("held peer exchange does not belong to the specified exchange chain");
          }
          targetedRowId = targetRow.id;
        }
      }

      if (chain.pausedRevision !== req.expectedPausedRevision) {
        throw new Error(
          `paused revision changed (expected ${req.expectedPausedRevision}, current ${chain.pausedRevision}); refresh and inspect before continuing`,
        );
      }

      let held: PeerExchangeView | undefined;
      if (targetedRowId) {
        held = this.peerExchanges.find(
          (e) =>
            e.id === targetedRowId &&
            e.exchangeId === chain!.exchangeId &&
            e.workstreamId === chain!.workstreamId &&
            e.status === "held",
        );
        if (!held) {
          const existing = this.peerExchanges.find((e) => e.id === targetedRowId);
          if (existing && existing.status === "released") {
            throw new Error("held peer exchange was already released");
          }
          throw new Error("no held peer exchange to continue");
        }
      } else {
        const heldRows = this.peerExchanges
          .filter((e) => e.exchangeId === chain!.exchangeId && e.workstreamId === chain!.workstreamId && e.status === "held")
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        if (heldRows.length === 0) {
          throw new Error("no held peer exchange to continue");
        }
        if (heldRows.length > 1) {
          throw new Error(
            `ambiguous continue: ${heldRows.length} held peer exchanges exist on this chain; specify the held exchange row ID to continue`,
          );
        }
        held = heldRows[0]!;
      }

      // Revalidate live approved edge & live target user-linked thread
      const ws = (this.snapshot.workstreams ?? []).find((w) => w.id === held.workstreamId);
      if (!ws) throw new Error("workstream no longer exists");
      const allIdeas = this.snapshot.ideas ?? [];
      const fromIdea = held.fromIdeaId === ws.id ? null : allIdeas.find((i) => i.id === held.fromIdeaId) ?? null;
      if (held.fromIdeaId !== ws.id && (!fromIdea || fromIdea.workstreamId !== ws.id)) {
        throw new Error("source idea no longer exists in this workstream");
      }
      if (fromIdea && fromIdea.pending === "new") {
        throw new Error("source idea is waiting for the user's approval");
      }
      const targetIdea = held.toIdeaId === ws.id ? null : allIdeas.find((i) => i.id === held.toIdeaId) ?? null;
      if (held.toIdeaId !== ws.id && (!targetIdea || targetIdea.workstreamId !== ws.id)) {
        throw new Error("unknown target idea");
      }
      if (targetIdea && targetIdea.pending === "new") {
        throw new Error("cannot peer-send to an idea that is still waiting for the user's approval");
      }
      const isParentChild =
        (!fromIdea && targetIdea && targetIdea.parentId === null) ||
        (fromIdea && ((fromIdea.parentId === null && held.toIdeaId === ws.id) || fromIdea.parentId === held.toIdeaId)) ||
        (fromIdea && targetIdea && targetIdea.parentId === fromIdea.id);
      if (!isParentChild) {
        if (!fromIdea || !targetIdea) throw new Error("ideas are no longer linked");
        const [ca, cb] = fromIdea.id < targetIdea.id ? [fromIdea.id, targetIdea.id] : [targetIdea.id, fromIdea.id];
        const link = (this.snapshot.ideaLinks ?? []).find((l) => l.ideaAId === ca && l.ideaBId === cb && l.workstreamId === ws.id);
        if (!link) throw new Error("ideas are not linked by a canonical parent-child relationship or an approved collab link");
        if (link.status === "proposed") throw new Error("collab link is pending user approval");
        if (link.status === "revoked") throw new Error("collab link has been revoked");
      }

      const targetCandidates =
        held.toIdeaId === ws.id
          ? this.snapshot.agents.filter((a) => a.id === ws.mainId && !a.stopped)
          : this.snapshot.agents.filter((a) => a.ideaId === held.toIdeaId && ws.threadIds.includes(a.id) && !a.stopped);
      if (targetCandidates.length === 0) throw new Error("target idea has no user-linked thread");
      if (targetCandidates.length > 1) throw new Error("target idea has multiple user-linked threads (ambiguous target)");
      const targetAgent = targetCandidates[0]!;
      if (targetAgent.id !== held.toAgentId) {
        throw new Error("target thread changed while the exchange was held; inspect before continuing");
      }
      const isApp = targetAgent.source === "claude-app" || targetAgent.source === "codex-app" || targetAgent.source === "agy-app";
      if (!isApp && !targetAgent.herdr) {
        throw new Error("target thread has no reachable location");
      }

      const now = Date.now();
      chain.pausedRevision += 1;
      chain.totalWakes += 1;
      chain.updatedAt = now;
      let msg: MessageView | null = null;
      let wakeOutcome: PeerWakeOutcome;
      if (isApp) {
        msg = {
          id: 7100 + this.nextId++,
          fromAgentId: held.fromAgentId,
          text: held.text,
          sentAt: now,
          via: "peer-mailbox",
          outcome: "queued",
          error: null,
          readAt: null,
        };
        this.messages[targetAgent.id] = [...(this.messages[targetAgent.id] ?? []), msg];
        targetAgent.queued = (targetAgent.queued ?? 0) + 1;
        wakeOutcome =
          targetAgent.source === "codex-app"
            ? "codex_queued"
            : targetAgent.source === "claude-app"
              ? "claude_delivered"
              : "queued";
        held.deliveryMode = "inbox_queued";
      } else {
        msg = {
          id: 7100 + this.nextId++,
          fromAgentId: held.fromAgentId,
          text: held.text,
          sentAt: now,
          via: "peer-mailbox",
          outcome: "submitted",
          error: null,
          readAt: null,
        };
        this.messages[targetAgent.id] = [...(this.messages[targetAgent.id] ?? []), msg];
        wakeOutcome = "pane_submitted";
        held.deliveryMode = "pane_prompt";
      }

      held.status = "released";
      held.messageId = msg.id;
      held.releasedAt = now;
      held.releasedBy = "user";
      held.wakeOutcome = wakeOutcome;
      held.wakeError = null;

      this.syncPeerEdgeCounts();
      this.snapshot.generatedAt = now;
      this.emit();

      const out: PeerExchangeContinueResponse = {
        exchange: this.hydrateFixtureExchange(held),
        message: msg,
        exchangeId: chain.exchangeId,
        pausedRevision: chain.pausedRevision,
        wakeCount: chain.wakeCount,
        totalWakes: chain.totalWakes,
        wakeLimit: chain.wakeLimit,
        wakeOutcome,
        noticeError: null,
      };
      return structuredClone(out) as T;
    }

    const wsPeerEdgesMatch = pathname.match(/^\/api\/workstreams\/([^/]+)\/peer-edges$/);
    if (wsPeerEdgesMatch && method === "GET") {
      const wsId = decodeURIComponent(wsPeerEdgesMatch[1]!);
      if (!(this.snapshot.workstreams ?? []).some((w) => w.id === wsId)) {
        throw new Error(`Fixture workstream not found: ${wsId}`);
      }
      const rows = this.peerExchanges
        .filter((e) => e.workstreamId === wsId)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const byEdge = new Map<string, PeerExchangeView[]>();
      for (const r of rows) {
        const list = byEdge.get(r.edgeKey) ?? [];
        list.push(r);
        byEdge.set(r.edgeKey, list);
      }
      const edges: PeerEdgeSummaryView[] = [];
      let totalUnread = 0;
      let totalHeld = 0;
      for (const [edgeKey, list] of byEdge) {
        const { aId, bId } = parseFixtureEdgeKey(edgeKey);
        const latest = list[list.length - 1]!;
        const live = this.inspectFixtureEdge(aId, bId);
        const cursor = this.peerEdgeCursors[edgeKey] ?? null;
        const unreadCount = countFixtureUnread(list, cursor);
        const heldCount = list.filter((e) => e.status === "held").length;
        totalUnread += unreadCount;
        totalHeld += heldCount;
        const fallbackName = (id: string) => {
          for (let i = list.length - 1; i >= 0; i--) {
            const ex = list[i]!;
            if (ex.fromIdeaId === id) return ex.fromIdeaName;
            if (ex.toIdeaId === id) return ex.toIdeaName;
          }
          return id.slice(0, 8);
        };
        edges.push({
          edgeKey,
          workstreamId: wsId,
          ideaAId: aId,
          ideaBId: bId,
          ideaAName: live.aCurrentName ?? fallbackName(aId),
          ideaBName: live.bCurrentName ?? fallbackName(bId),
          relationship: latest.relationship,
          linkId: live.linkId ?? latest.linkId,
          currentLinkStatus: live.currentLinkStatus ?? "detached",
          totalCount: list.length,
          unreadCount,
          lastExchangeAt: latest.createdAt,
          lastExchangePreview: latest.text.length > 120 ? `${latest.text.slice(0, 120)}…` : latest.text,
          lastNoReply: latest.noReply,
          cursor,
          ...(heldCount > 0 ? { heldCount } : {}),
        });
      }
      edges.sort((a, b) => (b.lastExchangeAt ?? 0) - (a.lastExchangeAt ?? 0) || a.edgeKey.localeCompare(b.edgeKey));
      const out: WorkstreamPeerEdgesResponse = {
        workstreamId: wsId,
        digest: this.fixturePeerDigest(wsId),
        totalExchanges: rows.length,
        totalUnread,
        ...(totalHeld > 0 ? { heldCount: totalHeld } : {}),
        edges,
      };
      return structuredClone(out) as T;
    }

    const peerEdgeMatch = pathname.match(/^\/api\/peer-edges\/([^/]+)\/(activity|mark-read)$/);
    if (peerEdgeMatch) {
      const rawKey = decodeURIComponent(peerEdgeMatch[1]!);
      const op = peerEdgeMatch[2]!;
      const { edgeKey, aId, bId } = parseFixtureEdgeKey(rawKey);
      const allAsc = this.peerExchanges
        .filter((e) => e.edgeKey === edgeKey)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const live = this.inspectFixtureEdge(aId, bId);
      const workstreamId = allAsc[0]?.workstreamId ?? live.workstreamId;

      if (op === "activity" && method === "GET") {
        const wsFilter = url.searchParams.get("workstreamId");
        if (wsFilter && workstreamId && workstreamId !== wsFilter) {
          throw new Error("edge does not belong to this workstream");
        }
        if (!workstreamId && allAsc.length === 0) {
          throw new Error("unknown peer edge");
        }
        const cursor = this.peerEdgeCursors[edgeKey] ?? null;
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
        const sliced = allAsc.length > limit ? allAsc.slice(allAsc.length - limit) : allAsc;
        const heldExchanges = this.listFixtureHeldExchanges(workstreamId ?? undefined, edgeKey);
        const out: EdgeActivityResponse = {
          edgeKey,
          workstreamId,
          endpoints: {
            aId,
            bId,
            aCurrentName: live.aCurrentName,
            bCurrentName: live.bCurrentName,
          },
          currentRelationship: live.currentRelationship,
          currentLinkStatus: live.currentLinkStatus,
          currentLinkRevision: live.currentLinkRevision,
          cursor,
          unreadCount: countFixtureUnread(allAsc, cursor),
          totalCount: allAsc.length,
          exchanges: sliced.map((e) => this.hydrateFixtureExchange(e)),
          ...(heldExchanges.length > 0 ? { heldExchanges } : {}),
        };
        return structuredClone(out) as T;
      }

      if (op === "mark-read" && method === "POST") {
        if (!workstreamId) throw new Error("unknown peer edge");
        const req = (body ?? {}) as PeerEdgeMarkReadRequest;
        const now = Date.now();
        const existing = this.peerEdgeCursors[edgeKey] ?? null;
        let targetReadAt: number;
        let targetExchangeId: string | null;
        if (req.upToExchangeId !== undefined) {
          const match = allAsc.find((e) => e.id === req.upToExchangeId);
          if (!match) throw new Error("exchange not found on this edge");
          targetReadAt = match.createdAt;
          targetExchangeId = match.id;
        } else if (req.upToTimestamp !== undefined) {
          let latestMatch: PeerExchangeView | null = null;
          for (const e of allAsc) if (e.createdAt <= req.upToTimestamp) latestMatch = e;
          targetReadAt = req.upToTimestamp;
          targetExchangeId = latestMatch?.id ?? existing?.lastExchangeId ?? null;
        } else {
          const latest = allAsc.length > 0 ? allAsc[allAsc.length - 1]! : null;
          targetReadAt = latest ? latest.createdAt : now;
          targetExchangeId = latest ? latest.id : (existing?.lastExchangeId ?? null);
        }
        if (existing && existing.lastReadAt > targetReadAt) {
          targetReadAt = existing.lastReadAt;
          targetExchangeId = existing.lastExchangeId;
        }
        const saved: PeerEdgeCursorView = {
          edgeKey,
          workstreamId,
          lastReadAt: targetReadAt,
          lastExchangeId: targetExchangeId,
          updatedAt: now,
        };
        this.peerEdgeCursors[edgeKey] = saved;
        this.syncPeerEdgeCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        const out: PeerEdgeMarkReadResponse = {
          edgeKey,
          cursor: saved,
          unreadCount: countFixtureUnread(allAsc, saved),
        };
        return structuredClone(out) as T;
      }
    }

    // M1b To-dos & scoped 10-step undo
    const wsTodoMatch = pathname.match(/^\/api\/workstreams\/([^/]+)\/todos(?:\/(undo))?$/);
    if (wsTodoMatch) {
      const wsId = decodeURIComponent(wsTodoMatch[1]!);
      const sub = wsTodoMatch[2];
      if (!(this.snapshot.workstreams ?? []).some((w) => w.id === wsId)) {
        throw new Error(`Fixture workstream not found: ${wsId}`);
      }
      if (!sub && method === "GET") {
        return this.workstreamTodoState(wsId) as T;
      }
      if (!sub && method === "POST") {
        const req = (body ?? {}) as Partial<TodoCreateRequest>;
        const stateBefore = this.workstreamTodoState(wsId);
        if (req.expectedRevision && req.expectedRevision !== stateBefore.revision) {
          throw new Error("to-dos changed in another tab; reload and try again");
        }
        const ownerKind = req.ownerKind === "idea" ? "idea" : "workstream";
        const ownerId = String(req.ownerId ?? wsId);
        if (!this.ownerExistsInWorkstream(wsId, ownerId, ownerKind)) {
          throw new Error("unknown owner in this workstream");
        }
        const text = String(req.body ?? "").trim();
        if (!text) throw new Error("body must be 1 to 500 characters");
        const now = Date.now();
        const same = this.todos.filter((t) => t.workstreamId === wsId && t.ownerId === ownerId && t.ownerKind === ownerKind && !t.completed);
        const created: TodoView = {
          id: this.uid("todo"),
          workstreamId: wsId,
          ownerId,
          ownerKind,
          body: text,
          completed: false,
          position: same.reduce((m, t) => Math.max(m, t.position), 0) + 1,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };
        this.todos.push(created);
        this.pushUndoEntry(wsId, [], [created.id]);
        this.syncTodoCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        return { ...this.workstreamTodoState(wsId), todo: structuredClone(created) } as T;
      }
      if (sub === "undo" && method === "POST") {
        const req = (body ?? {}) as { expectedRevision?: unknown; expectedUndoSeq?: unknown };
        const hasRevision = req.expectedRevision !== undefined;
        if (hasRevision && (typeof req.expectedRevision !== "string" || !req.expectedRevision.trim())) {
          throw new Error("expectedRevision must be a non-empty string");
        }
        const hasSeqField = req.expectedUndoSeq !== undefined;
        let hasValidUndoSeq = false;
        if (hasSeqField && req.expectedUndoSeq !== null) {
          if (typeof req.expectedUndoSeq !== "number" || !Number.isSafeInteger(req.expectedUndoSeq) || req.expectedUndoSeq <= 0) {
            throw new Error("expectedUndoSeq must be a positive integer");
          }
          hasValidUndoSeq = true;
        }
        if (!hasRevision && !hasValidUndoSeq) {
          throw new Error("undo requires expectedRevision or a positive integer expectedUndoSeq");
        }
        const stateBefore = this.workstreamTodoState(wsId);
        if (hasRevision && req.expectedRevision !== stateBefore.revision) {
          throw new Error("to-dos changed in another tab; reload and try again");
        }
        if (hasSeqField && req.expectedUndoSeq !== stateBefore.undoHeadSeq) {
          throw new Error("undo stack changed in another tab; reload and try again");
        }
        let idx = -1;
        for (let i = this.undoStack.length - 1; i >= 0; i--) {
          if (this.undoStack[i]!.workstreamId === wsId) {
            idx = i;
            break;
          }
        }
        if (idx < 0) throw new Error("nothing to undo for this workstream");
        const entry = this.undoStack.splice(idx, 1)[0]!;
        let applied = 0;
        let skippedOrphaned = 0;
        const now = Date.now();
        for (const id of entry.removeIds) {
          const prevLen = this.todos.length;
          this.todos = this.todos.filter((t) => t.id !== id);
          if (this.todos.length < prevLen) applied++;
        }
        for (const row of entry.restore) {
          if (!this.ownerExistsInWorkstream(wsId, row.ownerId, row.ownerKind)) {
            skippedOrphaned++;
            continue;
          }
          const existingIdx = this.todos.findIndex((t) => t.id === row.id);
          const curRev = existingIdx >= 0 ? this.todos[existingIdx]!.revision : 0;
          const restored: TodoView = {
            ...structuredClone(row),
            revision: Math.max(row.revision, curRev) + 1,
            updatedAt: now,
          };
          if (existingIdx >= 0) this.todos[existingIdx] = restored;
          else this.todos.push(restored);
          applied++;
        }
        this.syncTodoCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        const out: TodoUndoResult = {
          ...this.workstreamTodoState(wsId),
          undone: applied > 0,
          skippedOrphaned,
          note:
            skippedOrphaned > 0
              ? `Skipped ${skippedOrphaned} orphaned to-do item${skippedOrphaned === 1 ? "" : "s"} whose owning idea no longer exists.`
              : null,
        };
        return out as T;
      }
    }

    const todoMatch = pathname.match(/^\/api\/todos\/([^/]+)(?:\/(move))?$/);
    if (todoMatch) {
      const todoId = decodeURIComponent(todoMatch[1]!);
      const sub = todoMatch[2];
      const existingIdx = this.todos.findIndex((t) => t.id === todoId);
      if (existingIdx < 0) throw new Error(`Fixture to-do not found: ${todoId}`);
      const existing = this.todos[existingIdx]!;
      const wsId = existing.workstreamId;
      const stateBefore = this.workstreamTodoState(wsId);

      if (!sub && method === "PATCH") {
        const req = (body ?? {}) as Partial<TodoPatchRequest>;
        if (!req.expectedRevision || req.expectedRevision !== stateBefore.revision) {
          throw new Error("to-dos changed in another tab; reload and try again");
        }
        const before = structuredClone(existing);
        const now = Date.now();
        if (req.body !== undefined) {
          const trimmed = req.body.trim();
          if (!trimmed) throw new Error("body must be 1 to 500 characters");
          existing.body = trimmed;
        }
        if (req.completed !== undefined && req.completed !== existing.completed) {
          existing.completed = req.completed;
          const same = this.todos.filter(
            (t) =>
              t.id !== todoId &&
              t.workstreamId === wsId &&
              t.ownerId === existing.ownerId &&
              t.ownerKind === existing.ownerKind &&
              t.completed === existing.completed,
          );
          existing.position = same.reduce((m, t) => Math.max(m, t.position), 0) + 1;
        }
        existing.revision += 1;
        existing.updatedAt = now;
        this.pushUndoEntry(wsId, [before], []);
        this.syncTodoCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        return { ...this.workstreamTodoState(wsId), todo: structuredClone(existing) } as T;
      }
      if (!sub && method === "DELETE") {
        const req = (body ?? {}) as Partial<TodoDeleteRequest>;
        if (!req.expectedRevision || req.expectedRevision !== stateBefore.revision) {
          throw new Error("to-dos changed in another tab; reload and try again");
        }
        const before = structuredClone(existing);
        this.todos.splice(existingIdx, 1);
        this.pushUndoEntry(wsId, [before], []);
        this.syncTodoCounts();
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return this.workstreamTodoState(wsId) as T;
      }
      if (sub === "move" && method === "POST") {
        const req = (body ?? {}) as Partial<TodoMoveRequest>;
        if (!req.expectedRevision || req.expectedRevision !== stateBefore.revision) {
          throw new Error("to-dos changed in another tab; reload and try again");
        }
        const targetOwnerKind: TodoOwnerKind = req.ownerKind === "idea" ? "idea" : "workstream";
        const targetOwnerId = String(req.ownerId ?? existing.ownerId);
        if (!this.ownerExistsInWorkstream(wsId, targetOwnerId, targetOwnerKind)) {
          throw new Error("unknown target owner in this workstream");
        }
        const side = req.side ?? "before";
        const neighborId = req.neighborId ?? null;
        const touched = new Map<string, TodoView>();
        touched.set(existing.id, structuredClone(existing));
        const siblings = this.liveWorkstreamTodos(wsId).filter(
          (t) => t.id !== todoId && t.ownerId === targetOwnerId && t.ownerKind === targetOwnerKind && t.completed === existing.completed,
        );
        let insertAt = siblings.length;
        if (neighborId !== null) {
          const idx = siblings.findIndex((t) => t.id === neighborId);
          if (idx < 0) throw new Error("neighbor to-do must belong to the target owner with the same completion state");
          insertAt = side === "before" ? idx : idx + 1;
        }
        const origOwnerId = existing.ownerId;
        const origOwnerKind = existing.ownerKind;
        const now = Date.now();
        const orderedIds = [...siblings.slice(0, insertAt).map((t) => t.id), existing.id, ...siblings.slice(insertAt).map((t) => t.id)];
        for (let i = 0; i < orderedIds.length; i++) {
          const item = this.todos.find((t) => t.id === orderedIds[i]!)!;
          if (item.ownerId !== targetOwnerId || item.ownerKind !== targetOwnerKind || item.position !== i + 1) {
            if (!touched.has(item.id)) touched.set(item.id, structuredClone(item));
            item.ownerId = targetOwnerId;
            item.ownerKind = targetOwnerKind;
            item.position = i + 1;
            item.revision += 1;
            item.updatedAt = now;
          }
        }
        if (origOwnerId !== targetOwnerId || origOwnerKind !== targetOwnerKind) {
          const rest = this.liveWorkstreamTodos(wsId).filter(
            (t) => t.ownerId === origOwnerId && t.ownerKind === origOwnerKind && t.completed === existing.completed,
          );
          for (let i = 0; i < rest.length; i++) {
            const item = this.todos.find((t) => t.id === rest[i]!.id)!;
            if (item.position !== i + 1) {
              if (!touched.has(item.id)) touched.set(item.id, structuredClone(item));
              item.position = i + 1;
              item.revision += 1;
              item.updatedAt = now;
            }
          }
        }
        this.pushUndoEntry(wsId, [...touched.values()], []);
        this.syncTodoCounts();
        this.snapshot.generatedAt = now;
        this.emit();
        return this.workstreamTodoState(wsId) as T;
      }
    }

    // M2a Transcript search, on-demand history, and attention triage (zero live fetches).
    if (pathname === "/api/triage" && method === "GET") {
      return structuredClone(this.buildTriageSnapshot()) as T;
    }
    if (pathname === "/api/triage/mark-read" && method === "POST") {
      const req = (body ?? {}) as Partial<MarkReadRequest>;
      const items = req.items ?? [];
      if (!Array.isArray(items) || items.length === 0) throw new Error("items must be a non-empty array");
      let updated = 0;
      for (const item of items) {
        if (!item?.sessionId || typeof item.displayedHighWaterSeq !== "number" || item.displayedHighWaterSeq < 0) {
          throw new Error("invalid mark-read item");
        }
        const prev = this.readCursors.get(item.sessionId) ?? { humanSeenNew: false, humanSeenSeq: 0 };
        this.readCursors.set(item.sessionId, {
          humanSeenNew: item.markSeenNew === false ? prev.humanSeenNew : true,
          humanSeenSeq: Math.max(prev.humanSeenSeq, item.displayedHighWaterSeq),
        });
        updated++;
      }
      this.syncTriage();
      this.snapshot.generatedAt = Date.now();
      this.emit();
      return { updated, triage: structuredClone(this.snapshot.triage!) } as T;
    }
    if (pathname === "/api/history" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? "";
      const beforeSeq = Number(url.searchParams.get("beforeSeq") ?? 0);
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
      const all = this.transcripts
        .filter((m) => m.sessionId === sessionId && (beforeSeq > 0 ? m.seq < beforeSeq : true))
        .sort((a, b) => a.seq - b.seq);
      const page = all.slice(-limit);
      const cursor = this.readCursors.get(sessionId);
      const latestAssistantSeq = this.transcripts
        .filter((m) => m.sessionId === sessionId && m.role === "assistant")
        .reduce((max, m) => Math.max(max, m.seq), 0);
      const resp: TranscriptHistoryResponse = {
        sessionId,
        coverage: sessionId.startsWith("agy:") ? "metadata_only" : all.length > 0 ? "indexed" : "unmatched",
        messages: structuredClone(page),
        hasMore: all.length > limit,
        latestAssistantSeq,
        humanSeenSeq: cursor?.humanSeenSeq ?? 0,
      };
      return resp as T;
    }
    if (pathname === "/api/search" && method === "GET") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const wsFilter = url.searchParams.get("workstreamId");
      const sidFilter = url.searchParams.get("sessionId");
      const ideaIds = url.searchParams.get("scope") === "ideas" ? ideaChatAgentIds(this.snapshot.workstreams ?? []) : null;
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 30) || 30));
      if (!q) return { query: "", hits: [], total: 0 } as T;
      const joins = resolveAgentSessionJoins(this.snapshot.agents);
      const agentBySid = new Map<string, (typeof this.snapshot.agents)[number]>();
      for (const a of this.snapshot.agents) {
        const j = joins.get(a.key);
        if (j?.coverage === "eligible" && j.sessionId) agentBySid.set(j.sessionId, a);
      }
      const wsByIdea = new Map((this.snapshot.ideas ?? []).map((i) => [i.id, i.workstreamId]));
      const wsByAgent = new Map<string, string>();
      for (const w of this.snapshot.workstreams ?? []) {
        if (w.mainId) wsByAgent.set(w.mainId, w.id);
        if (w.coordinatorId) wsByAgent.set(w.coordinatorId, w.id);
        for (const tid of w.threadIds) wsByAgent.set(tid, w.id);
      }
      const hits: TranscriptSearchHit[] = [];
      for (const m of this.transcripts) {
        if (sidFilter && m.sessionId !== sidFilter) continue;
        if (!m.body.toLowerCase().includes(q)) continue;
        const agent = agentBySid.get(m.sessionId);
        const workstreamId = (agent?.ideaId ? wsByIdea.get(agent.ideaId) : null) ?? (agent ? wsByAgent.get(agent.id) ?? null : null);
        if (wsFilter && workstreamId !== wsFilter) continue;
        if (ideaIds && !(agent?.id && ideaIds.has(agent.id))) continue;
        hits.push({
          seq: m.seq,
          sessionId: m.sessionId,
          provider: m.provider,
          role: m.role,
          snippet: m.body.length > 180 ? `${m.body.slice(0, 177)}...` : m.body,
          body: m.body,
          at: m.at,
          agentKey: agent?.key ?? null,
          agentTitle: agent?.title ?? null,
          workstreamId,
          ideaId: agent?.ideaId ?? null,
        });
      }
      const resp: TranscriptSearchResponse = { query: url.searchParams.get("q") ?? "", hits: hits.slice(0, limit), total: hits.length };
      return resp as T;
    }

    // M4c: Desktop-only phone projection status and revocable credentials (disabled by default).
    if (pathname === "/api/phone/status" && method === "GET") {
      const out: PhoneStatusView = {
        enabled: false,
        listening: false,
        host: null,
        port: null,
        allowedHosts: [],
        requireTailscaleIdentity: false,
        trustedTailscaleUsers: [],
        allowSensitiveDetailsDefault: false,
        configError: null,
        activeStreamCount: 0,
        credentials: structuredClone(this.phoneCredentials),
        setupInstructions: buildPhoneSetupInstructions(7778),
        handoff: buildPhoneHandoffGuide(),
      };
      return out as T;
    }

    if (pathname === "/api/phone/credentials" && method === "POST") {
      const req = (body ?? {}) as Partial<PhoneCredentialCreateRequest>;
      if (typeof req.label !== "string") {
        throw new Error("label must be a non-empty string");
      }
      const label = req.label.trim();
      if (!label || label.length > 80) {
        throw new Error("label must be 1 to 80 characters");
      }
      if (req.allowSensitiveDetails !== undefined && typeof req.allowSensitiveDetails !== "boolean") {
        throw new Error("allowSensitiveDetails must be a boolean");
      }
      const now = Date.now();
      const seq = String(this.nextId++).padStart(12, "0");
      const id = `00000000-0000-4000-8000-${seq}`;
      const credential: PhoneCredentialView = {
        id,
        label,
        createdAt: now,
        revokedAt: null,
        lastUsedAt: null,
        allowSensitiveDetails: Boolean(req.allowSensitiveDetails),
      };
      this.phoneCredentials.unshift(credential);
      const token = `amp_fixture_${stableHash(`${id}:${label}:${now}`).slice(3)}_${seq}`;
      const out: PhoneCredentialCreateResponse = {
        credential: structuredClone(credential),
        token,
        warning:
          "Fixture mode preview token (in-memory only). In live mode this token is stored only as a SHA-256 hash and never shown again.",
      };
      return out as T;
    }

    const phoneCredMatch = pathname.match(/^\/api\/phone\/credentials\/([^/]+)$/);
    if (phoneCredMatch && method === "DELETE") {
      const id = decodeURIComponent(phoneCredMatch[1]!);
      const existing = this.phoneCredentials.find((c) => c.id === id);
      if (!existing) throw new Error("unknown phone credential");
      const alreadyRevoked = existing.revokedAt !== null;
      if (!alreadyRevoked) existing.revokedAt = Date.now();
      const out: PhoneCredentialRevokeResponse = {
        credential: structuredClone(existing),
        alreadyRevoked,
        disconnectedStreams: 0,
      };
      return out as T;
    }

    // M4b: Bounded registered experiment logs & structured metrics
    const wsExpLogsMatch = pathname.match(/^\/api\/workstreams\/([^/]+)\/experiment-logs$/);
    if (wsExpLogsMatch) {
      const wsId = decodeURIComponent(wsExpLogsMatch[1]!);
      if (!(this.snapshot.workstreams ?? []).some((w) => w.id === wsId)) {
        throw new Error(`Fixture workstream not found: ${wsId}`);
      }
      if (method === "GET") {
        const out: WorkstreamExperimentLogsResponse = {
          workstreamId: wsId,
          remoteLogsEnabled: false,
          roots: structuredClone(this.experimentRoots.filter((r) => r.workstreamId === wsId)),
          sources: structuredClone(this.experimentLogSources.filter((s) => s.workstreamId === wsId)),
        };
        return out as T;
      }
      if (method === "POST") {
        const req = (body ?? {}) as Partial<RegisterExperimentLogRequest>;
        const hostId = String(req.hostId ?? "").trim();
        const rootId = String(req.rootId ?? "").trim();
        const relPath = String(req.relPath ?? "").trim();
        const kind = req.kind as ExperimentLogKind;
        if (!hostId) throw new Error("hostId is required");
        if (!rootId) throw new Error("rootId is required");
        if (
          !relPath ||
          relPath.includes("\0") ||
          relPath.includes("\\") ||
          relPath.startsWith("/") ||
          /^[A-Za-z]:/.test(relPath) ||
          relPath.split("/").some((seg) => !seg || seg === "." || seg === "..")
        ) {
          throw new Error("relPath must be a safe relative path without traversal");
        }
        if (!(EXPERIMENT_LOG_KINDS as readonly string[]).includes(kind)) {
          throw new Error("kind must be text or metrics_jsonl");
        }
        const root = this.experimentRoots.find(
          (r) => r.workstreamId === wsId && r.rootId === rootId && r.hostId === hostId && r.enabled,
        );
        if (!root) {
          throw new Error(`run root "${rootId}" is not configured for workstream "${wsId}" and host "${hostId}"`);
        }
        let ideaId: string | null = null;
        if (req.ideaId) {
          const idea = (this.snapshot.ideas ?? []).find((i) => i.id === req.ideaId && i.workstreamId === wsId);
          if (!idea) throw new Error("idea does not belong to this workstream");
          ideaId = idea.id;
        }
        if (
          this.experimentLogSources.some(
            (s) =>
              s.workstreamId === wsId &&
              s.hostId === hostId &&
              s.rootId === rootId &&
              s.relPath === relPath &&
              s.kind === kind,
          )
        ) {
          throw new Error("this experiment log source is already registered");
        }
        const now = Date.now();
        const sourceId = `33333333-3333-4333-8333-${String(this.nextId++).padStart(12, "0")}`;
        const label =
          typeof req.label === "string" && req.label.trim()
            ? req.label.trim().slice(0, EXPERIMENT_LOG_BOUNDS.maxLabelLength)
            : relPath.split("/").pop() ?? relPath;
        const created: ExperimentLogSourceView = {
          sourceId,
          workstreamId: wsId,
          ideaId,
          hostId,
          rootId,
          relPath,
          kind,
          label,
          createdAt: now,
          updatedAt: now,
          createdBy: "user",
        };
        this.experimentLogSources.push(created);
        this.experimentLogContents[sourceId] =
          kind === "metrics_jsonl"
            ? `${JSON.stringify({ runId: "fixture-run", attempt: 1, step: 1, timestamp: now, metrics: { loss: 1.0 } })}\n`
            : `[fixture] registered log ${relPath}\n`;
        return { source: structuredClone(created) } as T;
      }
    }

    const expLogMatch = pathname.match(/^\/api\/experiment-logs\/([^/]+)(?:\/(tail|metrics))?$/);
    if (expLogMatch) {
      const sourceId = decodeURIComponent(expLogMatch[1]!);
      const sub = expLogMatch[2];
      const idx = this.experimentLogSources.findIndex((s) => s.sourceId === sourceId);
      if (idx < 0) throw new Error("unknown experiment log source");
      const source = this.experimentLogSources[idx]!;
      const now = Date.now();

      if (!sub && method === "DELETE") {
        this.experimentLogSources.splice(idx, 1);
        delete this.experimentLogContents[sourceId];
        return { sourceId, deleted: true } as T;
      }
      if (sub === "tail" && method === "GET") {
        if (source.hostId !== "local") {
          const out: ExperimentLogTailResponse = {
            status: "unavailable",
            source: structuredClone(source),
            reason: "remote experiment log reads are disabled by default (set AM_REMOTE_LOGS_ENABLED=1 to opt in)",
            remoteLogsEnabled: false,
            readAt: now,
          };
          return out as T;
        }
        const rawBytesParam = url.searchParams.get("bytes");
        const maxBytes = rawBytesParam
          ? Math.min(EXPERIMENT_LOG_BOUNDS.maxReadBytes, Math.max(1, Number(rawBytesParam) || EXPERIMENT_LOG_BOUNDS.maxReadBytes))
          : EXPERIMENT_LOG_BOUNDS.maxReadBytes;
        const full = this.experimentLogContents[sourceId] ?? "";
        const enc = new TextEncoder().encode(full);
        const truncatedStart = enc.length > maxBytes;
        const slice = truncatedStart ? enc.subarray(enc.length - maxBytes) : enc;
        let decoded = new TextDecoder().decode(slice);
        if (truncatedStart) {
          const nl = decoded.indexOf("\n");
          if (nl >= 0) decoded = decoded.slice(nl + 1);
        }
        const rawLines = decoded.length ? decoded.split("\n") : [];
        if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
        const out: ExperimentLogTailResponse = {
          status: "ok",
          source: structuredClone(source),
          contentType: "text/plain",
          text: rawLines.join("\n"),
          lines: rawLines,
          bytesRead: slice.length,
          fileSize: enc.length,
          truncatedStart,
          truncatedLines: 0,
          maxBytes,
          maxLineBytes: EXPERIMENT_LOG_BOUNDS.maxLineBytes,
          inode: `fixture-${sourceId.slice(0, 8)}`,
          mtimeMs: source.updatedAt,
          readAt: now,
        };
        return out as T;
      }
      if (sub === "metrics" && method === "GET") {
        if (source.hostId !== "local") {
          const out: ExperimentLogMetricsResponse = {
            status: "unavailable",
            source: structuredClone(source),
            reason: "remote experiment log reads are disabled by default (set AM_REMOTE_LOGS_ENABLED=1 to opt in)",
            remoteLogsEnabled: false,
            readAt: now,
          };
          return out as T;
        }
        const runId = url.searchParams.get("runId");
        const full = this.experimentLogContents[sourceId] ?? "";
        const enc = new TextEncoder().encode(full);
        const parsed = parseMetricsJsonl(full, { runId });
        const out: ExperimentLogMetricsResponse = {
          status: "ok",
          source: structuredClone(source),
          parsed,
          bytesRead: enc.length,
          fileSize: enc.length,
          truncatedStart: false,
          maxBytes: EXPERIMENT_LOG_BOUNDS.maxReadBytes,
          inode: `fixture-${sourceId.slice(0, 8)}`,
          mtimeMs: source.updatedAt,
          readAt: now,
        };
        return out as T;
      }
    }

    // M2b Activity & Router (Find -> Send -> Gated Auto) in-memory fixture parity.
    if (pathname === "/api/router/find" && method === "POST") {
      const req = (body ?? {}) as Partial<RouterFindRequest>;
      const query = String(req.query ?? "").trim();
      const hitsResp = query
        ? await this.request<TranscriptSearchResponse>(
            "GET",
            `/api/search?q=${encodeURIComponent(query)}${req.workstreamId ? `&workstreamId=${encodeURIComponent(req.workstreamId)}` : ""}`,
          )
        : { query: "", hits: [], total: 0 };
      const res: RouterFindResponse = scoreRouterCandidates({
        query,
        agents: this.snapshot.agents,
        workstreams: this.snapshot.workstreams ?? [],
        ideas: this.snapshot.ideas ?? [],
        boardSeats: this.snapshot.boardSeats ?? [],
        workstreamId: req.workstreamId,
        transcriptHits: hitsResp.hits,
        now: this.snapshot.generatedAt,
        limit: req.limit,
      });
      return structuredClone(res) as T;
    }
    if (pathname === "/api/router/send" && method === "POST") {
      const req = (body ?? {}) as Partial<RouterSendRequest>;
      const draftId = String(req.draftId ?? "").trim();
      if (!draftId) throw new Error("draftId must be a non-empty string");
      const existing = this.routerSends.get(draftId);
      if (existing) {
        return structuredClone({ ...existing, deduplicated: true }) as T;
      }
      const text = String(req.text ?? "").trim();
      if (!text) throw new Error("text must be 1 to 20000 characters");
      const eligible = listEligibleRouterDestinations(
        this.snapshot.agents,
        this.snapshot.workstreams ?? [],
        this.snapshot.ideas ?? [],
        this.snapshot.boardSeats ?? [],
      );
      const dest = eligible.find((d) => d.agent.id === req.targetAgentId);
      if (!dest) throw new Error("target is no longer an eligible linked thread; draft preserved");
      if (dest.workstreamId !== req.expectedWorkstreamId) {
        throw new Error("target moved to a different workstream before delivery; draft preserved");
      }
      if (dest.ideaId !== (req.expectedIdeaId ?? null)) {
        throw new Error("target idea link changed before delivery; draft preserved");
      }
      if (req.expectedProvider && dest.agent.source !== req.expectedProvider) {
        throw new Error("target provider changed before delivery; draft preserved");
      }
      if (req.expectedKind && dest.agent.kind !== req.expectedKind) {
        throw new Error("target agent kind changed before delivery; draft preserved");
      }
      if (req.expectedSessionId && dest.liveSessionId !== req.expectedSessionId) {
        throw new Error("target session was replaced by another session before delivery; draft preserved");
      }
      if (req.expectedPaneId && dest.livePaneId !== req.expectedPaneId) {
        throw new Error("target pane changed before delivery; draft preserved");
      }
      if (dest.agent.source === "herdr" && (dest.agent.sessionUnknown || !dest.liveSessionId)) {
        throw new Error("target pane has unresolved session identity; reload after identity is verified; draft preserved");
      }
      if (req.mode === "auto" && !req.confirmed) {
        const check = await this.request<RouterFindResponse>("POST", "/api/router/find", {
          query: req.query ?? text,
          workstreamId: req.expectedWorkstreamId,
        });
        if (!check.autoEligible || check.candidates[0]?.agentId !== dest.agent.id) {
          throw new Error(check.ambiguityReason ?? "Auto send requires explicit confirmation; draft preserved");
        }
      }
      const now = Date.now();
      const messageId = 5000 + this.nextId++;
      const deliveryState: RouterDeliveryState =
        dest.agent.source === "herdr"
          ? "submitted"
          : dest.agent.source === "agy-app"
            ? "queued"
            : "notice_attempted";
      const msg: MessageView = {
        id: messageId,
        fromAgentId: null,
        text,
        sentAt: now,
        via: "web",
        outcome: deliveryState === "submitted" ? "submitted" : "queued",
        error: null,
        readAt: null,
      };
      this.messages[dest.agent.id] = [...(this.messages[dest.agent.id] ?? []), msg];
      const out: RouterSendResponse = {
        draftId,
        deduplicated: false,
        messageId,
        targetAgentId: dest.agent.id,
        targetTitle: dest.agent.title,
        workstreamId: dest.workstreamId,
        workstreamName: dest.workstreamName,
        ideaId: dest.ideaId,
        ideaName: dest.ideaName,
        provider: dest.agent.source,
        kind: dest.agent.kind,
        deliveryState,
        deliveryNote:
          deliveryState === "submitted"
            ? `Submitted to fixture pane ${dest.livePaneId ?? dest.targetRef}.`
            : deliveryState === "notice_attempted"
              ? "Queued in fixture inbox and wake notice simulated (awaiting pickup)."
              : "Queued in fixture inbox for pickup.",
        sentAt: now,
      };
      this.routerSends.set(draftId, out);
      this.snapshot.generatedAt = now;
      this.emit();
      return structuredClone(out) as T;
    }
    if (pathname === "/api/router/status" && method === "GET") {
      const draftId = url.searchParams.get("draftId") ?? "";
      const existing = this.routerSends.get(draftId);
      if (!existing) throw new Error(`unknown router draftId: ${draftId}`);
      const msgs = this.messages[existing.targetAgentId] ?? [];
      const row = msgs.find((m) => m.id === existing.messageId);
      const pickedUpAt = row?.readAt ?? null;
      const state: RouterDeliveryState =
        pickedUpAt !== null && (existing.deliveryState === "queued" || existing.deliveryState === "notice_attempted")
          ? "picked_up"
          : existing.deliveryState;
      const status: RouterStatusResponse = {
        draftId: existing.draftId,
        messageId: existing.messageId,
        targetAgentId: existing.targetAgentId,
        deliveryState: state,
        deliveryNote: state === "picked_up" ? "Picked up by agent inbox (does not imply a reply yet)." : existing.deliveryNote,
        pickedUpAt,
      };
      return status as T;
    }

    throw new Error(`Fixture mode blocked unsupported route: ${method} ${rawPath}`);
  }
}

export interface FixtureEnvConfig {
  envFixtureMode?: string;
  envDataset?: string;
  search?: string;
}

/**
 * Resolves fixture mode cleanly and fails closed whenever fixture mode is requested
 * with a missing, unknown, or invalid dataset. Never falls back to live API routes.
 */
export function resolveFixtureConfig(cfg: FixtureEnvConfig): FixtureInitResult {
  const envEnabled = cfg.envFixtureMode === "1" || cfg.envFixtureMode === "true";
  if (!envEnabled) return { active: false, error: null, store: null };
  const params = new URLSearchParams(cfg.search ?? "");
  const queryDataset = params.get("fixture");

  const requestedName = queryDataset !== null ? queryDataset : (cfg.envDataset ?? "");
  if (!requestedName.trim()) {
    return {
      active: true,
      error: "Fixture mode failed closed: no fixture dataset configured (live fallback is disabled).",
      store: null,
    };
  }
  const dataset = loadFixtureDataset(requestedName);
  if (!dataset || !validateFixtureDataset(dataset)) {
    return {
      active: true,
      error: `Fixture mode failed closed: dataset "${requestedName}" is missing or invalid (live fallback is disabled).`,
      store: null,
    };
  }
  return {
    active: true,
    error: null,
    store: new FixtureStore(dataset),
  };
}

let activeFixture: FixtureInitResult | null = null;

export function getRuntimeFixture(): FixtureInitResult {
  if (activeFixture) return activeFixture;
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  const search = typeof window !== "undefined" ? window.location.search : "";
  activeFixture = resolveFixtureConfig({
    envFixtureMode: env.VITE_FIXTURE_MODE,
    envDataset: env.VITE_FIXTURE_DATASET,
    search,
  });
  if (typeof window !== "undefined" && activeFixture.active) {
    (window as unknown as Record<string, unknown>).__AM_FIXTURE__ = {
      active: true,
      error: activeFixture.error,
      store: activeFixture.store,
      pushRefresh: (mutator?: (snap: Snapshot) => void) => activeFixture?.store?.pushRefresh(mutator),
      capturedWrites: () => activeFixture?.store?.capturedWrites ?? [],
      simulateExternalTodoEdit: (wsId: string, body?: string) => activeFixture?.store?.simulateExternalTodoEdit(wsId, body),
    };
  }
  return activeFixture;
}

/** Test-only helper to override or clear the active runtime fixture state. */
export function setRuntimeFixtureForTest(next: FixtureInitResult | null): void {
  activeFixture = next;
}
