// Regression tests for Fix 6: sending an around round when seats are unstarted
// - Normal send route calls startBoardSeat in "advisory-board" tab, waits for interactive_ready,
//   sends the one-time brief, and awaits the END of that specific brief turn before sending the blind round prompt
// - Guards against an initial idle snapshot and never treats brief completion as an unanswered round
// - Keeps the round alive during startup and prevents duplicate starts/briefs
// - Publishes server-driven "starting" seat state and explicit startup errors (seat card + round request)
//   while healthy peer seats proceed and complete the round

import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { boardReply, type BoardActionContext } from "../server/boardActions.ts";
import {
  ADVISORS_TAB_LABEL,
  BoardFlowRuntime,
  DEFAULT_AGY_MODEL,
  onBoardSnapshot,
  onSeatBoardReply,
  onUserBoardMessage,
  startBoardSeat,
  type BoardFlowContext,
  type BoardFlowOptions,
} from "../server/boardFlow.ts";
import { handleBoardRoute, type BoardRouteContext } from "../server/boardRoutes.ts";
import type { HerdrAgent, HerdrPane, HerdrTab } from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { view } from "./helpers.ts";

interface UnstartedHarnessOpts {
  initialTime?: number;
  failingSeats?: Partial<Record<string, { at: "startAgent" | "readyTimeout" | "briefPrompt" | "briefTimeout"; message?: string }>>;
  useCompletionSeq?: Partial<Record<string, boolean>>;
  pollBriefMs?: number;
  settleMs?: number;
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function createUnstartedHarness(opts: UnstartedHarnessOpts = {}) {
  const nowRef = { t: opts.initialTime ?? 10_000 };
  const reg = new Registry(":memory:");
  const runtime = new BoardFlowRuntime();
  cleanups.push(() => {
    runtime.stop();
    reg.close();
  });

  const mainApp = view({
    key: "claude-app:main",
    source: "claude-app",
    projects: ["/tmp/am"],
    app: { id: "main", model: null },
  });
  const userPane: AgentView = {
    key: "herdr:w8:p1",
    id: "",
    source: "herdr",
    kind: "claude",
    title: "user",
    status: "idle",
    projects: ["/tmp/am"],
    lastActivityAt: nowRef.t,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    herdr: {
      paneId: "w8:p1",
      workspaceId: "w8",
      tabId: "w8:t1",
      name: "user",
      focused: true,
      agentSession: "sess-user",
    },
  };

  const rows = reg.reconcile([mainApp, userPane], nowRef.t, true);
  const mainId = rows.get(mainApp.key)!.id;
  const userId = rows.get(userPane.key)!.id;
  const wsRow = reg.createWorkstream("am", mainId, nowRef.t);
  const ws: WorkstreamView = {
    id: wsRow.id,
    name: wsRow.name,
    mainId,
    threadIds: [mainId],
    coordinatorId: null,
  };

  const { board } = reg.boards.ensureBoard(ws.id, { seedPresets: true, now: nowRef.t });
  const seats = reg.boards.listSeats(board.id);
  const skeptic = seats.find((s) => s.name === "skeptic")!;
  const theorist = seats.find((s) => s.name === "theorist")!;
  const bigPic = seats.find((s) => s.name === "big-picture")!;
  const topic = reg.boards.createTopic(board.id, { title: "Fix 6 unstarted round", mode: "around" }, nowRef.t);

  const tabs: HerdrTab[] = [
    {
      tab_id: "w8:t1",
      workspace_id: "w8",
      number: 1,
      label: "1",
      focused: true,
      pane_count: 1,
      agent_status: "idle",
    },
  ];
  const panes: HerdrPane[] = [
    {
      pane_id: "w8:p1",
      terminal_id: "term-1",
      workspace_id: "w8",
      tab_id: "w8:t1",
      focused: true,
      agent: "claude",
      agent_status: "idle",
      cwd: "/tmp/am",
    },
  ];

  const agentsByPane = new Map<string, HerdrAgent>();
  const startedCalls: Array<{ seatName: string; paneId: string; name: string; kind: string; args: string[] }> = [];
  const promptEvents: Array<{ seatName: string; paneId: string; kind: "brief" | "blind"; text: string; at: number }> = [];
  const observedSeatStates: Record<string, string[]> = {
    skeptic: [],
    theorist: [],
    "big-picture": [],
  };
  const paneToSeatName = new Map<string, string>();
  const getAgentPolls = new Map<string, number>();

  const snapshot: Snapshot = {
    generatedAt: nowRef.t,
    agents: [
      { ...mainApp, id: mainId },
      { ...userPane, id: userId },
    ],
    health: [
      { source: "herdr", ok: true, error: null, count: 1 },
      { source: "registry", ok: true, error: null, count: 2 },
    ],
    workstreams: [ws],
    ideas: [],
    boards: [board],
    boardSeats: reg.boards.listSeatViews(board.id, [
      { ...mainApp, id: mainId },
      { ...userPane, id: userId },
    ]),
    boardTopics: reg.boards.listTopics(board.id),
  };

  const recordSeatStates = () => {
    const views = reg.boards.listSeatViews(board.id, snapshot.agents);
    for (const s of views) {
      const list = observedSeatStates[s.name] ?? (observedSeatStates[s.name] = []);
      if (list[list.length - 1] !== s.state) list.push(s.state);
    }
    snapshot.boardSeats = views;
    snapshot.boardTopics = reg.boards.listTopics(board.id);
  };

  let nextTabNum = 2;
  let nextPaneNum = 20;
  let tabCreateCount = 0;
  const splitCalls: Array<{ targetPaneId: string; focus: boolean }> = [];

  const updateSnapshotStatus = (paneId: string, status: AgentView["status"]) => {
    snapshot.agents = snapshot.agents.map((a) => (a.herdr?.paneId === paneId ? { ...a, status } : a));
    snapshot.generatedAt = nowRef.t;
    recordSeatStates();
  };

  const flowOpts: BoardFlowOptions = {
    runtime,
    bindAttempts: 2,
    bindDelayMs: 0,
    readyPollMs: opts.pollBriefMs ?? 5,
    // Real-clock deadlines: wide enough that event-loop lag in a loaded suite cannot expire a healthy
    // seat (its fake turn ends after 30 ms), while seats set up to time out still do so quickly.
    readyTimeoutMs: 1_000,
    briefTimeoutMs: 1_500,
    settleMs: opts.settleMs ?? 15,
    roundTimeoutMs: 30_000,
    herdr: {
      listWorkspaces: async () => [{ workspace_id: "w8", label: "am" }],
      listTabs: async (workspaceId) =>
        workspaceId ? tabs.filter((t) => t.workspace_id === workspaceId) : tabs,
      createTab: async (workspaceId, label, cwd, focus) => {
        tabCreateCount += 1;
        const wsId = workspaceId ?? "w8";
        const tabId = `${wsId}:t${nextTabNum++}`;
        const paneId = `${wsId}:p${nextPaneNum++}`;
        const tab: HerdrTab = {
          tab_id: tabId,
          workspace_id: wsId,
          number: tabs.filter((t) => t.workspace_id === wsId).length + 1,
          label: label ?? "",
          focused: focus,
          pane_count: 1,
          agent_status: "unknown",
        };
        const rootPane: HerdrPane = {
          pane_id: paneId,
          terminal_id: `term-${paneId}`,
          workspace_id: wsId,
          tab_id: tabId,
          focused: focus,
          agent: null,
          agent_status: "unknown",
          cwd,
        };
        tabs.push(tab);
        panes.push(rootPane);
        return { tab, root_pane: rootPane };
      },
      listPanes: async (workspaceId) =>
        workspaceId ? panes.filter((p) => p.workspace_id === workspaceId) : panes,
      splitTargetPane: async (targetPaneId, cwd, _dir, focus) => {
        splitCalls.push({ targetPaneId, focus });
        const target = panes.find((p) => p.pane_id === targetPaneId)!;
        const paneId = `${target.workspace_id}:p${nextPaneNum++}`;
        const pane: HerdrPane = {
          pane_id: paneId,
          terminal_id: `term-${paneId}`,
          workspace_id: target.workspace_id,
          tab_id: target.tab_id,
          focused: focus,
          agent: null,
          agent_status: "unknown",
          cwd,
        };
        panes.push(pane);
        return pane;
      },
      getAgent: async (paneId) => {
        const count = (getAgentPolls.get(paneId) ?? 0) + 1;
        getAgentPolls.set(paneId, count);
        const seatName = paneToSeatName.get(paneId);
        const failSpec = seatName ? opts.failingSeats?.[seatName] : undefined;
        const ag = agentsByPane.get(paneId);
        if (!ag) return null;

        if (failSpec?.at === "readyTimeout") {
          return { ...ag, interactive_ready: false, launch_pending: true };
        }
        // Delay interactive_ready across first 2 polls after startAgent.
        if (!ag.interactive_ready && count >= 2) {
          ag.interactive_ready = true;
          ag.launch_pending = false;
        }
        return { ...ag };
      },
    },
  };

  const ctx: BoardFlowContext = {
    registry: reg,
    store: reg.boards,
    snapshot,
    herdrSocket: "/tmp/unused-fix6.sock",
    promptAgent: async (paneId, text) => {
      const seatName = paneToSeatName.get(paneId) ?? paneId;
      const failSpec = opts.failingSeats?.[seatName];
      const isBlind = text.includes("[Advisory Board — Blind Around-the-Table Round]");
      if (!isBlind && failSpec?.at === "briefPrompt") {
        throw new Error(failSpec.message ?? `brief delivery failed for ${seatName}`);
      }
      promptEvents.push({
        seatName,
        paneId,
        kind: isBlind ? "blind" : "brief",
        text,
        at: ctx.now(),
      });

      const ag = agentsByPane.get(paneId);
      if (!isBlind && ag) {
        // Guard test: start in initial "idle" (NOT working yet!), then fire an initial idle snapshot!
        ag.agent_status = "idle";
        updateSnapshotStatus(paneId, "idle");
        await onBoardSnapshot(ctx, snapshot, flowOpts);

        if (failSpec?.at === "briefTimeout") {
          // Leave stuck working on brief until briefTimeoutMs hits.
          setTimeout(() => {
            ag.agent_status = "working";
            updateSnapshotStatus(paneId, "working");
          }, 8);
          return;
        }

        // Schedule realistic brief turn: initial idle (10ms) -> working (15ms) -> idle (35ms).
        setTimeout(() => {
          ag.agent_status = "working";
          updateSnapshotStatus(paneId, "working");
        }, 10);
        setTimeout(() => {
          ag.agent_status = "idle";
          if (opts.useCompletionSeq?.[seatName]) {
            ag.completion_seq = (ag.completion_seq ?? 0) + 1;
          }
          updateSnapshotStatus(paneId, "idle");
        }, 30);
      } else if (isBlind && ag) {
        ag.agent_status = "working";
        updateSnapshotStatus(paneId, "working");
      }
    },
    readAgent: async () => "",
    listAgents: async () => [...agentsByPane.values()],
    startAgent: async (paneId, name, kind, args) => {
      const seatName = name.replace(/^adv-/, "");
      paneToSeatName.set(paneId, seatName);
      recordSeatStates();
      startedCalls.push({ seatName, paneId, name, kind, args });

      const failSpec = opts.failingSeats?.[seatName];
      if (failSpec?.at === "startAgent") {
        throw new Error(failSpec.message ?? `spawn error for ${seatName}`);
      }

      const pane = panes.find((p) => p.pane_id === paneId);
      if (pane) {
        pane.agent = kind;
        pane.agent_status = "idle";
      }
      const herdrAgent: HerdrAgent = {
        pane_id: paneId,
        workspace_id: "w8",
        tab_id: pane?.tab_id ?? "w8:t2",
        agent: kind,
        agent_status: "idle",
        interactive_ready: false,
        launch_pending: true,
        ...(opts.useCompletionSeq?.[seatName] ? { completion_seq: null } : {}),
        focused: false,
        name,
      };
      agentsByPane.set(paneId, herdrAgent);

      const av: AgentView = {
        key: `herdr:${paneId}`,
        id: "",
        source: "herdr",
        kind,
        title: name,
        status: "idle",
        projects: ["/tmp/am"],
        lastActivityAt: nowRef.t,
        role: "unassigned",
        roleNote: "",
        parentKey: null,
        parentSource: null,
        herdr: {
          paneId,
          workspaceId: "w8",
          tabId: pane?.tab_id ?? "w8:t2",
          name,
          focused: false,
          agentSession: `sess-${name}`,
        },
      };
      const rec = reg.reconcile([...snapshot.agents.filter((a) => a.herdr?.paneId !== paneId), av], nowRef.t, true);
      const aid = rec.get(av.key)!.id;
      snapshot.agents = [...snapshot.agents.filter((a) => a.herdr?.paneId !== paneId), { ...av, id: aid }];
      recordSeatStates();
    },
    refresh: async () => {
      reg.boards.reconcileSeatAgents(snapshot.agents, nowRef.t);
      recordSeatStates();
    },
    scheduleRefresh: () => {
      recordSeatStates();
    },
    now: () => nowRef.t,
  };

  const actionCtx = (): BoardActionContext => ({
    registry: reg,
    boardStore: reg.boards,
    agents: snapshot.agents,
    parentOf: new Map(),
    prompt: ctx.promptAgent,
    now: ctx.now,
    workstreams: [ws],
  });

  return {
    reg,
    runtime,
    board,
    ws,
    topic,
    seats: { skeptic, theorist, bigPic },
    nowRef,
    tabs,
    panes,
    agentsByPane,
    startedCalls,
    promptEvents,
    observedSeatStates,
    splitCalls,
    getTabCreateCount: () => tabCreateCount,
    snapshot,
    ctx,
    flowOpts,
    actionCtx,
    updateSnapshotStatus,
    recordSeatStates,
  };
}

describe("Fix 6: normal around send from unstarted seats", { timeout: 15_000 }, () => {
  it("starts all three unstarted seats in advisory-board tab, awaits brief turn end before blind prompt (ignoring initial idle snapshot), and avoids duplicate starts/briefs", async () => {
    const h = createUnstartedHarness({
      useCompletionSeq: { theorist: true },
    });

    // Advance clock cleanly with wall time for settle checks.
    const t0 = Date.now();
    h.ctx.now = () => Date.now();
    h.nowRef.t = t0;

    // Normal send route passes only `{ mode: "around" }` (no autoStart flag).
    const { message: u1 } = h.reg.boards.postUserMessage(
      h.topic.id,
      { text: "Evaluate our database choice.", mode: "around" },
      h.ctx.now(),
    );

    const dispatchPromise = onUserBoardMessage(h.ctx, h.topic.id, u1, {
      mode: "around",
      flow: h.flowOpts,
    });

    // Wait until brief prompts are dispatched (all 3 seats started) and check brief turn guard BEFORE blind prompts.
    await new Promise<void>((resolve) => {
      const check = () => {
        if (h.promptEvents.filter((p) => p.kind === "brief").length === 3) return resolve();
        setTimeout(check, 5);
      };
      check();
    });

    // While brief turns are active (right after initial "idle" snapshot), blind prompts MUST NOT be sent yet!
    expect(h.promptEvents.filter((p) => p.kind === "blind")).toHaveLength(0);
    // Round stays open and zero false no-answer messages emitted during startup & brief turns!
    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("open");
    expect(h.reg.boards.listOpenRequests(h.topic.id).map((r) => r.status)).toEqual(["open", "open", "open"]);
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    await dispatchPromise;

    // Verify all 3 seats started in dedicated "advisory-board" tab (never splitting user tab w8:p1).
    expect(h.getTabCreateCount()).toBe(1);
    const advisorsTab = h.tabs.find((t) => t.label === ADVISORS_TAB_LABEL);
    expect(advisorsTab).toBeDefined();
    expect(advisorsTab!.focused).toBe(false);
    expect(h.splitCalls.every((c) => c.targetPaneId !== "w8:p1")).toBe(true);
    expect(h.panes.filter((p) => p.tab_id === "w8:t1")).toHaveLength(1);

    // Verify agy args and other providers preserved.
    const bigPicStart = h.startedCalls.find((c) => c.seatName === "big-picture")!;
    expect(bigPicStart.args).toEqual(["--model", DEFAULT_AGY_MODEL, "--mode", "accept-edits"]);
    expect(h.startedCalls.find((c) => c.seatName === "skeptic")!.args).toEqual([]);
    expect(h.startedCalls.find((c) => c.seatName === "theorist")!.args).toEqual([]);

    // Verify "starting" was published in server seat states before ready/idle.
    expect(h.observedSeatStates.skeptic).toContain("starting");
    expect(h.observedSeatStates.theorist).toContain("starting");
    expect(h.observedSeatStates["big-picture"]).toContain("starting");

    // Verify exact ordering per seat: brief came BEFORE blind prompt, and 3 briefs + 3 blind prompts sent.
    expect(h.promptEvents.filter((p) => p.kind === "brief")).toHaveLength(3);
    expect(h.promptEvents.filter((p) => p.kind === "blind")).toHaveLength(3);
    for (const seatName of ["skeptic", "theorist", "big-picture"]) {
      const seatPrompts = h.promptEvents.filter((p) => p.seatName === seatName);
      expect(seatPrompts.map((p) => p.kind)).toEqual(["brief", "blind"]);
      expect(seatPrompts[1]!.at).toBeGreaterThanOrEqual(seatPrompts[0]!.at + 20);
    }

    // Zero false no-answer / late from brief turn completion!
    const round1Reqs = h.reg.boards.listOpenRequests(h.topic.id);
    expect(round1Reqs).toHaveLength(3);
    expect(round1Reqs.map((r) => r.status)).toEqual(["open", "open", "open"]);
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    // All 3 reply and complete Round 1.
    for (const seatName of ["skeptic", "theorist", "big-picture"] as const) {
      const seat = h.reg.boards.getSeatByName(h.board.id, seatName)!;
      const req = round1Reqs.find((r) => r.seatId === seat.id)!;
      const r = boardReply(h.actionCtx(), { actor: seat.pane_id!, requestId: req.id, text: `${seatName} answer 1` });
      await onSeatBoardReply(h.ctx, h.topic.id, r.message, r.request, h.flowOpts);
      const ag = h.agentsByPane.get(seat.pane_id!)!;
      ag.agent_status = "idle";
      h.updateSnapshotStatus(seat.pane_id!, "idle");
    }

    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("completed");
    expect(h.reg.boards.getTopicView(h.topic.id)!.flowState).toBe("waiting_user");

    // Round 2: normal send again must NOT duplicate starts or briefs!
    const { message: u2 } = h.reg.boards.postUserMessage(
      h.topic.id,
      { text: "Follow-up on latency.", mode: "around" },
      h.ctx.now(),
    );
    await onUserBoardMessage(h.ctx, h.topic.id, u2, { mode: "around", flow: h.flowOpts });

    expect(h.startedCalls).toHaveLength(3);
    expect(h.promptEvents.filter((p) => p.kind === "brief")).toHaveLength(3);
    expect(h.promptEvents.filter((p) => p.kind === "blind")).toHaveLength(6);
  });

  it("publishes explicit startup failure in both seat card and round request while healthy peers proceed and recover on retry", async () => {
    const h = createUnstartedHarness({
      failingSeats: {
        theorist: { at: "readyTimeout" },
      },
    });
    h.ctx.now = () => Date.now();

    const { message: u1 } = h.reg.boards.postUserMessage(
      h.topic.id,
      { text: "Run with one broken seat start.", mode: "around" },
      h.ctx.now(),
    );
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", flow: h.flowOpts });

    // Theorist failed readiness -> seat card shows state="failed" + explicit startupError,
    // AND round request shows status="start_failed" + concrete error!
    const detailAfterDispatch = h.reg.boards.getTopicDetail(h.topic.id, h.snapshot.agents);
    const theoristSeatView = detailAfterDispatch.seats.find((s) => s.name === "theorist")!;
    expect(theoristSeatView.state).toBe("failed");
    expect(theoristSeatView.startupError).toMatch(/did not become interactive_ready/);
    expect(h.observedSeatStates.theorist).toContain("starting");
    expect(h.observedSeatStates.theorist).toContain("failed");

    const theoristReq = detailAfterDispatch.roundRequests!.find((r) => r.seatName === "theorist")!;
    expect(theoristReq.status).toBe("start_failed");
    expect(theoristReq.error).toMatch(/did not become interactive_ready/);

    // Healthy seats (skeptic & big-picture) proceeded cleanly without startup errors and remain open in round 1!
    expect(detailAfterDispatch.activeRound?.status).toBe("open");
    expect(detailAfterDispatch.topic.flowState).toBe("around_table");
    expect(detailAfterDispatch.openRequests.map((r) => r.seatName).sort()).toEqual(["big-picture", "skeptic"]);
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    // Healthy seats submit replies and complete Round 1 (not blocked by failed theorist).
    for (const seatName of ["skeptic", "big-picture"] as const) {
      const seat = h.reg.boards.getSeatByName(h.board.id, seatName)!;
      const req = detailAfterDispatch.openRequests.find((r) => r.seatId === seat.id)!;
      const res = boardReply(h.actionCtx(), { actor: seat.pane_id!, requestId: req.id, text: `${seatName} healthy reply` });
      await onSeatBoardReply(h.ctx, h.topic.id, res.message, res.request, h.flowOpts);
    }

    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("completed");
    expect(h.reg.boards.getTopicView(h.topic.id)!.flowState).toBe("waiting_user");

    // Clear the fault on theorist and send Round 2: theorist recovers, clears startupError, and joins without duplicate starts for peers.
    const brokenSpec = h.reg.boards.getSeatByName(h.board.id, "theorist")!;
    const agTheorist = h.agentsByPane.get(brokenSpec.pane_id!)!;
    agTheorist.interactive_ready = true;
    agTheorist.launch_pending = false;
    // Remove failing interception on theorist by mutating flowOpts getAgent behavior cleanly via deleting failingSeats entry.
    delete (h as unknown as { failingSeats?: unknown }).failingSeats;
    const origGetAgent = h.flowOpts.herdr!.getAgent!;
    h.flowOpts.herdr!.getAgent = async (paneId, sock, t) => {
      if (paneId === brokenSpec.pane_id) return { ...agTheorist };
      return await origGetAgent(paneId, sock, t);
    };

    const { message: u2 } = h.reg.boards.postUserMessage(
      h.topic.id,
      { text: "Retry after fixing theorist.", mode: "around" },
      h.ctx.now(),
    );
    await onUserBoardMessage(h.ctx, h.topic.id, u2, { mode: "around", flow: h.flowOpts });

    const round2View = h.reg.boards.getTopicDetail(h.topic.id, h.snapshot.agents);
    const recoveredTheorist = round2View.seats.find((s) => s.name === "theorist")!;
    expect(recoveredTheorist.state).not.toBe("failed");
    expect(recoveredTheorist.startupError).toBeNull();
    expect(round2View.openRequests.map((r) => r.seatName).sort()).toEqual(["big-picture", "skeptic", "theorist"]);
    // Still only 3 startAgent calls total (theorist reused its bound pane) and 3 briefs total.
    expect(h.startedCalls).toHaveLength(3);
    expect(h.promptEvents.filter((p) => p.kind === "brief")).toHaveLength(3);
  });

  it("handles POST /api/board/topics/:topicId/messages HTTP route end-to-end with unstarted seats and one failed start", async () => {
    const h = createUnstartedHarness({
      failingSeats: {
        "big-picture": { at: "startAgent", message: "herdr agy binary missing" },
      },
    });
    h.ctx.now = () => Date.now();

    let inflightFlow: Promise<void> = Promise.resolve();
    const routeCtx: BoardRouteContext = {
      actionContext: h.actionCtx,
      flowContext: () => h.ctx,
      flow: {
        onUserBoardMessage: (ctx, topicId, message, opts) => {
          inflightFlow = onUserBoardMessage(ctx, topicId, message, { ...opts, flow: h.flowOpts });
          return inflightFlow;
        },
        onSeatBoardReply: (ctx, topicId, message, req) => onSeatBoardReply(ctx, topicId, message, req, h.flowOpts),
        synthesizeTopic: async () => {
          throw new Error("unused");
        },
        startBoardSeat: (ctx, seatId) => startBoardSeat(ctx, seatId, h.flowOpts),
        reviveBoardSeat: async () => {
          throw new Error("unused");
        },
        interruptTopic: async () => {
          throw new Error("unused");
        },
      },
      refresh: h.ctx.refresh,
      scheduleRefresh: h.ctx.scheduleRefresh,
      sendJson: (res, status, body) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(body));
      },
      readJson: async (req) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      },
    };

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      void handleBoardRoute(routeCtx, req, res, url, req.method ?? "GET");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));

    const addr = server.address() as { port: number };
    const postRes = await fetch(`http://127.0.0.1:${addr.port}/api/board/topics/${h.topic.id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "HTTP normal send route", mode: "around" }),
    });
    expect(postRes.status).toBe(200);

    await inflightFlow;

    const topicRes = await fetch(`http://127.0.0.1:${addr.port}/api/board/topics/${h.topic.id}`);
    expect(topicRes.status).toBe(200);
    const detail = (await topicRes.json()) as ReturnType<Registry["boards"]["getTopicDetail"]>;

    const bigPicView = detail.seats.find((s) => s.name === "big-picture")!;
    expect(bigPicView.state).toBe("failed");
    expect(bigPicView.startupError).toContain("herdr agy binary missing");

    const bigPicReq = detail.roundRequests!.find((r) => r.seatName === "big-picture")!;
    expect(bigPicReq.status).toBe("start_failed");
    expect(bigPicReq.error).toContain("herdr agy binary missing");

    expect(detail.openRequests.map((r) => r.seatName).sort()).toEqual(["skeptic", "theorist"]);
    expect(detail.activeRound?.status).toBe("open");
  });

  it("deduplicates concurrent startBoardSeat and awaits in-flight brief completion before blind prompt", async () => {
    const h = createUnstartedHarness();
    h.ctx.now = () => Date.now();

    // User clicks Start on skeptic first; send fires right behind it while Start/brief turn is still running.
    const startP = startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts);
    const { message: u1 } = h.reg.boards.postUserMessage(
      h.topic.id,
      { text: "Joined mid-start", mode: "around" },
      h.ctx.now(),
    );
    const roundP = onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", flow: h.flowOpts });

    await Promise.all([startP, roundP]);

    // Exactly one startAgent + one brief per seat (zero duplicate starts/briefs for skeptic).
    expect(h.startedCalls.filter((c) => c.seatName === "skeptic")).toHaveLength(1);
    expect(h.promptEvents.filter((p) => p.seatName === "skeptic" && p.kind === "brief")).toHaveLength(1);
    expect(h.promptEvents.filter((p) => p.seatName === "skeptic" && p.kind === "blind")).toHaveLength(1);
    const skepticEvents = h.promptEvents.filter((p) => p.seatName === "skeptic");
    expect(skepticEvents[1]!.at).toBeGreaterThanOrEqual(skepticEvents[0]!.at + 20);
  });

  it("completes the round cleanly as timed_out and returns topic to waiting_user when all seats fail startup", async () => {
    const h = createUnstartedHarness({
      failingSeats: {
        skeptic: { at: "briefPrompt", message: "pane died during brief" },
        theorist: { at: "readyTimeout" },
        "big-picture": { at: "briefTimeout" },
      },
    });
    h.ctx.now = () => Date.now();

    const { message: u1 } = h.reg.boards.postUserMessage(
      h.topic.id,
      { text: "All seats fail startup", mode: "around" },
      h.ctx.now(),
    );
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", flow: h.flowOpts });

    const detail = h.reg.boards.getTopicDetail(h.topic.id, h.snapshot.agents);
    expect(detail.seats.every((s) => s.state === "failed")).toBe(true);
    expect(detail.roundRequests!.every((r) => r.status === "start_failed" && Boolean(r.error))).toBe(true);
    expect(detail.rounds[0]!.status).toBe("timed_out");
    expect(detail.topic.flowState).toBe("waiting_user");
    expect(detail.openRequests).toHaveLength(0);
    expect(h.promptEvents.filter((p) => p.kind === "blind")).toHaveLength(0);
  });
});
