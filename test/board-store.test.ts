// Advisory board store, SQLite migrations, seat/topic setup, place integration, and reply/summary validation.

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import { boardContext, boardReply, boardSummary, type BoardActionContext } from "../server/boardActions.ts";
import { extractAskedSeatIds, migrateBoardTables } from "../server/boardStore.ts";
import { Registry } from "../server/registry.ts";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

function setupBoard() {
  const reg = new Registry(":memory:");
  const main = view({ key: "codex-app:main", source: "codex-app", app: { id: "main", model: null } });
  const orch = herdrView("w1:p0", "claude", "s-orch");
  const skepticAgent = herdrView("w1:p1", "claude", "s-skeptic");
  const theoristAgent = herdrView("w1:p2", "codex", "s-theorist");
  const bigPicAgent = herdrView("w1:p3", "agy", "s-bigpic");
  const outsider = herdrView("w9:p9", "claude", "s-out");

  const rows = reg.reconcile([main, orch, skepticAgent, theoristAgent, bigPicAgent, outsider], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const ws = reg.createWorkstream("theory", id(main), T0);
  reg.setOrchestrator(ws.id, id(orch));

  const { board } = reg.boards.ensureBoard(ws.id, { now: T0 });
  const seats = reg.boards.listSeats(board.id);
  const skeptic = reg.boards.bindSeatAgent(seats.find((s) => s.name === "skeptic")!.id, id(skepticAgent), "w1:p1", T0);
  const theorist = reg.boards.bindSeatAgent(seats.find((s) => s.name === "theorist")!.id, id(theoristAgent), "w1:p2", T0);
  const bigPic = reg.boards.bindSeatAgent(seats.find((s) => s.name === "big-picture")!.id, id(bigPicAgent), "w1:p3", T0);

  const agents = [main, orch, skepticAgent, theoristAgent, bigPicAgent, outsider].map((v) => ({ ...v, id: id(v) }));
  const workstreams: WorkstreamView[] = [
    { id: ws.id, name: ws.name, mainId: id(main), threadIds: [id(main)], orchestratorId: id(orch) },
  ];
  const boardSeats = reg.boards.listAllSeatViews(agents);
  const sent: string[] = [];
  const ctx: BoardActionContext = {
    registry: reg,
    boardStore: reg.boards,
    agents,
    parentOf: new Map(),
    prompt: async (pane, text) => void sent.push(`${pane}: ${text}`),
    now: () => T0 + 1000,
    workstreams,
    boardSeats,
  };
  return { reg, ws, board, skeptic, theorist, bigPic, agents, workstreams, ctx, id, main, orch, skepticAgent, outsider };
}

describe("board SQLite migrations and cascade cleanup", () => {
  it("runs idempotently and upgrades pre-board tables cleanly", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("create table workstreams (id text primary key, name text not null, main_agent_id text, created_at integer not null)");
    migrateBoardTables(db, T0);
    migrateBoardTables(db, T0 + 100);
    const mig = db.prepare("select version, name from schema_migrations").all() as { version: number; name: string }[];
    expect(mig).toEqual([{ version: 1, name: "advisory_board_v1" }]);
    const tables = (db.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["boards", "seats", "topics", "board_rounds", "board_requests", "board_messages", "thoughts"]) {
      expect(tables).toContain(t);
    }
    db.close();
  });

  it("deletes all board state when deleting a workstream", () => {
    const { reg, ws, board, skeptic } = setupBoard();
    const topic = reg.boards.createTopic(board.id, { title: "Deletion test" }, T0);
    const { message } = reg.boards.postUserMessage(topic.id, { text: "hello @skeptic" }, T0 + 1);
    const round = reg.boards.createRound({ boardId: board.id, topicId: topic.id, mode: "open", triggerMessageId: message.id, now: T0 + 2 });
    reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: skeptic.id, mode: "open", promptMessageId: message.id, now: T0 + 2 });
    reg.boards.recordThoughts([{ boardId: board.id, topicId: topic.id, roundId: round.id, afterMessageId: message.id, seatId: skeptic.id, thought: "worth checking", urge: 4, selected: true }], T0 + 2);

    reg.deleteWorkstream(ws.id);
    expect(reg.boards.getBoard(board.id)).toBeUndefined();
    expect(reg.boards.listAllSeats({ includeInactive: true })).toHaveLength(0);
    expect(reg.boards.listAllTopics({ includeArchived: true })).toHaveLength(0);
    expect(reg.boards.listOpenRequests()).toHaveLength(0);
  });
});

