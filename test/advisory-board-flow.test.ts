// Flow tests for the Advisory Board (step 1):
// preset roles, one-time seat brief & startup, blind around-the-table runner,
// request finalization (reply, delivery failure, timeout, turn-end no-answer),
// and stale-event guards.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boardReply, type BoardActionContext } from "../server/boardActions.ts";
import {
  BoardFlowRuntime,
  interruptTopic,
  onBoardSnapshot,
  onSeatBoardReply,
  onUserBoardMessage,
  reviveBoardSeat,
  startBoardSeat,
  synthesizeTopic,
  type BoardFlowContext,
  type BoardFlowOptions,
} from "../server/boardFlow.ts";
import {
  BOARD_PRESET_ROLES,
  buildBlindTurnPrompt,
  buildSeatBrief,
  getPresetRole,
  parseReplyStance,
  selectBlindTurnHistory,
} from "../server/boardPrompts.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, BoardMessageView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

interface Harness {
  registry: Registry;
  ws: WorkstreamView;
  boardId: string;
  topicId: string;
  seats: { skepticId: string; theoristId: string; bigPicId: string };
  prompts: Array<{ paneId: string; text: string }>;
  started: Array<{ paneId: string; name: string; kind: string; args: string[] }>;
  createdPanes: string[];
  liveHerdr: HerdrAgent[];
  snapshot: Snapshot;
  nowRef: { t: number };
  refreshCount: { n: number };
  runtime: BoardFlowRuntime;
  ctx: BoardFlowContext;
  actionCtx: () => BoardActionContext;
  flowOpts: BoardFlowOptions;
  setPromptError: (paneId: string, err: Error | null) => void;
  setAgents: (agents: AgentView[], herdrOk?: boolean) => void;
}

const activeRuntimes: BoardFlowRuntime[] = [];
const activeRegistries: Registry[] = [];

afterEach(() => {
  for (const rt of activeRuntimes.splice(0)) rt.stop();
  for (const reg of activeRegistries.splice(0)) reg.close();
});

