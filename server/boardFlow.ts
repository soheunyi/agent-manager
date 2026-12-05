// Advisory Board flow runner (step 1: seat startup / one-time brief + blind around-the-table).
// Owns request tracking, herdr prompting, turn-end detection reuse (server/health.ts),
// timeout/delivery-failure/no-answer finalization, and stale-event guards.

import type {
  AgentView,
  BoardMessageView,
  BoardRequestView,
  BoardRoundStatus,
  BoardRoundView,
  BoardSeatKind,
  BoardTopicMode,
  BoardTopicView,
  Snapshot,
  WorkstreamView,
} from "../shared/types.ts";
import { placeIndex } from "../shared/places.ts";
import { buildBlindTurnPrompt, buildSeatBrief, selectBlindTurnHistory } from "./boardPrompts.ts";
import type { BoardFlowContext, BoardFlowStartResult, BoardSeatRow, BoardStore } from "./boardStore.ts";
import { SETTLE_MS, workerChanges, type WorkerMemo } from "./health.ts";
import {
  createTab,
  createWorkspace,
  getAgent,
  HerdrError,
  listPanes,
  listTabs,
  listWorkspaces,
  READY_POLL_MS,
  READY_TIMEOUT_MS,
  splitTargetPane,
  waitForAgentReady,
  type HerdrAgent,
  type HerdrPane,
  type HerdrTab,
} from "./herdr.ts";
import { mainWorkspace, type WorkstreamPlace } from "./open.ts";
import { RegistryError } from "./registry.ts";

export type { BoardFlowContext, BoardFlowStartResult };

export const ADVISORS_TAB_LABEL = "advisory-board";
export const DEFAULT_AGY_MODEL = "gemini-4-hydrogen-medium";
export const DEFAULT_READY_TIMEOUT_MS = READY_TIMEOUT_MS;
export const DEFAULT_READY_POLL_MS = READY_POLL_MS;
export const DEFAULT_ROUND_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_BIND_ATTEMPTS = 10;
const DEFAULT_BIND_DELAY_MS = 250;
const SYNTHETIC_WS_ID = "__board_turn_watch__";
const SYNTHETIC_ORCH_ID = "__board_turn_orch__";

export interface BoardFlowHerdrOps {
  getAgent?: (target: string, socket: string, timeoutMs?: number) => Promise<HerdrAgent | null>;
  listWorkspaces?: (socket: string) => Promise<{ workspace_id: string; label?: string | null }[]>;
  createWorkspace?: (
    cwd: string | null,
    label: string | null,
    focus: boolean,
    socket: string,
  ) => Promise<{ workspace: { workspace_id: string; label?: string | null }; tab: HerdrTab; root_pane: HerdrPane }>;
  listTabs?: (workspaceId: string | null, socket: string) => Promise<HerdrTab[]>;
  createTab?: (
    workspaceId: string | null,
    label: string | null,
    cwd: string | null,
    focus: boolean,
    socket: string,
  ) => Promise<{ tab: HerdrTab; root_pane: HerdrPane }>;
  listPanes?: (workspaceId: string | null, socket: string) => Promise<HerdrPane[]>;
  splitTargetPane?: (
    paneId: string,
    cwd: string | null,
    direction: "right" | "down",
    focus: boolean,
    socket: string,
  ) => Promise<HerdrPane>;
}

