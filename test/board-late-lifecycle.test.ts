// Regression tests for Fix 5: late-request lifecycle in boardFlow.ts
// - Turn end without a post (including approval pause / blocked) calls store.markRequestLate(requestId, now)
// - Request stays outstanding and reply-eligible through the original round deadline (expiresAt)
// - Delivery failure and seat loss mark late without early no_answer
// - Only round timeout closes an unanswered request as no_answer
// - Late replies are accepted and complete the round only when all requests are answered or timed out
// - Interruption, identity, and stale-event guards remain intact

import { afterEach, describe, expect, it } from "vitest";
import { boardReply, type BoardActionContext } from "../server/boardActions.ts";
import {
  BoardFlowRuntime,
  interruptTopic,
  onBoardSnapshot,
  onSeatBoardReply,
  onUserBoardMessage,
  type BoardFlowContext,
  type BoardFlowOptions,
} from "../server/boardFlow.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const runtimes: BoardFlowRuntime[] = [];
const registries: Registry[] = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.stop();
  for (const reg of registries.splice(0)) reg.close();
});

function createLateHarness(opts: { startSeats?: boolean; initialTime?: number } = {}) {
  const nowRef = { t: opts.initialTime ?? 1000 };
  const reg = new Registry(":memory:");
  const runtime = new BoardFlowRuntime();
  registries.push(reg);
  runtimes.push(runtime);

  const mainApp = view({
    key: "claude-app:main",
    source: "claude-app",
    projects: ["/tmp/am"],
    app: { id: "main", model: null },
  });

  const seatViews: AgentView[] =
    opts.startSeats === false
      ? []
      : [
          { ...herdrView("w8:p9", "claude", "sess-9"), status: "idle", projects: ["/tmp/am"] },
          { ...herdrView("w8:pA", "codex", "sess-A"), status: "idle", projects: ["/tmp/am"] },
          { ...herdrView("w8:pB", "agy", "sess-B"), status: "idle", projects: ["/tmp/am"] },
        ];

  const rows = reg.reconcile([mainApp, ...seatViews], nowRef.t, true);
  const mainId = rows.get(mainApp.key)!.id;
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

  const liveHerdr: HerdrAgent[] = [];
  const agents: AgentView[] = [{ ...mainApp, id: mainId }];
  if (opts.startSeats !== false) {
    const pairs: Array<[typeof skeptic, AgentView]> = [
      [skeptic, seatViews[0]!],
      [theorist, seatViews[1]!],
      [bigPic, seatViews[2]!],
    ];
    for (const [s, a] of pairs) {
      const aid = rows.get(a.key)!.id;
      reg.boards.bindSeatAgent(s.id, aid, a.herdr!.paneId, nowRef.t);
      agents.push({ ...a, id: aid });
      liveHerdr.push({
        pane_id: a.herdr!.paneId,
        workspace_id: "w8",
        tab_id: "w8:t2",
        agent: a.kind,
        agent_status: "idle",
        interactive_ready: true,
        focused: false,
        agent_session: a.herdr!.agentSession ? { value: a.herdr!.agentSession } : null,
      });
    }
  }

  const topic = reg.boards.createTopic(board.id, { title: "Fix 5 lifecycle", mode: "around" }, nowRef.t);
  const prompts: Array<{ paneId: string; text: string }> = [];
  const promptErrors = new Map<string, Error>();
  let refreshes = 0;

  const snapshot: Snapshot = {
    generatedAt: nowRef.t,
    agents,
    health: [
      { source: "herdr", ok: true, error: null, count: seatViews.length },
      { source: "registry", ok: true, error: null, count: agents.length },
    ],
    workstreams: [ws],
    ideas: [],
    boards: [board],
    boardSeats: reg.boards.listSeatViews(board.id, agents),
    boardTopics: reg.boards.listTopics(board.id),
  };

  const setAgents = (nextAgents: AgentView[], herdrOk = true) => {
    snapshot.generatedAt = nowRef.t;
    snapshot.agents = nextAgents;
    snapshot.health = [
      { source: "herdr", ok: herdrOk, error: herdrOk ? null : "herdr down", count: herdrOk ? nextAgents.filter((a) => a.source === "herdr" && !a.stopped).length : 0 },
      { source: "registry", ok: true, error: null, count: nextAgents.length },
    ];
    snapshot.boardSeats = reg.boards.listSeatViews(board.id, nextAgents);
    snapshot.boardTopics = reg.boards.listTopics(board.id);
    liveHerdr.splice(
      0,
      liveHerdr.length,
      ...nextAgents
        .filter((a) => a.source === "herdr" && !a.stopped && a.herdr)
        .map((a) => ({
          pane_id: a.herdr!.paneId,
          workspace_id: a.herdr!.workspaceId,
          tab_id: a.herdr!.tabId,
          agent: a.kind,
          agent_status: (a.status === "working" || a.status === "blocked" || a.status === "done" || a.status === "idle" ? a.status : "unknown") as HerdrAgent["agent_status"],
          focused: a.herdr!.focused,
          agent_session: a.herdr!.agentSession ? { value: a.herdr!.agentSession } : null,
        })),
    );
  };

  const ctx: BoardFlowContext = {
    registry: reg,
    store: reg.boards,
    snapshot,
    herdrSocket: "/tmp/unused.sock",
    promptAgent: async (paneId, text) => {
      const err = promptErrors.get(paneId);
      if (err) throw err;
      prompts.push({ paneId, text });
    },
    readAgent: async () => "",
    listAgents: async () => liveHerdr,
    startAgent: async () => undefined,
    refresh: async () => {
      refreshes += 1;
    },
    scheduleRefresh: () => {
      refreshes += 1;
    },
    now: () => nowRef.t,
  };

  const flowOpts: BoardFlowOptions = {
    runtime,
    settleMs: 4000,
    roundTimeoutMs: 30_000,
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
    topic,
    seats: { skeptic, theorist, bigPic },
    nowRef,
    snapshot,
    ctx,
    flowOpts,
    actionCtx,
    prompts,
    setPromptError: (paneId: string, err: Error | null) => {
      if (err) promptErrors.set(paneId, err);
      else promptErrors.delete(paneId);
    },
    setAgents,
    getRefreshes: () => refreshes,
  };
}