describe("board setup, seat management, and advisor places", () => {
  it("seeds preset roles once and supports adding, editing, and soft-removing seats", () => {
    const { reg, board, skeptic, id, main, orch } = setupBoard();
    expect(reg.boards.listSeats(board.id).map((s) => s.name)).toEqual(["skeptic", "theorist", "big-picture"]);
    expect(reg.boards.ensureBoard(board.workstreamId).created).toBe(false);

    // Add Pragmatist seat; duplicate name rejected.
    const prag = reg.boards.addSeat(board.id, { name: "Pragmatist", roleText: "Execution & timelines", kind: "codex", model: "gpt-5" }, T0 + 5);
    expect(prag.name).toBe("pragmatist");
    expect(prag.label).toBe("Pragmatist");
    expect(() => reg.boards.addSeat(board.id, { name: "pragmatist", kind: "claude" })).toThrow(/already exists/);

    // Cannot bind Main or orchestrator as a seat, nor set an active seat as orchestrator.
    expect(() => reg.boards.updateSeat(prag.id, { agentId: id(main) })).toThrow(/Main or an idea thread/);
    expect(() => reg.boards.updateSeat(prag.id, { agentId: id(orch) })).toThrow(/orchestrator/);
    expect(() => reg.setOrchestrator(board.workstreamId, skeptic.agent_id!)).toThrow(/advisory board seat/);

    // Removing unused seat hard-deletes; removing seat with messages soft-archives to preserve attribution.
    expect(reg.boards.removeSeat(prag.id, T0 + 10)).toEqual({ id: prag.id, deleted: true, active: false });

    const topic = reg.boards.createTopic(board.id, { title: "History" }, T0);
    const { message } = reg.boards.postUserMessage(topic.id, { text: "hi" }, T0 + 1);
    const round = reg.boards.createRound({ boardId: board.id, topicId: topic.id, mode: "open", triggerMessageId: message.id, now: T0 + 2 });
    reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: skeptic.id, mode: "open", promptMessageId: message.id, now: T0 + 2 });
    reg.boards.submitSeatReply({ seatId: skeptic.id, text: "Check assumptions." }, T0 + 3);

    const archived = reg.boards.removeSeat(skeptic.id, T0 + 20);
    expect(archived).toEqual({ id: skeptic.id, deleted: false, active: false });
    expect(reg.boards.listSeats(board.id).map((s) => s.name)).toEqual(["theorist", "big-picture"]);
    const msgs = reg.boards.listMessages(topic.id);
    expect(msgs[1]?.seatName).toBe("skeptic");
  });

  it("places advisor seats as kind='advisor' and prevents orchestrator from assigning them as workers", () => {
    const { agents, workstreams, ctx } = setupBoard();
    const idx = placeIndex(agents, workstreams, [], ctx.boardSeats ?? []);
    const skepticPlace = idx.of(agents.find((a) => a.herdr?.paneId === "w1:p1")!);
    expect(skepticPlace.kind).toBe("advisor");
    if (skepticPlace.kind === "advisor") {
      expect(skepticPlace.seatName).toBe("skeptic");
      expect(skepticPlace.ws.id).toBe(workstreams[0]!.id);
    }
    expect(() => ideaAction(ctx as ActionContext, { actor: "w1:p0", op: "assign", agent: "w1:p1" })).toThrow(/not a worker/);
  });

  it("reconciles pane moves and newly spawned seat agents", () => {
    const { reg, board, skepticAgent } = setupBoard();
    const extra = reg.boards.addSeat(board.id, { name: "pragmatist", kind: "codex", paneId: "w1:p7" }, T0);
    const spawned = herdrView("w1:p7", "codex", "s-prag");
    const movedSkeptic = { ...skepticAgent, herdr: { ...skepticAgent.herdr!, paneId: "w2:p1" } };
    const rows = reg.reconcile([movedSkeptic, spawned], T0 + 50, true);
    const views = [movedSkeptic, spawned].map((v) => ({ ...v, id: rows.get(v.key)!.id }));

    reg.boards.reconcileSeatAgents(views, T0 + 50);
    expect(reg.boards.getSeat(extra.id)!.agent_id).toBe(rows.get(spawned.key)!.id);
    const updatedSkeptic = reg.boards.listSeats(board.id).find((s) => s.name === "skeptic")!;
    expect(updatedSkeptic.pane_id).toBe("w2:p1");
  });
});

