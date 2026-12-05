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
  FindingView,
  IdeaDetail,
  IdeaLinkView,
  IdeaStatus,
  IdeaView,
  MessageView,
  Snapshot,
} from "../../shared/types.ts";
import { BOARD_PRESET_ROLES } from "../../shared/types.ts";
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
    };
  }
  return activeFixture;
}

/** Test-only helper to override or clear the active runtime fixture state. */
export function setRuntimeFixtureForTest(next: FixtureInitResult | null): void {
  activeFixture = next;
}