function createHarness(opts: { startSeats?: boolean; initialTime?: number } = {}): Harness {
  const nowRef = { t: opts.initialTime ?? 1000 };
  const registry = new Registry(":memory:");
  activeRegistries.push(registry);

  const mainView = view({
    key: "claude-app:main-1",
    source: "claude-app",
    title: "Main Thread",
    projects: ["/tmp/proj"],
    app: { id: "main-1", model: null },
  });

  const initialSeatAgents: AgentView[] =
    opts.startSeats === false
      ? []
      : [
          { ...herdrView("w1:p2", "claude", "sess-skeptic"), status: "idle", projects: ["/tmp/proj"] },
          { ...herdrView("w1:p3", "codex", "sess-theorist"), status: "idle", projects: ["/tmp/proj"] },
          { ...herdrView("w1:p4", "agy", "sess-bigpic"), status: "idle", projects: ["/tmp/proj"] },
        ];

  const rows = registry.reconcile([mainView, ...initialSeatAgents], nowRef.t, true);
  const mainId = rows.get(mainView.key)!.id;
  const wsRow = registry.createWorkstream("research", mainId, nowRef.t);
  const ws: WorkstreamView = {
    id: wsRow.id,
    name: wsRow.name,
    mainId,
    threadIds: [mainId],
    orchestratorId: null,
  };

  const { board } = registry.boards.ensureBoard(ws.id, { seedPresets: true, now: nowRef.t });
  const seatRows = registry.boards.listSeats(board.id);
  const skeptic = seatRows.find((s) => s.name === "skeptic")!;
  const theorist = seatRows.find((s) => s.name === "theorist")!;
  const bigPic = seatRows.find((s) => s.name === "big-picture")!;

  const liveHerdr: HerdrAgent[] = [];
  const hydratedAgents: AgentView[] = [{ ...mainView, id: mainId }];

  if (opts.startSeats !== false) {
    const bindings: Array<[typeof skeptic, AgentView]> = [
      [skeptic, initialSeatAgents[0]!],
      [theorist, initialSeatAgents[1]!],
      [bigPic, initialSeatAgents[2]!],
    ];
    for (const [seat, agentView] of bindings) {
      const aid = rows.get(agentView.key)!.id;
      registry.boards.bindSeatAgent(seat.id, aid, agentView.herdr!.paneId, nowRef.t);
      hydratedAgents.push({ ...agentView, id: aid });
      liveHerdr.push({
        pane_id: agentView.herdr!.paneId,
        workspace_id: "w1",
        tab_id: "w1:t1",
        agent: agentView.kind,
        agent_status: "idle",
        focused: false,
        agent_session: agentView.herdr!.agentSession ? { value: agentView.herdr!.agentSession } : null,
      });
    }
  }

  const topic = registry.boards.createTopic(board.id, { title: "Architecture review", mode: "around" }, nowRef.t);

  const prompts: Array<{ paneId: string; text: string }> = [];
  const started: Array<{ paneId: string; name: string; kind: string; args: string[] }> = [];
  const createdPanes: string[] = [];
  const promptErrors = new Map<string, Error>();
  const refreshCount = { n: 0 };
  const runtime = new BoardFlowRuntime();
  activeRuntimes.push(runtime);

  const snapshot: Snapshot = {
    generatedAt: nowRef.t,
    agents: hydratedAgents,
    health: [
      { source: "herdr", ok: true, error: null, count: initialSeatAgents.length },
      { source: "registry", ok: true, error: null, count: hydratedAgents.length },
    ],
    workstreams: [ws],
    ideas: [],
    boards: [board],
    boardSeats: registry.boards.listSeatViews(board.id, hydratedAgents),
    boardTopics: registry.boards.listTopics(board.id),
  };

  const setAgents = (nextAgents: AgentView[], herdrOk = true) => {
    snapshot.generatedAt = nowRef.t;
    snapshot.agents = nextAgents;
    snapshot.health = [
      { source: "herdr", ok: herdrOk, error: herdrOk ? null : "herdr down", count: herdrOk ? nextAgents.filter((a) => a.source === "herdr" && !a.stopped).length : 0 },
      { source: "registry", ok: true, error: null, count: nextAgents.length },
    ];
    snapshot.boardSeats = registry.boards.listSeatViews(board.id, nextAgents);
    snapshot.boardTopics = registry.boards.listTopics(board.id);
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

  let nextPaneNum = 10;
  const ctx: BoardFlowContext = {
    registry,
    store: registry.boards,
    snapshot,
    herdrSocket: "/tmp/nonexistent-herdr.sock",
    promptAgent: async (paneId, text) => {
      const err = promptErrors.get(paneId);
      if (err) throw err;
      prompts.push({ paneId, text });
    },
    readAgent: async () => "",
    listAgents: async () => liveHerdr,
    startAgent: async (paneId, name, kind, args) => {
      started.push({ paneId, name, kind, args });
      const newView: AgentView = {
        ...herdrView(paneId, kind, `sess-${name}`),
        status: "idle",
        projects: ["/tmp/proj"],
      };
      const rec = registry.reconcile([...snapshot.agents.filter((a) => a.herdr?.paneId !== paneId), newView], nowRef.t, true);
      const id = rec.get(newView.key)!.id;
      setAgents([...snapshot.agents, { ...newView, id }]);
    },
    refresh: async () => {
      refreshCount.n += 1;
      registry.boards.reconcileSeatAgents(snapshot.agents, nowRef.t);
      snapshot.boardSeats = registry.boards.listSeatViews(board.id, snapshot.agents);
      snapshot.boardTopics = registry.boards.listTopics(board.id);
    },
    scheduleRefresh: () => {
      refreshCount.n += 1;
    },
    now: () => nowRef.t,
  };

  const flowOpts: BoardFlowOptions = {
    runtime,
    settleMs: 4000,
    roundTimeoutMs: 60_000,
    bindAttempts: 3,
    bindDelayMs: 0,
    createPane: async (_place, _cwd) => {
      const pane = `w1:p${++nextPaneNum}`;
      createdPanes.push(pane);
      return { pane, where: "workspace research" };
    },
  };

  const actionCtx = (): BoardActionContext => ({
    registry,
    boardStore: registry.boards,
    agents: snapshot.agents,
    parentOf: new Map(),
    prompt: ctx.promptAgent,
    now: ctx.now,
    workstreams: [ws],
  });

  return {
    registry,
    ws,
    boardId: board.id,
    topicId: topic.id,
    seats: { skepticId: skeptic.id, theoristId: theorist.id, bigPicId: bigPic.id },
    prompts,
    started,
    createdPanes,
    liveHerdr,
    snapshot,
    nowRef,
    refreshCount,
    runtime,
    ctx,
    actionCtx,
    flowOpts,
    setPromptError: (paneId, err) => {
      if (err) promptErrors.set(paneId, err);
      else promptErrors.delete(paneId);
    },
    setAgents,
  };
}

describe("preset roles and prompt builders", () => {
  it("defines Skeptic, Theorist, and Big Picture presets on distinct kinds", () => {
    expect(BOARD_PRESET_ROLES.map((p) => p.name)).toEqual(["skeptic", "theorist", "big-picture"]);
    expect(getPresetRole("skeptic")?.defaultKind).toBe("claude");
    expect(getPresetRole("Theorist")?.defaultKind).toBe("codex");
    expect(getPresetRole("big-picture")?.defaultKind).toBe("agy");
  });

  it("builds a one-time seat brief covering role, read-only rules, board reply, stance guards, and @ask", () => {
    const brief = buildSeatBrief({
      seatName: "skeptic",
      seatLabel: "Skeptic",
      roleText: "Finds holes and asks for evidence.",
      kind: "claude",
      workstreamId: "ws-1",
      workstreamName: "research",
      peerSeats: [
        { name: "theorist", label: "Theorist", roleText: "Checks rigor.", kind: "codex" },
      ],
    });
    expect(brief).toContain("@skeptic");
    expect(brief).toContain('workstream "research" (id: ws-1)');
    expect(brief).toContain("Read only");
    expect(brief).toContain("/api/act/board/reply");
    expect(brief).toContain("Final answers only");
    expect(brief).toContain("Stance: held");
    expect(brief).toContain("@theorist");
    expect(brief).toContain("Private 1:1 chats");
  });

  it("extracts explicit or trailing stance values cleanly", () => {
    expect(parseReplyStance("Some text\nStance: refined", null)).toBe("refined");
    expect(parseReplyStance("Some text\nstance: CHANGED.", null)).toBe("changed");
    expect(parseReplyStance("Some text\nStance: refined", "held")).toBe("held");
    expect(parseReplyStance("No stance here", null)).toBeNull();
  });

  it("filters blind turn history to final texts only and excludes current-round peers", () => {
    const msg = (partial: Partial<BoardMessageView> & Pick<BoardMessageView, "id" | "text">): BoardMessageView => ({
      boardId: "b1",
      topicId: "t1",
      roundId: "r1",
      requestId: null,
      speakerType: "seat",
      seatId: "s1",
      seatName: "skeptic",
      seatLabel: "Skeptic",
      kind: "around",
      stance: null,
      replyToMessageId: null,
      askedSeatIds: [],
      createdAt: 100,
      ...partial,
    });

    const all: BoardMessageView[] = [
      msg({ id: "m1", roundId: null, speakerType: "user", seatId: null, seatName: null, seatLabel: null, text: "Round 1 Q", kind: "around" }),
      msg({ id: "m2", roundId: "r1", seatId: "s2", seatName: "theorist", text: "Theorist R1", thoughts: [{ id: "th1", boardId: "b1", topicId: "t1", roundId: "r1", afterMessageId: "m1", seatId: "s2", seatName: "theorist", seatLabel: "Theorist", thought: "PRIVATE THOUGHT", urge: 4, selected: true, createdAt: 101 }] }),
      msg({ id: "m3", roundId: "r1", seatId: "s1", seatName: "skeptic", text: "Skeptic R1" }),
      msg({ id: "m4", roundId: "r1", seatId: "s3", seatName: "big-picture", text: "No answer", kind: "no-answer" }),
      msg({ id: "m5", roundId: "r2", speakerType: "user", seatId: null, seatName: null, seatLabel: null, text: "Round 2 Q", kind: "around" }),
      msg({ id: "m6", roundId: "r2", seatId: "s2", seatName: "theorist", text: "SECRET R2 PEER ANSWER" }),
    ];

    // Cold-restart fallback for skeptic whose lastSeenMessageId = m3 (after m2 in row order!)
    const selection = selectBlindTurnHistory(all, {
      topicId: "t1",
      roundId: "r2",
      seatId: "s1",
      lastSeenMessageId: "m3",
      rounds: [{ id: "r1", boardId: "b1", topicId: "t1", mode: "around", triggerMessageId: "m1", status: "completed", turnCount: 2, createdAt: 100, completedAt: 120 }],
      excludeMessageIds: ["m5"],
    });

    // Must include Theorist's R1 answer even though m2 came before m3, omit no-answer & self, and NEVER include R2 peer m6.
    expect(selection.items.map((i) => i.id)).toEqual(["m2"]);
    expect(JSON.stringify(selection.items)).not.toContain("PRIVATE THOUGHT");
    expect(JSON.stringify(selection.items)).not.toContain("SECRET R2 PEER ANSWER");

    const prompt = buildBlindTurnPrompt({
      seatName: "skeptic",
      seatLabel: "Skeptic",
      topicId: "t1",
      topicTitle: "Arch",
      roundId: "r2",
      requestId: "req-1",
      recentMessages: selection.items,
      userPrompt: "Round 2 Q",
    });
    expect(prompt).toContain("Theorist R1");
    expect(prompt).toContain("Round 2 Q");
    expect(prompt).toContain("req-1");
    expect(prompt).not.toContain("SECRET R2 PEER ANSWER");
    expect(prompt).not.toContain("PRIVATE THOUGHT");
  });
});

describe("seat startup and one-time brief", () => {
  it("spawns a pane, binds paneId/agentId, and sends the one-time brief exactly once", async () => {
    const h = createHarness({ startSeats: false });

    const r1 = await startBoardSeat(h.ctx, h.seats.skepticId, h.flowOpts);
    expect(r1.paneId).toBe("w1:p11");
    expect(r1.agentId).toBeTruthy();
    expect(h.createdPanes).toEqual(["w1:p11"]);
    expect(h.started).toHaveLength(1);
    expect(h.started[0]!.kind).toBe("claude");
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]!.paneId).toBe("w1:p11");
    expect(h.prompts[0]!.text).toContain("You are \"Skeptic\" (@skeptic");

    // Second call reuses live pane and does NOT respawn or re-brief.
    const r2 = await startBoardSeat(h.ctx, h.seats.skepticId, h.flowOpts);
    expect(r2.paneId).toBe("w1:p11");
    expect(h.createdPanes).toHaveLength(1);
    expect(h.started).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
  });

  it("deduplicates concurrent startBoardSeat calls for the same seat", async () => {
    const h = createHarness({ startSeats: false });
    const [a, b] = await Promise.all([
      startBoardSeat(h.ctx, h.seats.theoristId, h.flowOpts),
      startBoardSeat(h.ctx, h.seats.theoristId, h.flowOpts),
    ]);
    expect(a.paneId).toBe(b.paneId);
    expect(h.started).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
  });

  it("refuses to send the brief if pane crashed to a shell or wrong agent kind", async () => {
    const h = createHarness({ startSeats: false });
    h.ctx.startAgent = async (paneId) => {
      // Simulate shell / wrong kind in liveHerdr
      h.liveHerdr.push({
        pane_id: paneId,
        workspace_id: "w1",
        tab_id: "w1:t1",
        agent: "unknown",
        agent_status: "unknown",
        focused: false,
        agent_session: null,
      });
    };
    await expect(startBoardSeat(h.ctx, h.seats.skepticId, h.flowOpts)).rejects.toThrow(/does not run claude/);
    expect(h.prompts).toHaveLength(0);
  });
});