describe("board reply and summary validation", () => {
  it("extracts @ask and @seat mentions accurately", () => {
    const { reg, board, skeptic, theorist } = setupBoard();
    const seats = reg.boards.listSeats(board.id);
    expect(extractAskedSeatIds("@ask @skeptic what about @theorist and foo@skeptic.com?", seats)).toEqual([skeptic.id, theorist.id]);
    expect(extractAskedSeatIds("@skeptic @theorist", seats, skeptic.id)).toEqual([theorist.id]);
  });

  it("validates seat identity, rejects spoofed/non-seat actors, and prevents reused-pane hijacking", () => {
    const { reg, board, skeptic, ctx } = setupBoard();
    const topic = reg.boards.createTopic(board.id, { title: "Design" }, T0);
    const { message } = reg.boards.postUserMessage(topic.id, { text: "Check?" }, T0 + 1);
    const round = reg.boards.createRound({ boardId: board.id, topicId: topic.id, mode: "open", triggerMessageId: message.id, now: T0 + 2 });
    reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: skeptic.id, mode: "open", promptMessageId: message.id, now: T0 + 2 });

    expect(() => boardReply(ctx, { actor: "w9:p9", text: "sneaky" })).toThrow(/not an active advisory board seat/);
    expect(() => boardReply(ctx, { actor: "w1:p1", seat: "theorist", text: "spoof" })).toThrow(/does not match/);

    // Reused pane by a different agent cannot hijack skeptic's seat.
    const intruder = { ...herdrView("w1:p1", "claude", "s-intruder"), id: "intruder-id" };
    const hijackedCtx = { ...ctx, agents: ctx.agents.map((a) => (a.herdr?.paneId === "w1:p1" ? intruder : a)) };
    expect(() => boardReply(hijackedCtx, { actor: "w1:p1", text: "hijack" })).toThrow(/not an active advisory board seat/);
  });

  it("enforces open requests and prevents duplicate, cross-topic, and expired replies", () => {
    const { reg, board, skeptic, ctx } = setupBoard();
    const t1 = reg.boards.createTopic(board.id, { title: "Topic 1" }, T0);
    const t2 = reg.boards.createTopic(board.id, { title: "Topic 2" }, T0 + 1);
    const m1 = reg.boards.postUserMessage(t1.id, { text: "Q1" }, T0 + 2).message;
    const m2 = reg.boards.postUserMessage(t2.id, { text: "Q2" }, T0 + 3).message;

    // No open request yet.
    expect(() => boardReply(ctx, { actor: "w1:p1", text: "unsolicited" })).toThrow(/no open reply request/);

    const r1 = reg.boards.createRound({ boardId: board.id, topicId: t1.id, mode: "open", triggerMessageId: m1.id, now: T0 + 4 });
    const req1 = reg.boards.openRequest({
      boardId: board.id,
      topicId: t1.id,
      roundId: r1.id,
      seatId: skeptic.id,
      mode: "open",
      promptMessageId: m1.id,
      expiresAt: T0 + 5000,
      now: T0 + 4,
    });

    // Cross-topic checks.
    expect(() => boardReply(ctx, { actor: "w1:p1", topicId: t2.id, requestId: req1.id, text: "wrong topic" })).toThrow(/cross-topic/);
    expect(() => boardReply(ctx, { actor: "w1:p1", topicId: t2.id, text: "wrong topic" })).toThrow(/cross-topic/);
    expect(() => boardReply(ctx, { actor: "w1:p1", replyToMessageId: m2.id, text: "wrong msg" })).toThrow(/cross-topic/);

    // Another seat cannot reply to skeptic's requestId.
    expect(() => boardReply(ctx, { actor: "w1:p2", requestId: req1.id, text: "steal" })).toThrow(/belongs to another seat/);

    // Valid reply succeeds and increments chainCount.
    const ok = boardReply(ctx, { actor: "w1:p1", topicId: t1.id, requestId: req1.id, text: "Solid point @theorist", stance: "held" });
    expect(ok.message.kind).toBe("say");
    expect(ok.message.stance).toBe("held");
    expect(ok.request.status).toBe("answered");
    expect(ok.topic.chainCount).toBe(1);

    // Duplicate reply with same requestId or omitted requestId fails.
    expect(() => boardReply(ctx, { actor: "w1:p1", requestId: req1.id, text: "again" })).toThrow(/duplicate reply/);
    expect(() => boardReply(ctx, { actor: "w1:p1", topicId: t1.id, text: "again" })).toThrow(/no open reply request/);

    // Expired request check.
    const r2 = reg.boards.createRound({ boardId: board.id, topicId: t1.id, mode: "open", triggerMessageId: m1.id, now: T0 + 5 });
    const req2 = reg.boards.openRequest({
      boardId: board.id,
      topicId: t1.id,
      roundId: r2.id,
      seatId: skeptic.id,
      mode: "open",
      promptMessageId: m1.id,
      expiresAt: T0 + 100,
      now: T0 + 5,
    });
    expect(() => boardReply(ctx, { actor: "w1:p1", requestId: req2.id, text: "late" })).toThrow(/timed out/);
  });

  it("completes around-the-table rounds only when all seats reply and keeps blind context blind", () => {
    const { reg, board, skeptic, theorist, bigPic, ctx } = setupBoard();
    const topic = reg.boards.createTopic(board.id, { title: "Around", mode: "around" }, T0);
    const u = reg.boards.postUserMessage(topic.id, { text: "Big question?", mode: "around" }, T0 + 1).message;
    const round = reg.boards.createRound({ boardId: board.id, topicId: topic.id, mode: "around", triggerMessageId: u.id, now: T0 + 2 });
    reg.boards.setTopicFlowState(topic.id, { flowState: "around_table", activeRoundId: round.id }, T0 + 2);

    for (const s of [skeptic, theorist, bigPic]) {
      reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: s.id, mode: "around", promptMessageId: u.id, now: T0 + 2 });
    }

    const r1 = boardReply(ctx, { actor: "w1:p1", text: "Skeptic view" });
    expect(r1.roundCompleted).toBe(false);
    expect(r1.topic.flowState).toBe("around_table");

    // Theorist reading context during active blind round must NOT see Skeptic's answer.
    const theoristCtx = boardContext(ctx, "w1:p2");
    expect(theoristCtx.recentMessages.map((m) => m.text)).toEqual(["Big question?"]);

    const r2 = boardReply(ctx, { actor: "w1:p2", text: "Theorist view" });
    expect(r2.roundCompleted).toBe(false);

    const r3 = boardReply(ctx, { actor: "w1:p3", text: "Big picture view\n\nStance: refined" });
    expect(r3.roundCompleted).toBe(true);
    expect(r3.message.stance).toBe("refined");
    expect(r3.topic.flowState).toBe("waiting_user");
    expect(r3.topic.activeRoundId).toBeNull();
    expect(reg.boards.getRound(round.id)!.status).toBe("completed");
  });

  it("records system no-answer markers with seat attribution and speakerType='system'", () => {
    const { reg, board, skeptic } = setupBoard();
    const topic = reg.boards.createTopic(board.id, { title: "No answer check" }, T0);
    const u = reg.boards.postUserMessage(topic.id, { text: "Check?", mode: "around" }, T0 + 1).message;
    const round = reg.boards.createRound({ boardId: board.id, topicId: topic.id, mode: "around", triggerMessageId: u.id, now: T0 + 2 });
    const req = reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: skeptic.id, mode: "around", promptMessageId: u.id, now: T0 + 2 });
    reg.boards.closeRequest(req.id, "no_answer", T0 + 3);
    const marker = reg.boards.postSystemMessage(topic.id, {
      text: "no answer",
      kind: "no-answer",
      seatId: skeptic.id,
      roundId: round.id,
      requestId: req.id,
    }, T0 + 3);
    expect(marker.speakerType).toBe("system");
    expect(marker.seatId).toBe(skeptic.id);
    expect(marker.seatName).toBe("skeptic");
  });

  it("supports board summary without an open request and enforces same-board topic ownership", () => {
    const { reg, board, ctx, id, main } = setupBoard();
    const t1 = reg.boards.createTopic(board.id, { title: "Main topic" }, T0);
    const ws2 = reg.createWorkstream("other", null, T0);
    const board2 = reg.boards.ensureBoard(ws2.id, { seedPresets: false, now: T0 }).board;
    const otherTopic = reg.boards.createTopic(board2.id, { title: "Other topic" }, T0);

    const res = boardSummary(ctx, { actor: "w1:p1", topicId: t1.id, text: "Side chat concluded X." });
    expect(res.message.kind).toBe("summary");
    expect(res.message.seatName).toBe("skeptic");

    expect(() => boardSummary(ctx, { actor: "w1:p1", topicId: otherTopic.id, text: "Cross board" })).toThrow(/cross-board/);
    reg.boards.updateTopic(t1.id, { archived: true }, T0 + 10);
    expect(() => boardSummary(ctx, { actor: "w1:p1", topicId: t1.id, text: "Archived" })).toThrow(/archived/);
    void id;
    void main;
  });
});
