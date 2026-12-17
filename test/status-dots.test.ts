import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";
import {
  countTotalRailBlocked,
  countWorkstreamRailBlocked,
  isGreenEligible,
  resolveAgentDot,
  resolveIdeaRowDot,
  resolveWorkstreamRowDot,
} from "../shared/statusDot.ts";
import { claudeRecordToView } from "../server/sources/claudeApp.ts";
import { readCodexReadReceipts } from "../server/sources/codexApp.ts";
import { herdrAgentToView } from "../server/snapshot.ts";
import { buildSlotsFromDispatched, isSlotAvailable } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-status-dots-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NOW = 1_800_000_000_000;

function makeAgent(overrides: Partial<AgentView> & Pick<AgentView, "key">): AgentView {
  return {
    id: overrides.id ?? overrides.key,
    source: "codex-app",
    kind: "codex",
    title: overrides.title ?? overrides.key,
    status: "idle",
    projects: ["/p"],
    lastActivityAt: NOW - 60_000,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...overrides,
  };
}

function makeIdea(overrides: Partial<IdeaView> & Pick<IdeaView, "id" | "workstreamId" | "name">): IdeaView {
  return {
    parentId: null,
    description: "",
    status: "open",
    pending: null,
    latestFinding: null,
    rationale: null,
    pendingReason: null,
    proposedBy: null,
    proposedAt: null,
    hasPlan: false,
    ...overrides,
  };
}

function claudeLine(uuid: string, sid: string, type: "user" | "assistant", text: string, ts: number): string {
  return JSON.stringify({
    uuid,
    sessionId: sid,
    type,
    timestamp: new Date(ts).toISOString(),
    message: { role: type, content: [{ type: "text", text }] },
  });
}

