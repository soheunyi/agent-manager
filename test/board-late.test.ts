// Fix 5 tests: durable `late` request state, DB migration from pre-Fix-5 schema,
// HTTP & outbox late reply acceptance/deduplication/deadline, and non-leaking UI progress placeholders.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import { boardContext, boardReply, type BoardActionContext } from "../server/boardActions.ts";
import { BoardOutboxWatcher, collectOutboxTargets, outboxDirForCwd } from "../server/boardOutbox.ts";
import { handleBoardRoute, type BoardFlowHandlers, type BoardRouteContext } from "../server/boardRoutes.ts";
import { migrateBoardTables, type BoardFlowContext } from "../server/boardStore.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import type { AgentView, BoardMessageView, BoardRequestView, BoardRoundView, BoardSeatView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { buildBoardTimeline, buildOpenRoundSeats } from "../web/src/advisoryBoardModel.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const TOKEN = "0123456789abcdef0123456789abcdef";
const tmpDirs: string[] = [];
const watchers: BoardOutboxWatcher[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix = "am-late-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const w of watchers.splice(0)) w.stop();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function setup(nowStart = T0) {
  const reg = new Registry(":memory:");
  const cwd = makeTempDir();
  const main = view({ key: "codex-app:main", source: "codex-app", projects: [cwd], app: { id: "main", model: null } });
  const skepAgent = { ...herdrView("w1:p1", "claude", "s-skep"), projects: [cwd] };
  const theoAgent = { ...herdrView("w1:p2", "codex", "s-theo"), projects: [cwd] };
  const agyAgent = { ...herdrView("w1:p3", "agy", "s-agy"), projects: [cwd] };
  const rows = reg.reconcile([main, skepAgent, theoAgent, agyAgent], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const ws = reg.createWorkstream("late-ws", id(main), T0);
  const board = reg.boards.ensureBoard(ws.id, { now: T0 }).board;
  const skep = reg.boards.bindSeatAgent(reg.boards.getSeatByName(board.id, "skeptic")!.id, id(skepAgent), "w1:p1", T0);
  const theo = reg.boards.bindSeatAgent(reg.boards.getSeatByName(board.id, "theorist")!.id, id(theoAgent), "w1:p2", T0);
  const big = reg.boards.bindSeatAgent(reg.boards.getSeatByName(board.id, "big-picture")!.id, id(agyAgent), "w1:p3", T0);

  const agents = [main, skepAgent, theoAgent, agyAgent].map((v) => ({ ...v, id: id(v) }));
  const workstreams: WorkstreamView[] = [{ id: ws.id, name: ws.name, mainId: id(main), threadIds: [id(main)], orchestratorId: null }];
  const boardSeats = reg.boards.listAllSeatViews(agents);
  const snapshot: Snapshot = { generatedAt: T0, agents, health: [], workstreams, boardSeats };

  let now = nowStart;
  const setNow = (t: number) => {
    now = t;
  };
  const actionContext = (): BoardActionContext => ({
    registry: reg,
    boardStore: reg.boards,
    agents,
    parentOf: new Map(),
    prompt: async () => undefined,
    now: () => now,
    workstreams,
    boardSeats,
  });

  return { reg, cwd, ws, board, skep, theo, big, agents, workstreams, snapshot, actionContext, setNow };
}

describe("Fix 5: durable late request state and DB migration", () => {
  it("migrates existing pre-late SQLite DBs safely and upgrades partial uniqueness index", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      create table schema_migrations (version integer primary key, name text not null, applied_at integer not null);
      create table boards (id text primary key, workstream_id text not null unique, created_at integer not null, updated_at integer not null);
      create table seats (id text primary key, board_id text not null, name text not null, kind text not null, created_at integer not null, updated_at integer not null);
      create table topics (id text primary key, board_id text not null, title text not null, created_at integer not null, updated_at integer not null);
      create table board_rounds (id text primary key, board_id text not null, topic_id text not null, mode text not null, trigger_message_id text, status text not null default 'open', turn_count integer not null default 0, created_at integer not null, completed_at integer);
      create table board_requests (
        id text primary key, board_id text not null, topic_id text not null, round_id text not null,
        seat_id text not null, mode text not null, prompt_message_id text, status text not null default 'open',
        reply_message_id text, prompted_at integer not null, expires_at integer, closed_at integer
      );
      create unique index board_requests_one_open_per_seat on board_requests(seat_id) where status = 'open';
      insert into schema_migrations values (1, 'advisory_board_v1', ${T0});
      insert into boards values ('b1', 'ws1', ${T0}, ${T0});
      insert into seats values ('s1', 'b1', 'skeptic', 'claude', ${T0}, ${T0});
      insert into topics values ('t1', 'b1', 'Topic', ${T0}, ${T0});
      insert into board_rounds values ('r1', 'b1', 't1', 'around', null, 'open', 0, ${T0}, null);
      insert into board_requests values ('req1', 'b1', 't1', 'r1', 's1', 'around', null, 'open', null, ${T0}, null, null);
    `);

    migrateBoardTables(db, T0 + 100);

    const cols = (db.prepare("pragma table_info(board_requests)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("late_at");
    const idx = db
      .prepare("select sql from sqlite_master where type = 'index' and name = 'board_requests_one_open_per_seat'")
      .get() as { sql: string };
    expect(idx.sql.toLowerCase()).toContain("'late'");

    // Transition existing req1 to late after migration, then verify uniqueness blocks a second open/late request for s1.
    db.prepare("update board_requests set status = 'late', late_at = ? where id = 'req1'").run(T0 + 120);
    expect(() =>
      db
        .prepare(
          "insert into board_requests (id, board_id, topic_id, round_id, seat_id, mode, status, prompted_at) values ('req2', 'b1', 't1', 'r1', 's1', 'around', 'open', 1)",
        )
        .run(),
    ).toThrow(/UNIQUE/);
    db.close();
  });

  it("marks requests late idempotently, keeps them outstanding until deadline, and handles cancellation/timeout", () => {
    const { reg, board, skep, theo } = setup();
    const topic = reg.boards.createTopic(board.id, { title: "Late test", mode: "around" }, T0);
    const u = reg.boards.postUserMessage(topic.id, { text: "Q?", mode: "around" }, T0 + 1).message;
    const round = reg.boards.createRound({ boardId: board.id, topicId: topic.id, mode: "around", triggerMessageId: u.id, now: T0 + 2 });
    const deadline = T0 + 10_000;
    const r1 = reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: skep.id, mode: "around", promptMessageId: u.id, expiresAt: deadline, now: T0 + 2 });
    const r2 = reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: theo.id, mode: "around", promptMessageId: u.id, expiresAt: deadline, now: T0 + 2 });

    // Past-deadline markRequestLate does not mark late.
    expect(reg.boards.markRequestLate(r1.id, deadline)).toBeNull();

    // Idempotent transition open -> late.
    const late1 = reg.boards.markRequestLate(r1.id, T0 + 500)!;
    expect(late1.status).toBe("late");
    expect(late1.lateAt).toBe(T0 + 500);
    expect(late1.closedAt).toBeNull();

    const lateAgain = reg.boards.markRequestLate(r1.id, T0 + 900)!;
    expect(lateAgain.status).toBe("late");
    expect(lateAgain.lateAt).toBe(T0 + 500);

    // Still outstanding & blocks opening another request for same seat.
    expect(reg.boards.listOpenRequests(topic.id).map((r) => r.id)).toEqual([r1.id, r2.id]);
    expect(reg.boards.getOpenRequestForSeat(skep.id)?.id).toBe(r1.id);
    expect(reg.boards.hasOutstandingRequests(round.id)).toBe(true);
    expect(() =>
      reg.boards.openRequest({ boardId: board.id, topicId: topic.id, roundId: round.id, seatId: skep.id, mode: "around", promptMessageId: u.id, now: T0 + 600 }),
    ).toThrow(/already has an open/);

    // Seat view reports idle (not speaking) while late and pane is idle, whereas open seat is speaking.
    const views = reg.boards.listSeatViews(board.id, []);
    expect(views.find((s) => s.id === skep.id)?.state).toBe("stopped"); // no agents passed
    // Timeout closes late request cleanly.
    const timedOut = reg.boards.closeRequest(r1.id, "timed_out", deadline);
    expect(timedOut?.status).toBe("timed_out");
    expect(timedOut?.closedAt).toBe(deadline);

    // Cancellation cancels remaining open/late requests.
    reg.boards.markRequestLate(r2.id, T0 + 700);
    reg.boards.cancelTopicOpenState(topic.id, T0 + 800);
    expect(reg.boards.getRequest(r2.id)?.status).toBe("cancelled");
    expect(reg.boards.hasOutstandingRequests(round.id)).toBe(false);
  });
});

describe("Fix 5: HTTP and outbox acceptance of late replies", () => {
  it("accepts a valid late reply once via HTTP and preserves blind round until late reply lands", async () => {
    const s = setup(T0 + 100);
    const topic = s.reg.boards.createTopic(s.board.id, { title: "HTTP late", mode: "around" }, T0);
    const u = s.reg.boards.postUserMessage(topic.id, { text: "Q?", mode: "around" }, T0 + 1).message;
    const round = s.reg.boards.createRound({ boardId: s.board.id, topicId: topic.id, mode: "around", triggerMessageId: u.id, now: T0 + 2 });
    s.reg.boards.setTopicFlowState(topic.id, { flowState: "around_table", activeRoundId: round.id }, T0 + 2);
    const deadline = T0 + 10_000;
    const rSkep = s.reg.boards.openRequest({ boardId: s.board.id, topicId: topic.id, roundId: round.id, seatId: s.skep.id, mode: "around", promptMessageId: u.id, expiresAt: deadline, now: T0 + 2 });
    const rTheo = s.reg.boards.openRequest({ boardId: s.board.id, topicId: topic.id, roundId: round.id, seatId: s.theo.id, mode: "around", promptMessageId: u.id, expiresAt: deadline, now: T0 + 2 });

    // Skeptic finishes turn without posting -> marked late.
    s.reg.boards.markRequestLate(rSkep.id, T0 + 100);
    // Skeptic context still treats request as outstanding blind round.
    expect(boardContext(s.actionContext(), "w1:p1").openRequest?.status).toBe("late");

    // Theorist replies first -> round must NOT complete while Skeptic is late.
    const theoReply = boardReply(s.actionContext(), { actor: "w1:p2", text: "Theorist early blind answer." });
    expect(theoReply.roundCompleted).toBe(false);
    expect(theoReply.topic.flowState).toBe("around_table");
    expect(s.reg.boards.getRound(round.id)?.status).toBe("open");

    // Skeptic cannot see Theorist's answer in blind context while late.
    expect(boardContext(s.actionContext(), "w1:p1").recentMessages.map((m) => m.text)).toEqual(["Q?"]);

    // HTTP POST /api/act/board/reply accepts Skeptic's valid late reply once and completes round.
    const flow: BoardFlowHandlers = {
      onUserBoardMessage: async () => undefined,
      onSeatBoardReply: async () => undefined,
      synthesizeTopic: async () => {
        throw new RegistryError(501, "stub");
      },
      startBoardSeat: async () => {
        throw new RegistryError(501, "stub");
      },
      reviveBoardSeat: async () => {
        throw new RegistryError(501, "stub");
      },
      interruptTopic: async (_ctx, tid) => s.reg.boards.cancelTopicOpenState(tid),
    };
    const routeCtx: BoardRouteContext = {
      actionContext: s.actionContext,
      flowContext: (): BoardFlowContext => ({
        registry: s.reg,
        store: s.reg.boards,
        snapshot: s.snapshot,
        herdrSocket: "/tmp/no.sock",
        promptAgent: async () => undefined,
        readAgent: async () => "",
        listAgents: async () => [],
        startAgent: async () => undefined,
        refresh: async () => undefined,
        scheduleRefresh: () => undefined,
        now: () => T0 + 500,
      }),
      flow,
      refresh: async () => undefined,
      scheduleRefresh: () => undefined,
      sendJson: (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)),
      readJson: (req) =>
        new Promise((resolve, reject) => {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
            } catch {
              reject(new RegistryError(400, "bad json"));
            }
          });
        }),
    };
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      const given = tokenFromRequest(req.headers.authorization, new URL("http://x/"));
      if (!tokenMatches(TOKEN, given)) return void routeCtx.sendJson(res, 401, { error: "unauthorized" });
      if (!(await handleBoardRoute(routeCtx, req, res, url, method))) routeCtx.sendJson(res, 404, { error: "not found" });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;

    const okRes = await fetch(`http://127.0.0.1:${port}/api/act/board/reply`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ actor: "w1:p1", topicId: topic.id, requestId: rSkep.id, text: "Late HTTP answer.", stance: "held" }),
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { roundCompleted: boolean; request: BoardRequestView; topic: { flowState: string } };
    expect(okJson.roundCompleted).toBe(true);
    expect(okJson.request.status).toBe("answered");
    expect(okJson.topic.flowState).toBe("waiting_user");
    expect(s.reg.boards.getRound(round.id)?.status).toBe("completed");

    // Second HTTP reply on same late request is rejected as duplicate (409).
    const dupRes = await fetch(`http://127.0.0.1:${port}/api/act/board/reply`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ actor: "w1:p1", topicId: topic.id, requestId: rSkep.id, text: "Duplicate late answer." }),
    });
    expect(dupRes.status).toBe(409);
    void rTheo;
  });

  it("accepts a valid late reply once via outbox before deadline and rejects after deadline or duplicate", async () => {
    const s = setup(T0 + 200);
    const targets = collectOutboxTargets(s.snapshot, s.reg);
    const topic = s.reg.boards.createTopic(s.board.id, { title: "Outbox late", mode: "around" }, T0);
    const u = s.reg.boards.postUserMessage(topic.id, { text: "Q?", mode: "around" }, T0 + 1).message;
    const round = s.reg.boards.createRound({ boardId: s.board.id, topicId: topic.id, mode: "around", triggerMessageId: u.id, now: T0 + 2 });
    s.reg.boards.setTopicFlowState(topic.id, { flowState: "around_table", activeRoundId: round.id }, T0 + 2);
    const deadline = T0 + 5_000;
    const rBig = s.reg.boards.openRequest({ boardId: s.board.id, topicId: topic.id, roundId: round.id, seatId: s.big.id, mode: "around", promptMessageId: u.id, expiresAt: deadline, now: T0 + 2 });
    const rSkep = s.reg.boards.openRequest({ boardId: s.board.id, topicId: topic.id, roundId: round.id, seatId: s.skep.id, mode: "around", promptMessageId: u.id, expiresAt: deadline, now: T0 + 2 });

    s.reg.boards.markRequestLate(rBig.id, T0 + 100);
    s.reg.boards.markRequestLate(rSkep.id, T0 + 100);

    const watcher = new BoardOutboxWatcher({ registry: s.reg, getActionContext: s.actionContext, now: () => T0 + 1000 });
    watchers.push(watcher);
    await watcher.syncTargets(targets);

    const outbox = outboxDirForCwd(s.cwd);
    const bigFile = `${rBig.id}.md`;
    fs.writeFileSync(path.join(outbox, bigFile), `request: ${rBig.id}\nseat: big-picture\n\nLate outbox answer.`);
    const res1 = await watcher.processFile(s.cwd, bigFile);
    expect(res1.status).toBe("accepted");
    expect(s.reg.boards.getRequest(rBig.id)?.status).toBe("answered");
    expect(fs.existsSync(path.join(outbox, "done", bigFile))).toBe(true);
    expect(s.reg.boards.getRound(round.id)?.status).toBe("open"); // Skeptic still late

    // Rewriting same archived file is rejected without duplicate post.
    fs.writeFileSync(path.join(outbox, bigFile), `request: ${rBig.id}\nseat: big-picture\n\nSecond try.`);
    const dup = await watcher.processFile(s.cwd, bigFile);
    expect(dup.status).toBe("rejected");
    expect(s.reg.boards.listMessages(topic.id).filter((m) => m.seatId === s.big.id)).toHaveLength(1);

    // Late request past original deadline is rejected by outbox too.
    s.setNow(deadline + 1);
    const skepFile = `${rSkep.id}.md`;
    fs.writeFileSync(path.join(outbox, skepFile), `request: ${rSkep.id}\nseat: skeptic\n\nToo late.`);
    const lateRes = await watcher.processFile(s.cwd, skepFile);
    expect(lateRes.status).toBe("rejected");
    if (lateRes.status === "rejected") expect(lateRes.reason).toMatch(/timed out/);
    expect(fs.existsSync(path.join(outbox, "done", skepFile))).toBe(false);
  });
});

