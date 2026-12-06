// Fail-closed fixture-only runtime for M1a preview and browser tests.
// When fixture mode is active, all API calls resolve in memory and zero requests reach live endpoints.

import type {
  AgentPatch,
  BoardEnsureRequest,
  BoardMessageView,
  BoardReadView,
  BoardSeatInput,
  BoardSeatView,
  BoardTopicCreateRequest,
  BoardTopicDetailView,
  BoardTopicView,
  BoardUserMessageRequest,
  ExperimentLogKind,
  ExperimentLogMetricsResponse,
  ExperimentLogSourceView,
  ExperimentLogTailResponse,
  ExperimentRunRootView,
  FindingView,
  IdeaDetail,
  IdeaLinkView,
  IdeaStatus,
  IdeaView,
  MessageView,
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
  TODO_UNDO_LIMIT,
} from "../../shared/types.ts";
import { parseMetricsJsonl } from "../../shared/experimentMetrics.ts";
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
  private notificationDeliveries: NotificationDeliveryView[] = [];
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
    this.seedExperimentLogs();
    this.syncTodoCounts();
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
        const removedSources = this.experimentLogSources.filter((s) => s.workstreamId === wsId);
        for (const s of removedSources) delete this.experimentLogContents[s.sourceId];
        this.experimentLogSources = this.experimentLogSources.filter((s) => s.workstreamId !== wsId);
        this.experimentRoots = this.experimentRoots.filter((r) => r.workstreamId !== wsId);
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
