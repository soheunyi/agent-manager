// Advisory Board flow runner (step 1: seat startup / one-time brief + blind around-the-table).
// Owns request tracking, herdr prompting, turn-end detection reuse (server/health.ts),
// timeout/delivery-failure/no-answer finalization, and stale-event guards.

import type {
  AgentView,
  BoardMessageView,
  BoardRequestView,
  BoardRoundStatus,
  BoardRoundView,
  BoardTopicMode,
  BoardTopicView,
  Snapshot,
  WorkstreamView,
} from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { buildBlindTurnPrompt, buildSeatBrief, selectBlindTurnHistory } from "./boardPrompts.ts";
import type { BoardFlowContext, BoardFlowStartResult, BoardSeatRow, BoardStore } from "./boardStore.ts";
import { SETTLE_MS, workerChanges, type WorkerMemo } from "./health.ts";
import { HerdrError, type HerdrAgent } from "./herdr.ts";
import { mainWorkspace, paneInPlace, type WorkstreamPlace } from "./open.ts";
import { RegistryError } from "./registry.ts";

export type { BoardFlowContext, BoardFlowStartResult };

export const DEFAULT_ROUND_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_BIND_ATTEMPTS = 10;
const DEFAULT_BIND_DELAY_MS = 250;
const SYNTHETIC_WS_ID = "__board_turn_watch__";
const SYNTHETIC_ORCH_ID = "__board_turn_orch__";

export interface BoardFlowOptions {
  /** Override pane creation/splitting (used by unit tests to avoid touching herdr.sock). */
  createPane?: (place: WorkstreamPlace, cwd: string | null, socket: string) => Promise<{ pane: string; where: string }>;
  /** Override turn-end settle window (defaults to SETTLE_MS = 4000 ms). */
  settleMs?: number;
  /** Override request/round timeout in ms (defaults to 5 minutes). */
  roundTimeoutMs?: number;
  /** How many refresh cycles to poll for registry agent_id after startAgent (default 10). */
  bindAttempts?: number;
  /** Delay between bind refresh cycles in ms (default 250). */
  bindDelayMs?: number;
  /** Explicit runtime instance (otherwise scoped per BoardStore instance). */
  runtime?: BoardFlowRuntime;
}

export type TrackedRequestOutcome =
  | "answered"
  | "delivery_failed"
  | "no_answer"
  | "timed_out"
  | "cancelled";

export interface TrackedRequest {
  requestId: string;
  roundId: string;
  topicId: string;
  boardId: string;
  seatId: string;
  seatName: string;
  kind: string;
  paneId: string | null;
  agentId: string | null;
  agentSession: string | null;
  promptMessageId: string | null;
  phase: "pending" | "waiting" | "closed";
  outcome: TrackedRequestOutcome | null;
  deliveryError: string | null;
  blocked: boolean;
  createdAt: number;
  sentAt: number | null;
  expiresAt: number | null;
  closedAt: number | null;
  candidateSeenMessageId: string | null;
}

interface BriefBinding {
  paneId: string;
  agentId: string | null;
  sentAt: number;
}

/**
 * Per-store in-memory runtime state for the Advisory Board flow runner.
 * Isolated per BoardStore (or instantiated explicitly in tests) so tests never leak state.
 */
export class BoardFlowRuntime {
  turnMemo = new Map<string, WorkerMemo>();
  requests = new Map<string, TrackedRequest>();
  deliveredCursor = new Map<string, string>();
  briefedBindings = new Map<string, BriefBinding>();
  inFlightStarts = new Map<string, Promise<BoardFlowStartResult>>();
  roundDispatching = new Set<string>();
  topicLocks = new Map<string, Promise<void>>();
  snapshotLock: Promise<void> = Promise.resolve();
  lastSnapshotAt = -Infinity;
  timers = new Map<string, NodeJS.Timeout>();

  cursorKey(seatId: string, topicId: string): string {
    return `${seatId}:${topicId}`;
  }