export interface BoardFlowOptions {
  /** Override pane creation/splitting (used by unit tests to avoid touching herdr.sock). */
  createPane?: (place: WorkstreamPlace, cwd: string | null, socket: string) => Promise<{ pane: string; where: string }>;
  /** Override herdr socket primitives (used by regression tests). */
  herdr?: BoardFlowHerdrOps;
  /** Override interactive_ready polling deadline in ms (defaults to 60_000 ms). */
  readyTimeoutMs?: number;
  /** Override interactive_ready polling interval in ms (defaults to 250 ms). */
  readyPollMs?: number;
  /** Override brief turn completion deadline in ms (defaults to readyTimeoutMs / 60_000 ms). */
  briefTimeoutMs?: number;
  /** Override brief turn settle window in ms (defaults to settleMs / SETTLE_MS). */
  briefSettleMs?: number;
  /** If true, startBoardSeat awaits brief turn completion before returning (defaults to false; round sends always await brief completion). */
  waitForBriefTurn?: boolean;
  /** Clock for readiness polling deadline (defaults to Date.now). */
  readyNow?: () => number;
  /** Sleep override for deterministic readiness polling tests. */
  sleep?: (ms: number) => Promise<void>;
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
  | "no_answer"
  | "cancelled";

export type TrackedLateReason =
  | "delivery_failed"
  | "blocked"
  | "stopped"
  | "turn_ended";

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
  phase: "pending" | "waiting" | "late" | "closed";
  lateReason: TrackedLateReason | null;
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

interface BriefTurnTracker {
  seatId: string;
  seatName: string;
  kind: BoardSeatKind;
  paneId: string;
  agentId: string | null;
  sentAt: number;
  preCompletionSeq: number | null | undefined;
  turnDone: boolean;
  turnError: string | null;
  memo: WorkerMemo;
  waitPromise: Promise<void> | null;
  notifyWaiter: (() => void) | null;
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
  briefTurns = new Map<string, BriefTurnTracker>();
  inFlightStarts = new Map<string, Promise<BoardFlowStartResult>>();
  claimedPanes = new Set<string>();
  tabLocks = new Map<string, Promise<void>>();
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
    for (const tracker of this.briefTurns.values()) {
      if (!tracker.turnDone && !tracker.turnError) {
        tracker.turnError = "board flow runtime stopped";
        tracker.notifyWaiter?.();
      }
    }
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

/**
 * Extra CLI args passed to `herdr agent.start` for a board seat.
 * Antigravity seats launch with `--model <seat model or gemini-4-hydrogen-medium> --mode accept-edits`;
 * other providers keep default launch args.
 */
export function seatStartArgs(seat: Pick<BoardSeatRow, "kind" | "model">): string[] {
  if (seat.kind !== "agy") return [];
  const model = seat.model?.trim() || DEFAULT_AGY_MODEL;
  return ["--model", model, "--mode", "accept-edits"];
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
  boardSeats: readonly BoardSeatRow[] = [],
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
  const seatMatchedAgents = ctx.snapshot.agents.filter((a) =>
    boardSeats.some(
      (s) =>
        s.active !== 0 &&
        ((s.agent_id && a.id === s.agent_id) || (s.pane_id && a.herdr?.paneId === s.pane_id)),
    ),
  );
  const allWorkstreamAgents = [...members, ...seatMatchedAgents];
  const main = ws?.mainId ? ctx.snapshot.agents.find((a) => a.id === ws.mainId) : undefined;
  const cwd = main?.projects[0] ?? allWorkstreamAgents.find((a) => a.projects[0])?.projects[0] ?? null;
  const workspaceId = mainWorkspace(allWorkstreamAgents);
  return { name: ws?.name ?? null, cwd, workspaceId };
}

function serializeKeyed<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  return next.finally(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
}

function serializeTopicWork(
  rt: BoardFlowRuntime,
  topicId: string,
  fn: () => Promise<void>,
): Promise<void> {
  return serializeKeyed(rt.topicLocks, topicId, fn);
}

function serializeTabAllocation<T>(
  rt: BoardFlowRuntime,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  return serializeKeyed(rt.tabLocks, key, fn);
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

function createSyntheticBoardTurnWorld(): { ws: WorkstreamView; orch: AgentView } {
  const ws: WorkstreamView = {
    id: SYNTHETIC_WS_ID,
    name: "__board__",
    mainId: null,
    threadIds: [],
    orchestratorId: SYNTHETIC_ORCH_ID,
  };
  const orch: AgentView = {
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
  return { ws, orch };
}

function sendSeatBriefPayload(
  ctx: BoardFlowContext,
  seat: BoardSeatRow,
  workstreamName: string,
  workstreamCwd: string | null = null,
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
    cwd: workstreamCwd,
  });
}

function briefMemoId(seatId: string): string {
  return `brief:${seatId}`;
}

function recordBriefSent(
  rt: BoardFlowRuntime,
  seat: BoardSeatRow,
  paneId: string,
  agentId: string | null,
  preAgent: HerdrAgent | null | undefined,
  sentAt: number,
): BriefTurnTracker {
  rt.briefedBindings.set(seat.id, { paneId, agentId, sentAt });
  const preCompletionSeq =
    preAgent && "completion_seq" in preAgent ? (preAgent.completion_seq ?? null) : undefined;
  const memoId = briefMemoId(seat.id);
  const tracker: BriefTurnTracker = {
    seatId: seat.id,
    seatName: seat.name,
    kind: seat.kind,
    paneId,
    agentId,
    sentAt,
    preCompletionSeq,
    turnDone: false,
    turnError: null,
    memo: {
      status: "idle",
      since: sentAt,
      worked: false,
      told: true,
      ref: paneId,
      label: memoId,
      idea: null,
      wsId: SYNTHETIC_WS_ID,
    },
    waitPromise: null,
    notifyWaiter: null,
  };
  rt.briefTurns.set(seat.id, tracker);
  return tracker;
}

function stepBriefTurnTracker(
  tracker: BriefTurnTracker,
  status: AgentView["status"] | "done",
  completionSeq: number | null | undefined,
  obsTime: number,
  settleMs: number,
): void {
  if (tracker.turnDone || tracker.turnError) return;

  if (status === "stopped") {
    tracker.turnError = `@${tracker.seatName} stopped in ${tracker.paneId} before finishing startup brief`;
    tracker.notifyWaiter?.();
    return;
  }

  if (
    tracker.preCompletionSeq !== undefined &&
    typeof completionSeq === "number" &&
    completionSeq > (tracker.preCompletionSeq ?? 0)
  ) {
    if (status === "idle" || status === "done") {
      tracker.turnDone = true;
      tracker.notifyWaiter?.();
      return;
    }
    if (status === "working") {
      tracker.memo.worked = true;
    }
  }

  const normalizedStatus: AgentView["status"] =
    status === "working" || status === "blocked" ? status : "idle";
  const memoId = briefMemoId(tracker.seatId);
  const { ws, orch } = createSyntheticBoardTurnWorld();
  const projectedAgent: AgentView = {
    key: `herdr:${tracker.paneId}`,
    id: memoId,
    source: "herdr",
    kind: tracker.kind,
    title: tracker.seatName,
    status: normalizedStatus,
    projects: [],
    lastActivityAt: null,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ideaId: SYNTHETIC_WS_ID,
    ideaLabel: memoId,
    herdr: {
      paneId: tracker.paneId,
      workspaceId: "w0",
      tabId: "w0:t0",
      name: tracker.seatName,
      focused: false,
      agentSession: null,
    },
  };

  const t = Math.max(obsTime, tracker.sentAt);
  const res = workerChanges(new Map([[memoId, tracker.memo]]), [orch, projectedAgent], [ws], [], t, settleMs);
  const updatedMemo = res.memo.get(memoId);
  if (updatedMemo) tracker.memo = updatedMemo;

  for (const ev of res.events.get(SYNTHETIC_WS_ID) ?? []) {
    if (ev.label !== memoId) continue;
    if (ev.kind === "finished") {
      tracker.turnDone = true;
      tracker.notifyWaiter?.();
      return;
    }
    if (ev.kind === "stopped") {
      tracker.turnError = `@${tracker.seatName} stopped in ${tracker.paneId} before finishing startup brief`;
      tracker.notifyWaiter?.();
      return;
    }
  }
}

function isHerdrSocketUnavailable(err: unknown): boolean {
  const code = err instanceof HerdrError ? err.code : (err as { code?: string })?.code;
  return code === "herdr_unavailable" || code === "ENOENT" || code === "ECONNREFUSED" || /ENOENT|ECONNREFUSED/.test(String(err));
}

async function waitForBriefTurnEnd(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  seat: BoardSeatRow,
  opts?: BoardFlowOptions,
): Promise<void> {
  const tracker = rt.briefTurns.get(seat.id);
  if (!tracker || tracker.turnDone) return;
  if (tracker.waitPromise) return tracker.waitPromise;

  tracker.turnError = null;

  const task = (async () => {
    const herdr = resolveHerdrOps(opts);
    const clock = opts?.readyNow ?? ctx.now;
    const sleepFn = opts?.sleep ?? sleep;
    const timeoutMs = opts?.briefTimeoutMs ?? opts?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const pollMs = opts?.readyPollMs ?? DEFAULT_READY_POLL_MS;
    const settleMs = opts?.briefSettleMs ?? opts?.settleMs ?? SETTLE_MS;
    const deadline = Math.max(clock(), tracker.sentAt) + timeoutMs;
    let lastStatus: string = tracker.memo.status;
    let useSnapshotFallback = false;

    while (!tracker.turnDone && !tracker.turnError) {
      const remaining = Math.max(1, deadline - clock());
      let obsStatus: AgentView["status"] | "done" | null = null;
      let completionSeq: number | null | undefined;
      let herdrAgent: HerdrAgent | null | undefined;

      if (!useSnapshotFallback) {
        try {
          herdrAgent = await herdr.getAgent(tracker.paneId, ctx.herdrSocket, Math.min(5000, remaining));
        } catch (err) {
          if (err instanceof HerdrError && err.code === "timeout") {
            herdrAgent = undefined;
          } else if (!opts?.herdr?.getAgent && isHerdrSocketUnavailable(err)) {
            useSnapshotFallback = true;
            herdrAgent = undefined;
          } else {
            throw err;
          }
        }
      }

      if (!useSnapshotFallback && herdrAgent !== undefined) {
        if (!herdrAgent) {
          throw new RegistryError(502, `@${seat.name} lost its herdr pane ${tracker.paneId} before finishing startup brief`);
        }
        if (herdrAgent.launch_pending !== true && herdrAgent.agent && herdrAgent.agent !== seat.kind) {
          throw new RegistryError(
            502,
            `pane ${tracker.paneId} runs ${herdrAgent.agent} instead of ${seat.kind} before startup brief finished`,
          );
        }
        obsStatus = herdrAgent.agent_status;
        completionSeq = herdrAgent.completion_seq;
      } else {
        const list = await ctx.listAgents().catch(() => null);
        const listMatch = list?.find((a) => a.pane_id === tracker.paneId);
        const snapMatch = findLiveAgentForSeat(
          { agent_id: tracker.agentId, pane_id: tracker.paneId, kind: seat.kind },
          ctx.snapshot.agents,
        );
        if (listMatch) {
          obsStatus = listMatch.agent_status;
          completionSeq = listMatch.completion_seq;
        } else if (snapMatch) {
          obsStatus = snapMatch.stopped ? "stopped" : snapMatch.status;
        } else if (ctx.snapshot.generatedAt >= tracker.sentAt && ctx.snapshot.agents.some((a) => a.herdr?.paneId === tracker.paneId && a.stopped)) {
          obsStatus = "stopped";
        }
      }

      if (obsStatus !== null) {
        lastStatus = obsStatus;
        stepBriefTurnTracker(tracker, obsStatus, completionSeq, clock(), settleMs);
      }

      if (tracker.turnDone) return;
      if (tracker.turnError) throw new RegistryError(502, tracker.turnError);

      if (clock() >= deadline) {
        throw new RegistryError(
          502,
          `@${seat.name} in ${tracker.paneId} did not finish its startup brief turn within ${timeoutMs} ms (status=${lastStatus})`,
        );
      }

      const waitMs = Math.min(pollMs, settleMs > 0 ? settleMs : pollMs, Math.max(1, deadline - clock()));
      if (opts?.sleep) {
        await sleepFn(waitMs);
      } else {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (tracker.notifyWaiter === wake) tracker.notifyWaiter = null;
            resolve();
          }, waitMs);
          timer.unref?.();
          const wake = () => {
            clearTimeout(timer);
            if (tracker.notifyWaiter === wake) tracker.notifyWaiter = null;
            resolve();
          };
          tracker.notifyWaiter = wake;
        });
      }
    }