describe("blind around-the-table runner", () => {
  it("prompts all active seats blind without exposing current-round peers, then completes when all reply", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Should we switch to event sourcing?", mode: "around" },
      h.nowRef.t,
    );

    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    expect(h.prompts).toHaveLength(3);
    const topicAfterStart = h.registry.boards.getTopicView(h.topicId)!;
    expect(topicAfterStart.flowState).toBe("around_table");
    expect(topicAfterStart.activeRoundId).toBeTruthy();

    const openReqs = h.registry.boards.listOpenRequests(h.topicId);
    expect(openReqs).toHaveLength(3);
    for (const p of h.prompts) {
      expect(p.text).toContain("Blind Around-the-Table Round");
      expect(p.text).toContain("Should we switch to event sourcing?");
    }

    // Theorist replies FIRST (t = 1100), Skeptic SECOND (t = 1200), Big Picture THIRD (t = 1300).
    h.nowRef.t = 1100;
    const theoristRes = boardReply(h.actionCtx(), {
      actor: "w1:p3",
      requestId: openReqs.find((r) => r.seatName === "theorist")!.id,
      text: "Theorist blind answer.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, theoristRes.message, theoristRes.request);
    expect(theoristRes.roundCompleted).toBe(false);

    h.nowRef.t = 1200;
    const skepticRes = boardReply(h.actionCtx(), {
      actor: "w1:p2",
      requestId: openReqs.find((r) => r.seatName === "skeptic")!.id,
      text: "Skeptic blind answer.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, skepticRes.message, skepticRes.request);
    expect(skepticRes.roundCompleted).toBe(false);

    h.nowRef.t = 1300;
    const bigPicRes = boardReply(h.actionCtx(), {
      actor: "w1:p4",
      requestId: openReqs.find((r) => r.seatName === "big-picture")!.id,
      text: "Big Picture blind answer.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, bigPicRes.message, bigPicRes.request);
    expect(bigPicRes.roundCompleted).toBe(true);

    const topicDone = h.registry.boards.getTopicView(h.topicId)!;
    expect(topicDone.flowState).toBe("waiting_user");
    expect(topicDone.activeRoundId).toBeNull();

    // Round 2: Skeptic MUST see Theorist's R1 answer (even though Theorist answered earlier than Skeptic in R1!)
    // and Big Picture's R1 answer, while seeing ZERO Round 2 peer answers.
    h.prompts.length = 0;
    h.nowRef.t = 2000;
    const { message: u2 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "What about migration cost?", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u2, { mode: "around", flow: h.flowOpts });

    expect(h.prompts).toHaveLength(3);
    const skepticPrompt2 = h.prompts.find((p) => p.paneId === "w1:p2")!.text;
    expect(skepticPrompt2).toContain("Theorist blind answer.");
    expect(skepticPrompt2).toContain("Big Picture blind answer.");
    expect(skepticPrompt2).toContain("What about migration cost?");
  });

  it("finalizes individual delivery failures without blocking peer seats", async () => {
    const h = createHarness();
    // Simulate w1:p3 (theorist) blocked at approval dialog -> delivery failure on theorist only.
    h.setPromptError("w1:p3", new HerdrError("agent_blocked", "blocked at confirmation"));

    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Evaluate option B", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    // Only skeptic and big-picture were prompted; theorist recorded no-answer immediately.
    expect(h.prompts.map((p) => p.paneId).sort()).toEqual(["w1:p2", "w1:p4"]);
    const openReqs = h.registry.boards.listOpenRequests(h.topicId);
    expect(openReqs.map((r) => r.seatName).sort()).toEqual(["big-picture", "skeptic"]);

    const msgs = h.registry.boards.listMessages(h.topicId);
    const noAnswerMsg = msgs.find((m) => m.kind === "no-answer");
    expect(noAnswerMsg?.seatName).toBe("theorist");
    expect(noAnswerMsg?.text).toContain("delivery failed");

    // Once the other two reply, the round completes.
    for (const r of openReqs) {
      const pane = r.seatName === "skeptic" ? "w1:p2" : "w1:p4";
      const res = boardReply(h.actionCtx(), { actor: pane, requestId: r.id, text: `${r.seatName} answer` });
      await onSeatBoardReply(h.ctx, h.topicId, res.message, res.request);
    }
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
  });

  it("completes round immediately when all seats fail delivery", async () => {
    const h = createHarness({ startSeats: false });
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Anyone here?", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
    const rounds = h.registry.boards.listRounds(h.topicId);
    expect(rounds[0]!.status).toBe("completed");
    const noAnswers = h.registry.boards.listMessages(h.topicId).filter((m) => m.kind === "no-answer");
    expect(noAnswers).toHaveLength(3);
  });

  it("finalizes open requests on timeout and marks round timed_out when all time out", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Slow question", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", timeoutMs: 10_000, flow: h.flowOpts });

    // Before timeout: stays open.
    h.nowRef.t = 9_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);

    // At timeout: closes all 3 as timed_out.
    h.nowRef.t = 11_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
    expect(h.registry.boards.listRounds(h.topicId)[0]!.status).toBe("timed_out");
    expect(h.registry.boards.listMessages(h.topicId).filter((m) => m.kind === "no-answer")).toHaveLength(3);
  });

  it("finalizes on turn-end with no answer using SETTLE_MS flicker guard", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Check safety", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    const setStatus = (paneId: string, status: AgentView["status"]) =>
      h.snapshot.agents.map((a) => (a.herdr?.paneId === paneId ? { ...a, status } : a));

    // Seats start working at t = 1500
    h.nowRef.t = 1500;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "working" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    // Skeptic flickers idle at t = 2000, then back to working at t = 3500 -> must NOT finalize!
    h.nowRef.t = 2000;
    h.setAgents(setStatus("w1:p2", "idle"));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    h.nowRef.t = 3500;
    h.setAgents(setStatus("w1:p2", "working"));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);

    // Skeptic finishes without calling board reply at t = 4000; theorist replies; big-picture stays blocked.
    h.nowRef.t = 4000;
    let next = setStatus("w1:p2", "idle");
    next = next.map((a) => (a.herdr?.paneId === "w1:p4" ? { ...a, status: "blocked" } : a));
    h.setAgents(next);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    // Before settleMs (4000ms): still open at t = 7500!
    h.nowRef.t = 7500;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);

    // At t = 8000 (4000ms settled): skeptic finalizes as no_answer; blocked big-picture does NOT finalize!
    h.nowRef.t = 8000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    const remaining = h.registry.boards.listOpenRequests(h.topicId);
    expect(remaining.map((r) => r.seatName).sort()).toEqual(["big-picture", "theorist"]);
    const msgs = h.registry.boards.listMessages(h.topicId);
    expect(msgs.some((m) => m.seatName === "skeptic" && m.kind === "no-answer")).toBe(true);
    // Late board reply for already-closed skeptic request must be rejected cleanly.
    const skepticReq = h.registry.boards.listRoundRequests(h.registry.boards.listRounds(h.topicId)[0]!.id).find((r) => r.seatName === "skeptic")!;
    expect(() => boardReply(h.actionCtx(), { actor: "w1:p2", requestId: skepticReq.id, text: "Too late" })).toThrow(/closed/);
  });

  it("leaves open-mode messages in waiting_user in step 1", async () => {
    const h = createHarness();
    const { message } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Open chat test", mode: "open" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, message, { mode: "open", flow: h.flowOpts });
    expect(h.prompts).toHaveLength(0);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
  });
});