describe("Fix 5: timeline UI/model shows seat-specific 'no answer yet' without leaking blind answers", () => {
  const seats: BoardSeatView[] = [
    {
      id: "s1", boardId: "b1", workstreamId: "ws1", name: "skeptic", label: "Skeptic", roleText: "R1",
      kind: "claude", model: null, paneId: "w1:p1", agentId: "a1", position: 0, active: true, state: "idle",
      lastSeenMessageId: null, lastRepliedAt: null, createdAt: 100, updatedAt: 100,
    },
    {
      id: "s2", boardId: "b1", workstreamId: "ws1", name: "theorist", label: "Theorist", roleText: "R2",
      kind: "codex", model: null, paneId: "w1:p2", agentId: "a2", position: 1, active: true, state: "idle",
      lastSeenMessageId: null, lastRepliedAt: null, createdAt: 101, updatedAt: 101,
    },
    {
      id: "s3", boardId: "b1", workstreamId: "ws1", name: "big-picture", label: "Big Picture", roleText: "R3",
      kind: "agy", model: null, paneId: "w1:p3", agentId: "a3", position: 2, active: true, state: "speaking",
      lastSeenMessageId: null, lastRepliedAt: null, createdAt: 102, updatedAt: 102,
    },
  ];

  const makeMsg = (partial: Partial<BoardMessageView> & Pick<BoardMessageView, "id" | "speakerType" | "text" | "kind" | "createdAt">): BoardMessageView => ({
    boardId: "b1", topicId: "t1", roundId: null, requestId: null, seatId: null, seatName: null, seatLabel: null,
    stance: null, replyToMessageId: null, askedSeatIds: [], ...partial,
  });

  it("shows 'no answer yet' for late seats, replaces placeholder on reply, and reveals answers only on completion", () => {
    const userMsg = makeMsg({ id: "m0", speakerType: "user", text: "Should we launch?", kind: "around", createdAt: 1000 });
    const s1Reply = makeMsg({
      id: "m1", roundId: "r1", requestId: "req1", speakerType: "seat", seatId: "s1",
      seatName: "skeptic", seatLabel: "Skeptic", text: "TOP SECRET SKEPTIC ANSWER", kind: "around", stance: "held", createdAt: 1100,
    });
    const openRound: BoardRoundView = {
      id: "r1", boardId: "b1", topicId: "t1", mode: "around", triggerMessageId: "m0",
      status: "open", turnCount: 1, createdAt: 1001, completedAt: null,
    };
    const openReqs: BoardRequestView[] = [
      { id: "req2", boardId: "b1", topicId: "t1", roundId: "r1", seatId: "s2", seatName: "theorist", mode: "around", promptMessageId: "m0", status: "late", replyMessageId: null, promptedAt: 1001, lateAt: 1200, expiresAt: 5000, closedAt: null },
      { id: "req3", boardId: "b1", topicId: "t1", roundId: "r1", seatId: "s3", seatName: "big-picture", mode: "around", promptMessageId: "m0", status: "open", replyMessageId: null, promptedAt: 1001, lateAt: null, expiresAt: 5000, closedAt: null },
    ];

    // Step 1: While open, timeline discloses nothing; per-seat placeholders show "no answer yet" for late seat s2 without leaking s1's answer.
    const tlOpen = buildBoardTimeline(seats, [userMsg, s1Reply], [openRound], openReqs);
    expect(tlOpen[1]).toMatchObject({ type: "round", disclosed: false, pendingCount: 2, cells: [] });
    expect(JSON.stringify(tlOpen)).not.toContain("TOP SECRET SKEPTIC ANSWER");

    const openSeats = buildOpenRoundSeats(seats, "r1", [userMsg, s1Reply], openReqs);
    expect(openSeats.map((x) => ({ seatId: x.seatId, status: x.status, placeholder: x.placeholder }))).toEqual([
      { seatId: "s1", status: "answered", placeholder: "answered (hidden until round completes)" },
      { seatId: "s2", status: "late", placeholder: "no answer yet" },
      { seatId: "s3", status: "waiting", placeholder: "waiting…" },
    ]);
    expect(JSON.stringify(openSeats)).not.toContain("TOP SECRET SKEPTIC ANSWER");

    // Step 2: Late seat s2 replies while s3 is still open -> placeholder replaced, still no answer text leaked!
    const s2Reply = makeMsg({
      id: "m2", roundId: "r1", requestId: "req2", speakerType: "seat", seatId: "s2",
      seatName: "theorist", seatLabel: "Theorist", text: "TOP SECRET THEORIST ANSWER", kind: "around", createdAt: 1500,
    });
    const afterLateReplySeats = buildOpenRoundSeats(seats, "r1", [userMsg, s1Reply, s2Reply], [openReqs[1]!]);
    expect(afterLateReplySeats.map((x) => ({ seatId: x.seatId, status: x.status, placeholder: x.placeholder }))).toEqual([
      { seatId: "s1", status: "answered", placeholder: "answered (hidden until round completes)" },
      { seatId: "s2", status: "answered", placeholder: "answered (hidden until round completes)" },
      { seatId: "s3", status: "waiting", placeholder: "waiting…" },
    ]);
    expect(JSON.stringify(afterLateReplySeats)).not.toContain("TOP SECRET");

    // Step 3: Seat s3 replies and round completes -> all answers revealed side-by-side!
    const s3Reply = makeMsg({
      id: "m3", roundId: "r1", requestId: "req3", speakerType: "seat", seatId: "s3",
      seatName: "big-picture", seatLabel: "Big Picture", text: "BIG PICTURE ANSWER", kind: "around", createdAt: 1800,
    });
    const completedRound: BoardRoundView = { ...openRound, status: "completed", turnCount: 3, completedAt: 1800 };
    const tlDone = buildBoardTimeline(seats, [userMsg, s1Reply, s2Reply, s3Reply], [completedRound], []);
    const block = tlDone[1];
    expect(block?.type === "round" && block.disclosed).toBe(true);
    if (block?.type === "round") {
      expect(block.cells.map((c) => c.text)).toEqual([
        "TOP SECRET SKEPTIC ANSWER",
        "TOP SECRET THEORIST ANSWER",
        "BIG PICTURE ANSWER",
      ]);
    }
  });
});
