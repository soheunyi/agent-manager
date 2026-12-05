// Outbox ingestion tests: fs.watch, fallback poll, pre-existing files, header/seat/workstream/request
// validation, summaries, done/ archiving, duplicate events, incomplete writes, retries, symlinks, shared cwds, and prompts.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BoardActionContext } from "../server/boardActions.ts";
import { onSeatBoardReply } from "../server/boardFlow.ts";
import {
  BoardOutboxWatcher,
  classifyOutboxFilename,
  collectOutboxTargets,
  outboxDirForCwd,
  parseOutboxContent,
} from "../server/boardOutbox.ts";
import { buildBlindTurnPrompt, buildSeatBrief } from "../server/boardPrompts.ts";
import type { BoardFlowContext } from "../server/boardStore.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const tmpDirs: string[] = [];
const watchers: BoardOutboxWatcher[] = [];

function makeTempDir(prefix = "am-outbox-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const w of watchers.splice(0)) w.stop();
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

function setupWorkstreams() {
  const reg = new Registry(":memory:");
  const sharedCwd = makeTempDir("am-shared-");
  const otherCwd = makeTempDir("am-other-");

  const mainA = view({ key: "codex-app:mainA", source: "codex-app", projects: [sharedCwd], app: { id: "mainA", model: null } });
  const mainB = view({ key: "codex-app:mainB", source: "codex-app", projects: [sharedCwd], app: { id: "mainB", model: null } });
  const mainC = view({ key: "codex-app:mainC", source: "codex-app", projects: [otherCwd], app: { id: "mainC", model: null } });
  const agyA = { ...herdrView("w1:p1", "agy", "s-agy-a"), projects: [sharedCwd] };
  const claudeA = { ...herdrView("w1:p2", "claude", "s-claude-a"), projects: [sharedCwd] };
  const agyB = { ...herdrView("w2:p1", "agy", "s-agy-b"), projects: [sharedCwd] };
  const agyC = { ...herdrView("w3:p1", "agy", "s-agy-c"), projects: [otherCwd] };

  const rows = reg.reconcile([mainA, mainB, mainC, agyA, claudeA, agyB, agyC], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const wsA = reg.createWorkstream("wsA", id(mainA), T0);
  const wsB = reg.createWorkstream("wsB", id(mainB), T0);
  const wsC = reg.createWorkstream("wsC", id(mainC), T0);

  const boardA = reg.boards.ensureBoard(wsA.id, { now: T0 }).board;
  const boardB = reg.boards.ensureBoard(wsB.id, { now: T0 }).board;
  const boardC = reg.boards.ensureBoard(wsC.id, { now: T0 }).board;

  const seatA_big = reg.boards.bindSeatAgent(reg.boards.getSeatByName(boardA.id, "big-picture")!.id, id(agyA), "w1:p1", T0);
  const seatA_skep = reg.boards.bindSeatAgent(reg.boards.getSeatByName(boardA.id, "skeptic")!.id, id(claudeA), "w1:p2", T0);
  const seatB_big = reg.boards.bindSeatAgent(reg.boards.getSeatByName(boardB.id, "big-picture")!.id, id(agyB), "w2:p1", T0);
  const seatC_big = reg.boards.bindSeatAgent(reg.boards.getSeatByName(boardC.id, "big-picture")!.id, id(agyC), "w3:p1", T0);

  const agents = [mainA, mainB, mainC, agyA, claudeA, agyB, agyC].map((v) => ({ ...v, id: id(v) }));
  const workstreams: WorkstreamView[] = [
    { id: wsA.id, name: wsA.name, mainId: id(mainA), threadIds: [id(mainA)], orchestratorId: null },
    { id: wsB.id, name: wsB.name, mainId: id(mainB), threadIds: [id(mainB)], orchestratorId: null },
    { id: wsC.id, name: wsC.name, mainId: id(mainC), threadIds: [id(mainC)], orchestratorId: null },
  ];
  const boardSeats = reg.boards.listAllSeatViews(agents);
  const snapshot: Snapshot = { generatedAt: T0, agents, health: [], workstreams, boardSeats };

  let now = T0 + 100;
  const actionContext = (): BoardActionContext => ({
    registry: reg,
    boardStore: reg.boards,
    agents,
    parentOf: new Map(),
    prompt: async () => undefined,
    now: () => ++now,
    workstreams,
    boardSeats,
  });
  const flowContext = (): BoardFlowContext => ({
    registry: reg,
    store: reg.boards,
    snapshot,
    herdrSocket: "/tmp/nonexistent.sock",
    promptAgent: async () => undefined,
    readAgent: async () => "",
    listAgents: async () => [],
    startAgent: async () => undefined,
    refresh: async () => undefined,
    scheduleRefresh: () => undefined,
    now: () => ++now,
  });

  return {
    reg,
    sharedCwd,
    otherCwd,
    wsA,
    wsB,
    wsC,
    boardA,
    boardB,
    boardC,
    seatA_big,
    seatA_skep,
    seatB_big,
    seatC_big,
    snapshot,
    actionContext,
    flowContext,
  };
}

describe("outbox parsing and filename classification", () => {
  it("classifies reply, summary, ignored temp/hidden, and invalid filenames", () => {
    const reqId = "550e8400-e29b-41d4-a716-446655440000";
    expect(classifyOutboxFilename(`${reqId}.md`)).toEqual({ kind: "reply", requestId: reqId });
    expect(classifyOutboxFilename(`summary-${reqId}-1733340000.md`)).toEqual({
      kind: "summary",
      topicId: reqId,
      ts: "1733340000",
    });
    expect(classifyOutboxFilename("done")).toEqual({ kind: "ignore" });
    expect(classifyOutboxFilename(".tmp-abc.md")).toEqual({ kind: "ignore" });
    expect(classifyOutboxFilename("draft.md.tmp")).toEqual({ kind: "ignore" });
    expect(classifyOutboxFilename("random.md").kind).toBe("invalid");
    expect(classifyOutboxFilename("../escape.md").kind).toBe("invalid");
  });

  it("distinguishes incomplete writes from invalid headers", () => {
    expect(parseOutboxContent("", "reply").status).toBe("incomplete");
    expect(parseOutboxContent("request: abc\nseat: skeptic\n", "reply").status).toBe("incomplete");
    expect(parseOutboxContent("request: abc\nseat: skeptic\n\n   \n", "reply").status).toBe("incomplete");
    expect(parseOutboxContent("request: abc\nseat: skeptic\nstance: bogus\n\nAnswer", "reply").status).toBe("invalid");
    expect(parseOutboxContent("request: abc\nunknown: 1\n\nAnswer", "reply").status).toBe("invalid");
    expect(parseOutboxContent("request: abc\nseat: skeptic\nstance: refined\n\nBody\nLine 2", "reply")).toEqual({
      status: "ok",
      headers: { request: "abc", seat: "skeptic", stance: "refined" },
      body: "Body\nLine 2",
    });
  });
});

describe("per-workstream outbox watcher, shared cwds, validation, archiving, and retries", () => {
  it("groups shared cwds, ingests pre-existing and fs.watch replies, triggers flow completion, and archives to done/", async () => {
    const s = setupWorkstreams();
    const errors: string[] = [];
    const flowCompletedRounds: string[] = [];

    const targets = collectOutboxTargets(s.snapshot, s.reg);
    expect(targets).toHaveLength(2);
    const sharedTarget = targets.find((t) => fs.realpathSync(t.cwd) === fs.realpathSync(s.sharedCwd))!;
    expect(new Set(sharedTarget.workstreamIds)).toEqual(new Set([s.wsA.id, s.wsB.id]));

    const topicA = s.reg.boards.createTopic(s.boardA.id, { title: "Shared cwd A", mode: "around" }, T0 + 1);
    const userMsgA = s.reg.boards.postUserMessage(topicA.id, { text: "Evaluate?", mode: "around" }, T0 + 2).message;
    const roundA = s.reg.boards.createRound({
      boardId: s.boardA.id,
      topicId: topicA.id,
      mode: "around",
      triggerMessageId: userMsgA.id,
      now: T0 + 3,
    });
    s.reg.boards.setTopicFlowState(topicA.id, { flowState: "around_table", activeRoundId: roundA.id }, T0 + 3);
    const reqA1 = s.reg.boards.openRequest({
      boardId: s.boardA.id,
      topicId: topicA.id,
      roundId: roundA.id,
      seatId: s.seatA_big.id,
      mode: "around",
      promptMessageId: userMsgA.id,
      now: T0 + 4,
    });
    const reqA2 = s.reg.boards.openRequest({
      boardId: s.boardA.id,
      topicId: topicA.id,
      roundId: roundA.id,
      seatId: s.seatA_skep.id,
      mode: "around",
      promptMessageId: userMsgA.id,
      now: T0 + 4,
    });

    // Workstream B shares sharedCwd with Workstream A and also has a big-picture seat.
    const topicB = s.reg.boards.createTopic(s.boardB.id, { title: "Shared cwd B", mode: "open" }, T0 + 1);
    const userMsgB = s.reg.boards.postUserMessage(topicB.id, { text: "Check B" }, T0 + 2).message;
    const roundB = s.reg.boards.createRound({
      boardId: s.boardB.id,
      topicId: topicB.id,
      mode: "open",
      triggerMessageId: userMsgB.id,
      now: T0 + 3,
    });
    const reqB = s.reg.boards.openRequest({
      boardId: s.boardB.id,
      topicId: topicB.id,
      roundId: roundB.id,
      seatId: s.seatB_big.id,
      mode: "open",
      promptMessageId: userMsgB.id,
      now: T0 + 4,
    });

    // Pre-existing file written BEFORE watcher syncTargets starts.
    const sharedOutbox = outboxDirForCwd(s.sharedCwd);
    fs.mkdirSync(sharedOutbox, { recursive: true });
    fs.writeFileSync(
      path.join(sharedOutbox, `${reqA1.id}.md`),
      `request: ${reqA1.id}\nseat: big-picture\nstance: held\n\nPre-existing Big Picture answer.\n`,
    );

    const watcher = new BoardOutboxWatcher({
      registry: s.reg,
      getActionContext: s.actionContext,
      debounceMs: 30,
      pollMs: 60_000,
      onError: (m) => errors.push(m),
      onReplyAccepted: async (out) => {
        await onSeatBoardReply(s.flowContext(), out.topic.id, out.message, out.request);
        if (out.roundCompleted) flowCompletedRounds.push(out.request.roundId);
      },
    });
    watchers.push(watcher);
    await watcher.syncTargets(targets);
    watcher.start();

    // Pre-existing file for wsA must already be ingested and archived.
    expect(s.reg.boards.getRequest(reqA1.id)?.status).toBe("answered");
    expect(fs.existsSync(path.join(sharedOutbox, `${reqA1.id}.md`))).toBe(false);
    expect(fs.existsSync(path.join(sharedOutbox, "done", `${reqA1.id}.md`))).toBe(true);

    // Live fs.watch ingestion for wsA's second seat + wsB's seat in the SAME shared directory.
    fs.writeFileSync(
      path.join(sharedOutbox, `${reqA2.id}.md`),
      `request: ${reqA2.id}\nseat: skeptic\nstance: refined\n\nLive Skeptic answer.`,
    );
    fs.writeFileSync(
      path.join(sharedOutbox, `${reqB.id}.md`),
      `request: ${reqB.id}\nseat: big-picture\n\nShared cwd wsB answer.`,
    );

    await waitFor(
      () =>
        s.reg.boards.getRequest(reqA2.id)?.status === "answered" &&
        s.reg.boards.getRequest(reqB.id)?.status === "answered",
    );

    expect(flowCompletedRounds).toContain(roundA.id);
    expect(s.reg.boards.getRound(roundA.id)?.status).toBe("completed");
    expect(s.reg.boards.listMessages(topicB.id).map((m) => m.text)).toEqual(["Check B", "Shared cwd wsB answer."]);
    expect(fs.existsSync(path.join(sharedOutbox, "done", `${reqA2.id}.md`))).toBe(true);
    expect(fs.existsSync(path.join(sharedOutbox, "done", `${reqB.id}.md`))).toBe(true);
    expect(errors).toEqual([]);
  });

  it("ingests via slow fallback poll, handles incomplete writes, duplicate events, and crash-recovery retries", async () => {
    const s = setupWorkstreams();
    const errors: string[] = [];
    const targets = collectOutboxTargets(s.snapshot, s.reg);
    const topic = s.reg.boards.createTopic(s.boardA.id, { title: "Retry & Poll" }, T0 + 1);
    const u = s.reg.boards.postUserMessage(topic.id, { text: "Q" }, T0 + 2).message;
    const round = s.reg.boards.createRound({ boardId: s.boardA.id, topicId: topic.id, mode: "open", triggerMessageId: u.id, now: T0 + 3 });
    const req = s.reg.boards.openRequest({ boardId: s.boardA.id, topicId: topic.id, roundId: round.id, seatId: s.seatA_big.id, mode: "open", promptMessageId: u.id, now: T0 + 4 });

    const watcher = new BoardOutboxWatcher({
      registry: s.reg,
      getActionContext: s.actionContext,
      debounceMs: 25,
      pollMs: 80,
      onError: (m) => errors.push(m),
    });
    watchers.push(watcher);
    await watcher.syncTargets(targets);

    const outbox = outboxDirForCwd(s.sharedCwd);
    const file = path.join(outbox, `${req.id}.md`);

    // Step 1: Incomplete write (no blank line yet).
    fs.writeFileSync(file, `request: ${req.id}\nseat: big-picture\n`);
    const rIncomplete = await watcher.processFile(s.sharedCwd, `${req.id}.md`);
    expect(rIncomplete.status).toBe("incomplete");
    expect(s.reg.boards.listMessages(topic.id)).toHaveLength(1);

    // Step 2: Finish write and fire concurrent duplicate processFile calls + fallback poll.
    fs.writeFileSync(file, `request: ${req.id}\nseat: big-picture\nstance: changed\n\nCompleted answer.`);
    const [p1, p2, p3] = await Promise.all([
      watcher.processFile(s.sharedCwd, `${req.id}.md`),
      watcher.processFile(s.sharedCwd, `${req.id}.md`),
      watcher.processFile(s.sharedCwd, `${req.id}.md`),
    ]);
    expect([p1.status, p2.status, p3.status]).toContain("accepted");
    expect(s.reg.boards.listMessages(topic.id).filter((m) => m.speakerType === "seat")).toHaveLength(1);
    expect(fs.existsSync(path.join(outbox, "done", `${req.id}.md`))).toBe(true);

    // Step 3: Duplicate rewrite after done/ already exists must be rejected without duplicate post.
    fs.writeFileSync(file, `request: ${req.id}\nseat: big-picture\n\nSecond duplicate post.`);
    const dup = await watcher.processFile(s.sharedCwd, `${req.id}.md`);
    expect(dup.status).toBe("rejected");
    expect(s.reg.boards.listMessages(topic.id).filter((m) => m.speakerType === "seat")).toHaveLength(1);
    expect(fs.readFileSync(path.join(outbox, "done", `${req.id}.md`), "utf8")).toContain("Completed answer.");
    fs.unlinkSync(file);

    // Step 4: Slow fallback poll picks up a second file if fs.watch hadn't fired.
    const round2 = s.reg.boards.createRound({ boardId: s.boardA.id, topicId: topic.id, mode: "open", triggerMessageId: u.id, now: T0 + 10 });
    const req2 = s.reg.boards.openRequest({ boardId: s.boardA.id, topicId: topic.id, roundId: round2.id, seatId: s.seatA_big.id, mode: "open", promptMessageId: u.id, now: T0 + 10 });
    watcher.start();
    fs.writeFileSync(path.join(outbox, `${req2.id}.md`), `request: ${req2.id}\nseat: big-picture\n\nFallback poll answer.`);
    await waitFor(() => s.reg.boards.getRequest(req2.id)?.status === "answered");

    // Step 5: Crash-recovery retry (DB receipt recorded, file still in outbox/, not yet in done/).
    const round3 = s.reg.boards.createRound({ boardId: s.boardA.id, topicId: topic.id, mode: "open", triggerMessageId: u.id, now: T0 + 20 });
    const req3 = s.reg.boards.openRequest({ boardId: s.boardA.id, topicId: topic.id, roundId: round3.id, seatId: s.seatA_big.id, mode: "open", promptMessageId: u.id, now: T0 + 20 });
    const retryName = `${req3.id}.md`;
    s.reg.boards.submitSeatReply({ seatId: s.seatA_big.id, requestId: req3.id, text: "Crash recovered.", outboxFilename: retryName }, T0 + 21);
    fs.writeFileSync(path.join(outbox, retryName), `request: ${req3.id}\nseat: big-picture\n\nCrash recovered.`);
    const recovered = await watcher.processFile(s.sharedCwd, retryName);
    expect(recovered.status).toBe("archived_existing");
    expect(fs.existsSync(path.join(outbox, "done", retryName))).toBe(true);
    expect(s.reg.boards.listMessages(topic.id).filter((m) => m.text === "Crash recovered.")).toHaveLength(1);
    void errors;
  });

  it("ingests summary-<topicId>-<ts>.md through shared board summary logic and deduplicates retries", async () => {
    const s = setupWorkstreams();
    const summaries: string[] = [];
    const targets = collectOutboxTargets(s.snapshot, s.reg);
    const topic = s.reg.boards.createTopic(s.boardA.id, { title: "Side chat" }, T0 + 1);
    const otherTopic = s.reg.boards.createTopic(s.boardC.id, { title: "Other cwd topic" }, T0 + 1);

    const watcher = new BoardOutboxWatcher({
      registry: s.reg,
      getActionContext: s.actionContext,
      onSummaryAccepted: (res) => void summaries.push(res.message.id),
    });
    watchers.push(watcher);
    await watcher.syncTargets(targets);

    const outbox = outboxDirForCwd(s.sharedCwd);
    const sumName = `summary-${topic.id}-1733340000123.md`;
    fs.writeFileSync(
      path.join(outbox, sumName),
      `topic: ${topic.id}\nseat: big-picture\n\n1:1 chat agreed to benchmark latency before changing cache.`,
    );

    const ok = await watcher.processFile(s.sharedCwd, sumName);
    expect(ok.status).toBe("accepted");
    expect(summaries).toHaveLength(1);
    expect(fs.existsSync(path.join(outbox, "done", sumName))).toBe(true);
    const msgs = s.reg.boards.listMessages(topic.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ kind: "summary", seatName: "big-picture", speakerType: "seat" });

    // Cross-workstream summary in sharedCwd targeting wsC's topic (in otherCwd) must be rejected.
    const crossName = `summary-${otherTopic.id}-1733340000999.md`;
    fs.writeFileSync(path.join(outbox, crossName), `topic: ${otherTopic.id}\nseat: big-picture\n\nCross workstream summary`);
    const crossRes = await watcher.processFile(s.sharedCwd, crossName);
    expect(crossRes.status).toBe("rejected");
    if (crossRes.status === "rejected") expect(crossRes.reason).toMatch(/workstream mismatch/);
    expect(fs.existsSync(path.join(outbox, "done", crossName))).toBe(false);
    expect(s.reg.boards.listMessages(otherTopic.id)).toHaveLength(0);

    // Re-writing same summary filename after archive must not duplicate post.
    fs.writeFileSync(path.join(outbox, sumName), `topic: ${topic.id}\nseat: big-picture\n\nDuplicate summary.`);
    const dupSum = await watcher.processFile(s.sharedCwd, sumName);
    expect(dupSum.status).toBe("rejected");
    expect(s.reg.boards.listMessages(topic.id)).toHaveLength(1);
  });

  it("validates workstream, seat, request match, and rejects symlinks", async () => {
    const s = setupWorkstreams();
    const targets = collectOutboxTargets(s.snapshot, s.reg);
    const topicA = s.reg.boards.createTopic(s.boardA.id, { title: "Validation" }, T0 + 1);
    const uA = s.reg.boards.postUserMessage(topicA.id, { text: "QA" }, T0 + 2).message;
    const roundA = s.reg.boards.createRound({ boardId: s.boardA.id, topicId: topicA.id, mode: "open", triggerMessageId: uA.id, now: T0 + 3 });
    const reqA = s.reg.boards.openRequest({ boardId: s.boardA.id, topicId: topicA.id, roundId: roundA.id, seatId: s.seatA_big.id, mode: "open", promptMessageId: uA.id, now: T0 + 4 });

    const topicC = s.reg.boards.createTopic(s.boardC.id, { title: "Other" }, T0 + 1);
    const uC = s.reg.boards.postUserMessage(topicC.id, { text: "QC" }, T0 + 2).message;
    const roundC = s.reg.boards.createRound({ boardId: s.boardC.id, topicId: topicC.id, mode: "open", triggerMessageId: uC.id, now: T0 + 3 });
    const reqC = s.reg.boards.openRequest({ boardId: s.boardC.id, topicId: topicC.id, roundId: roundC.id, seatId: s.seatC_big.id, mode: "open", promptMessageId: uC.id, now: T0 + 4 });

    const watcher = new BoardOutboxWatcher({ registry: s.reg, getActionContext: s.actionContext });
    watchers.push(watcher);
    await watcher.syncTargets(targets);

    const outbox = outboxDirForCwd(s.sharedCwd);

    // 1. Cross-workstream reply (reqC belongs to otherCwd, dropped into sharedCwd).
    fs.writeFileSync(path.join(outbox, `${reqC.id}.md`), `request: ${reqC.id}\nseat: big-picture\n\nCross ws`);
    const crossWs = await watcher.processFile(s.sharedCwd, `${reqC.id}.md`);
    expect(crossWs.status).toBe("rejected");
    if (crossWs.status === "rejected") expect(crossWs.reason).toMatch(/workstream mismatch/);
    expect(s.reg.boards.getRequest(reqC.id)?.status).toBe("open");

    // 2. Request header mismatch against filename.
    fs.writeFileSync(path.join(outbox, `${reqA.id}.md`), `request: ${reqC.id}\nseat: big-picture\n\nMismatch`);
    const mismatch = await watcher.processFile(s.sharedCwd, `${reqA.id}.md`);
    expect(mismatch.status).toBe("rejected");
    if (mismatch.status === "rejected") expect(mismatch.reason).toMatch(/does not match filename/);

    // 3. Seat mismatch against open request's seat.
    fs.writeFileSync(path.join(outbox, `${reqA.id}.md`), `request: ${reqA.id}\nseat: skeptic\n\nWrong seat`);
    const seatMismatch = await watcher.processFile(s.sharedCwd, `${reqA.id}.md`);
    expect(seatMismatch.status).toBe("rejected");
    if (seatMismatch.status === "rejected") expect(seatMismatch.reason).toMatch(/seat mismatch/);

    // 4. Symlinked file inside outbox is rejected.
    const secretFile = path.join(s.otherCwd, "secret.md");
    fs.writeFileSync(secretFile, `request: ${reqA.id}\nseat: big-picture\n\nVia symlink`);
    const symlinkPath = path.join(outbox, `${reqA.id}.md`);
    fs.rmSync(symlinkPath);
    fs.symlinkSync(secretFile, symlinkPath);
    const symRes = await watcher.processFile(s.sharedCwd, `${reqA.id}.md`);
    expect(symRes.status).toBe("rejected");
    if (symRes.status === "rejected") expect(symRes.reason).toMatch(/symlink/);
    expect(s.reg.boards.getRequest(reqA.id)?.status).toBe("open");

    // 5. Symlinked outbox directory is rejected during syncTargets.
    const symCwd = makeTempDir("am-symdir-");
    const outsideTarget = makeTempDir("am-outside-");
    fs.mkdirSync(path.join(symCwd, ".agent-manager", "board"), { recursive: true });
    fs.symlinkSync(outsideTarget, path.join(symCwd, ".agent-manager", "board", "outbox"));
    const symErrors: string[] = [];
    const symWatcher = new BoardOutboxWatcher({
      registry: s.reg,
      getActionContext: s.actionContext,
      onError: (e) => symErrors.push(e),
    });
    watchers.push(symWatcher);
    await symWatcher.syncTargets([{ cwd: symCwd, realCwd: fs.realpathSync(symCwd), workstreamIds: [s.wsA.id] }]);
    expect(symErrors.some((e) => e.includes("symlink"))).toBe(true);
  });
});

describe("boardPrompts outbox and HTTP instructions", () => {
  it("gives agy direct outbox instructions and gives Claude/Codex HTTP with outbox fallback, read-only except outbox", () => {
    const agyBrief = buildSeatBrief({
      seatName: "big-picture",
      seatLabel: "Big Picture",
      roleText: "Significance",
      kind: "agy",
      workstreamId: "ws-1",
      workstreamName: "research",
      peerSeats: [],
      cwd: "/repo/proj",
    });
    expect(agyBrief).toContain("/repo/proj/.agent-manager/board/outbox/<requestId>.md");
    expect(agyBrief).toContain("summary-<topicId>-<ts>.md");
    expect(agyBrief).toContain("ONLY writable directory");
    expect(agyBrief).not.toContain("/api/act/board/reply");

    const claudeBrief = buildSeatBrief({
      seatName: "skeptic",
      seatLabel: "Skeptic",
      roleText: "Evidence",
      kind: "claude",
      workstreamId: "ws-1",
      workstreamName: "research",
      peerSeats: [],
      cwd: "/repo/proj",
    });
    expect(claudeBrief).toContain("POST /api/act/board/reply");
    expect(claudeBrief).toContain("Fallback ONLY");
    expect(claudeBrief).toContain("/repo/proj/.agent-manager/board/outbox/<requestId>.md");
    expect(claudeBrief).toContain("ONLY writable directory");

    const agyTurn = buildBlindTurnPrompt({
      seatName: "big-picture",
      seatLabel: "Big Picture",
      topicId: "t-1",
      topicTitle: "Arch",
      roundId: "r-1",
      requestId: "550e8400-e29b-41d4-a716-446655440000",
      recentMessages: [],
      userPrompt: "Should we switch?",
      kind: "agy",
      cwd: "/repo/proj",
    });
    expect(agyTurn).toContain("/repo/proj/.agent-manager/board/outbox/550e8400-e29b-41d4-a716-446655440000.md");
    expect(agyTurn).toContain("request: 550e8400-e29b-41d4-a716-446655440000");
    expect(agyTurn).toContain("seat: big-picture");
    expect(agyTurn).toContain("Read only except outbox");
    expect(agyTurn).not.toContain("curl ");

    const codexTurn = buildBlindTurnPrompt({
      seatName: "theorist",
      seatLabel: "Theorist",
      topicId: "t-1",
      topicTitle: "Arch",
      roundId: "r-1",
      requestId: "550e8400-e29b-41d4-a716-446655440000",
      recentMessages: [],
      userPrompt: "Should we switch?",
      kind: "codex",
      cwd: "/repo/proj",
    });
    expect(codexTurn).toContain("/api/act/board/reply");
    expect(codexTurn).toContain("File fallback ONLY");
    expect(codexTurn).toContain("/repo/proj/.agent-manager/board/outbox/550e8400-e29b-41d4-a716-446655440000.md");
  });
});
