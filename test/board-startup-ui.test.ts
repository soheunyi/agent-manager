// Fix 6 tests: seat startup states (`starting`, `failed` + concrete error), durable `start_failed` round entries,
// pre-Fix-6 SQLite migration, distinct open/disclosed UI failure presentation without leaking blind answers,
// and zero-seat compose disabled state with visible explanatory hint.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { boardReply, type BoardActionContext } from "../server/boardActions.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import type {
  AgentView,
  BoardMessageView,
  BoardRequestView,
  BoardRoundView,
  BoardSeatView,
} from "../shared/types.ts";
import { BoardCompose, BoardRoundBlock, SeatCard } from "../web/src/AdvisoryBoard.tsx";
import { buildBoardTimeline, buildOpenRoundSeats } from "../web/src/advisoryBoardModel.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_100_000_000;
const tmpDirs: string[] = [];

function makeTempDir(prefix = "am-fix6-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(dbPath = ":memory:") {
  const reg = new Registry(dbPath);
  const cwd = makeTempDir();
  const main = view({ key: "codex-app:main", source: "codex-app", projects: [cwd], app: { id: "main", model: null } });
  const skepAgent = { ...herdrView("w1:p1", "claude", "s-skep"), projects: [cwd] };
  const theoAgent = { ...herdrView("w1:p2", "codex", "s-theo"), projects: [cwd] };
  const rows = reg.reconcile([main, skepAgent, theoAgent], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const ws = reg.createWorkstream("startup-ws", id(main), T0);
  const board = reg.boards.ensureBoard(ws.id, { now: T0 }).board;
  const skep = reg.boards.getSeatByName(board.id, "skeptic")!;
  const theo = reg.boards.getSeatByName(board.id, "theorist")!;
  const big = reg.boards.getSeatByName(board.id, "big-picture")!;
  const agents = [main, skepAgent, theoAgent].map((v) => ({ ...v, id: id(v) }));

  return { reg, ws, board, skep, theo, big, skepAgent: agents[1]!, theoAgent: agents[2]!, agents };
}

describe("Fix 6: seat startup lifecycle store & migration", () => {
  it("persists starting, startup success, and concrete startup failure across DB reopen and mid-startup bindSeatAgent", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "board.sqlite");
    const { reg, board, skep, theo, skepAgent, agents } = setup(dbPath);

    // Server-driven startup begins; mid-startup bindSeatAgent(null, paneId) must keep `starting`.
    reg.boards.markSeatStarting(skep.id, T0 + 100);
    reg.boards.bindSeatAgent(skep.id, null, "w1:p1", T0 + 200);
    let views = reg.boards.listSeatViews(board.id, agents);
    const skepStarting = views.find((s) => s.id === skep.id)!;
    expect(skepStarting.state).toBe("starting");
    expect(skepStarting.startupError).toBeNull();
    expect(skepStarting.startupAt).toBe(T0 + 100);

    // Concrete startup failure is persisted on the seat card.
    reg.boards.markSeatStartupFailed(theo.id, new Error("  herdr start exited (1): binary not found\n"), T0 + 300);
    views = reg.boards.listSeatViews(board.id, agents);
    const theoFailed = views.find((s) => s.id === theo.id)!;
    expect(theoFailed.state).toBe("failed");
    expect(theoFailed.startupError).toBe("herdr start exited (1): binary not found");
    expect(theoFailed.startupAt).toBe(T0 + 300);

    // Startup succeeding clears startup_state/error and transitions to live runtime state.
    reg.boards.markSeatStartupSucceeded(skep.id, { agentId: skepAgent.id, paneId: "w1:p1" }, T0 + 400);
    views = reg.boards.listSeatViews(board.id, agents);
    const skepReady = views.find((s) => s.id === skep.id)!;
    expect(skepReady.state).toBe("idle");
    expect(skepReady.startupError).toBeNull();

    reg.close();

    // Reopen SQLite DB from disk and verify failed seat + concrete error survive restart.
    const reopened = new Registry(dbPath);
    try {
      const readView = reopened.boards.getBoardReadView(board.id, null, agents);
      const persistedTheo = readView.seats.find((s) => s.id === theo.id)!;
      expect(persistedTheo.state).toBe("failed");
      expect(persistedTheo.startupError).toBe("herdr start exited (1): binary not found");
    } finally {
      reopened.close();
    }
  });

  it("persists distinct start_failed round entries via markRequestStartFailed and recordRequestStartFailed without blocking round completion or allowing replies", () => {
    const { reg, ws, board, skep, theo, big, skepAgent, theoAgent, agents } = setup();
    reg.boards.markSeatStartupSucceeded(skep.id, { agentId: skepAgent.id, paneId: "w1:p1" }, T0 + 1);
    reg.boards.markSeatStartupSucceeded(theo.id, { agentId: theoAgent.id, paneId: "w1:p2" }, T0 + 2);

    const topic = reg.boards.createTopic(board.id, { title: "Launch check", mode: "around" }, T0 + 10);
    const prompt = reg.boards.postUserMessage(topic.id, { text: "Should we ship today?", mode: "around" }, T0 + 20);
    const round = reg.boards.createRound({
      boardId: board.id,
      topicId: topic.id,
      mode: "around",
      triggerMessageId: prompt.message.id,
      now: T0 + 20,
    });

    // Request opened for skep transitions to `start_failed` if dispatch/start blows up.
    const rSkep = reg.boards.openRequest({
      boardId: board.id,
      topicId: topic.id,
      roundId: round.id,
      seatId: skep.id,
      mode: "around",
      promptMessageId: prompt.message.id,
      expiresAt: T0 + 60_000,
      now: T0 + 21,
    });
    const failedSkepReq = reg.boards.markRequestStartFailed(rSkep.id, "pane w1:p1 died during prompt", T0 + 25)!;
    expect(failedSkepReq.status).toBe("start_failed");
    expect(failedSkepReq.error).toBe("pane w1:p1 died during prompt");
    expect(failedSkepReq.closedAt).toBe(T0 + 25);

    // Seat startup failure recorded before openRequest still persists a concrete round entry.
    reg.boards.markSeatStartupFailed(big.id, "missing agy workspace", T0 + 26);
    const failedBigReq = reg.boards.recordRequestStartFailed({
      boardId: board.id,
      topicId: topic.id,
      roundId: round.id,
      seatId: big.id,
      mode: "around",
      promptMessageId: prompt.message.id,
      error: "missing agy workspace",
      now: T0 + 26,
    });
    expect(failedBigReq.status).toBe("start_failed");
    expect(failedBigReq.error).toBe("missing agy workspace");

    // `closeRequest` rejects `'start_failed'` (only closes open/late cleanly).
    expect(() => reg.boards.closeRequest(rSkep.id, "start_failed" as never, T0 + 27)).toThrow(RegistryError);

    // Reply cannot be submitted against a `start_failed` request.
    const actionCtx: BoardActionContext = {
      registry: reg,
      boardStore: reg.boards,
      agents,
      parentOf: new Map(),
      prompt: async () => undefined,
      now: () => T0 + 30,
    };
    expect(() =>
      boardReply(actionCtx, { actor: skepAgent.id, topicId: topic.id, requestId: rSkep.id, text: "Late inject" }),
    ).toThrow(RegistryError);

    // Open a request for theo and submit answer; no no-answer message exists for start_failed seats,
    // and round completes cleanly with start_failed preserved in roundRequests even if skep is later restarted!
    reg.boards.openRequest({
      boardId: board.id,
      topicId: topic.id,
      roundId: round.id,
      seatId: theo.id,
      mode: "around",
      promptMessageId: prompt.message.id,
      expiresAt: T0 + 60_000,
      now: T0 + 22,
    });
    const res = boardReply(actionCtx, { actor: theoAgent.id, topicId: topic.id, text: "Ship after smoke test." });
    expect(res.roundCompleted).toBe(true);
    expect(reg.boards.hasOutstandingRequests(round.id)).toBe(false);

    // Retry skep later -> seat card clears failure, while round entry still records the historical failure.
    reg.boards.markSeatStarting(skep.id, T0 + 50);
    reg.boards.markSeatStartupSucceeded(skep.id, { agentId: skepAgent.id, paneId: "w1:p1" }, T0 + 55);
    const detail = reg.boards.getTopicDetail(topic.id, agents);
    expect(detail.openRequests).toEqual([]);
    expect(detail.roundRequests?.find((r) => r.seatId === skep.id)).toMatchObject({
      status: "start_failed",
      error: "pane w1:p1 died during prompt",
    });
    expect(detail.roundRequests?.find((r) => r.seatId === big.id)).toMatchObject({
      status: "start_failed",
      error: "missing agy workspace",
    });
    expect(detail.messages.some((m) => m.kind === "no-answer")).toBe(false);

    const wsRead = reg.boards.getWorkstreamBoardReadView(ws.id, topic.id, agents);
    expect(wsRead.roundRequests?.map((r) => ({ seatId: r.seatId, status: r.status, error: r.error }))).toEqual([
      { seatId: skep.id, status: "start_failed", error: "pane w1:p1 died during prompt" },
      { seatId: theo.id, status: "answered", error: null },
      { seatId: big.id, status: "start_failed", error: "missing agy workspace" },
    ]);

    reg.close();
  });

  it("migrates pre-Fix-6 SQLite databases missing startup_* and board_requests.error columns", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "legacy.sqlite");
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      create table schema_migrations (version integer primary key, name text not null, applied_at integer not null);
      insert into schema_migrations values (1, 'advisory_board_v1', ${T0});
      create table boards (id text primary key, workstream_id text not null unique, created_at integer not null, updated_at integer not null);
      create table seats (
        id text primary key, board_id text not null, name text not null, label text not null,
        role_text text not null default '', kind text not null, model text, pane_id text, agent_id text,
        position integer not null default 0, active integer not null default 1,
        last_seen_message_id text, last_replied_at integer, created_at integer not null, updated_at integer not null
      );
      create table topics (
        id text primary key, board_id text not null, title text not null, mode text not null default 'open',
        flow_state text not null default 'waiting_user', active_round_id text, active_seat_id text,
        chain_count integer not null default 0, archived integer not null default 0,
        created_at integer not null, updated_at integer not null
      );
      create table board_rounds (
        id text primary key, board_id text not null, topic_id text not null, mode text not null,
        trigger_message_id text, status text not null default 'open', turn_count integer not null default 0,
        created_at integer not null, completed_at integer
      );
      create table board_requests (
        id text primary key, board_id text not null, topic_id text not null, round_id text not null,
        seat_id text not null, mode text not null, prompt_message_id text, status text not null default 'open',
        reply_message_id text, prompted_at integer not null, late_at integer, expires_at integer, closed_at integer
      );
    `);
    seed.close();

    const reg = new Registry(dbPath);
    reg.close();

    const migrated = new DatabaseSync(dbPath);
    try {
      const seatCols = (migrated.prepare("pragma table_info(seats)").all() as { name: string }[]).map((c) => c.name);
      const reqCols = (migrated.prepare("pragma table_info(board_requests)").all() as { name: string }[]).map((c) => c.name);
      const mig = migrated.prepare("select version, name from schema_migrations").all();
      expect(seatCols).toEqual(expect.arrayContaining(["startup_state", "startup_error", "startup_at"]));
      expect(reqCols).toContain("error");
      expect(mig).toEqual([{ version: 1, name: "advisory_board_v1" }]);
    } finally {
      migrated.close();
    }
  });
});

describe("Fix 6: UI startup states, blind round failure visibility, and zero-seat guard", () => {
  const mkSeat = (overrides: Partial<BoardSeatView>): BoardSeatView => ({
    id: "seat-1",
    boardId: "board-1",
    workstreamId: "ws-1",
    name: "skeptic",
    label: "Skeptic",
    roleText: "Challenges weak assumptions",
    kind: "claude",
    model: null,
    paneId: null,
    agentId: null,
    position: 0,
    active: true,
    state: "idle",
    startupError: null,
    startupAt: null,
    lastSeenMessageId: null,
    lastRepliedAt: null,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  });

  it("renders starting badge and concrete failure error + Retry button on SeatCard", () => {
    const startingSeat = mkSeat({ id: "s1", state: "starting" });
    const failedSeat = mkSeat({
      id: "s2",
      name: "theorist",
      label: "Theorist",
      state: "failed",
      startupError: "herdr start failed: missing claude binary",
    });

    const startingHtml = renderToStaticMarkup(
      createElement(SeatCard, {
        seat: startingSeat,
        agent: null,
        starting: false,
        onStart: () => {},
        renderOpen: () => null,
      }),
    );
    expect(startingHtml).toContain("board-seat-state s-starting");
    expect(startingHtml).toContain(">starting<");
    expect(startingHtml).not.toContain(">Start<");

    const failedHtml = renderToStaticMarkup(
      createElement(SeatCard, {
        seat: failedSeat,
        agent: null,
        starting: false,
        onStart: () => {},
        renderOpen: () => null,
      }),
    );
    expect(failedHtml).toContain("board-seat-state s-failed");
    expect(failedHtml).toContain(">failed<");
    expect(failedHtml).toContain("herdr start failed: missing claude binary");
    expect(failedHtml).toContain(">Retry<");
  });

  it("surfaces concrete startup failure distinctly from late and no_answer on both open and disclosed rounds without leaking blind answers", () => {
    const sAnswered = mkSeat({ id: "s-ans", name: "skeptic", label: "Skeptic", position: 0, state: "idle" });
    const sLate = mkSeat({ id: "s-late", name: "theorist", label: "Theorist", kind: "codex", position: 1, state: "speaking" });
    const sFailed = mkSeat({
      id: "s-fail",
      name: "big-picture",
      label: "Big Picture",
      kind: "agy",
      position: 2,
      state: "failed",
      startupError: "pane spawn timed out",
    });
    const seats = [sAnswered, sLate, sFailed];

    const openRound: BoardRoundView = {
      id: "round-1",
      boardId: "board-1",
      topicId: "topic-1",
      mode: "around",
      triggerMessageId: "m-user",
      status: "open",
      turnCount: 1,
      createdAt: T0 + 10,
      completedAt: null,
    };

    const messages: BoardMessageView[] = [
      {
        id: "m-user",
        boardId: "board-1",
        topicId: "topic-1",
        roundId: null,
        requestId: null,
        speakerType: "user",
        seatId: null,
        seatName: null,
        seatLabel: null,
        text: "Are we ready?",
        kind: "around",
        stance: null,
        replyToMessageId: null,
        askedSeatIds: [],
        createdAt: T0 + 10,
      },
      {
        id: "m-ans",
        boardId: "board-1",
        topicId: "topic-1",
        roundId: openRound.id,
        requestId: "req-ans",
        speakerType: "seat",
        seatId: sAnswered.id,
        seatName: sAnswered.name,
        seatLabel: sAnswered.label,
        text: "SECRET_BLIND_ANSWER_DO_NOT_LEAK",
        kind: "around",
        stance: "held",
        replyToMessageId: "m-user",
        askedSeatIds: [],
        createdAt: T0 + 20,
      },
    ];

    const openRequests: BoardRequestView[] = [
      {
        id: "req-late",
        boardId: "board-1",
        topicId: "topic-1",
        roundId: openRound.id,
        seatId: sLate.id,
        seatName: sLate.name,
        mode: "around",
        promptMessageId: "m-user",
        status: "late",
        replyMessageId: null,
        promptedAt: T0 + 11,
        lateAt: T0 + 30,
        expiresAt: T0 + 60,
        closedAt: null,
        error: null,
      },
    ];

    const roundRequests: BoardRequestView[] = [
      ...openRequests,
      {
        id: "req-fail",
        boardId: "board-1",
        topicId: "topic-1",
        roundId: openRound.id,
        seatId: sFailed.id,
        seatName: sFailed.name,
        mode: "around",
        promptMessageId: "m-user",
        status: "start_failed",
        replyMessageId: null,
        promptedAt: T0 + 11,
        lateAt: null,
        expiresAt: null,
        closedAt: T0 + 15,
        error: "pane spawn timed out",
      },
    ];

    const openTimeline = buildBoardTimeline(seats, messages, [openRound], openRequests, roundRequests);
    const openRoundBlock = openTimeline.find((b): b is Extract<typeof b, { type: "round" }> => b.type === "round")!;
    expect(openRoundBlock.disclosed).toBe(false);
    expect(openRoundBlock.cells).toEqual([]);

    const openSeats = buildOpenRoundSeats(seats, openRound.id, messages, openRequests, roundRequests);
    expect(openSeats.map((s) => ({ seatId: s.seatId, status: s.status, placeholder: s.placeholder }))).toEqual([
      { seatId: sAnswered.id, status: "answered", placeholder: "answered (hidden until round completes)" },
      { seatId: sLate.id, status: "late", placeholder: "no answer yet" },
      { seatId: sFailed.id, status: "start_failed", placeholder: "pane spawn timed out" },
    ]);

    // Even when roundRequests isn't populated yet on an active open round, a seat in `failed` state surfaces cleanly.
    const fallbackOpenSeats = buildOpenRoundSeats(seats, openRound.id, messages, openRequests);
    expect(fallbackOpenSeats.find((s) => s.seatId === sFailed.id)).toMatchObject({
      status: "start_failed",
      placeholder: "pane spawn timed out",
    });

    const openRoundHtml = renderToStaticMarkup(
      createElement(BoardRoundBlock, { block: openRoundBlock, openSeats, now: T0 + 35 }),
    );
    expect(openRoundHtml).not.toContain("SECRET_BLIND_ANSWER_DO_NOT_LEAK");
    expect(openRoundHtml).toContain("answered (hidden until round completes)");
    expect(openRoundHtml).toContain("no answer yet");
    expect(openRoundHtml).toContain("Startup failed: pane spawn timed out");

    // Once completed/timed out, answers unlock while startup failure stays distinct from `no answer`.
    const doneRound: BoardRoundView = { ...openRound, status: "timed_out", completedAt: T0 + 60 };
    const closedReqs: BoardRequestView[] = [
      { ...openRequests[0]!, status: "no_answer", closedAt: T0 + 60 },
      roundRequests[1]!,
    ];
    const doneTimeline = buildBoardTimeline(seats, messages, [doneRound], [], closedReqs);
    const doneBlock = doneTimeline.find((b): b is Extract<typeof b, { type: "round" }> => b.type === "round")!;
    expect(doneBlock.disclosed).toBe(true);
    expect(doneBlock.cells).toEqual([
      {
        seatId: sAnswered.id,
        seatName: sAnswered.name,
        seatLabel: sAnswered.label,
        kind: sAnswered.kind,
        model: null,
        text: "SECRET_BLIND_ANSWER_DO_NOT_LEAK",
        stance: "held",
      },
      {
        seatId: sLate.id,
        seatName: sLate.name,
        seatLabel: sLate.label,
        kind: sLate.kind,
        model: null,
        text: null,
        stance: null,
      },
      {
        seatId: sFailed.id,
        seatName: sFailed.name,
        seatLabel: sFailed.label,
        kind: sFailed.kind,
        model: null,
        text: null,
        stance: null,
        startupError: "pane spawn timed out",
      },
    ]);

    const doneHtml = renderToStaticMarkup(createElement(BoardRoundBlock, { block: doneBlock, openSeats: [], now: T0 + 65 }));
    expect(doneHtml).toContain("SECRET_BLIND_ANSWER_DO_NOT_LEAK");
    expect(doneHtml).toContain('<div class="board-no-answer">no answer</div>');
    expect(doneHtml).toContain('<div class="board-start-failed">Startup failed: pane spawn timed out</div>');
  });

  it("disables send input and button with a visible explanatory hint when board has zero seats", () => {
    const emptyBoardHtml = renderToStaticMarkup(
      createElement(BoardCompose, {
        draft: "Anyone here?",
        onDraftChange: () => {},
        onKeyDown: () => {},
        onSend: () => {},
        submitting: false,
        hasOpenRound: false,
        hasNoSeats: true,
      }),
    );
    expect(emptyBoardHtml).toContain("<textarea");
    expect(emptyBoardHtml).toMatch(/<textarea[^>]*disabled/);
    expect(emptyBoardHtml).toMatch(/<button[^>]*disabled/);
    expect(emptyBoardHtml).toContain("Add at least one advisor seat before sending a question to the board.");
    expect(emptyBoardHtml).toContain("board-compose-warn");

    const readyBoardHtml = renderToStaticMarkup(
      createElement(BoardCompose, {
        draft: "What should we test next?",
        onDraftChange: () => {},
        onKeyDown: () => {},
        onSend: () => {},
        submitting: false,
        hasOpenRound: false,
        hasNoSeats: false,
      }),
    );
    expect(readyBoardHtml).not.toContain("disabled");
    expect(readyBoardHtml).not.toContain("Add at least one advisor seat before sending a question to the board.");
  });
});
