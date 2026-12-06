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
  FindingView,
  IdeaDetail,
  IdeaLinkView,
  IdeaStatus,
  IdeaView,
  MarkReadRequest,
  MessageView,
  SessionAttentionView,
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
  WorkstreamTodosView,
} from "../../shared/types.ts";
import { BOARD_PRESET_ROLES, TODO_UNDO_LIMIT } from "../../shared/types.ts";
import { resolveAgentSessionJoins } from "../../shared/triage.ts";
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
  private undoStack: FixtureUndoEntry[] = [];
  private nextUndoSeq = 1;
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
    this.syncTodoCounts();
    this.syncTriage();
  }

  private buildTriageSnapshot(): AttentionTriageSnapshot {
    const bySessionId: Record<string, SessionAttentionView> = {};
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
      }
      if (!cur.freshnessAt || m.at > cur.freshnessAt) cur.freshnessAt = m.at;
      const cursor = this.readCursors.get(m.sessionId);
      cur.hasNew = cursor ? !cursor.humanSeenNew : true;
      cur.state = cur.unreadCount > 0 ? "unread" : cur.hasNew ? "new" : "clear";
      bySessionId[m.sessionId] = cur;
    }

    const joins = resolveAgentSessionJoins(this.snapshot.agents);
    const byAgentKey: Record<string, SessionAttentionView> = {};
    for (const a of this.snapshot.agents) {
      const j = joins.get(a.key)!;
      if (j.coverage === "eligible" && j.sessionId && bySessionId[j.sessionId]) {
        bySessionId[j.sessionId]!.agentKey = a.key;
        byAgentKey[a.key] = bySessionId[j.sessionId]!;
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
      parts.push(`${sid}:${s.latestAssistantSeq}:${s.humanSeenSeq}:${s.hasNew ? 1 : 0}:${s.unreadCount}`);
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
        orchestratorId: null,
      };
      this.snapshot.workstreams = [...(this.snapshot.workstreams ?? []), ws];
      this.snapshot.generatedAt = Date.now();
      this.emit();
      return { id, name: trimmed } as T;
    }
    const wsMatch = pathname.match(/^\/api\/workstreams\/([^/]+)(?:\/(threads|orchestrator|board)(?:\/([^/]+))?)?$/);
    if (wsMatch) {
      const wsId = decodeURIComponent(wsMatch[1]!);
      const sub = wsMatch[2];
      const sub2 = wsMatch[3] ? decodeURIComponent(wsMatch[3]) : undefined;
      const ws = (this.snapshot.workstreams ?? []).find((w) => w.id === wsId);
      if (!ws) throw new Error(`Fixture workstream not found: ${wsId}`);

      if (!sub && method === "PATCH") {
        const patch = (body ?? {}) as { name?: string; mainAgentId?: string | null; orchestratorId?: string | null };
        if (patch.name !== undefined) ws.name = patch.name;
        if (patch.mainAgentId !== undefined) {
          ws.mainId = patch.mainAgentId;
          if (patch.mainAgentId && !ws.threadIds.includes(patch.mainAgentId)) ws.threadIds.push(patch.mainAgentId);
        }
        if (patch.orchestratorId !== undefined) ws.orchestratorId = patch.orchestratorId;
        this.snapshot.generatedAt = Date.now();
        this.emit();
        return { ok: true } as T;
      }
      if (!sub && method === "DELETE") {
        this.snapshot.workstreams = (this.snapshot.workstreams ?? []).filter((w) => w.id !== wsId);
        this.snapshot.ideas = (this.snapshot.ideas ?? []).filter((i) => i.workstreamId !== wsId);
        this.todos = this.todos.filter((t) => t.workstreamId !== wsId);
        this.undoStack = this.undoStack.filter((u) => u.workstreamId !== wsId);
        this.syncTodoCounts();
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
      if (sub === "orchestrator" && method === "POST") {
        const kind = String((body as { kind?: unknown } | undefined)?.kind ?? "claude");
        return { opened: `[fixture] simulated ${kind} orchestrator for ${ws.name}` } as T;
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
          text: `[fixture] Sent idea ${id} to orchestrator`,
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
        if (w.orchestratorId) wsByAgent.set(w.orchestratorId, w.id);
        for (const tid of w.threadIds) wsByAgent.set(tid, w.id);
      }
      const hits: TranscriptSearchHit[] = [];
      for (const m of this.transcripts) {
        if (sidFilter && m.sessionId !== sidFilter) continue;
        if (!m.body.toLowerCase().includes(q)) continue;
        const agent = agentBySid.get(m.sessionId);
        const workstreamId = (agent?.ideaId ? wsByIdea.get(agent.ideaId) : null) ?? (agent ? wsByAgent.get(agent.id) ?? null : null);
        if (wsFilter && workstreamId !== wsFilter) continue;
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