describe("Fix 5: late request lifecycle", () => {
  it("approval pause -> markRequestLate -> late reply accepted -> completes round", async () => {
    const h = createLateHarness({ initialTime: 1000 });
    const { message: u1 } = h.reg.boards.postUserMessage(h.topic.id, { text: "Check approval flow", mode: "around" }, h.nowRef.t);
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", timeoutMs: 30_000, flow: h.flowOpts });

    const reqs = h.reg.boards.listOpenRequests(h.topic.id);
    const roundId = reqs[0]!.roundId;
    const skepticReq = reqs.find((r) => r.seatName === "skeptic")!;
    const theoristReq = reqs.find((r) => r.seatName === "theorist")!;
    const bigPicReq = reqs.find((r) => r.seatName === "big-picture")!;

    // Theorist & Big Picture reply normally.
    h.nowRef.t = 1200;
    const rTheorist = boardReply(h.actionCtx(), { actor: "w8:pA", requestId: theoristReq.id, text: "Theorist ok." });
    await onSeatBoardReply(h.ctx, h.topic.id, rTheorist.message, rTheorist.request, h.flowOpts);

    const rBigPic = boardReply(h.actionCtx(), { actor: "w8:pB", requestId: bigPicReq.id, text: "Big Picture ok." });
    await onSeatBoardReply(h.ctx, h.topic.id, rBigPic.message, rBigPic.request, h.flowOpts);
    expect(h.reg.boards.getRound(roundId)!.status).toBe("open");

    // Skeptic hits an approval pause (blocked) at t=2000 and settles for 4000ms at t=6000.
    h.nowRef.t = 2000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr?.paneId === "w8:p9" ? { ...a, status: "blocked" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("open");

    h.nowRef.t = 6000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    // Must be marked late (NOT closed as no_answer!), round stays open, zero no-answer messages.
    const lateSkeptic = h.reg.boards.getRequest(skepticReq.id)!;
    expect(lateSkeptic.status).toBe("late");
    expect(lateSkeptic.lateAt).toBe(6000);
    expect(h.reg.boards.getRound(roundId)!.status).toBe("open");
    expect(h.reg.boards.getTopicView(h.topic.id)!.flowState).toBe("around_table");
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    // User approves in pane; Skeptic resumes working and posts a late reply at t=10_000 (before expiresAt=31_000).
    h.nowRef.t = 10_000;
    const rSkeptic = boardReply(h.actionCtx(), { actor: "w8:p9", requestId: skepticReq.id, text: "Skeptic approved and answered." });
    await onSeatBoardReply(h.ctx, h.topic.id, rSkeptic.message, rSkeptic.request, h.flowOpts);

    expect(rSkeptic.roundCompleted).toBe(true);
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("answered");
    expect(h.reg.boards.getRound(roundId)!.status).toBe("completed");
    expect(h.reg.boards.getTopicView(h.topic.id)!.flowState).toBe("waiting_user");
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);
  });

  it("turn end without post marks request late, keeps it reply-eligible, and only closes as no_answer on round timeout", async () => {
    const h = createLateHarness({ initialTime: 1000 });
    const { message: u1 } = h.reg.boards.postUserMessage(h.topic.id, { text: "Check turn end -> timeout", mode: "around" }, h.nowRef.t);
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", timeoutMs: 20_000, flow: h.flowOpts });

    const reqs = h.reg.boards.listOpenRequests(h.topic.id);
    const roundId = reqs[0]!.roundId;
    const skepticReq = reqs.find((r) => r.seatName === "skeptic")!;
    const theoristReq = reqs.find((r) => r.seatName === "theorist")!;
    const bigPicReq = reqs.find((r) => r.seatName === "big-picture")!;

    // Peer seats reply; skeptic works then ends turn without posting.
    const rT = boardReply(h.actionCtx(), { actor: "w8:pA", requestId: theoristReq.id, text: "Theorist ok." });
    await onSeatBoardReply(h.ctx, h.topic.id, rT.message, rT.request, h.flowOpts);
    const rB = boardReply(h.actionCtx(), { actor: "w8:pB", requestId: bigPicReq.id, text: "Big Picture ok." });
    await onSeatBoardReply(h.ctx, h.topic.id, rB.message, rB.request, h.flowOpts);

    h.nowRef.t = 2000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr?.paneId === "w8:p9" ? { ...a, status: "working" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    h.nowRef.t = 3000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr?.paneId === "w8:p9" ? { ...a, status: "idle" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    // At t = 7000 (4000ms settled): skeptic becomes late, NOT no_answer!
    h.nowRef.t = 7000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("late");
    expect(h.reg.boards.listOpenRequests(h.topic.id)).toHaveLength(1);
    expect(h.reg.boards.getRound(roundId)!.status).toBe("open");
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    // Still late before expiresAt = 21_000.
    h.nowRef.t = 20_500;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("late");
    expect(h.reg.boards.getRound(roundId)!.status).toBe("open");

    // At t = 21_000 (round deadline): closes unanswered late request as no_answer and completes round.
    h.nowRef.t = 21_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("no_answer");
    expect(h.reg.boards.listOpenRequests(h.topic.id)).toHaveLength(0);
    expect(h.reg.boards.getRound(roundId)!.status).toBe("completed");
    expect(h.reg.boards.getTopicView(h.topic.id)!.flowState).toBe("waiting_user");
    const noAnswers = h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer");
    expect(noAnswers).toHaveLength(1);
    expect(noAnswers[0]!.seatName).toBe("skeptic");
  });

  it("closes all unanswered late requests as no_answer and marks round timed_out when every seat times out", async () => {
    const h = createLateHarness({ initialTime: 1000 });
    const { message: u1 } = h.reg.boards.postUserMessage(h.topic.id, { text: "All late timeout", mode: "around" }, h.nowRef.t);
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", timeoutMs: 15_000, flow: h.flowOpts });

    // All seats work then finish idle without posting.
    h.nowRef.t = 2000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "working" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    h.nowRef.t = 3000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "idle" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    h.nowRef.t = 7000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    const midReqs = h.reg.boards.listOpenRequests(h.topic.id);
    expect(midReqs.map((r) => r.status)).toEqual(["late", "late", "late"]);
    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("open");

    // Round deadline reached at t = 16_000.
    h.nowRef.t = 16_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    const round = h.reg.boards.listRounds(h.topic.id)[0]!;
    expect(round.status).toBe("timed_out");
    expect(h.reg.boards.listRoundRequests(round.id).map((r) => r.status)).toEqual(["no_answer", "no_answer", "no_answer"]);
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(3);
    expect(h.reg.boards.getTopicView(h.topic.id)!.flowState).toBe("waiting_user");
  });

  it("handles delivery failure and seat loss as late without early no_answer, accepting late reply or closing at timeout", async () => {
    const h = createLateHarness({ initialTime: 1000 });
    h.setPromptError("w8:pA", new HerdrError("agent_blocked", "blocked on confirmation"));

    const { message: u1 } = h.reg.boards.postUserMessage(h.topic.id, { text: "Delivery & seat loss", mode: "around" }, h.nowRef.t);
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", timeoutMs: 20_000, flow: h.flowOpts });

    const reqs = h.reg.boards.listOpenRequests(h.topic.id);
    expect(reqs).toHaveLength(3);
    const theoristReq = reqs.find((r) => r.seatName === "theorist")!;
    const skepticReq = reqs.find((r) => r.seatName === "skeptic")!;
    const bigPicReq = reqs.find((r) => r.seatName === "big-picture")!;

    // Delivery failure on theorist marks it late immediately, WITHOUT closing as no_answer.
    expect(theoristReq.status).toBe("late");
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    // Seat loss: skeptic's pane is closed/replaced by an intruder agent.
    h.nowRef.t = 2000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr?.paneId === "w8:p9" ? { ...a, id: "intruder-id", status: "idle" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("late");
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    // Theorist recovers and posts a late reply before deadline; big-picture replies too.
    h.nowRef.t = 5000;
    const rT = boardReply(h.actionCtx(), { actor: "w8:pA", requestId: theoristReq.id, text: "Recovered late reply." });
    await onSeatBoardReply(h.ctx, h.topic.id, rT.message, rT.request, h.flowOpts);
    const rB = boardReply(h.actionCtx(), { actor: "w8:pB", requestId: bigPicReq.id, text: "Big Picture ok." });
    await onSeatBoardReply(h.ctx, h.topic.id, rB.message, rB.request, h.flowOpts);

    // Round stays open waiting on late skeptic until deadline t = 21_000.
    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("open");

    h.nowRef.t = 21_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    expect(h.reg.boards.getRequest(theoristReq.id)!.status).toBe("answered");
    expect(h.reg.boards.getRequest(bigPicReq.id)!.status).toBe("answered");
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("no_answer");
    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("completed");
  });

  it("closes delivery-failed late requests via live timer when round timeout expires without snapshot poll", async () => {
    const h = createLateHarness({ initialTime: Date.now() });
    h.ctx.now = () => Date.now();
    h.setPromptError("w8:p9", new HerdrError("agent_blocked", "blocked on confirmation"));
    h.setPromptError("w8:pA", new HerdrError("agent_blocked", "blocked on confirmation"));
    h.setPromptError("w8:pB", new HerdrError("agent_blocked", "blocked on confirmation"));
    const { message: u1 } = h.reg.boards.postUserMessage(h.topic.id, { text: "Live timer on late", mode: "around" }, Date.now());
    // Long enough that the live timer cannot fire before the "late" checks below, even under load.
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", timeoutMs: 1_000, flow: h.flowOpts });

    // All 3 seats failed prompt delivery -> all marked late immediately, still outstanding.
    expect(h.reg.boards.listOpenRequests(h.topic.id).map((r) => r.status)).toEqual(["late", "late", "late"]);
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(0);

    await expect.poll(() => h.reg.boards.listOpenRequests(h.topic.id), { timeout: 5_000, interval: 20 }).toHaveLength(0);
    expect(h.reg.boards.listRounds(h.topic.id)[0]!.status).toBe("timed_out");
    expect(h.reg.boards.listMessages(h.topic.id).filter((m) => m.kind === "no-answer")).toHaveLength(3);
  }, 15_000);

  it("preserves interruptTopic cancellation and stale-event guards when requests are late", async () => {
    const h = createLateHarness({ initialTime: 5000 });
    const { message: u1 } = h.reg.boards.postUserMessage(h.topic.id, { text: "Interrupt late round", mode: "around" }, h.nowRef.t);
    await onUserBoardMessage(h.ctx, h.topic.id, u1, { mode: "around", timeoutMs: 30_000, flow: h.flowOpts });

    const skepticReq = h.reg.boards.listOpenRequests(h.topic.id).find((r) => r.seatName === "skeptic")!;

    // Stale pre-sentAt snapshot must NOT mark late.
    await onBoardSnapshot(
      h.ctx,
      {
        ...h.snapshot,
        generatedAt: 4000,
        agents: h.snapshot.agents.filter((a) => a.source !== "herdr"),
      },
      h.flowOpts,
    );
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("open");

    // Skeptic blocks -> becomes late at t = 10_000.
    h.nowRef.t = 6000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr?.paneId === "w8:p9" ? { ...a, status: "blocked" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    h.nowRef.t = 10_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("late");

    // Interrupt topic cancels both open and late requests.
    h.nowRef.t = 11_000;
    const topicAfter = await interruptTopic(h.ctx, h.topic.id, h.flowOpts);
    expect(topicAfter.flowState).toBe("waiting_user");
    expect(h.reg.boards.listOpenRequests(h.topic.id)).toHaveLength(0);
    expect(h.reg.boards.getRequest(skepticReq.id)!.status).toBe("cancelled");
    expect(() => boardReply(h.actionCtx(), { actor: "w8:p9", requestId: skepticReq.id, text: "After cancel" })).toThrow(
      /closed/,
    );
  });
});