describe("stale-event guards and interrupt", () => {
  it("ignores stale snapshots captured before sentAt, out-of-order snapshots, and unhealthy herdr polls", async () => {
    const h = createHarness({ initialTime: 5000 });
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Guarded round", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    // Stale snapshot collected BEFORE sentAt = 5000 where all seats are absent (would look "gone" if not guarded!).
    const staleBeforePrompt: Snapshot = {
      ...h.snapshot,
      generatedAt: 4000,
      agents: h.snapshot.agents.filter((a) => a.source !== "herdr"),
      health: [{ source: "herdr", ok: true, error: null, count: 0 }],
    };
    await onBoardSnapshot(h.ctx, staleBeforePrompt, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);

    // Healthy snapshot at t = 6000 advances lastSnapshotAt to 6000.
    h.nowRef.t = 6000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "working" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    // Out-of-order snapshot (generatedAt = 5500 < 6000) must be ignored!
    const outOfOrder: Snapshot = {
      ...h.snapshot,
      generatedAt: 5500,
      agents: h.snapshot.agents.filter((a) => a.source !== "herdr"),
    };
    await onBoardSnapshot(h.ctx, outOfOrder, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);

    // Unhealthy herdr snapshot at t = 7000 with empty agents must NOT mark seats gone!
    h.nowRef.t = 7000;
    h.setAgents(h.snapshot.agents.filter((a) => a.source !== "herdr"), false);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);
  });

  it("ignores late turn-ends after boardReply or interruptTopic", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Interruptible round", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });
    const reqs = h.registry.boards.listOpenRequests(h.topicId);

    // Skeptic works and replies early; its later idle settle must NOT emit no-answer.
    h.nowRef.t = 1200;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "working" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    const skepticReply = boardReply(h.actionCtx(), {
      actor: "w1:p2",
      requestId: reqs.find((r) => r.seatName === "skeptic")!.id,
      text: "Skeptic posted cleanly.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, skepticReply.message, skepticReply.request);

    // Interrupt topic while theorist & big-picture are still open.
    h.nowRef.t = 1500;
    const interrupted = await interruptTopic(h.ctx, h.topicId, h.flowOpts);
    expect(interrupted.flowState).toBe("waiting_user");
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);

    // All seats go idle and settle at t = 10_000 -> ZERO no-answer messages may be posted!
    h.nowRef.t = 2000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "idle" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    h.nowRef.t = 10_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    expect(h.registry.boards.listMessages(h.topicId).filter((m) => m.kind === "no-answer")).toHaveLength(0);
  });

  it("guards against a different agent replacing a seat in the same pane", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Check pane takeover", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    // Skeptic starts working at t = 1200
    h.nowRef.t = 1200;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "working" } : a)));
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    // Agent in w1:p2 is replaced by a totally different agent ID in the same pane -> old request closes as no-answer (gone).
    h.nowRef.t = 2000;
    const replaced = h.snapshot.agents.map((a) =>
      a.herdr?.paneId === "w1:p2" ? { ...a, id: "intruder-agent-id", status: "idle" as const } : a,
    );
    h.setAgents(replaced);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    const msgs = h.registry.boards.listMessages(h.topicId);
    expect(msgs.some((m) => m.seatName === "skeptic" && m.kind === "no-answer")).toBe(true);
  });

  it("exposes step 3/4 entry points returning 501 in step 1", async () => {
    const h = createHarness();
    await expect(synthesizeTopic(h.ctx, h.topicId)).rejects.toThrow(/step 3/);
    await expect(reviveBoardSeat(h.ctx, h.seats.skepticId)).rejects.toThrow(/step 4/);
  });

  it("ignores pre-existing working->idle turns from before sentAt", async () => {
    const h = createHarness({ initialTime: 1000 });
    // Before prompt: seats were working, then settled idle at t = 2000 (before sentAt = 5000).
    h.nowRef.t = 5000;
    h.setAgents(h.snapshot.agents.map((a) => (a.herdr ? { ...a, status: "idle" } : a)));
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "After brief ack", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });

    // Seats remain idle (never entered working after sentAt = 5000) -> must NOT fire no_answer!
    h.nowRef.t = 12_000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);
  });

  it("cancels in-flight promptAgent cleanly when interruptTopic runs mid-dispatch", async () => {
    const h = createHarness();
    let releasePrompt!: () => void;
    const gate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const origPrompt = h.ctx.promptAgent;
    h.ctx.promptAgent = async (paneId, text) => {
      await gate;
      await origPrompt(paneId, text);
    };

    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "In-flight question", mode: "around" },
      h.nowRef.t,
    );
    const dispatchPromise = onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });
    // Wait a microtask so openRequest + promptAgent have started.
    await Promise.resolve();
    await Promise.resolve();

    h.nowRef.t = 1500;
    await interruptTopic(h.ctx, h.topicId, h.flowOpts);
    releasePrompt();
    await dispatchPromise;

    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
    expect(h.runtime.requests.size).toBe(0);
    expect(h.runtime.turnMemo.size).toBe(0);
  });

  it("completes round as completed when some seats reply and another times out", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Partial reply round", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", timeoutMs: 5000, flow: h.flowOpts });
    const reqs = h.registry.boards.listOpenRequests(h.topicId);

    // Skeptic and theorist reply; big-picture times out.
    const r1 = boardReply(h.actionCtx(), {
      actor: "w1:p2",
      requestId: reqs.find((r) => r.seatName === "skeptic")!.id,
      text: "Skeptic reply.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, r1.message, r1.request);

    const r2 = boardReply(h.actionCtx(), {
      actor: "w1:p3",
      requestId: reqs.find((r) => r.seatName === "theorist")!.id,
      text: "Theorist reply.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, r2.message, r2.request);

    h.nowRef.t = 7000;
    h.setAgents(h.snapshot.agents);
    await onBoardSnapshot(h.ctx, h.snapshot, h.flowOpts);

    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
    expect(h.registry.boards.listRounds(h.topicId)[0]!.status).toBe("completed");
    expect(h.registry.boards.listMessages(h.topicId).filter((m) => m.kind === "no-answer").map((m) => m.seatName)).toEqual([
      "big-picture",
    ]);
  });

  it("enforces timeout via live timer without needing a snapshot poll", async () => {
    const h = createHarness({ initialTime: Date.now() });
    h.ctx.now = () => Date.now();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Short timer question", mode: "around" },
      Date.now(),
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", timeoutMs: 35, flow: h.flowOpts });
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(3);

    await new Promise((r) => setTimeout(r, 90));
    expect(h.registry.boards.listOpenRequests(h.topicId)).toHaveLength(0);
    expect(h.registry.boards.getTopicView(h.topicId)!.flowState).toBe("waiting_user");
    expect(h.registry.boards.listRounds(h.topicId)[0]!.status).toBe("timed_out");
  });

  it("preserves prior blind-round peer answers across a cold BoardFlowRuntime restart", async () => {
    const h = createHarness();
    const { message: u1 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Round 1 Q", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u1, { mode: "around", flow: h.flowOpts });
    const reqs = h.registry.boards.listOpenRequests(h.topicId);

    // Theorist replies BEFORE skeptic.
    h.nowRef.t = 1100;
    const tRes = boardReply(h.actionCtx(), {
      actor: "w1:p3",
      requestId: reqs.find((r) => r.seatName === "theorist")!.id,
      text: "Theorist answered first.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, tRes.message, tRes.request);

    h.nowRef.t = 1200;
    const sRes = boardReply(h.actionCtx(), {
      actor: "w1:p2",
      requestId: reqs.find((r) => r.seatName === "skeptic")!.id,
      text: "Skeptic answered second.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, sRes.message, sRes.request);

    h.nowRef.t = 1300;
    const bRes = boardReply(h.actionCtx(), {
      actor: "w1:p4",
      requestId: reqs.find((r) => r.seatName === "big-picture")!.id,
      text: "Big Picture answered third.",
    });
    await onSeatBoardReply(h.ctx, h.topicId, bRes.message, bRes.request);

    // Simulate server restart: brand new BoardFlowRuntime!
    const freshRuntime = new BoardFlowRuntime();
    activeRuntimes.push(freshRuntime);
    h.prompts.length = 0;
    h.nowRef.t = 2000;
    const { message: u2 } = h.registry.boards.postUserMessage(
      h.topicId,
      { text: "Round 2 Q", mode: "around" },
      h.nowRef.t,
    );
    await onUserBoardMessage(h.ctx, h.topicId, u2, {
      mode: "around",
      flow: { ...h.flowOpts, runtime: freshRuntime },
    });

    const skepticPrompt2 = h.prompts.find((p) => p.paneId === "w1:p2")!.text;
    expect(skepticPrompt2).toContain("Theorist answered first.");
    expect(skepticPrompt2).toContain("Big Picture answered third.");
  });

  it("spawns pane via real herdr socket protocol when createPane override is not provided", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-board-sock-"));
    const sockPath = path.join(tmpDir, "herdr.sock");
    const server = net.createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id: string; method: string };
          if (req.method === "workspace.list") {
            conn.write(JSON.stringify({ id: req.id, result: { workspaces: [{ workspace_id: "w1", label: "research" }] } }) + "\n");
          } else if (req.method === "pane.split") {
            conn.write(JSON.stringify({ id: req.id, result: { pane: { pane_id: "w1:p77" } } }) + "\n");
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(sockPath, () => r()));

    try {
      const h = createHarness({ startSeats: false });
      h.ctx.herdrSocket = sockPath;
      const { createPane: _omit, ...optsWithoutOverride } = h.flowOpts;
      const res = await startBoardSeat(h.ctx, h.seats.skepticId, optsWithoutOverride);
      expect(res.paneId).toBe("w1:p77");
      expect(h.started[0]!.paneId).toBe("w1:p77");
      expect(h.prompts[0]!.paneId).toBe("w1:p77");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