    if (tracker.turnError) throw new RegistryError(502, tracker.turnError);
  })().finally(() => {
    if (tracker.waitPromise === task) tracker.waitPromise = null;
    tracker.notifyWaiter = null;
  });

  tracker.waitPromise = task;
  return task;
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

function timeoutNoAnswerText(tr: TrackedRequest | undefined): string {
  if (!tr) return "No answer (timed out).";
  if (tr.lateReason === "delivery_failed" && tr.deliveryError) {
    return `No answer (timed out; delivery failed: ${tr.deliveryError}).`;
  }
  if (tr.lateReason === "blocked") return "No answer (timed out while paused for approval).";
  if (tr.lateReason === "stopped") return "No answer (timed out after advisor stopped).";
  if (tr.lateReason === "turn_ended") return "No answer (timed out after turn ended without posting).";
  return "No answer (timed out).";
}

function finalizeRequestTimeoutNoAnswer(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  req: { id: string; topicId: string; roundId: string; seatId: string; promptMessageId: string | null },
  now: number,
): boolean {
  const noteText = timeoutNoAnswerText(rt.requests.get(req.id));
  closeTrackingEntry(rt, req.id, "no_answer", now);
  const closed = ctx.store.closeRequest(req.id, "no_answer", now);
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

function markRequestLateInFlow(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  tr: TrackedRequest,
  reason: TrackedLateReason,
  now: number,
  deliveryError: string | null = null,
): "late" | "timed_out" | "noop" {
  rt.turnMemo.delete(tr.requestId);
  if (deliveryError !== null) tr.deliveryError = deliveryError;
  if (reason === "blocked") tr.blocked = true;
  if (tr.expiresAt !== null && now >= tr.expiresAt) {
    const closed = finalizeRequestTimeoutNoAnswer(
      ctx,
      rt,
      {
        id: tr.requestId,
        topicId: tr.topicId,
        roundId: tr.roundId,
        seatId: tr.seatId,
        promptMessageId: tr.promptMessageId,
      },
      now,
    );
    return closed ? "timed_out" : "noop";
  }

  const updated = ctx.store.markRequestLate(tr.requestId, now);
  if (!updated) {
    closeTrackingEntry(rt, tr.requestId, "cancelled", now);
    return "noop";
  }
  tr.phase = "late";
  if (!tr.lateReason) tr.lateReason = reason;
  return "late";
}

function scheduleRequestTimeout(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  tr: TrackedRequest,
  opts?: BoardFlowOptions,
): void {
  if (tr.expiresAt === null || tr.phase === "closed") return;
  rt.clearTimer(tr.requestId);
  const delay = Math.max(1, tr.expiresAt - ctx.now());
  const timer = setTimeout(() => {
    rt.timers.delete(tr.requestId);
    const now = ctx.now();
    if (tr.expiresAt === null || now < tr.expiresAt) return;
    if (tr.phase !== "waiting" && tr.phase !== "late") return;
    const changed = finalizeRequestTimeoutNoAnswer(
      ctx,
      rt,
      {
        id: tr.requestId,
        topicId: tr.topicId,
        roundId: tr.roundId,
        seatId: tr.seatId,
        promptMessageId: tr.promptMessageId,
      },
      now,
    );
    if (changed) {
      maybeCompleteRound(ctx, tr.roundId, now, opts);
      ctx.scheduleRefresh();
    }
  }, delay);
  timer.unref();
  rt.timers.set(tr.requestId, timer);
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
  if (reqs.length === 0 || reqs.some((r) => r.status === "open" || r.status === "late")) return null;

  let finalStatus: Exclude<BoardRoundStatus, "open"> = "completed";
  if (reqs.every((r) => r.status === "cancelled")) finalStatus = "cancelled";
  else if (reqs.every((r) => r.status === "no_answer" || r.status === "timed_out" || r.status === "start_failed")) {
    finalStatus = "timed_out";
  }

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

type ResolvedHerdrOps = Required<BoardFlowHerdrOps>;

function resolveHerdrOps(opts?: BoardFlowOptions): ResolvedHerdrOps {
  return {
    getAgent: opts?.herdr?.getAgent ?? getAgent,
    listWorkspaces: opts?.herdr?.listWorkspaces ?? listWorkspaces,
    createWorkspace: opts?.herdr?.createWorkspace ?? createWorkspace,
    listTabs: opts?.herdr?.listTabs ?? listTabs,
    createTab: opts?.herdr?.createTab ?? createTab,
    listPanes: opts?.herdr?.listPanes ?? listPanes,
    splitTargetPane: opts?.herdr?.splitTargetPane ?? splitTargetPane,
  };
}

/**
 * Finds or creates an "advisory-board" tab in the workstream's workspace and allocates a pane inside it:
 * reuses an unclaimed free pane (such as the tab's initial pane), otherwise splits an existing pane
 * inside that "advisory-board" tab so the user's active tab is never split.
 */
async function ensureAdvisorTabPane(
  ctx: BoardFlowContext,
  rt: BoardFlowRuntime,
  herdr: ResolvedHerdrOps,
  seat: BoardSeatRow,
  place: WorkstreamPlace,
  cwd: string | null,
): Promise<{ pane: string; where: string }> {
  return await serializeTabAllocation(rt, seat.workstream_id, async () => {
    const spaces = await herdr.listWorkspaces(ctx.herdrSocket);
    const existingWs =
      spaces.find((w) => place.workspaceId && w.workspace_id === place.workspaceId) ??
      spaces.find((w) => place.name && w.label === place.name);

    let workspaceId: string;
    let workspaceLabel: string;
    if (existingWs) {
      workspaceId = existingWs.workspace_id;
      workspaceLabel = existingWs.label || existingWs.workspace_id;
    } else {
      const createdWs = await herdr.createWorkspace(cwd, place.name, false, ctx.herdrSocket);
      workspaceId = createdWs.workspace.workspace_id;
      workspaceLabel = createdWs.workspace.label || workspaceId;
    }

    const tabs = await herdr.listTabs(workspaceId, ctx.herdrSocket);
    const advisorsTab = tabs.find(
      (t) => t.workspace_id === workspaceId && t.label === ADVISORS_TAB_LABEL,
    );

    if (!advisorsTab) {
      const createdTab = await herdr.createTab(
        workspaceId,
        ADVISORS_TAB_LABEL,
        cwd,
        false,
        ctx.herdrSocket,
      );
      const paneId = createdTab.root_pane.pane_id;
      rt.claimedPanes.add(paneId);
      return { pane: paneId, where: `new tab "${ADVISORS_TAB_LABEL}" in workspace ${workspaceLabel}` };
    }

    const panes = await herdr.listPanes(workspaceId, ctx.herdrSocket);
    const tabPanes = panes.filter((p) => p.tab_id === advisorsTab.tab_id);
    const otherSeatPanes = new Set(
      ctx.store
        .listSeats(seat.board_id)
        .filter((s) => s.id !== seat.id && s.pane_id)
        .map((s) => s.pane_id!),
    );

    const freeOwnPane = seat.pane_id
      ? tabPanes.find((p) => p.pane_id === seat.pane_id && !p.agent && !rt.claimedPanes.has(p.pane_id))
      : undefined;
    const freeTabPane =
      freeOwnPane ??
      tabPanes.find(
        (p) => !p.agent && !rt.claimedPanes.has(p.pane_id) && !otherSeatPanes.has(p.pane_id),
      );

    if (freeTabPane) {
      rt.claimedPanes.add(freeTabPane.pane_id);
      return { pane: freeTabPane.pane_id, where: `tab "${ADVISORS_TAB_LABEL}" in workspace ${workspaceLabel}` };
    }

    if (tabPanes.length > 0) {
      const anchor = tabPanes[tabPanes.length - 1]!;
      const splitPane = await herdr.splitTargetPane(anchor.pane_id, cwd, "right", false, ctx.herdrSocket);
      rt.claimedPanes.add(splitPane.pane_id);
      return { pane: splitPane.pane_id, where: `tab "${ADVISORS_TAB_LABEL}" in workspace ${workspaceLabel}` };
    }

    const createdTab = await herdr.createTab(
      workspaceId,
      ADVISORS_TAB_LABEL,
      cwd,
      false,
      ctx.herdrSocket,
    );
    const paneId = createdTab.root_pane.pane_id;
    rt.claimedPanes.add(paneId);
    return { pane: paneId, where: `new tab "${ADVISORS_TAB_LABEL}" in workspace ${workspaceLabel}` };
  });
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

  const boardSeats = ctx.store.listSeats(board.id);
  const wsInfo = resolveWorkstreamContext(ctx, board.workstreamId, boardSeats);
  const wsName = wsInfo.name ?? board.workstreamId;
  const herdr = resolveHerdrOps(opts);
  const expectedName = slugSeatAgentName(seat.name);

  // Check if the seat already has a live or launching agent in herdr.
  let liveSnapshotAgent = findLiveAgentForSeat(seat, ctx.snapshot.agents);
  const boundPaneAgent = seat.pane_id
    ? await herdr.getAgent(seat.pane_id, ctx.herdrSocket).catch(() => null)
    : null;
  let liveHerdrAgents: HerdrAgent[] | null = await ctx.listAgents().catch(() => null);

  if (liveSnapshotAgent?.herdr?.paneId && liveHerdrAgents !== null) {
    const confirmed = liveHerdrAgents.find(
      (a) =>
        a.pane_id === liveSnapshotAgent!.herdr!.paneId &&
        (a.agent === seat.kind || a.launch_pending === true),
    );
    if (!confirmed && (!boundPaneAgent || (boundPaneAgent.agent !== seat.kind && boundPaneAgent.launch_pending !== true))) {
      liveSnapshotAgent = undefined;
    }
  }

  let paneId = liveSnapshotAgent?.herdr?.paneId ?? null;
  let agentId = liveSnapshotAgent?.id || seat.agent_id || null;
  let spawned = false;
  let whereDesc = paneId ? `existing pane ${paneId}` : "";

  if (!paneId && boundPaneAgent && (boundPaneAgent.agent === seat.kind || boundPaneAgent.launch_pending === true)) {
    paneId = seat.pane_id!;
    whereDesc = `existing pane ${paneId}`;
  } else if (!paneId && seat.pane_id && liveHerdrAgents !== null) {
    const livePane = liveHerdrAgents.find(
      (a) => a.pane_id === seat.pane_id && (a.agent === seat.kind || a.launch_pending === true),
    );
    if (livePane) {
      paneId = seat.pane_id;
      whereDesc = `existing pane ${paneId}`;
    }
  }

  const preAlreadyBriefed =
    Boolean(paneId) &&
    (isBriefAlreadySent(rt, seat, paneId!, agentId) ||
      seat.last_replied_at !== null ||
      seat.last_seen_message_id !== null);
  const willStartOrWait =
    !paneId || boundPaneAgent?.launch_pending === true || !preAlreadyBriefed;

  if (willStartOrWait) {
    ctx.store.markSeatStarting(seatId, ctx.now());
    ctx.scheduleRefresh();
  }

  let claimedPaneId: string | null = null;
  try {
    if (!paneId) {
      let created: { pane: string; where: string };
      try {
        created = opts?.createPane
          ? await opts.createPane({ name: wsInfo.name, workspaceId: wsInfo.workspaceId }, wsInfo.cwd, ctx.herdrSocket)
          : await ensureAdvisorTabPane(
              ctx,
              rt,
              herdr,
              seat,
              { name: wsInfo.name, workspaceId: wsInfo.workspaceId },
              wsInfo.cwd,
            );
      } catch (err) {
        throw new RegistryError(502, `failed to open pane for @${seat.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      paneId = created.pane;
      whereDesc = created.where;
      claimedPaneId = paneId;
      rt.claimedPanes.add(paneId);
      agentId = null;
      spawned = true;

      try {
        await ctx.startAgent(paneId, expectedName, seat.kind, seatStartArgs(seat));
      } catch (err) {
        throw new RegistryError(502, `failed to start ${seat.kind} for @${seat.name} in ${paneId}: ${err instanceof Error ? err.message : String(err)}`);
      }

      // Store paneId immediately so refresh()'s reconcileSeatAgents can bind agentId and retries do not respawn.
      ctx.store.bindSeatAgent(seatId, null, paneId, ctx.now());
    } else if (agentId !== seat.agent_id || paneId !== seat.pane_id) {
      ctx.store.bindSeatAgent(seatId, agentId, paneId, ctx.now());
    }

    const preBriefSeat = ctx.store.getSeat(seatId)!;
    const alreadyBriefed =
      !spawned &&
      (isBriefAlreadySent(rt, preBriefSeat, paneId, agentId) ||
        preBriefSeat.last_replied_at !== null ||
        preBriefSeat.last_seen_message_id !== null);

    // Wait for herdr agent.get to report interactive_ready before binding/sending the brief.
    let readyAgent: HerdrAgent | null = boundPaneAgent;
    if (spawned || !alreadyBriefed || boundPaneAgent?.launch_pending === true) {
      try {
        readyAgent = await waitForAgentReady(paneId, {
          expectedKind: seat.kind,
          expectedName: spawned ? expectedName : undefined,
          socketPath: ctx.herdrSocket,
          timeoutMs: opts?.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
          pollMs: opts?.readyPollMs ?? DEFAULT_READY_POLL_MS,
          now: opts?.readyNow ?? Date.now,
          sleep: opts?.sleep,
          getAgent: herdr.getAgent,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new RegistryError(
          502,
          `started @${seat.name} in ${paneId}, but agent did not become interactive_ready: ${detail}`,
        );
      }
    }

    if (spawned || !agentId) {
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
    if (!alreadyBriefed && !isBriefAlreadySent(rt, freshSeat, paneId, agentId)) {
      const preAgent =
        readyAgent ??
        liveHerdrAgents?.find((a) => a.pane_id === paneId) ??
        boundPaneAgent ??
        null;
      const brief = sendSeatBriefPayload(ctx, freshSeat, wsName, wsInfo.cwd);
      try {
        await ctx.promptAgent(paneId, brief);
      } catch (err) {
        throw new RegistryError(
          502,
          `started @${seat.name} in ${paneId}, but failed to send seat brief: ${formatHerdrError(err)}`,
        );
      }
      recordBriefSent(rt, freshSeat, paneId, agentId, preAgent, ctx.now());
      briefSent = true;

      if (opts?.waitForBriefTurn) {
        await waitForBriefTurnEnd(ctx, rt, freshSeat, opts);
      }
    }

    if (willStartOrWait || freshSeat.startup_state !== null || agentId !== freshSeat.agent_id || paneId !== freshSeat.pane_id) {
      ctx.store.markSeatStartupSucceeded(seatId, { agentId, paneId }, ctx.now());
    }
    ctx.scheduleRefresh();
    const seatView = ctx.store.listSeatViews(board.id, ctx.snapshot.agents).find((s) => s.id === seatId)!;
    const message = spawned
      ? `started @${seat.name} (${seat.kind}) in ${whereDesc} (${paneId}) and sent seat brief`
      : briefSent
        ? `@${seat.name} is running in ${paneId}; sent seat brief`
        : `@${seat.name} is already running in ${paneId}`;

    return { seat: seatView, paneId, agentId, message };
  } catch (err) {
    ctx.store.markSeatStartupFailed(seatId, err, ctx.now());
    ctx.scheduleRefresh();
    throw err;
  } finally {
    if (claimedPaneId) rt.claimedPanes.delete(claimedPaneId);
  }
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

    const wsCwd = resolveWorkstreamContext(ctx, board.workstreamId, activeSeats).cwd;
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

    // Open all requests before dispatching prompts so the round stays alive during seat startup
    // and an early delivery/startup failure cannot close the round prematurely.
    const dispatches: Array<{
      seat: BoardSeatRow;
      request: BoardRequestView;
      promptText: string;
      candidateSeenMessageId: string | null;
    }> = [];

    for (const seat of activeSeats) {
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
        kind: seat.kind,
        cwd: wsCwd,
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
        lateReason: null,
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

    try {
      await Promise.all(
        dispatches.map((d) =>
          dispatchSeatBlindTurn(ctx, rt, d, options?.autoStart, options?.flow),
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
  autoStartOpt: boolean | undefined,
  opts?: BoardFlowOptions,
): Promise<void> {
  const { seat, request, promptText, candidateSeenMessageId } = item;
  const isCancelled = (): boolean => {
    const tracked = rt.requests.get(request.id);
    const storeReq = ctx.store.getRequest(request.id);
    if (!tracked || tracked.phase !== "pending" || !storeReq || storeReq.status !== "open") {
      closeTrackingEntry(rt, request.id, "cancelled", ctx.now());
      return true;
    }
    return false;
  };

  if (isCancelled()) return;
  const tracked = rt.requests.get(request.id)!;

  const handleDeliveryLoss = (reason: string) => {
    const res = markRequestLateInFlow(ctx, rt, tracked, "delivery_failed", ctx.now(), reason);
    if (res === "late") scheduleRequestTimeout(ctx, rt, tracked, opts);
  };

  const handleStartupFailure = (err: unknown) => {
    const failNow = ctx.now();
    ctx.store.markSeatStartupFailed(seat.id, err, failNow);
    ctx.store.markRequestStartFailed(request.id, err, failNow);
    closeTrackingEntry(rt, request.id, "cancelled", failNow, formatHerdrError(err));
    ctx.scheduleRefresh();
  };

  let seatRow = ctx.store.getSeat(seat.id) ?? seat;
  const initialSnapAgent = findLiveAgentForSeat(seatRow, ctx.snapshot.agents);
  const hasInFlightStart = rt.inFlightStarts.has(seatRow.id);
  const isUnstartedOrFailed =
    seatRow.startup_state === "starting" ||
    seatRow.startup_state === "failed" ||
    (!initialSnapAgent && !seatRow.pane_id && !seatRow.agent_id) ||
    (!initialSnapAgent && seatRow.pane_id !== null && seatRow.agent_id === null);
  const shouldStart =
    autoStartOpt !== false &&
    (hasInFlightStart || isUnstartedOrFailed || (autoStartOpt === true && !initialSnapAgent));

  if (shouldStart) {
    try {
      await startBoardSeat(ctx, seatRow.id, opts);
    } catch (err) {
      handleStartupFailure(err);
      return;
    }
    if (isCancelled()) return;
    seatRow = ctx.store.getSeat(seat.id) ?? seatRow;
  }

  let briefWasAwaited = false;
  if (autoStartOpt !== false) {
    const briefTracker = rt.briefTurns.get(seatRow.id);
    if (briefTracker && !briefTracker.turnDone) {
      briefWasAwaited = true;
      try {
        await waitForBriefTurnEnd(ctx, rt, seatRow, opts);
      } catch (err) {
        handleStartupFailure(err);
        return;
      }
      if (isCancelled()) return;
      seatRow = ctx.store.getSeat(seat.id) ?? seatRow;
    }
  }

  const snapAgent = findLiveAgentForSeat(seatRow, ctx.snapshot.agents);
  const paneId = snapAgent?.herdr?.paneId ?? seatRow.pane_id;
  if (!paneId || (seatRow.agent_id && !snapAgent && ctx.snapshot.agents.some((a) => a.id === seatRow.agent_id && a.stopped))) {
    handleDeliveryLoss(`@${seatRow.name} has no running herdr pane`);
    return;
  }

  const liveHerdrAgents = await ctx.listAgents().catch(() => null);
  if (liveHerdrAgents !== null) {
    let live = liveHerdrAgents.find((a) => a.pane_id === paneId) ?? null;
    if (!live && shouldStart) {
      live = await resolveHerdrOps(opts).getAgent(paneId, ctx.herdrSocket).catch(() => null);
    }
    if (!live || !live.agent || live.agent === "unknown" || live.agent !== seatRow.kind) {
      const reason =
        !live || !live.agent || live.agent === "unknown"
          ? `no running agent in pane ${paneId}`
          : `pane ${paneId} runs ${live.agent} instead of ${seatRow.kind}`;
      handleDeliveryLoss(reason);
      return;
    }
  }

  const preStatus = shouldStart || briefWasAwaited ? "idle" : (snapAgent?.status ?? "idle");

  try {
    await ctx.promptAgent(paneId, promptText);
  } catch (err) {
    handleDeliveryLoss(formatHerdrError(err));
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
  currentTracked.agentId = snapAgent?.id || seatRow.agent_id || null;
  currentTracked.agentSession = snapAgent?.herdr?.agentSession ?? null;

  if (candidateSeenMessageId) {
    rt.deliveredCursor.set(rt.cursorKey(seatRow.id, request.topicId), candidateSeenMessageId);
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

  scheduleRequestTimeout(ctx, rt, currentTracked, opts);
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

    const settleMs = opts?.settleMs ?? SETTLE_MS;
    const briefSettleMs = opts?.briefSettleMs ?? settleMs;

    // 0. Advance background brief-turn trackers (or wake active brief waiters) on post-brief snapshots.
    for (const tracker of rt.briefTurns.values()) {
      if (tracker.turnDone || tracker.turnError || snapshot.generatedAt < tracker.sentAt) continue;
      if (tracker.waitPromise) {
        tracker.notifyWaiter?.();
        continue;
      }
      const match = findLiveAgentForSeat(
        { agent_id: tracker.agentId, pane_id: tracker.paneId, kind: tracker.kind },
        snapshot.agents,
      );
      if (match) {
        stepBriefTurnTracker(tracker, match.stopped ? "stopped" : match.status, undefined, now, briefSettleMs);
      } else if (snapshot.agents.some((a) => (tracker.agentId && a.id === tracker.agentId && a.stopped) || (a.herdr?.paneId === tracker.paneId && a.stopped))) {
        stepBriefTurnTracker(tracker, "stopped", undefined, now, briefSettleMs);
      }
    }

    const openReqs = ctx.store.listOpenRequests();
    const openById = new Map(openReqs.map((r) => [r.id, r]));
    const dirtyRounds = new Set<string>();
    let changed = false;

    // 1. Prune tracked requests that were already closed externally (e.g., board reply, outbox, interrupt, delete seat).
    for (const [reqId, tr] of rt.requests) {
      if (!openById.has(reqId)) {
        dirtyRounds.add(tr.roundId);
        closeTrackingEntry(rt, reqId, "cancelled", now);
      } else if (tr.phase === "closed") {
        rt.requests.delete(reqId);
        rt.turnMemo.delete(reqId);
      }
    }

    // 2. Enforce round timeouts across ALL outstanding (`open` and `late`) requests
    // once startup / brief wait has handed off to the round prompt (`phase !== "pending"`).
    for (const req of openReqs) {
      const tr = rt.requests.get(req.id);
      if (tr?.phase === "pending") continue;
      if (req.expiresAt !== null && now >= req.expiresAt) {
        if (finalizeRequestTimeoutNoAnswer(ctx, rt, req, now)) {
          dirtyRounds.add(req.roundId);
          changed = true;
        }
      }
    }

    // 3. Reuse existing turn-end detection (workerChanges + SETTLE_MS) when herdr is healthy.
    const herdrHealth = snapshot.health.find((h) => h.source === "herdr");
    const herdrOk = herdrHealth ? herdrHealth.ok : true;

    if (herdrOk) {
      const { ws: syntheticWs, orch: syntheticOrch } = createSyntheticBoardTurnWorld();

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

          if (ev.kind === "blocked" || ev.kind === "finished" || ev.kind === "stopped") {
            const reason: TrackedLateReason =
              ev.kind === "blocked" ? "blocked" : ev.kind === "stopped" ? "stopped" : "turn_ended";
            const outcome = markRequestLateInFlow(ctx, rt, tr, reason, now);
            if (outcome === "late") {
              changed = true;
            } else if (outcome === "timed_out") {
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
