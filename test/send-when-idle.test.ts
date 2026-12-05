import { describe, expect, it } from "vitest";
import { idleNoticeEvents, SETTLE_MS, workerChanges, type Batch, type WorkerEvent, type WorkerMemo } from "../server/health.ts";
import type { AgentStatus, AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const ws: WorkstreamView = { id: "W", name: "am", mainId: null, threadIds: [], orchestratorId: "O" };
const idea: IdeaView = {
  id: "I1",
  workstreamId: "W",
  parentId: null,
  name: "Idea 1",
  description: "",
  status: "open",
  pending: null,
  latestFinding: null,
  rationale: null,
  pendingReason: null,
  proposedBy: null,
  proposedAt: null,
  hasPlan: false,
};

const orch = (status: AgentStatus): AgentView => ({ ...herdrView("w1:p1", "claude"), id: "O", status });
const worker = (id: string, pane: string, status: AgentStatus): AgentView => ({
  ...herdrView(pane, "codex"),
  id,
  ideaId: "I1",
  ideaLabel: id,
  status,
});
const ev = (ref: string, kind: WorkerEvent["kind"]): WorkerEvent => ({
  ref,
  label: null,
  idea: null,
  kind,
  status: kind === "finished" ? "idle" : kind,
});

describe("send-when-idle worker notices", () => {
  it("sends ordinary worker events immediately after 4s settle when orchestrator is idle or done", () => {
    for (const orchStatus of ["idle", "done"] as const) {
      let memo = new Map<string, WorkerMemo>();
      let held: Batch = new Map();

      // First sight at t=0: silent.
      let r = workerChanges(memo, [orch(orchStatus), worker("w1", "w1:p2", "working")], [ws], [idea], 0);
      memo = r.memo;
      let sched = idleNoticeEvents(held, r.events, [orch(orchStatus)], [ws], 0);
      held = sched.held;
      expect(sched.ready.size).toBe(0);

      // Worker becomes idle at t=1000: not settled yet (< 4000ms).
      r = workerChanges(memo, [orch(orchStatus), worker("w1", "w1:p2", "idle")], [ws], [idea], 1000);
      memo = r.memo;
      sched = idleNoticeEvents(held, r.events, [orch(orchStatus)], [ws], 1000);
      held = sched.held;
      expect(sched.ready.size).toBe(0);

      // At t=1000 + SETTLE_MS (4s, well before 30s): settles and sends immediately.
      r = workerChanges(memo, [orch(orchStatus), worker("w1", "w1:p2", "idle")], [ws], [idea], 1000 + SETTLE_MS);
      memo = r.memo;
      sched = idleNoticeEvents(held, r.events, [orch(orchStatus)], [ws], 1000 + SETTLE_MS);
      held = sched.held;
      expect(sched.ready.get("W")?.map((e) => `${e.ref}:${e.kind}`)).toEqual(["w1:p2:finished"]);
      expect(held.size).toBe(0);

      // Next refresh: no duplicate send.
      r = workerChanges(memo, [orch(orchStatus), worker("w1", "w1:p2", "idle")], [ws], [idea], 10_000);
      memo = r.memo;
      sched = idleNoticeEvents(held, r.events, [orch(orchStatus)], [ws], 10_000);
      expect(sched.ready.size).toBe(0);
      expect(sched.held.size).toBe(0);
    }
  });

  it("holds ordinary events across refreshes while orchestrator is working and flushes all together on leaving working with no fresh events", () => {
    let memo = new Map<string, WorkerMemo>();
    let held: Batch = new Map();

    // Two workers start working at t=0 while orchestrator is working.
    let r = workerChanges(
      memo,
      [orch("working"), worker("w1", "w1:p2", "working"), worker("w2", "w1:p3", "working")],
      [ws],
      [idea],
      0,
    );
    memo = r.memo;
    held = idleNoticeEvents(held, r.events, [orch("working")], [ws], 0).held;

    // w1 finishes at t=1000, settles at t=5000 while orchestrator is still working -> held.
    r = workerChanges(memo, [orch("working"), worker("w1", "w1:p2", "idle"), worker("w2", "w1:p3", "working")], [ws], [idea], 1000);
    memo = r.memo;
    let sched = idleNoticeEvents(held, r.events, [orch("working")], [ws], 1000);
    held = sched.held;
    expect(sched.ready.size).toBe(0);

    r = workerChanges(memo, [orch("working"), worker("w1", "w1:p2", "idle"), worker("w2", "w1:p3", "working")], [ws], [idea], 1000 + SETTLE_MS);
    memo = r.memo;
    sched = idleNoticeEvents(held, r.events, [orch("working")], [ws], 1000 + SETTLE_MS);
    held = sched.held;
    expect(sched.ready.size).toBe(0);
    expect(held.get("W")?.events.map((e) => e.ref)).toEqual(["w1:p2"]);

    // w2 finishes at t=6000, settles at t=10000 while orchestrator is still working -> both held.
    r = workerChanges(memo, [orch("working"), worker("w1", "w1:p2", "idle"), worker("w2", "w1:p3", "idle")], [ws], [idea], 6000);
    memo = r.memo;
    held = idleNoticeEvents(held, r.events, [orch("working")], [ws], 6000).held;

    r = workerChanges(memo, [orch("working"), worker("w1", "w1:p2", "idle"), worker("w2", "w1:p3", "idle")], [ws], [idea], 6000 + SETTLE_MS);
    memo = r.memo;
    sched = idleNoticeEvents(held, r.events, [orch("working")], [ws], 6000 + SETTLE_MS);
    held = sched.held;
    expect(sched.ready.size).toBe(0);
    expect(held.get("W")?.events.map((e) => e.ref)).toEqual(["w1:p2", "w1:p3"]);

    // Even 60s later, while orchestrator is working, events stay held.
    r = workerChanges(memo, [orch("working"), worker("w1", "w1:p2", "idle"), worker("w2", "w1:p3", "idle")], [ws], [idea], 70_000);
    memo = r.memo;
    sched = idleNoticeEvents(held, r.events, [orch("working")], [ws], 70_000);
    held = sched.held;
    expect(sched.ready.size).toBe(0);

    // Orchestrator leaves working -> idle at t=72_000 with NO fresh worker events -> both flush together.
    r = workerChanges(memo, [orch("idle"), worker("w1", "w1:p2", "idle"), worker("w2", "w1:p3", "idle")], [ws], [idea], 72_000);
    memo = r.memo;
    expect(r.events.size).toBe(0);
    sched = idleNoticeEvents(held, r.events, [orch("idle")], [ws], 72_000);
    held = sched.held;
    expect(sched.ready.get("W")?.map((e) => e.ref)).toEqual(["w1:p2", "w1:p3"]);
    expect(held.size).toBe(0);

    // Subsequent refresh sends nothing (no duplicates).
    sched = idleNoticeEvents(held, new Map(), [orch("idle")], [ws], 75_000);
    expect(sched.ready.size).toBe(0);
  });

  it("flushes urgent blocked/stopped events immediately with held events even while orchestrator is working, and flushes blocked orchestrators without holding forever", () => {
    // Urgent worker event flushes held ordinary event while orchestrator is working.
    const heldInit: Batch = new Map([["W", { since: 1000, events: [ev("w1:p2", "finished")] }]]);
    const urgentFresh = new Map([["W", [ev("w1:p3", "blocked")]]]);
    const urgentRes = idleNoticeEvents(heldInit, urgentFresh, [orch("working")], [ws], 2000);
    expect(urgentRes.ready.get("W")?.map((e) => `${e.ref}:${e.kind}`)).toEqual(["w1:p2:finished", "w1:p3:blocked"]);
    expect(urgentRes.held.size).toBe(0);

    // Stopped urgent event also flushes immediately.
    const stoppedRes = idleNoticeEvents(heldInit, new Map([["W", [ev("w1:p4", "stopped")]]]), [orch("working")], [ws], 2000);
    expect(stoppedRes.ready.get("W")?.map((e) => `${e.ref}:${e.kind}`)).toEqual(["w1:p2:finished", "w1:p4:stopped"]);
    expect(stoppedRes.held.size).toBe(0);

    // Blocked orchestrator: flushes to sendWorkerNotice (which logs error and does not type), leaving held empty.
    const blockedOrchRes = idleNoticeEvents(heldInit, new Map(), [orch("blocked")], [ws], 2000);
    expect(blockedOrchRes.ready.get("W")?.map((e) => e.ref)).toEqual(["w1:p2"]);
    expect(blockedOrchRes.held.size).toBe(0);
  });

  it("prunes excluded refs and deduplicates identical events", () => {
    const heldInit: Batch = new Map([
      ["W", { since: 1000, events: [ev("w1:p2", "finished"), ev("w1:p9", "finished")] }],
    ]);
    const fresh = new Map([
      ["W", [ev("w1:p2", "finished"), ev("w1:p3", "finished")]],
    ]);
    const res = idleNoticeEvents(heldInit, fresh, [orch("idle")], [ws], 2000, new Set(["w1:p9"]));
    expect(res.ready.get("W")?.map((e) => e.ref)).toEqual(["w1:p2", "w1:p3"]);
    expect(res.held.size).toBe(0);
  });
});