  clearTimer(requestId: string): void {
    const t = this.timers.get(requestId);
    if (t) {
      clearTimeout(t);
      this.timers.delete(requestId);
    }
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}

const runtimesByStore = new WeakMap<BoardStore, BoardFlowRuntime>();

export function runtimeForContext(ctx: BoardFlowContext, opts?: BoardFlowOptions): BoardFlowRuntime {
  if (opts?.runtime) return opts.runtime;
  let rt = runtimesByStore.get(ctx.store);
  if (!rt) {
    rt = new BoardFlowRuntime();
    runtimesByStore.set(ctx.store, rt);
  }
  return rt;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function formatHerdrError(err: unknown): string {
  const code = err instanceof HerdrError ? err.code : "";
  if (code === "agent_blocked") return "advisor is waiting at an approval or question";
  if (code === "timeout") return "herdr timed out while delivering prompt";
  return err instanceof Error ? err.message : String(err);
}

function slugSeatAgentName(seatName: string): string {
  const cleaned = seatName.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return `adv-${cleaned.slice(0, 24) || "seat"}`;
}

function findLiveAgentForSeat(
  seat: Pick<BoardSeatRow, "agent_id" | "pane_id" | "kind">,
  agents: readonly AgentView[],
): AgentView | undefined {
  if (seat.agent_id) {
    const byId = agents.find((a) => a.id === seat.agent_id);
    if (byId && !byId.stopped && byId.source === "herdr" && byId.herdr) return byId;
    if (byId?.stopped) return undefined;
  }
  if (seat.pane_id) {
    const byPane = agents.find(
      (a) =>
        a.source === "herdr" &&
        !a.stopped &&
        a.herdr?.paneId === seat.pane_id &&
        a.kind === seat.kind &&
        (!seat.agent_id || !a.id || a.id === seat.agent_id),
    );
    if (byPane) return byPane;
  }
  return undefined;
}

function findAgentForRequest(
  req: TrackedRequest,
  agents: readonly AgentView[],
): AgentView | undefined {
  if (req.agentId) {
    const byId = agents.find((a) => a.id === req.agentId);
    if (byId) {
      if (!byId.stopped && req.agentSession && byId.kind !== "agy" && byId.herdr?.agentSession && byId.herdr.agentSession !== req.agentSession) {
        return undefined;
      }
      return byId;
    }
    // If another agent now occupies the same pane, do not attribute its status to this request.
    return undefined;
  }
  if (!req.paneId) return undefined;
  const byPane = agents.find(
    (a) =>
      a.source === "herdr" &&
      a.herdr?.paneId === req.paneId &&
      a.kind === req.kind,
  );
  if (!byPane) return undefined;
  if (req.agentSession && byPane.kind !== "agy" && byPane.herdr?.agentSession && byPane.herdr.agentSession !== req.agentSession) {
    return undefined;
  }
  return byPane;
}

function resolveWorkstreamContext(
  ctx: BoardFlowContext,
  workstreamId: string,
): { name: string | null; cwd: string | null; workspaceId: string | null } {
  const wsList: WorkstreamView[] = ctx.snapshot.workstreams?.length
    ? ctx.snapshot.workstreams
    : ctx.registry.listWorkstreams().map((w) => ({
        id: w.id,
        name: w.name,
        mainId: w.main_agent_id,
        threadIds: [],
        orchestratorId: w.orchestrator_id ?? null,
      }));
  const ws = wsList.find((w) => w.id === workstreamId) ?? null;
  const idx = placeIndex(
    ctx.snapshot.agents,
    wsList,
    ctx.snapshot.ideas ?? [],
    ctx.snapshot.boardSeats ?? [],
  );
  const members = idx.members(workstreamId);
  const main = ws?.mainId ? ctx.snapshot.agents.find((a) => a.id === ws.mainId) : undefined;
  const cwd = main?.projects[0] ?? members.find((a) => a.projects[0])?.projects[0] ?? null;
  const workspaceId = mainWorkspace(members);
  return { name: ws?.name ?? null, cwd, workspaceId };
}

function serializeTopicWork(
  rt: BoardFlowRuntime,
  topicId: string,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = rt.topicLocks.get(topicId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.catch(() => undefined);
  rt.topicLocks.set(topicId, tail);
  return next.finally(() => {
    if (rt.topicLocks.get(topicId) === tail) rt.topicLocks.delete(topicId);
  });
}

function serializeSnapshotWork(
  rt: BoardFlowRuntime,
  fn: () => Promise<void>,
): Promise<void> {
  const next = rt.snapshotLock.catch(() => undefined).then(fn);
  rt.snapshotLock = next.catch(() => undefined);
  return next;
}

function isBriefAlreadySent(
  rt: BoardFlowRuntime,
  seat: BoardSeatRow,
  paneId: string,
  agentId: string | null,
): boolean {
  const binding = rt.briefedBindings.get(seat.id);
  if (binding && binding.paneId === paneId && (!agentId || !binding.agentId || binding.agentId === agentId)) {
    return true;
  }
  return false;
}

function sendSeatBriefPayload(
  ctx: BoardFlowContext,
  seat: BoardSeatRow,
  workstreamName: string,
): string {
  const peers = ctx.store
    .listSeats(seat.board_id)
    .filter((p) => p.id !== seat.id && p.active !== 0)
    .map((p) => ({ name: p.name, label: p.label, roleText: p.role_text, kind: p.kind }));

  return buildSeatBrief({
    seatName: seat.name,
    seatLabel: seat.label,
    roleText: seat.role_text,
    kind: seat.kind,
    workstreamId: seat.workstream_id,
    workstreamName,
    peerSeats: peers,
  });
}

function closeTrackingEntry(
  rt: BoardFlowRuntime,
  requestId: string,
  outcome: TrackedRequestOutcome,
  now: number,
  deliveryError: string | null = null,
): void {
  rt.clearTimer(requestId);
  rt.turnMemo.delete(requestId);
  const tr = rt.requests.get(requestId);
  if (tr) {
    tr.phase = "closed";
    tr.outcome = outcome;
    tr.closedAt = now;
    if (deliveryError !== null) tr.deliveryError = deliveryError;
    rt.requests.delete(requestId);
  }
}

function markTopicRequestsStale(
  rt: BoardFlowRuntime,
  topicId: string,
  now: number,
): void {
  for (const [reqId, tr] of rt.requests) {
    if (tr.topicId === topicId) {
      closeTrackingEntry(rt, reqId, "cancelled", now);
    }
  }
}

function finalizeRequestNoAnswer(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  req: { id: string; topicId: string; roundId: string; seatId: string; promptMessageId: string | null },
  status: "no_answer" | "timed_out",
  outcome: TrackedRequestOutcome,
  noteText: string,
  now: number,
  deliveryError: string | null = null,
): boolean {
  closeTrackingEntry(rt, req.id, outcome, now, deliveryError);
  const closed = ctx.store.closeRequest(req.id, status, now);
  if (!closed) return false;
  ctx.store.postSystemMessage(
    req.topicId,
    {
      text: noteText,
      kind: "no-answer",
      seatId: req.seatId,
      roundId: req.roundId,
      requestId: req.id,
      replyToMessageId: req.promptMessageId,
    },
    now,
  );
  return true;
}

/**
 * Checks whether all requests in an open round are closed, and if so marks the round
 * completed (or timed_out / cancelled) and resets topic flowState to waiting_user.
 */
export function maybeCompleteRound(
  ctx: BoardFlowContext,
  roundId: string,
  now = ctx.now(),
  opts?: BoardFlowOptions,
): BoardRoundView | null {
  const rt = runtimeForContext(ctx, opts);
  if (rt.roundDispatching.has(roundId)) return null;
  const round = ctx.store.getRound(roundId);
  if (!round || round.status !== "open") return null;
  const reqs = ctx.store.listRoundRequests(roundId);
  if (reqs.length === 0 || reqs.some((r) => r.status === "open")) return null;

  let finalStatus: Exclude<BoardRoundStatus, "open"> = "completed";
  if (reqs.every((r) => r.status === "cancelled")) finalStatus = "cancelled";
  else if (reqs.every((r) => r.status === "timed_out")) finalStatus = "timed_out";

  for (const r of reqs) {
    rt.clearTimer(r.id);
    rt.turnMemo.delete(r.id);
    rt.requests.delete(r.id);
  }
  return ctx.store.completeRound(roundId, finalStatus, now);
}

/**
 * Spawns (or reuses) a herdr pane for an advisory board seat, starts the seat agent,
 * binds paneId/agentId in the store, and sends the one-time seat brief.
 */
export async function startBoardSeat(
  ctx: BoardFlowContext,
  seatId: string,
  opts?: BoardFlowOptions,
): Promise<BoardFlowStartResult> {
  const rt = runtimeForContext(ctx, opts);
  const pending = rt.inFlightStarts.get(seatId);
  if (pending) return pending;

  const task = startBoardSeatInternal(ctx, rt, seatId, opts).finally(() => {
    if (rt.inFlightStarts.get(seatId) === task) rt.inFlightStarts.delete(seatId);
  });
  rt.inFlightStarts.set(seatId, task);
  return task;
}

async function startBoardSeatInternal(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  seatId: string,
  opts?: BoardFlowOptions,
): Promise<BoardFlowStartResult> {
  const seat = ctx.store.getSeat(seatId);
  if (!seat || seat.active === 0) {
    throw new RegistryError(404, "unknown or inactive advisory board seat");
  }
  const board = ctx.store.getBoard(seat.board_id);
  if (!board) throw new RegistryError(404, "unknown board");

  const wsInfo = resolveWorkstreamContext(ctx, board.workstreamId);
  const wsName = wsInfo.name ?? board.workstreamId;

  // Check if the seat already has a live running agent in herdr.
  let liveSnapshotAgent = findLiveAgentForSeat(seat, ctx.snapshot.agents);
  let liveHerdrAgents: HerdrAgent[] | null = await ctx.listAgents().catch(() => null);
  if (liveSnapshotAgent?.herdr?.paneId && liveHerdrAgents !== null) {
    const confirmed = liveHerdrAgents.find(
      (a) => a.pane_id === liveSnapshotAgent!.herdr!.paneId && a.agent === seat.kind,
    );
    if (!confirmed) liveSnapshotAgent = undefined;
  }

  let paneId = liveSnapshotAgent?.herdr?.paneId ?? null;
  let agentId = liveSnapshotAgent?.id || seat.agent_id || null;
  let spawned = false;
  let whereDesc = paneId ? `existing pane ${paneId}` : "";

  if (!paneId && seat.pane_id && liveHerdrAgents !== null) {
    const livePane = liveHerdrAgents.find((a) => a.pane_id === seat.pane_id && a.agent === seat.kind);
    if (livePane) {
      paneId = seat.pane_id;
      whereDesc = `existing pane ${paneId}`;
    }
  }

  if (!paneId) {
    const makePane = opts?.createPane ?? paneInPlace;
    let created: { pane: string; where: string };
    try {
      created = await makePane({ name: wsInfo.name, workspaceId: wsInfo.workspaceId }, wsInfo.cwd, ctx.herdrSocket);
    } catch (err) {
      throw new RegistryError(502, `failed to open pane for @${seat.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    paneId = created.pane;
    whereDesc = created.where;
    agentId = null;
    spawned = true;

    try {
      await ctx.startAgent(paneId, slugSeatAgentName(seat.name), seat.kind, []);
    } catch (err) {
      throw new RegistryError(502, `failed to start ${seat.kind} for @${seat.name} in ${paneId}: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Store paneId immediately so refresh()'s reconcileSeatAgents can bind agentId.
    ctx.store.bindSeatAgent(seatId, null, paneId, ctx.now());

    const maxAttempts = opts?.bindAttempts ?? DEFAULT_BIND_ATTEMPTS;
    const delayMs = opts?.bindDelayMs ?? DEFAULT_BIND_DELAY_MS;
    for (let i = 0; i < maxAttempts && !agentId; i++) {
      await ctx.refresh();
      const reloaded = ctx.store.getSeat(seatId);
      if (reloaded?.agent_id) {
        agentId = reloaded.agent_id;
        break;
      }
      const fromSnapshot = ctx.snapshot.agents.find(
        (a) => a.herdr?.paneId === paneId && a.id && !a.stopped && a.kind === seat.kind,
      );
      if (fromSnapshot) {
        agentId = fromSnapshot.id;
        ctx.store.bindSeatAgent(seatId, agentId, paneId, ctx.now());
        break;
      }
      if (i + 1 < maxAttempts) await sleep(delayMs);
    }
    liveHerdrAgents = await ctx.listAgents().catch(() => liveHerdrAgents);
  } else if (agentId !== seat.agent_id || paneId !== seat.pane_id) {
    ctx.store.bindSeatAgent(seatId, agentId, paneId, ctx.now());
  }

  // Verify the live agent kind before typing the brief so nothing ever lands in a bare shell.
  if (liveHerdrAgents !== null && (!spawned || liveHerdrAgents.length > 0)) {
    const running = liveHerdrAgents.find((a) => a.pane_id === paneId);
    if (!running || running.agent !== seat.kind) {
      throw new RegistryError(
        502,
        `pane ${paneId} does not run ${seat.kind} (found ${running?.agent ?? "none"}); one-time brief not sent`,
      );
    }
  }

  const freshSeat = ctx.store.getSeat(seatId)!;
  let briefSent = false;
  if (spawned || !isBriefAlreadySent(rt, freshSeat, paneId, agentId)) {
    const brief = sendSeatBriefPayload(ctx, freshSeat, wsName);
    try {
      await ctx.promptAgent(paneId, brief);
    } catch (err) {
      throw new RegistryError(
        502,
        `started @${seat.name} in ${paneId}, but failed to send seat brief: ${formatHerdrError(err)}`,
      );
    }
    rt.briefedBindings.set(seatId, { paneId, agentId, sentAt: ctx.now() });
    briefSent = true;
  }

  ctx.scheduleRefresh();
  const seatView = ctx.store.listSeatViews(board.id, ctx.snapshot.agents).find((s) => s.id === seatId)!;
  const message = spawned
    ? `started @${seat.name} (${seat.kind}) in ${whereDesc} (${paneId}) and sent seat brief`
    : briefSent
      ? `@${seat.name} is running in ${paneId}; sent seat brief`
      : `@${seat.name} is already running in ${paneId}`;

  return { seat: seatView, paneId, agentId, message };
}

/**
 * Triggered asynchronously right after a user message is persisted on a topic.
 * Step 1 supports `mode === "around"` (blind around-the-table). `mode === "open"` is deferred to step 2.
 */
export async function onUserBoardMessage(
  ctx: BoardFlowContext,
  topicId: string,
  message: BoardMessageView,
  options?: { mode?: BoardTopicMode; autoStart?: boolean; timeoutMs?: number; flow?: BoardFlowOptions },
): Promise<void> {
  const rt = runtimeForContext(ctx, options?.flow);
  await serializeTopicWork(rt, topicId, async () => {
    const topic = ctx.store.getTopic(topicId);
    if (!topic || topic.archived) return;
    const mode = options?.mode ?? topic.mode;
    if (mode !== "around") {
      // Step 1 covers blind around-the-table only; open conversation (step 2) leaves topic waiting for user.
      if (topic.flow_state !== "waiting_user") {
        ctx.store.setTopicFlowState(topicId, { flowState: "waiting_user", activeRoundId: null, activeSeatId: null }, ctx.now());
      }
      return;
    }

    const board = ctx.store.getBoard(topic.board_id);
    if (!board) return;

    const now = ctx.now();
    // Supersede any remaining runtime/store open state on this topic before opening the new round.
    markTopicRequestsStale(rt, topicId, now);
    ctx.store.cancelTopicOpenState(topicId, now);

    const activeSeats = ctx.store.listSeats(board.id).filter((s) => s.active !== 0);
    if (activeSeats.length === 0) {
      ctx.store.setTopicFlowState(topicId, { flowState: "waiting_user", activeRoundId: null, activeSeatId: null, chainCount: 0 }, now);
      return;
    }

    if (options?.autoStart) {
      for (const s of activeSeats) {
        const live = findLiveAgentForSeat(s, ctx.snapshot.agents);
        if (!live) await startBoardSeat(ctx, s.id, options.flow).catch(() => undefined);
      }
    }

    const seats = ctx.store.listSeats(board.id).filter((s) => s.active !== 0);
    const round = ctx.store.createRound({
      boardId: board.id,
      topicId,
      mode: "around",
      triggerMessageId: message.id,
      now,
    });
    rt.roundDispatching.add(round.id);

    const timeoutMs = options?.timeoutMs ?? options?.flow?.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS;
    const expiresAt = timeoutMs > 0 ? now + timeoutMs : null;

    ctx.store.setTopicFlowState(
      topicId,
      { flowState: "around_table", activeRoundId: round.id, activeSeatId: null, chainCount: 0 },
      now,
    );

    const allMessages = ctx.store.listMessages(topicId);
    const rounds = ctx.store.listRounds(topicId);

    // Open all requests before dispatching prompts so an early delivery failure cannot close the round prematurely.
    const dispatches: Array<{
      seat: BoardSeatRow;
      request: BoardRequestView;
      promptText: string;
      candidateSeenMessageId: string | null;
    }> = [];

    for (const seat of seats) {
      const req = ctx.store.openRequest({
        boardId: board.id,
        topicId,
        roundId: round.id,
        seatId: seat.id,
        mode: "around",
        promptMessageId: message.id,
        expiresAt,
        now,
      });

      const deliveredId = rt.deliveredCursor.get(rt.cursorKey(seat.id, topicId)) ?? null;
      const history = selectBlindTurnHistory(allMessages, {
        topicId,
        roundId: round.id,
        seatId: seat.id,
        deliveredMessageId: deliveredId,
        lastSeenMessageId: seat.last_seen_message_id,
        rounds,
        excludeMessageIds: [message.id],
      });

      const promptText = buildBlindTurnPrompt({
        seatName: seat.name,
        seatLabel: seat.label,
        topicId,
        topicTitle: topic.title,
        roundId: round.id,
        requestId: req.id,
        recentMessages: history.items,
        userPrompt: message.text,
      });

      const tracked: TrackedRequest = {
        requestId: req.id,
        roundId: round.id,
        topicId,
        boardId: board.id,
        seatId: seat.id,
        seatName: seat.name,
        kind: seat.kind,
        paneId: seat.pane_id,
        agentId: seat.agent_id,
        agentSession: null,
        promptMessageId: message.id,
        phase: "pending",
        outcome: null,
        deliveryError: null,
        blocked: false,
        createdAt: now,
        sentAt: null,
        expiresAt,
        closedAt: null,
        candidateSeenMessageId: history.cursorMessageId,
      };
      rt.requests.set(req.id, tracked);

      dispatches.push({
        seat,
        request: req,
        promptText,
        candidateSeenMessageId: history.cursorMessageId,
      });
    }

    let liveHerdrAgents: HerdrAgent[] | null = null;
    try {
      liveHerdrAgents = await ctx.listAgents().catch(() => null);
      await Promise.all(
        dispatches.map((d) =>
          dispatchSeatBlindTurn(ctx, rt, d, liveHerdrAgents, timeoutMs, options?.flow),
        ),
      );
    } finally {
      rt.roundDispatching.delete(round.id);
    }

    maybeCompleteRound(ctx, round.id, ctx.now(), options?.flow);
    ctx.scheduleRefresh();
  });
}

async function dispatchSeatBlindTurn(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  item: {
    seat: BoardSeatRow;
    request: BoardRequestView;
    promptText: string;
    candidateSeenMessageId: string | null;
  },
  liveHerdrAgents: HerdrAgent[] | null,
  timeoutMs: number,
  opts?: BoardFlowOptions,
): Promise<void> {
  const { seat, request, promptText, candidateSeenMessageId } = item;
  const tracked = rt.requests.get(request.id);
  if (!tracked || tracked.phase !== "pending") return;

  // Check if the request was cancelled/closed before dispatch began.
  const currentStoreReq = ctx.store.getRequest(request.id);
  if (!currentStoreReq || currentStoreReq.status !== "open") {
    closeTrackingEntry(rt, request.id, "cancelled", ctx.now());
    return;
  }

  const snapAgent = findLiveAgentForSeat(seat, ctx.snapshot.agents);
  const paneId = snapAgent?.herdr?.paneId ?? seat.pane_id;
  if (!paneId || (seat.agent_id && !snapAgent && ctx.snapshot.agents.some((a) => a.id === seat.agent_id && a.stopped))) {
    const reason = `@${seat.name} has no running herdr pane`;
    finalizeRequestNoAnswer(
      ctx,
      rt,
      { id: request.id, topicId: request.topicId, roundId: request.roundId, seatId: seat.id, promptMessageId: request.promptMessageId },
      "no_answer",
      "delivery_failed",
      `No answer (${reason}).`,
      ctx.now(),
      reason,
    );
    return;
  }

  if (liveHerdrAgents !== null) {
    const live = liveHerdrAgents.find((a) => a.pane_id === paneId);
    if (!live || !live.agent || live.agent === "unknown" || live.agent !== seat.kind) {
      const reason =
        !live || !live.agent || live.agent === "unknown"
          ? `no running agent in pane ${paneId}`
          : `pane ${paneId} runs ${live.agent} instead of ${seat.kind}`;
      finalizeRequestNoAnswer(
        ctx,
        rt,
        { id: request.id, topicId: request.topicId, roundId: request.roundId, seatId: seat.id, promptMessageId: request.promptMessageId },
        "no_answer",
        "delivery_failed",
        `No answer (${reason}).`,
        ctx.now(),
        reason,
      );
      return;
    }
  }

  const preStatus = snapAgent?.status ?? "idle";

  try {
    await ctx.promptAgent(paneId, promptText);
  } catch (err) {
    const reason = formatHerdrError(err);
    finalizeRequestNoAnswer(
      ctx,
      rt,
      { id: request.id, topicId: request.topicId, roundId: request.roundId, seatId: seat.id, promptMessageId: request.promptMessageId },
      "no_answer",
      "delivery_failed",
      `No answer (delivery failed: ${reason}).`,
      ctx.now(),
      reason,
    );
    return;
  }

  const sentAt = ctx.now();
  // Guard against stale completion if cancelled, timed out, or already replied while promptAgent was in flight.
  const latestStoreReq = ctx.store.getRequest(request.id);
  const currentTracked = rt.requests.get(request.id);
  if (!currentTracked || currentTracked.phase !== "pending" || !latestStoreReq || latestStoreReq.status !== "open") {
    return;
  }

  currentTracked.phase = "waiting";
  currentTracked.sentAt = sentAt;
  currentTracked.paneId = paneId;
  currentTracked.agentId = snapAgent?.id || seat.agent_id || null;
  currentTracked.agentSession = snapAgent?.herdr?.agentSession ?? null;

  if (candidateSeenMessageId) {
    rt.deliveredCursor.set(rt.cursorKey(seat.id, request.topicId), candidateSeenMessageId);
  }

  // Seed turn-end memo in server/health.ts format keyed by request.id so stale turns from before sentAt cannot fire.
  rt.turnMemo.set(request.id, {
    status: preStatus === "working" ? "working" : "idle",
    since: sentAt,
    worked: preStatus === "working",
    told: true,
    ref: paneId,
    label: request.id,
    idea: null,
    wsId: SYNTHETIC_WS_ID,
  });

  if (currentTracked.expiresAt !== null && timeoutMs > 0) {
    const delay = Math.max(1, currentTracked.expiresAt - sentAt);
    const timer = setTimeout(() => {
      rt.timers.delete(request.id);
      const now = ctx.now();
      if (currentTracked.expiresAt === null || now < currentTracked.expiresAt) return;
      if (currentTracked.phase !== "waiting") return;
      const changed = finalizeRequestNoAnswer(
        ctx,
        rt,
        { id: request.id, topicId: request.topicId, roundId: request.roundId, seatId: seat.id, promptMessageId: request.promptMessageId },
        "timed_out",
        "timed_out",
        "No answer (timed out).",
        now,
      );
      if (changed) {
        maybeCompleteRound(ctx, request.roundId, now, opts);
        ctx.scheduleRefresh();
      }
    }, delay);
    timer.unref();
    rt.timers.set(request.id, timer);
  }
}

/**
 * Called right after POST /api/act/board/reply validates and persists a seat reply.
 * Clears open tracking for the request so late turn-ends never treat it as unanswered.
 */
export async function onSeatBoardReply(
  ctx: BoardFlowContext,
  topicId: string,
  _message: BoardMessageView,
  request: BoardRequestView,
  opts?: BoardFlowOptions,
): Promise<void> {
  const rt = runtimeForContext(ctx, opts);
  closeTrackingEntry(rt, request.id, "answered", ctx.now());
  if (request.mode === "around") {
    maybeCompleteRound(ctx, request.roundId, ctx.now(), opts);
    ctx.scheduleRefresh();
  }
}

/**
 * Called on every snapshot refresh (poll + HerdrWatcher).
 * Reuses server/health.ts turn-end detection (workerChanges + SETTLE_MS) to detect turn-end with
 * no board reply, enforces request timeouts, completes around rounds, and guards against stale events.
 */
export async function onBoardSnapshot(
  ctx: BoardFlowContext,
  snapshot: Snapshot,
  opts?: BoardFlowOptions,
): Promise<void> {
  const rt = runtimeForContext(ctx, opts);
  await serializeSnapshotWork(rt, async () => {
    const now = ctx.now();
    // Stale out-of-order snapshot guard.
    if (snapshot.generatedAt < rt.lastSnapshotAt) return;
    rt.lastSnapshotAt = snapshot.generatedAt;

    const openReqs = ctx.store.listOpenRequests();
    const openById = new Map(openReqs.map((r) => [r.id, r]));
    const dirtyRounds = new Set<string>();
    let changed = false;

    // 1. Prune tracked requests that were already closed externally (e.g., board reply, interrupt, delete seat).
    for (const [reqId, tr] of rt.requests) {
      if (!openById.has(reqId)) {
        closeTrackingEntry(rt, reqId, "cancelled", now);
      } else if (tr.phase === "closed") {
        rt.requests.delete(reqId);
        rt.turnMemo.delete(reqId);
      }
    }

    // 2. Enforce timeouts across ALL open requests (including after server restart).
    for (const req of openReqs) {
      if (req.expiresAt !== null && now >= req.expiresAt) {
        if (
          finalizeRequestNoAnswer(
            ctx,
            rt,
            req,
            "timed_out",
            "timed_out",
            "No answer (timed out).",
            now,
          )
        ) {
          dirtyRounds.add(req.roundId);
          changed = true;
        }
      }
    }

    // 3. Reuse existing turn-end detection (workerChanges + SETTLE_MS) when herdr is healthy.
    const herdrHealth = snapshot.health.find((h) => h.source === "herdr");
    const herdrOk = herdrHealth ? herdrHealth.ok : true;

    if (herdrOk) {
      const syntheticWs: WorkstreamView = {
        id: SYNTHETIC_WS_ID,
        name: "__board__",
        mainId: null,
        threadIds: [],
        orchestratorId: SYNTHETIC_ORCH_ID,
      };
      const syntheticOrch: AgentView = {
        key: `herdr:${SYNTHETIC_ORCH_ID}`,
        id: SYNTHETIC_ORCH_ID,
        source: "herdr",
        kind: "codex",
        title: "board-orch",
        status: "idle",
        projects: [],
        lastActivityAt: null,
        role: "unassigned",
        roleNote: "",
        parentKey: null,
        parentSource: null,
        herdr: {
          paneId: SYNTHETIC_ORCH_ID,
          workspaceId: "w0",
          tabId: "w0:t0",
          name: null,
          focused: false,
          agentSession: null,
        },
      };

      const projectedAgents: AgentView[] = [syntheticOrch];
      const activeMemoIds = new Set<string>();

      for (const req of openReqs) {
        if (req.expiresAt !== null && now >= req.expiresAt) continue;
        const tr = rt.requests.get(req.id);
        if (!tr || tr.phase !== "waiting" || tr.sentAt === null) continue;
        // Stale snapshot guard: ignore snapshots captured before this prompt was delivered.
        if (snapshot.generatedAt < tr.sentAt) continue;

        activeMemoIds.add(req.id);
        const match = findAgentForRequest(tr, snapshot.agents);
        if (match) {
          projectedAgents.push({
            ...match,
            id: req.id,
            ideaId: SYNTHETIC_WS_ID,
            ideaLabel: req.id,
          });
        }
      }

      // Only pass memos for active requests eligible on this snapshot so unrelated/stale requests are untouched.
      const scopedPrevMemo = new Map<string, WorkerMemo>();
      for (const id of activeMemoIds) {
        const m = rt.turnMemo.get(id);
        if (m) scopedPrevMemo.set(id, m);
      }

      if (activeMemoIds.size > 0 || scopedPrevMemo.size > 0) {
        const settleMs = opts?.settleMs ?? SETTLE_MS;
        const res = workerChanges(scopedPrevMemo, projectedAgents, [syntheticWs], [], now, settleMs);
        for (const id of activeMemoIds) {
          const updated = res.memo.get(id);
          if (updated) rt.turnMemo.set(id, updated);
          else rt.turnMemo.delete(id);
        }

        const events = res.events.get(SYNTHETIC_WS_ID) ?? [];
        for (const ev of events) {
          const reqId = ev.label;
          if (!reqId) continue;
          const tr = rt.requests.get(reqId);
          const storeReq = openById.get(reqId);
          if (!tr || tr.phase !== "waiting" || !storeReq || storeReq.status !== "open") continue;

          if (ev.kind === "blocked") {
            tr.blocked = true;
            continue;
          }

          if (ev.kind === "finished" || ev.kind === "stopped") {
            const noteText =
              ev.kind === "stopped"
                ? ev.status === "gone"
                  ? "No answer (advisor pane closed)."
                  : "No answer (advisor stopped)."
                : "No answer (turn ended without posting).";
            if (
              finalizeRequestNoAnswer(
                ctx,
                rt,
                storeReq,
                "no_answer",
                "no_answer",
                noteText,
                now,
              )
            ) {
              dirtyRounds.add(storeReq.roundId);
              changed = true;
            }
          }
        }
      }
    }

    // 4. Complete any affected rounds (or any open around round whose requests are all closed).
    for (const roundId of dirtyRounds) {
      if (maybeCompleteRound(ctx, roundId, now, opts)) changed = true;
    }

    if (changed) ctx.scheduleRefresh();
  });
}

/**
 * Cancels any active round and open requests on a topic and resets flowState to "waiting_user".
 */
export async function interruptTopic(
  ctx: BoardFlowContext,
  topicId: string,
  opts?: BoardFlowOptions,
): Promise<BoardTopicView> {
  const rt = runtimeForContext(ctx, opts);
  const now = ctx.now();
  markTopicRequestsStale(rt, topicId, now);
  const updated = ctx.store.cancelTopicOpenState(topicId, now);
  ctx.scheduleRefresh();
  return updated;
}

/** Step 3 (outside step 1 scope). */
export async function synthesizeTopic(
  _ctx: BoardFlowContext,
  _topicId: string,
): Promise<BoardMessageView> {
  throw new RegistryError(501, "advisory board synthesis is not implemented yet (step 3)");
}

/** Step 4 (outside step 1 scope). */
export async function reviveBoardSeat(
  _ctx: BoardFlowContext,
  _seatId: string,
): Promise<BoardFlowStartResult> {
  throw new RegistryError(501, "advisory board seat revive is not implemented yet (step 4)");
}