describe("Status Dots & Seen Signals (PR 1)", () => {
  it("signal (a): actual user-typed transcript message marks prior assistant turns seen, ignoring injections & AM-delivered messages", async () => {
    const dir = makeTmpDir();
    const claudeDir = path.join(dir, "claude", "p");
    fs.mkdirSync(claudeDir, { recursive: true });
    const reg = new Registry(path.join(dir, "registry.db"), { cacheFile: path.join(dir, "transcripts.db") });

    const sid = "cli-sig-a";
    const file = path.join(claudeDir, `${sid}.jsonl`);
    const t1 = NOW - 120_000;
    const t2 = NOW - 90_000;
    const t3 = NOW - 60_000;
    const t4 = NOW - 30_000;
    const t5 = NOW - 10_000;

    fs.writeFileSync(
      file,
      [
        claudeLine("u1", sid, "user", "initial question", t1),
        claudeLine("a1", sid, "assistant", "first reply", t2),
      ].join("\n") + "\n",
    );

    const indexer = new TranscriptIndexer(reg.transcripts, { claudeDir, codexDir: path.join(dir, "codex"), now: () => NOW });
    await indexer.scanOnce({ forceQuietSeed: true });

    const agent = makeAgent({
      id: "ag-a",
      key: "claude-app:local_a",
      source: "claude-app",
      kind: "claude",
      title: "Idea Chat A",
      ideaId: "idea-1",
      app: { id: "local_a", model: null, cliSessionId: sid },
    });
    const ws: WorkstreamView = { id: "ws-1", name: "WS", mainId: null, threadIds: ["ag-a"], coordinatorId: null };

    // Assistant replied after initial user message -> unseen -> green (done)
    let triage = reg.transcripts.triageSnapshot([agent], { now: NOW });
    expect(triage.byAgentKey[agent.key]?.unseenAssistant).toBe(true);
    expect(resolveAgentDot(agent, triage, [ws], NOW).status).toBe("done");

    // Append injected user turns + an AM-delivered /api/act/send message: NONE of these mark a1 seen!
    reg.logMessage({
      from_agent_id: null,
      to_agent_id: "ag-a",
      text: "AM delivered inbox payload",
      sent_at: t3,
      via: "am",
      outcome: "submitted",
      error: null,
    });
    fs.appendFileSync(
      file,
      [
        claudeLine("u-inj-1", sid, "user", "[Agent Manager] wake up", t3),
        claudeLine("u-inj-2", sid, "user", "<cross-session>msg</cross-session>", t3 + 100),
        claudeLine("u-inj-3", sid, "user", "<system-reminder>note</system-reminder>", t3 + 200),
        claudeLine("u-inj-4", sid, "user", "Another Claude session is running", t3 + 300),
        claudeLine("u-am-1", sid, "user", "AM delivered inbox payload", t3 + 400),
      ].join("\n") + "\n",
    );
    await indexer.scanOnce({ forceQuietSeed: false });

    triage = reg.transcripts.triageSnapshot([agent], { now: NOW });
    expect(triage.byAgentKey[agent.key]?.unseenAssistant).toBe(true);
    expect(resolveAgentDot(agent, triage, [ws], NOW).status).toBe("done");

    expect(triage.byAgentKey[agent.key]?.turnInProgress).toBe(false);
    expect(triage.byAgentKey[agent.key]?.latestTurnRole).toBe("assistant");

    // Now an actual user-typed message arrives -> marks a1 seen AND starts a turn -> blinking blue (working)!
    fs.appendFileSync(file, claudeLine("u-real", sid, "user", "looks good, next step?", t4) + "\n");
    await indexer.scanOnce({ forceQuietSeed: false });
    triage = reg.transcripts.triageSnapshot([agent], { now: NOW });
    expect(triage.byAgentKey[agent.key]?.unseenAssistant).toBe(false);
    expect(triage.byAgentKey[agent.key]?.turnInProgress).toBe(true);
    expect(resolveAgentDot(agent, triage, [ws], NOW).status).toBe("working");

    // Assistant finishes next turn -> green again!
    fs.appendFileSync(file, claudeLine("a2", sid, "assistant", "done with next step", t5) + "\n");
    await indexer.scanOnce({ forceQuietSeed: false });
    triage = reg.transcripts.triageSnapshot([agent], { now: NOW });
    expect(triage.byAgentKey[agent.key]?.unseenAssistant).toBe(true);
    expect(triage.byAgentKey[agent.key]?.turnInProgress).toBe(false);
    expect(resolveAgentDot(agent, triage, [ws], NOW).status).toBe("done");

    reg.close();
  });

  it("signals (b) & (c): Claude lastFocusedAt marks seen, and newest lastFocusedAt across ALL Claude chats is on screen", async () => {
    const dir = makeTmpDir();
    const claudeDir = path.join(dir, "claude", "p");
    fs.mkdirSync(claudeDir, { recursive: true });
    const reg = new Registry(path.join(dir, "registry.db"), { cacheFile: path.join(dir, "transcripts.db") });

    fs.writeFileSync(path.join(claudeDir, "c1.jsonl"), claudeLine("a1", "c1", "assistant", "reply 1", NOW - 20_000) + "\n");
    fs.writeFileSync(path.join(claudeDir, "c2.jsonl"), claudeLine("a2", "c2", "assistant", "reply 2", NOW - 5_000) + "\n");

    const indexer = new TranscriptIndexer(reg.transcripts, { claudeDir, codexDir: path.join(dir, "codex"), now: () => NOW });
    await indexer.scanOnce({ forceQuietSeed: true });

    const ag1 = claudeRecordToView(
      { sessionId: "local_1", cliSessionId: "c1", title: "C1", lastActivityAt: NOW - 20_000, lastFocusedAt: NOW - 10_000 },
      NOW,
    )!;
    ag1.id = "ag-1";
    const ag2 = claudeRecordToView(
      { sessionId: "local_2", cliSessionId: "c2", title: "C2", lastActivityAt: NOW - 5_000, lastFocusedAt: NOW - 8_000 },
      NOW,
    )!;
    ag2.id = "ag-2";

    const ws: WorkstreamView = { id: "ws-1", name: "WS", mainId: "ag-1", threadIds: ["ag-2"], coordinatorId: null };

    // ag1 has newest lastFocusedAt (NOW - 8_000 < NOW - 10_000 is false, so ag2 is newest!)
    // ag1 has lastFocusedAt = NOW - 10_000 > reply 1 (NOW - 20_000) -> seen by signal (b)!
    // ag2 has lastFocusedAt = NOW - 8_000 < reply 2 (NOW - 5_000), BUT ag2 has the NEWEST lastFocusedAt across ALL Claude chats -> on screen by signal (c)!
    const triage = reg.transcripts.triageSnapshot([ag1, ag2], { now: NOW });
    expect(triage.byAgentKey[ag1.key]?.unseenAssistant).toBe(false);
    expect(triage.byAgentKey[ag2.key]?.unseenAssistant).toBe(false);
    expect(resolveAgentDot(ag1, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(ag2, triage, [ws], NOW).status).toBe("idle");

    // If a third Claude chat (even unlinked!) has a newer lastFocusedAt, ag2 is no longer on screen -> ag2 becomes green!
    const ag3 = claudeRecordToView(
      { sessionId: "local_3", cliSessionId: "c3", title: "C3", lastActivityAt: NOW - 1_000, lastFocusedAt: NOW - 1_000 },
      NOW,
    )!;
    ag3.id = "ag-3";
    const triage2 = reg.transcripts.triageSnapshot([ag1, ag2, ag3], { now: NOW });
    expect(triage2.byAgentKey[ag1.key]?.unseenAssistant).toBe(false); // still seen by (b)
    expect(triage2.byAgentKey[ag2.key]?.unseenAssistant).toBe(true); // no longer on screen -> green!
    expect(resolveAgentDot(ag2, triage2, [ws], NOW).status).toBe("done");

    reg.close();
  });

  it("signal (d): Codex thread_read_receipts null/empty marks latest assistant turn seen; set value does not", async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE thread_read_receipts (
        thread_id TEXT PRIMARY KEY NOT NULL,
        first_unread_turn TEXT,
        revision TEXT NOT NULL,
        last_published_turn TEXT
      );
      INSERT INTO thread_read_receipts VALUES ('t-null', NULL, 'r1', 'turn-1');
      INSERT INTO thread_read_receipts VALUES ('t-empty', '', 'r2', 'turn-1');
      INSERT INTO thread_read_receipts VALUES ('t-set', 'turn-2', 'r3', 'turn-2');
    `);
    db.close();

    const receipts = readCodexReadReceipts(dbPath);
    expect(receipts.get("t-null")).toBe(true);
    expect(receipts.get("t-empty")).toBe(true);
    expect(receipts.get("t-set")).toBe(false);
    expect(receipts.get("t-missing")).toBeUndefined();

    const codexDir = path.join(dir, "codex");
    fs.mkdirSync(codexDir, { recursive: true });
    for (const tid of ["t-null", "t-empty", "t-set"]) {
      fs.writeFileSync(
        path.join(codexDir, `${tid}.jsonl`),
        [
          JSON.stringify({ type: "session_meta", payload: { id: tid } }),
          JSON.stringify({ type: "event_msg", timestamp: new Date(NOW - 5_000).toISOString(), payload: { type: "agent_message", message: "done" } }),
        ].join("\n") + "\n",
      );
    }

    const reg = new Registry(path.join(dir, "registry.db"), { cacheFile: path.join(dir, "transcripts.db") });
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir, claudeDir: path.join(dir, "claude"), now: () => NOW });
    await indexer.scanOnce({ forceQuietSeed: true });

    const agNull = makeAgent({ id: "a-null", key: "codex-app:t-null", app: { id: "t-null", model: null, codexReadReceiptSeen: receipts.get("t-null") } });
    const agEmpty = makeAgent({ id: "a-empty", key: "codex-app:t-empty", app: { id: "t-empty", model: null, codexReadReceiptSeen: receipts.get("t-empty") } });
    const agSet = makeAgent({ id: "a-set", key: "codex-app:t-set", app: { id: "t-set", model: null, codexReadReceiptSeen: receipts.get("t-set") } });
    const ws: WorkstreamView = { id: "ws-1", name: "WS", mainId: "a-null", threadIds: ["a-empty", "a-set"], coordinatorId: null };

    const triage = reg.transcripts.triageSnapshot([agNull, agEmpty, agSet], { now: NOW });
    expect(resolveAgentDot(agNull, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(agEmpty, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(agSet, triage, [ws], NOW).status).toBe("done");

    reg.close();
  });

  it("signal (e) & (f): herdr focused=true / idle marks seen, and Mark read sets seen moment (green -> grey)", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(path.join(dir, "registry.db"), { cacheFile: path.join(dir, "transcripts.db") });
    const herdrDone = makeAgent({
      id: "h-1",
      key: "codex:h1",
      source: "herdr",
      kind: "codex",
      status: "done",
      herdr: { paneId: "w1:p1", workspaceId: "w1", tabId: "w1:t1", name: null, focused: false, agentSession: "h1" },
    });
    const herdrFocused = makeAgent({
      id: "h-2",
      key: "codex:h2",
      source: "herdr",
      kind: "codex",
      status: "done",
      herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "w1:t1", name: null, focused: true, agentSession: "h2" },
    });
    const ws: WorkstreamView = { id: "ws-1", name: "WS", mainId: "h-1", threadIds: ["h-2"], coordinatorId: null };

    // Unfocused done -> green; focused=true -> grey!
    let triage = reg.transcripts.triageSnapshot([herdrDone, herdrFocused], { now: NOW });
    expect(resolveAgentDot(herdrDone, triage, [ws], NOW).status).toBe("done");
    expect(resolveAgentDot(herdrFocused, triage, [ws], NOW).status).toBe("idle");

    // Signal (f): Mark read on h-1 -> green becomes grey!
    reg.transcripts.markRead([{ sessionId: "codex:h1", displayedHighWaterSeq: 0, markSeenNew: true, seenAt: NOW }], NOW);
    triage = reg.transcripts.triageSnapshot([herdrDone, herdrFocused], { now: NOW });
    expect(resolveAgentDot(herdrDone, triage, [ws], NOW).status).toBe("idle");

    reg.close();
  });

  it("keeps a working Herdr Antigravity worker busy for triage, its dot and dispatch", () => {
    const reg = new Registry(":memory:");
    const worker = herdrAgentToView({
      agent: "agy", agent_status: "working", pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1",
      focused: false, agent_session: { value: "worker" },
    });
    worker.id = "agy-worker";
    expect(worker.status).toBe("working");
    const triage = reg.transcripts.triageSnapshot([worker], { now: NOW });
    expect(resolveAgentDot(worker, triage, [], NOW).status).toBe("working");
    expect(triage.byAgentKey[worker.key]?.turnInProgress).toBe(true);
    const [slot] = buildSlotsFromDispatched({
      rows: [{ agent_id: worker.id, workstream_id: "ws", task: "run", label: null, started_at: NOW, last_task_at: NOW, closed_at: null }],
      agents: [worker], statusEventsByAgent: new Map(),
    });
    expect(slot).toMatchObject({ state: "working", idleSince: null });
    expect(isSlotAvailable(slot!)).toBe(false);
    reg.close();
  });

  it("requires a fresh unanswered prompt before showing a Claude desktop session as working", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, { claudeDir: dir, codexDir: path.join(dir, "codex"), now: () => NOW });
    fs.writeFileSync(path.join(dir, "prompt.jsonl"), claudeLine("u", "prompt", "user", "review", NOW) + "\n");
    fs.writeFileSync(path.join(dir, "edge.jsonl"), claudeLine("a", "edge", "assistant", "finished", NOW - 18) + "\n");
    await indexer.scanOnce();
    for (const sid of ["prompt", "edge", "not-indexed"]) {
      const agent = claudeRecordToView({ sessionId: sid, cliSessionId: sid, lastTurnEdgeAt: sid === "prompt" ? undefined : NOW }, NOW)!;
      for (const now of [NOW, NOW + 29 * 60_000, NOW + 30 * 60_000]) {
        const active = sid === "prompt" && now < NOW + 30 * 60_000;
        agent.lastActivityAt = now;
        const triage = reg.transcripts.triageSnapshot([agent], { now });
        expect(triage.byAgentKey[agent.key]?.turnInProgress, sid).toBe(active);
        expect(resolveAgentDot(agent, triage, [], now).status).toBe(active ? "working" : "idle");
      }
    }
    reg.close();
  });

  it("ignores a Claude inbox notice with a matching desktop edge and ends a genuine interrupted turn", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, { claudeDir: dir, codexDir: path.join(dir, "codex"), now: () => NOW });
    const agent = claudeRecordToView({ sessionId: "app", cliSessionId: "chat", lastTurnEdgeAt: NOW - 2 }, NOW)!;
    const file = path.join(dir, "chat.jsonl");
    const active = () => reg.transcripts.triageSnapshot([agent], { now: NOW }).byAgentKey[agent.key]?.turnInProgress;
    fs.writeFileSync(file, claudeLine("a", "chat", "assistant", "done", NOW - 3) + "\n" +
      claudeLine("notice", "chat", "user", "[Agent Manager] Inbox message #9 is waiting.", NOW - 2) + "\n");
    await indexer.scanOnce();
    expect(active()).toBe(false);
    fs.appendFileSync(file, claudeLine("u", "chat", "user", "continue", NOW - 1) + "\n");
    await indexer.scanOnce();
    expect(active()).toBe(true);
    fs.appendFileSync(file, claudeLine("stop", "chat", "user", "[Request interrupted by user]", NOW) + "\n");
    await indexer.scanOnce();
    expect(active()).toBe(false);
    reg.close();
  });

  it.each(["turn_aborted", "error", "task_complete"])("ends a Codex turn on %s before its timeout", async (end) => {
    const dir = makeTmpDir();
    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, { codexDir: dir, claudeDir: path.join(dir, "claude"), now: () => NOW });
    const file = path.join(dir, "run.jsonl");
    const event = (type: string, at: number) => JSON.stringify({
      type: "event_msg", timestamp: new Date(at).toISOString(), payload: { type, message: "question" },
    }) + "\n";
    fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: "run" } }) + "\n" + event("user_message", NOW - 2));
    const active = () => reg.transcripts.triageSnapshot([], { now: NOW }).bySessionId["codex:run"]?.turnInProgress;
    await indexer.scanOnce();
    expect(active()).toBe(true);
    fs.appendFileSync(file, event(end, NOW - 1));
    await indexer.scanOnce();
    expect(active()).toBe(false);
    fs.appendFileSync(file, event("user_message", NOW));
    await indexer.scanOnce();
    expect(active()).toBe(true);
    reg.close();
  });

  it("keeps a reply present at Open seen across indexing lag and exposes the following reply", async () => {
    const dir = makeTmpDir();
    const reg = new Registry(":memory:");
    const indexer = new TranscriptIndexer(reg.transcripts, { claudeDir: dir, codexDir: path.join(dir, "codex"), now: () => NOW + 10 });
    const file = path.join(dir, "lag.jsonl");
    const sid = "claude:lag";
    const state = () => reg.transcripts.triageSnapshot([], { now: NOW + 10 }).bySessionId[sid]!;
    const reply = (id: string, at: number) => claudeLine(id, "lag", "assistant", id, at) + "\n";
    fs.writeFileSync(file, reply("anchor", NOW - 2));
    await indexer.scanOnce();
    const anchor = state();
    fs.appendFileSync(file, reply("already-present", NOW));
    reg.transcripts.markRead([{ sessionId: sid, displayedHighWaterUid: anchor.latestAssistantUid,
      displayedHighWaterSeq: anchor.latestAssistantSeq, seenAt: NOW }], NOW);
    await indexer.scanOnce();
    expect(state()).toMatchObject({ unreadCount: 0, unseenAssistant: false, humanSeenSeq: state().latestAssistantSeq });
    expect(reg.transcripts.getHistory(sid).humanSeenSeq).toBe(state().latestAssistantSeq);
    fs.appendFileSync(file, reply("later", NOW + 1));
    await indexer.scanOnce();
    expect(state()).toMatchObject({ unreadCount: 1, unseenAssistant: true });
    await indexer.rebuildAndScan();
    expect(state()).toMatchObject({ unreadCount: 1, unseenAssistant: true });
    expect(reg.transcripts.getCursor(sid)?.human_seen_uid).toBe(anchor.latestAssistantUid);
    reg.close();
  });

  it("eligibility: only Main and linked idea chats can be green; coordinators, workers, advisors, and Antigravity are never green", () => {
    const main = makeAgent({ id: "main-1", key: "codex-app:m", status: "done", title: "Main" });
    const ideaChat = makeAgent({ id: "idea-chat-1", key: "codex-app:i", status: "done", ideaId: "idea-1", title: "Idea Chat" });
    const coord = makeAgent({ id: "coord-1", key: "codex:c", source: "herdr", role: "coordinator", status: "done", title: "Coord" });
    const worker = makeAgent({ id: "wrk-1", key: "codex:w", source: "herdr", role: "executor", parentKey: coord.key, status: "done", ideaId: "idea-1", title: "Worker" });
    const advisor = makeAgent({ id: "adv-1", key: "claude:adv", source: "herdr", kind: "claude", role: "reviewer", status: "done", title: "Advisor" });
    const agy = makeAgent({ id: "agy-1", key: "agy-app:1", source: "agy-app", kind: "agy", status: "working", title: "Agy" });
    const agyBlocked = makeAgent({ id: "agy-2", key: "agy-app:2", source: "agy-app", kind: "agy", status: "blocked", title: "Agy Blocked" });

    const ws: WorkstreamView = { id: "ws-1", name: "WS", mainId: "main-1", threadIds: ["idea-chat-1"], coordinatorId: "coord-1" };
    const triage = {
      revision: "r",
      lastIndexedAt: NOW,
      indexing: false,
      bySessionId: {},
      byAgentKey: {
        [main.key]: { sessionId: "codex:m", agentKey: main.key, coverage: "indexed" as const, unreadCount: 1, hasNew: false, state: "unread" as const, latestAssistantSeq: 1, humanSeenSeq: 0, freshnessAt: NOW, unseenAssistant: true },
        [ideaChat.key]: { sessionId: "codex:i", agentKey: ideaChat.key, coverage: "indexed" as const, unreadCount: 1, hasNew: false, state: "unread" as const, latestAssistantSeq: 1, humanSeenSeq: 0, freshnessAt: NOW, unseenAssistant: true },
        [coord.key]: { sessionId: "codex:c", agentKey: coord.key, coverage: "indexed" as const, unreadCount: 1, hasNew: false, state: "unread" as const, latestAssistantSeq: 1, humanSeenSeq: 0, freshnessAt: NOW, unseenAssistant: true },
        [worker.key]: { sessionId: "codex:w", agentKey: worker.key, coverage: "indexed" as const, unreadCount: 1, hasNew: false, state: "unread" as const, latestAssistantSeq: 1, humanSeenSeq: 0, freshnessAt: NOW, unseenAssistant: true },
        [advisor.key]: { sessionId: "claude:adv", agentKey: advisor.key, coverage: "indexed" as const, unreadCount: 1, hasNew: false, state: "unread" as const, latestAssistantSeq: 1, humanSeenSeq: 0, freshnessAt: NOW, unseenAssistant: true },
      },
      totalUnread: 5,
      totalNew: 0,
    };

    expect(isGreenEligible(main, [ws])).toBe(true);
    expect(isGreenEligible(ideaChat, [ws])).toBe(true);
    expect(isGreenEligible(coord, [ws])).toBe(false);
    expect(isGreenEligible(worker, [ws])).toBe(false);
    expect(isGreenEligible(advisor, [ws])).toBe(false);
    expect(isGreenEligible(agy, [ws])).toBe(false);

    expect(resolveAgentDot(main, triage, [ws], NOW).status).toBe("done");
    expect(resolveAgentDot(ideaChat, triage, [ws], NOW).status).toBe("done");
    expect(resolveAgentDot(coord, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(worker, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(advisor, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(agy, triage, [ws], NOW).status).toBe("idle");
    expect(resolveAgentDot(agyBlocked, triage, [ws], NOW).status).toBe("blocked");
  });

  it("rail rollups: idea uses own chat (no child rollup, no chat -> no dot), workstream urgency ignores retired seats, worker orange only on assigned row, ⚠ count excludes workers", () => {
    const ws: WorkstreamView = { id: "ws-1", name: "WS", mainId: "main-1", threadIds: ["chat-parent", "chat-child"], coordinatorId: "coord-1" };
    const ideaNoChat = makeIdea({ id: "idea-no-chat", workstreamId: "ws-1", name: "No Chat Idea" });
    const ideaParent = makeIdea({ id: "idea-parent", workstreamId: "ws-1", name: "Parent Idea" });
    const ideaChild = makeIdea({ id: "idea-child", workstreamId: "ws-1", parentId: "idea-parent", name: "Child Idea" });

    const main = makeAgent({ id: "main-1", key: "codex-app:m", status: "idle", title: "Main" });
    const parentChat = makeAgent({ id: "chat-parent", key: "codex-app:p", status: "idle", ideaId: "idea-parent", title: "Parent Chat" });
    const childChat = makeAgent({ id: "chat-child", key: "codex-app:ch", status: "idle", ideaId: "idea-child", title: "Child Chat" });
    const coord = makeAgent({ id: "coord-1", key: "codex:c", source: "herdr", role: "coordinator", status: "blocked", title: "coord-ws" });
    const ideaWorker = makeAgent({ id: "wrk-idea", key: "codex:wi", source: "herdr", role: "executor", parentKey: coord.key, status: "blocked", ideaId: "idea-no-chat", title: "wrk-alpha" });
    const wsWorker = makeAgent({ id: "wrk-ws", key: "codex:ww", source: "herdr", role: "executor", parentKey: coord.key, status: "working", ideaId: "ws-1", title: "wrk-beta" });

    const agents = [main, parentChat, childChat, coord, ideaWorker, wsWorker];
    const triage = {
      revision: "r",
      lastIndexedAt: NOW,
      indexing: false,
      bySessionId: {},
      byAgentKey: {
        [childChat.key]: { sessionId: "codex:ch", agentKey: childChat.key, coverage: "indexed" as const, unreadCount: 1, hasNew: false, state: "unread" as const, latestAssistantSeq: 1, humanSeenSeq: 0, freshnessAt: NOW, unseenAssistant: true },
      },
      totalUnread: 1,
      totalNew: 0,
    };

    // Parent idea does NOT roll up child's green dot!
    expect(resolveIdeaRowDot(ideaChild, ws, agents, triage, [ws], NOW)?.status).toBe("done");
    expect(resolveIdeaRowDot(ideaParent, ws, agents, triage, [ws], NOW)?.status).toBe("idle");

    // Idea with no own chat & blocked worker -> orange with worker name in tooltip!
    const noChatDot = resolveIdeaRowDot(ideaNoChat, ws, agents, triage, [ws], NOW);
    expect(noChatDot?.status).toBe("blocked");
    expect(noChatDot?.tooltip).toContain("wrk-alpha");

    // Idea with no own chat & no blocked worker -> null (no dot)
    const noChatClearDot = resolveIdeaRowDot(ideaNoChat, ws, [main, parentChat, childChat], triage, [ws], NOW);
    expect(noChatClearDot).toBeNull();

    // Legacy seats cannot hide a chat result or create a false approval badge.
    expect(resolveWorkstreamRowDot(ws, agents, triage, [ws], NOW, new Set([coord.key]))?.status).toBe("done");
    expect(countWorkstreamRailBlocked(ws, agents)).toBe(0);
    expect(countTotalRailBlocked([ws], agents)).toBe(0);
    const blocked = agents.map(a => a === main ? { ...a, status: "blocked" as const } : a);
    expect(countWorkstreamRailBlocked(ws, blocked)).toBe(1);
    expect(countTotalRailBlocked([ws], blocked)).toBe(1);

    // Workstream-wide working worker does NOT turn workstream row blue if Main & idea chats are idle (only orange passes up from workers)
    const wsIdleAgents = [main, parentChat, { ...coord, status: "idle" as const }, wsWorker];
    expect(resolveWorkstreamRowDot(ws, wsIdleAgents, undefined, [ws], NOW)?.status).toBe("idle");

    // Workstream-wide blocked worker DOES turn workstream row orange with worker name
    const wsBlockedWorkerAgents = [main, parentChat, { ...coord, status: "idle" as const }, { ...wsWorker, status: "blocked" as const }];
    const wsBlockedDot = resolveWorkstreamRowDot(ws, wsBlockedWorkerAgents, undefined, [ws], NOW);
    expect(wsBlockedDot?.status).toBe("blocked");
    expect(wsBlockedDot?.tooltip).toContain("wrk-beta");
  });
});
