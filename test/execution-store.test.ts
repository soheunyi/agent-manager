// Synthetic tests for the standalone execution store. Every file lives in a
// disposable temp directory. Nothing here touches a service, a worker or real data.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExecutionStore, ROOT_SCOPE, attemptIdFor, ideaScope, receiptIdFor, taskIdFor,
  type ExecutionStoreOptions, type OwnerFence, type WorkerFence,
} from "../server/executionStore.ts";

const WS = "ws-synthetic";
let dir: string;
let file: string;
let clock: number;
const stores: ExecutionStore[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "exec-store-"));
  file = path.join(dir, "executions.db");
  clock = 1_000;
});
afterEach(() => {
  for (const s of stores.splice(0)) { try { s.close(); } catch { /* already closed */ } }
  fs.rmSync(dir, { recursive: true, force: true });
});

function open(options: ExecutionStoreOptions = {}): ExecutionStore {
  const s = new ExecutionStore(file, { now: () => ++clock, ...options });
  stores.push(s);
  return s;
}
function owner(s: ExecutionStore, scope: string, name: string, ws = WS): OwnerFence {
  const c = s.claimOwner(ws, scope, name);
  if (c.kind !== "claimed") throw new Error("claim failed");
  return c.fence;
}
function worker(s: ExecutionStore, name = "w1", session = "sess-1", ws = WS): WorkerFence {
  const c = s.claimWorker(ws, name, session);
  if (c.kind !== "claimed") throw new Error("claim failed");
  return c.fence;
}
// A queued attempt for a fresh task in the fence's scope.
function queued(s: ExecutionStore, fence: OwnerFence, key = "k1", attemptKey = "a1") {
  const t = s.submitTask({ workstream: fence.workstream, idempotencyKey: key, payload: { n: key }, owner: fence });
  if (t.kind !== "created") throw new Error("task not created");
  const a = s.queueAttempt({ taskId: t.task.taskId, attemptKey, owner: fence });
  if (a.kind !== "queued") throw new Error("attempt not queued");
  return { task: t.task, attempt: a.attempt };
}
function started(s: ExecutionStore, fence: OwnerFence, w: WorkerFence, key = "k1", attemptKey = "a1") {
  const q = queued(s, fence, key, attemptKey);
  const b = s.beginStart({ attemptId: q.attempt.attemptId, owner: fence, worker: w });
  if (b.kind !== "started") throw new Error("not started");
  return q;
}
// Run store code in a child process that dies with SIGKILL, so no close() or cleanup runs.
function crashChild(body: string, args: unknown) {
  const script = path.join(dir, "child.mjs");
  const lib = path.resolve(import.meta.dirname, "../server/executionStore.ts");
  fs.writeFileSync(script, `
    import { ExecutionStore } from ${JSON.stringify(lib)};
    const a = JSON.parse(process.argv[3]);
    const s = new ExecutionStore(process.argv[2]);
    ${body}
    process.kill(process.pid, "SIGKILL");
  `);
  const r = spawnSync(process.execPath, [script, file, JSON.stringify(args)], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir }, encoding: "utf8",
  });
  expect(r.signal).toBe("SIGKILL");
}

describe("identity and dedupe", () => {
  it("derives stable task, attempt and receipt ids that survive reopen", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const { task, attempt } = queued(s, o);
    expect(task.taskId).toBe(taskIdFor(WS, "k1"));
    expect(attempt.attemptId).toBe(attemptIdFor(task.taskId, "a1"));
    s.close();
    const again = open();
    expect(again.getTaskByKey(WS, "k1")?.taskId).toBe(task.taskId);
    expect(again.getAttempt(attempt.attemptId)?.attemptKey).toBe("a1");
    expect(receiptIdFor(attempt.attemptId)).toBe(receiptIdFor(attempt.attemptId));
  });

  it("dedupes by workstream and idempotency key, ignoring key order in the payload", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const first = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { a: 1, b: [1, { c: 2, d: 3 }] }, owner: o });
    const dup = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { b: [1, { d: 3, c: 2 }], a: 1 }, owner: o });
    expect(first.kind).toBe("created");
    expect(dup.kind).toBe("duplicate");
    if (first.kind === "created" && dup.kind === "duplicate") expect(dup.task.taskId).toBe(first.task.taskId);
    // The same key in another workstream is another task.
    const o2 = owner(s, ROOT_SCOPE, "own", "ws-other");
    const other = s.submitTask({ workstream: "ws-other", idempotencyKey: "k", payload: { a: 1 }, owner: o2 });
    expect(other.kind).toBe("created");
    if (first.kind === "created" && other.kind === "created") expect(other.task.taskId).not.toBe(first.task.taskId);
  });

  it("detects conflicting reuse of a key, keeps the original and replays idempotently", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { v: 1 }, owner: o });
    const c1 = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { v: 2 }, owner: o });
    const c2 = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { v: 2 }, owner: o });
    expect(c1.kind).toBe("conflict");
    if (c1.kind !== "conflict" || c2.kind !== "conflict") throw new Error("expected conflict");
    expect(c1.conflict).toBe("payload-mismatch");
    expect(c2.conflictId).toBe(c1.conflictId);
    expect(c1.task.payload).toEqual({ v: 1 });
    expect(s.getTaskByKey(WS, "k")?.payload).toEqual({ v: 1 });
    expect(s.listConflicts(WS)).toHaveLength(1);
    expect(s.listConflicts(WS)[0]).toMatchObject({ conflictId: c1.conflictId, kind: "payload-mismatch", incoming: { v: 2 }, taskId: c1.task.taskId });
    // A different conflicting payload is a second, separate record; the task never changes.
    const c3 = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { v: 3 }, owner: o });
    expect(c3.kind).toBe("conflict");
    expect(s.listConflicts(WS)).toHaveLength(2);
    expect(s.getTaskByKey(WS, "k")?.payload).toEqual({ v: 1 });
  });

  it("treats the same key from another scope as a conflict, not a duplicate", () => {
    const s = open();
    const a = owner(s, ideaScope("A"), "chat-a");
    const b = owner(s, ideaScope("B"), "chat-b");
    s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { v: 1 }, owner: a });
    const r = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: { v: 1 }, owner: b });
    expect(r.kind).toBe("conflict");
    if (r.kind === "conflict") expect(r.conflict).toBe("scope-mismatch");
    expect(s.getTaskByKey(WS, "k")?.scope).toBe(ideaScope("A"));
  });

  it("rejects values that are not plain JSON", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const bad = (payload: unknown) => () => s.submitTask({ workstream: WS, idempotencyKey: "x", payload: payload as never, owner: o });
    expect(bad(undefined)).toThrow(TypeError);
    expect(bad({ n: Number.NaN })).toThrow(TypeError);
    expect(bad(new Date())).toThrow(TypeError);
    expect(bad({ f: () => 1 })).toThrow(TypeError);
    expect(bad("x".repeat(300_000))).toThrow(RangeError);
    expect(s.getTaskByKey(WS, "x")).toBeNull();
  });
});

describe("owner fences per scope", () => {
  it("keeps parallel Ideas in one workstream independent", () => {
    const s = open();
    const a = owner(s, ideaScope("A"), "chat-a");
    const b = owner(s, ideaScope("B"), "chat-b");
    const root = owner(s, ROOT_SCOPE, "coord");
    expect([a.generation, b.generation, root.generation]).toEqual([1, 1, 1]);
    const ta = queued(s, a, "ka");
    const tb = queued(s, b, "kb");
    const tr = queued(s, root, "kr");
    expect(ta.task.scope).toBe(ideaScope("A"));
    expect(tb.task.scope).toBe(ideaScope("B"));
    // An Idea owner cannot act on another scope's task, even with a live fence.
    expect(s.queueAttempt({ taskId: tb.task.taskId, attemptKey: "x", owner: a })).toMatchObject({ kind: "stale-owner" });
    expect(s.queueAttempt({ taskId: tr.task.taskId, attemptKey: "x", owner: a })).toMatchObject({ kind: "stale-owner" });
    expect(s.submitTask({ workstream: WS, idempotencyKey: "zz", payload: 1, owner: b }).kind).toBe("created");
  });

  it("fences only the replaced Idea and leaves other Ideas and root working", () => {
    const s = open();
    const a = owner(s, ideaScope("A"), "chat-a");
    const b = owner(s, ideaScope("B"), "chat-b");
    const root = owner(s, ROOT_SCOPE, "coord");
    const w = worker(s);
    const ta = queued(s, a, "ka");
    const rep = s.replaceOwner({ expected: a, owner: "chat-a2" });
    if (rep.kind !== "replaced") throw new Error("not replaced");
    expect(rep.fence).toMatchObject({ scope: ideaScope("A"), owner: "chat-a2", generation: 2 });
    // Old Idea A fence is stale for every owner operation.
    expect(s.submitTask({ workstream: WS, idempotencyKey: "n", payload: 1, owner: a })).toMatchObject({ kind: "stale-owner" });
    expect(s.beginStart({ attemptId: ta.attempt.attemptId, owner: a, worker: w })).toMatchObject({ kind: "stale-owner" });
    expect(s.abandonAttempt({ attemptId: ta.attempt.attemptId, owner: a, reason: "x" })).toMatchObject({ kind: "stale-owner" });
    // B and root are unchanged.
    expect(s.ownerEpoch(WS, ideaScope("B"))).toEqual(b);
    expect(s.ownerEpoch(WS, ROOT_SCOPE)).toEqual(root);
    expect(queued(s, b, "kb").attempt.state).toBe("queued");
    expect(queued(s, root, "kr").attempt.state).toBe("queued");
    // The new A owner continues the existing task.
    expect(s.beginStart({ attemptId: ta.attempt.attemptId, owner: rep.fence, worker: w })).toMatchObject({ kind: "started", mayDispatch: true });
  });

  it("never lets an untrusted request take a scope", () => {
    const s = open();
    const a = owner(s, ideaScope("A"), "chat-a");
    // A different holder claiming an occupied scope is refused and changes nothing.
    expect(s.claimOwner(WS, ideaScope("A"), "intruder")).toEqual({ kind: "held", current: a });
    expect(s.ownerEpoch(WS, ideaScope("A"))).toEqual(a);
    // Guessing the generation or the holder does not produce a valid fence.
    const forged: OwnerFence[] = [{ ...a, owner: "intruder" }, { ...a, generation: 2 }, { ...a, scope: ROOT_SCOPE }, { ...a, workstream: "other" }];
    for (const f of forged) expect(s.submitTask({ workstream: WS, idempotencyKey: "f", payload: 1, owner: f }).kind).toBe("stale-owner");
    // Replacement needs the exact current fence.
    expect(s.replaceOwner({ expected: { ...a, owner: "intruder" }, owner: "intruder" })).toMatchObject({ kind: "stale-owner" });
    expect(s.replaceOwner({ expected: { ...a, generation: 9 }, owner: "intruder" })).toMatchObject({ kind: "stale-owner" });
    expect(s.ownerEpoch(WS, ideaScope("A"))).toEqual(a);
    // The old fence stays stale after a legitimate replacement, and cannot replace again.
    const rep = s.replaceOwner({ expected: a, owner: "chat-a2" });
    expect(rep.kind).toBe("replaced");
    expect(s.replaceOwner({ expected: a, owner: "chat-a3" })).toMatchObject({ kind: "stale-owner" });
    expect(s.ownerEpoch(WS, ideaScope("A"))?.owner).toBe("chat-a2");
    // Re-claiming by the same holder is idempotent and keeps the generation.
    expect(s.claimOwner(WS, ideaScope("A"), "chat-a2")).toMatchObject({ kind: "claimed", fence: { generation: 2 } });
    expect(() => s.claimOwner(WS, "everyone", "x")).toThrow(TypeError);
    expect(() => s.claimOwner(WS, "idea:", "x")).toThrow(TypeError);
  });

  it("does not let a worker session be taken over by claiming", () => {
    const s = open();
    const w = worker(s, "w1", "sess-1");
    expect(s.claimWorker(WS, "w1", "sess-2")).toEqual({ kind: "held", current: w });
    expect(s.replaceWorkerSession({ workstream: WS, expected: { ...w, generation: 5 }, session: "sess-2" })).toMatchObject({ kind: "stale-worker" });
    expect(s.workerEpoch(WS, "w1")).toEqual(w);
  });

  it("keeps worker epochs for different workers independent", () => {
    const s = open();
    const w1 = worker(s, "w1", "s1");
    const w2 = worker(s, "w2", "s2");
    s.replaceWorkerSession({ workstream: WS, expected: w1, session: "s1b" });
    expect(s.workerEpoch(WS, "w2")).toEqual(w2);
  });
});

describe("queue and start", () => {
  it("allows one open attempt per task and dedupes by attemptKey", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const { task, attempt } = queued(s, o);
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a1", owner: o })).toMatchObject({ kind: "duplicate", attempt: { attemptId: attempt.attemptId } });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "blocked", reason: "attempt-open" });
    expect(s.queueAttempt({ taskId: "nope", attemptKey: "a2", owner: o })).toEqual({ kind: "not-found" });
  });

  it("issues mayDispatch once and never reissues, even on replay", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { attempt } = queued(s, o);
    const first = s.beginStart({ attemptId: attempt.attemptId, owner: o, worker: w });
    expect(first).toMatchObject({ kind: "started", mayDispatch: true, attempt: { state: "starting", worker: w } });
    const replay = s.beginStart({ attemptId: attempt.attemptId, owner: o, worker: w });
    expect(replay).toMatchObject({ kind: "already-started", mayDispatch: false });
    // A second worker may not take a started attempt.
    const w2 = worker(s, "w2", "s2");
    expect(s.beginStart({ attemptId: attempt.attemptId, owner: o, worker: w2 })).toEqual({ kind: "invalid-state", state: "starting" });
  });

  it("rejects a stale worker generation at start", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    s.replaceWorkerSession({ workstream: WS, expected: w, session: "sess-2" });
    const { attempt } = queued(s, o);
    expect(s.beginStart({ attemptId: attempt.attemptId, owner: o, worker: w })).toMatchObject({ kind: "stale-worker" });
    expect(s.getAttempt(attempt.attemptId)?.state).toBe("queued");
  });

  it("acknowledges with markRunning only for the bound worker", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { attempt } = started(s, o, w);
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: { ...w, session: "other" } })).toEqual({ kind: "fence-mismatch" });
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: w })).toMatchObject({ kind: "running" });
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: w })).toMatchObject({ kind: "running" });
  });
});

describe("unknown and recovery", () => {
  it("turns a crash between intent and acknowledgement into unknown, never a restart", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = queued(s, o);
    s.close();
    crashChild(`const r = s.beginStart({ attemptId: a.id, owner: a.o, worker: a.w }); if (r.kind !== "started") process.exit(3);`, { id: attempt.attemptId, o, w });
    const re = open();
    expect(re.recovered.attempts).toEqual([attempt.attemptId]);
    expect(re.getAttempt(attempt.attemptId)).toMatchObject({ state: "unknown", reason: "crash-recovery" });
    // Not resubmittable: no second start, no new attempt, even with the same fences.
    expect(re.beginStart({ attemptId: attempt.attemptId, owner: o, worker: w })).toMatchObject({ kind: "already-started", mayDispatch: false });
    expect(re.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "blocked", reason: "attempt-open" });
    expect(re.queueAttempt({ taskId: task.taskId, attemptKey: "a1", owner: o })).toMatchObject({ kind: "duplicate", attempt: { state: "unknown" } });
  });

  it("keeps a running attempt running across a clean reopen", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { attempt } = started(s, o, w);
    s.markRunning({ attemptId: attempt.attemptId, worker: w });
    s.close();
    const re = open();
    expect(re.recovered).toEqual({ attempts: [], receipts: [] });
    expect(re.getAttempt(attempt.attemptId)?.state).toBe("running");
  });

  it("marks attempts of a replaced worker session unknown, then recovers by its outcome", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { attempt } = started(s, o, w);
    s.markRunning({ attemptId: attempt.attemptId, worker: w });
    const rep = s.replaceWorkerSession({ workstream: WS, expected: w, session: "sess-2" });
    if (rep.kind !== "replaced") throw new Error("not replaced");
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "unknown", reason: "worker-session-changed" });
    // A report from the new session does not match the bound session.
    expect(s.recordOutcome({ attemptId: attempt.attemptId, worker: rep.fence, outcome: { status: "succeeded", result: "x" } })).toEqual({ kind: "fence-mismatch" });
    // The session that ran it can still report: that is evidence.
    const r = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "x" } });
    expect(r).toMatchObject({ kind: "recorded", recoveredFromUnknown: true, attempt: { state: "succeeded" } });
  });

  it("marks a manual unknown, and only after abandon allows a new attemptKey", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    expect(s.markUnknown({ attemptId: attempt.attemptId, owner: o, reason: "lost ack" })).toMatchObject({ kind: "unknown" });
    expect(s.markUnknown({ attemptId: attempt.attemptId, owner: o, reason: "lost ack" })).toMatchObject({ kind: "unknown" });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "blocked" });
    expect(s.abandonAttempt({ attemptId: attempt.attemptId, owner: o, reason: "operator confirmed not run" })).toMatchObject({ kind: "abandoned", duplicate: false });
    expect(s.abandonAttempt({ attemptId: attempt.attemptId, owner: o, reason: "again" })).toMatchObject({ kind: "abandoned", duplicate: true });
    const next = s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o });
    expect(next).toMatchObject({ kind: "queued", attempt: { number: 2 } });
    // A running attempt cannot be abandoned.
    const t2 = queued(s, o, "k2");
    s.beginStart({ attemptId: t2.attempt.attemptId, owner: o, worker: w });
    expect(s.abandonAttempt({ attemptId: t2.attempt.attemptId, owner: o, reason: "x" })).toEqual({ kind: "invalid-state", state: "starting" });
  });

  it("allows a new attempt after a definite failure but not after success", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "failed", result: "boom" } });
    const a2 = s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o });
    if (a2.kind !== "queued") throw new Error("expected queued");
    s.beginStart({ attemptId: a2.attempt.attemptId, owner: o, worker: w });
    s.recordOutcome({ attemptId: a2.attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "ok" } });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a3", owner: o })).toMatchObject({ kind: "blocked", reason: "task-succeeded" });
  });
});

describe("outcomes", () => {
  it("records state, result and receipt together and replays duplicates without a new receipt", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    const out = { status: "succeeded" as const, result: { z: 1, a: [1, 2] } };
    const r = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: out });
    if (r.kind !== "recorded") throw new Error("expected recorded");
    expect(r.receipt).toMatchObject({ receiptId: receiptIdFor(attempt.attemptId), kind: "attempt-result", state: "pending", scope: ROOT_SCOPE });
    expect(r.attempt.outcome).toMatchObject({ status: "succeeded", result: out.result });
    const dup = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: { a: [1, 2], z: 1 } } });
    expect(dup).toMatchObject({ kind: "duplicate" });
    expect(s.receipts(task.taskId)).toHaveLength(1);
  });

  it("rejects outcomes from the wrong worker fence and for an unstarted attempt", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const q = queued(s, o);
    expect(s.recordOutcome({ attemptId: q.attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "fence-mismatch" });
    s.beginStart({ attemptId: q.attempt.attemptId, owner: o, worker: w });
    for (const bad of [{ ...w, generation: 7 }, { ...w, session: "x" }, { ...w, worker: "w9" }])
      expect(s.recordOutcome({ attemptId: q.attempt.attemptId, worker: bad, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "fence-mismatch" });
    expect(s.recordOutcome({ attemptId: "nope", worker: w, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "not-found" });
    expect(s.getAttempt(q.attempt.attemptId)?.state).toBe("starting");
    expect(s.pendingReceipts()).toHaveLength(0);
    expect(() => s.recordOutcome({ attemptId: q.attempt.attemptId, worker: w, outcome: { status: "maybe" as never, result: 1 } })).toThrow(TypeError);
  });

  it("opens a manual conflict for a different second outcome and keeps the first", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "A" } });
    const c = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "failed", result: "B" } });
    const c2 = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "failed", result: "B" } });
    if (c.kind !== "conflict" || c2.kind !== "conflict") throw new Error("expected conflict");
    expect(c2.conflictId).toBe(c.conflictId);
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "succeeded", outcome: { result: "A" } });
    expect(s.listConflicts(WS)).toHaveLength(1);
    expect(s.listConflicts(WS)[0]).toMatchObject({ kind: "outcome-mismatch", attemptId: attempt.attemptId, incoming: { status: "failed", result: "B" } });
    expect(s.receipts(task.taskId)).toHaveLength(1);
    // The first outcome is final: more conflicting evidence never changes it.
    s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "failed", result: "C" } });
    expect(s.listConflicts(WS)).toHaveLength(2);
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "succeeded", outcome: { result: "A" } });
    expect(s.receipts(task.taskId)).toHaveLength(1);
  });

  it("records a late outcome after abandon as evidence only", () => {
    const s = open();
    const o = owner(s, ideaScope("A"), "chat-a");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    s.markUnknown({ attemptId: attempt.attemptId, owner: o, reason: "lost" });
    s.abandonAttempt({ attemptId: attempt.attemptId, owner: o, reason: "gave up" });
    const late = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "late" } });
    const late2 = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "late" } });
    if (late.kind !== "late" || late2.kind !== "late") throw new Error("expected late");
    expect(late2.conflictId).toBe(late.conflictId);
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "abandoned", outcome: null });
    expect(s.receipts(task.taskId)).toHaveLength(0);
    expect(s.listConflicts(WS, ideaScope("A"))).toHaveLength(1);
    expect(s.listConflicts(WS, ideaScope("A"))[0]).toMatchObject({ conflictId: late.conflictId, kind: "late-outcome", incoming: { status: "succeeded", result: "late" } });
    expect(s.listConflicts(WS, ideaScope("B"))).toHaveLength(0);
    // No later step turns the evidence into a result: the attempt stays abandoned, no receipt exists,
    // and the task can still run a new attempt.
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "abandoned", outcome: null });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "queued" });
    expect(s.pendingReceipts()).toHaveLength(0);
  });

  it("replays duplicate and late outcomes after a reopen without duplicating receipts", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    const out = { status: "succeeded" as const, result: [1, 2, 3] };
    s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: out });
    const before = s.receipts(task.taskId);
    s.close();
    const re = open();
    expect(re.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: out })).toMatchObject({ kind: "duplicate" });
    expect(re.receipts(task.taskId)).toEqual(before);
    expect(re.pendingReceipts()).toEqual(before);
  });
});

describe("atomicity", () => {
  it("rolls back state, result and receipt when the commit step fails", () => {
    let fail = true;
    const s = open({ hooks: { beforeCommit: op => { if (fail && op === "recordOutcome") throw new Error("injected"); } } });
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    expect(() => s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } })).toThrow("injected");
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "starting", outcome: null });
    expect(s.receipts(task.taskId)).toHaveLength(0);
    fail = false;
    expect(s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } })).toMatchObject({ kind: "recorded" });
  });

  it("rolls back the result when the outbox insert itself fails", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TRIGGER block_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'outbox down'); END;");
    expect(() => s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } })).toThrow(/outbox down/);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM results").get()).toEqual({ n: 0 });
    expect(s.getAttempt(attempt.attemptId)?.state).toBe("starting");
    raw.exec("DROP TRIGGER block_outbox");
    raw.close();
    expect(s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } })).toMatchObject({ kind: "recorded" });
    expect(s.receipts(task.taskId)).toHaveLength(1);
  });

  it("rolls back a task creation and a start on commit failure", () => {
    const failing = new Set<string>();
    const s = open({ hooks: { beforeCommit: op => { if (failing.has(op)) throw new Error("injected"); } } });
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    failing.add("submitTask");
    expect(() => s.submitTask({ workstream: WS, idempotencyKey: "k", payload: 1, owner: o })).toThrow("injected");
    expect(s.getTaskByKey(WS, "k")).toBeNull();
    failing.clear();
    const q = queued(s, o);
    failing.add("beginStart");
    expect(() => s.beginStart({ attemptId: q.attempt.attemptId, owner: o, worker: w })).toThrow("injected");
    expect(s.getAttempt(q.attempt.attemptId)?.state).toBe("queued");
    failing.clear();
    // After the failed start the intent is not recorded, so a retry is the first start.
    expect(s.beginStart({ attemptId: q.attempt.attemptId, owner: o, worker: w })).toMatchObject({ kind: "started", mayDispatch: true });
  });

  it("serializes writers on one file (a second connection sees committed state)", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const second = open();
    expect(second.ownerEpoch(WS, ROOT_SCOPE)).toEqual(o);
    expect(second.submitTask({ workstream: WS, idempotencyKey: "k", payload: 1, owner: o }).kind).toBe("created");
    expect(s.submitTask({ workstream: WS, idempotencyKey: "k", payload: 1, owner: o }).kind).toBe("duplicate");
  });
});

describe("outbox and delivery claims", () => {
  function receipt(s: ExecutionStore, o: OwnerFence, w: WorkerFence, key = "k1") {
    const { attempt } = started(s, o, w, key, `a-${key}`);
    const r = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: key } });
    if (r.kind !== "recorded") throw new Error("not recorded");
    return r.receipt;
  }

  it("requires a durable claim before delivery and issues mayDeliver once", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const r = receipt(s, o, w);
    expect(s.pendingReceipts().map(x => x.receiptId)).toEqual([r.receiptId]);
    // Delivery cannot be acknowledged without a claim.
    expect(s.markReceiptDelivered({ receiptId: r.receiptId, owner: o })).toEqual({ kind: "invalid-state", state: "pending" });
    const c = s.claimReceipt({ receiptId: r.receiptId, owner: o });
    expect(c).toMatchObject({ kind: "claimed", mayDeliver: true, receipt: { state: "claimed", claims: 1 } });
    expect(s.pendingReceipts()).toHaveLength(0);
    expect(s.claimReceipt({ receiptId: r.receiptId, owner: o })).toMatchObject({ kind: "not-claimable", mayDeliver: false, state: "claimed" });
    expect(s.markReceiptDelivered({ receiptId: r.receiptId, owner: o })).toMatchObject({ kind: "delivered", alreadyDelivered: false });
    expect(s.markReceiptDelivered({ receiptId: r.receiptId, owner: o })).toMatchObject({ kind: "delivered", alreadyDelivered: true });
    expect(s.claimReceipt({ receiptId: r.receiptId, owner: o })).toMatchObject({ kind: "not-claimable", mayDeliver: false, state: "delivered" });
    expect(s.claimReceipt({ receiptId: "nope", owner: o })).toEqual({ kind: "not-found" });
  });

  it("turns a crash after the claim into unknown delivery, never pending", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const r = receipt(s, o, w);
    s.close();
    crashChild(`const c = s.claimReceipt({ receiptId: a.id, owner: a.o }); if (c.kind !== "claimed") process.exit(3);`, { id: r.receiptId, o });
    const re = open();
    expect(re.recovered.receipts).toEqual([r.receiptId]);
    expect(re.pendingReceipts()).toHaveLength(0);
    expect(re.unknownReceipts(WS).map(x => x.receiptId)).toEqual([r.receiptId]);
    expect(re.claimReceipt({ receiptId: r.receiptId, owner: o })).toMatchObject({ kind: "not-claimable", mayDeliver: false, state: "unknown" });
    // Manual evidence: delivered.
    expect(re.resolveReceipt({ receiptId: r.receiptId, owner: o, resolution: "delivered" })).toMatchObject({ kind: "resolved", receipt: { state: "delivered" } });
    expect(re.resolveReceipt({ receiptId: r.receiptId, owner: o, resolution: "delivered" })).toEqual({ kind: "invalid-state", state: "delivered" });
  });

  it("redelivers only after a manual not-delivered decision, with a second claim", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const r = receipt(s, o, w);
    s.claimReceipt({ receiptId: r.receiptId, owner: o });
    expect(s.markReceiptUnknown({ receiptId: r.receiptId, owner: o, reason: "timeout" })).toMatchObject({ kind: "unknown", receipt: { reason: "timeout" } });
    expect(s.markReceiptUnknown({ receiptId: r.receiptId, owner: o, reason: "timeout" })).toMatchObject({ kind: "unknown" });
    expect(s.pendingReceipts()).toHaveLength(0);
    expect(s.resolveReceipt({ receiptId: r.receiptId, owner: o, resolution: "not-delivered" })).toMatchObject({ kind: "resolved", receipt: { state: "pending" } });
    expect(s.claimReceipt({ receiptId: r.receiptId, owner: o })).toMatchObject({ kind: "claimed", mayDeliver: true, receipt: { claims: 2 } });
    // A pending receipt cannot be marked unknown or resolved.
    const r2 = receipt(s, o, w, "k2");
    expect(s.markReceiptUnknown({ receiptId: r2.receiptId, owner: o, reason: "x" })).toEqual({ kind: "invalid-state", state: "pending" });
    expect(s.resolveReceipt({ receiptId: r2.receiptId, owner: o, resolution: "delivered" })).toEqual({ kind: "invalid-state", state: "pending" });
  });

  it("replays pending receipts in order after a reopen with identical ids", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const r1 = receipt(s, o, w, "k1");
    const r2 = receipt(s, o, w, "k2");
    const r3 = receipt(s, o, w, "k3");
    s.claimReceipt({ receiptId: r1.receiptId, owner: o });
    s.markReceiptDelivered({ receiptId: r1.receiptId, owner: o });
    s.close();
    const re = open();
    expect(re.pendingReceipts().map(x => x.receiptId)).toEqual([r2.receiptId, r3.receiptId]);
    expect(re.pendingReceipts(1)).toHaveLength(1);
    expect(re.pendingReceipts()[0]?.payload).toEqual(r2.payload);
    re.close();
    expect(open().pendingReceipts().map(x => x.receiptId)).toEqual([r2.receiptId, r3.receiptId]);
  });

  it("fences receipt operations per scope and makes a replaced scope's claims unknown only", () => {
    const s = open();
    const a = owner(s, ideaScope("A"), "chat-a");
    const b = owner(s, ideaScope("B"), "chat-b");
    const w = worker(s);
    const ra = receipt(s, a, w, "ka");
    const rb = receipt(s, b, w, "kb");
    expect(s.claimReceipt({ receiptId: ra.receiptId, owner: b })).toMatchObject({ kind: "stale-owner" });
    s.claimReceipt({ receiptId: ra.receiptId, owner: a });
    s.claimReceipt({ receiptId: rb.receiptId, owner: b });
    const rep = s.replaceOwner({ expected: a, owner: "chat-a2" });
    if (rep.kind !== "replaced") throw new Error("not replaced");
    expect(s.unknownReceipts(WS, ideaScope("A")).map(x => x.receiptId)).toEqual([ra.receiptId]);
    expect(s.unknownReceipts(WS, ideaScope("B"))).toHaveLength(0);
    expect(s.markReceiptDelivered({ receiptId: rb.receiptId, owner: b })).toMatchObject({ kind: "delivered", alreadyDelivered: false });
    expect(s.markReceiptDelivered({ receiptId: ra.receiptId, owner: a })).toMatchObject({ kind: "stale-owner" });
    expect(s.resolveReceipt({ receiptId: ra.receiptId, owner: rep.fence, resolution: "delivered" })).toMatchObject({ kind: "resolved" });
  });

  it("rolls back a claim that fails to commit", () => {
    let fail = false;
    const s = open({ hooks: { beforeCommit: op => { if (fail && op === "claimReceipt") throw new Error("injected"); } } });
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const r = receipt(s, o, w);
    fail = true;
    expect(() => s.claimReceipt({ receiptId: r.receiptId, owner: o })).toThrow("injected");
    // The claim is not durable, so the caller must not deliver, and the receipt is still pending.
    expect(s.pendingReceipts().map(x => x.receiptId)).toEqual([r.receiptId]);
  });
});

describe("the private file", () => {
  it("creates an owner-only file and refuses an unsafe one", () => {
    open().close();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    fs.chmodSync(file, 0o644);
    expect(() => new ExecutionStore(file)).toThrow("Unsafe execution store file");
    fs.chmodSync(file, 0o600);
    const link = path.join(dir, "link.db");
    fs.symlinkSync(file, link);
    expect(() => new ExecutionStore(link)).toThrow("Unsafe execution store file");
  });

  it("refuses a newer schema version", () => {
    open().close();
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA user_version=9");
    raw.close();
    expect(() => new ExecutionStore(file)).toThrow("Unsupported execution store version");
  });
});

describe("evidence-only conflicts and input boundaries", () => {
  it("has no operation that resolves or adopts a conflict", () => {
    const s = open() as unknown as Record<string, unknown>;
    for (const name of ["resolveConflict", "openConflicts", "getConflict", "adoptOutcome"]) expect(s[name]).toBeUndefined();
  });

  it("keeps the first outcome immutable and never emits a corrected receipt", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "failed", result: "A" } });
    for (const result of ["B", "A2", "B"]) s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result } });
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "failed", outcome: { status: "failed", result: "A" } });
    expect(s.receipts(task.taskId).map(r => r.kind)).toEqual(["attempt-result"]);
    // Two distinct conflicting results, the repeat deduplicated.
    expect(s.listConflicts(WS)).toHaveLength(2);
    // Evidence is append-only: it survives reopen unchanged and adds no receipt.
    const before = s.listConflicts(WS);
    s.close();
    const re = open();
    expect(re.listConflicts(WS)).toEqual(before);
    expect(re.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "B" } })).toMatchObject({ kind: "conflict" });
    expect(re.listConflicts(WS)).toEqual(before);
    expect(re.receipts(task.taskId)).toHaveLength(1);
  });

  it("does not let a second attempt's task state depend on conflict evidence", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt: a1 } = started(s, o, w);
    s.markUnknown({ attemptId: a1.attemptId, owner: o, reason: "lost" });
    s.abandonAttempt({ attemptId: a1.attemptId, owner: o, reason: "gave up" });
    s.recordOutcome({ attemptId: a1.attemptId, worker: w, outcome: { status: "succeeded", result: "late" } });
    const q2 = s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o });
    if (q2.kind !== "queued") throw new Error("expected queued");
    s.beginStart({ attemptId: q2.attempt.attemptId, owner: o, worker: w });
    s.recordOutcome({ attemptId: q2.attempt.attemptId, worker: w, outcome: { status: "succeeded", result: "second" } });
    expect(s.listAttempts(task.taskId).filter(a => a.state === "succeeded")).toHaveLength(1);
    expect(s.receipts(task.taskId).map(r => r.attemptId)).toEqual([q2.attempt.attemptId]);
  });

  it("abandons a queued attempt that never started and allows a new attemptKey", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = queued(s, o);
    expect(s.abandonAttempt({ attemptId: attempt.attemptId, owner: o, reason: "cancelled before start" })).toMatchObject({ kind: "abandoned", duplicate: false, attempt: { state: "abandoned", worker: null } });
    expect(s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "fence-mismatch" });
    expect(s.beginStart({ attemptId: attempt.attemptId, owner: o, worker: w })).toEqual({ kind: "invalid-state", state: "abandoned" });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "queued", attempt: { number: 2 } });
  });

  it("returns scope-mismatch for a payload near the size limit", () => {
    const s = open();
    const a = owner(s, ideaScope("A"), "chat-a");
    const b = owner(s, ideaScope("B"), "chat-b");
    const big = "x".repeat(262_130);
    expect(s.submitTask({ workstream: WS, idempotencyKey: "k", payload: big, owner: a }).kind).toBe("created");
    const r = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: big, owner: b });
    expect(r).toMatchObject({ kind: "conflict", conflict: "scope-mismatch" });
    const again = s.submitTask({ workstream: WS, idempotencyKey: "k", payload: big, owner: b });
    if (r.kind !== "conflict" || again.kind !== "conflict") throw new Error("expected conflict");
    expect(again.conflictId).toBe(r.conflictId);
    expect(s.listConflicts(WS, ideaScope("A"))).toHaveLength(1);
  });

  it("rejects NUL in identity parts so ids cannot collide", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    expect(taskIdFor("a\0b", "c")).toBe(taskIdFor("a", "b\0c")); // the raw hash would collide
    const submit = (workstream: string, idempotencyKey: string) => () => s.submitTask({ workstream, idempotencyKey, payload: 1, owner: o });
    expect(submit(WS, "b\0c")).toThrow(TypeError);
    expect(submit("a\0b", "c")).toThrow(TypeError);
    expect(() => s.claimOwner(WS, ROOT_SCOPE, "x\0y")).toThrow(TypeError);
    expect(() => s.claimOwner("w\0s", ROOT_SCOPE, "x")).toThrow(TypeError);
    expect(() => s.claimWorker(WS, "w\0", "s")).toThrow(TypeError);
    expect(() => s.claimWorker(WS, "w", "s\0")).toThrow(TypeError);
    const { task } = queued(s, o);
    expect(() => s.queueAttempt({ taskId: task.taskId, attemptKey: "a\0", owner: o })).toThrow(TypeError);
    expect(s.getTaskByKey(WS, "b\0c")).toBeNull();
  });

  it("rejects sparse arrays instead of storing unreadable JSON", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    expect(() => s.submitTask({ workstream: WS, idempotencyKey: "sp", payload: sparse as never, owner: o })).toThrow(TypeError);
    expect(() => s.submitTask({ workstream: WS, idempotencyKey: "sp", payload: { nested: [[], new Array(2)] } as never, owner: o })).toThrow(TypeError);
    expect(s.getTaskByKey(WS, "sp")).toBeNull();
    const { attempt } = started(s, o, w);
    expect(() => s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: sparse as never } })).toThrow(TypeError);
    expect(s.getAttempt(attempt.attemptId)?.state).toBe("starting");
    // Dense arrays, including empty and null items, still round-trip.
    expect(s.submitTask({ workstream: WS, idempotencyKey: "dense", payload: [1, null, []], owner: o }).kind).toBe("created");
    expect(s.getTaskByKey(WS, "dense")?.payload).toEqual([1, null, []]);
  });

  it("answers a malformed or mismatched fence with stale-owner, never a throw or a wrong epoch", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const other = owner(s, ROOT_SCOPE, "other-own", "ws-other");
    // A fence for another workstream: current reports the target workstream's epoch, not the fence's.
    expect(s.submitTask({ workstream: WS, idempotencyKey: "k", payload: 1, owner: other })).toEqual({ kind: "stale-owner", current: o });
    for (const bad of ["", "a\0b"]) {
      const fence = { ...o, workstream: bad };
      expect(s.submitTask({ workstream: WS, idempotencyKey: "k", payload: 1, owner: fence })).toEqual({ kind: "stale-owner", current: o });
    }
    const junk = { workstream: WS, scope: 7, owner: null, generation: "x" } as unknown as OwnerFence;
    expect(s.submitTask({ workstream: WS, idempotencyKey: "k", payload: 1, owner: junk })).toEqual({ kind: "stale-owner", current: null });
    const { task, attempt } = queued(s, o);
    const w = worker(s);
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "x", owner: junk })).toEqual({ kind: "stale-owner", current: o });
    expect(s.beginStart({ attemptId: attempt.attemptId, owner: junk, worker: w })).toEqual({ kind: "stale-owner", current: o });
    expect(s.replaceOwner({ expected: junk, owner: "x" })).toEqual({ kind: "stale-owner", current: null });
    const junkWorker = { worker: "", session: 5, generation: 1 } as unknown as WorkerFence;
    expect(s.beginStart({ attemptId: attempt.attemptId, owner: o, worker: junkWorker })).toMatchObject({ kind: "stale-worker", current: null });
    expect(s.replaceWorkerSession({ workstream: WS, expected: junkWorker, session: "s" })).toEqual({ kind: "stale-worker", current: null });
    expect(s.getAttempt(attempt.attemptId)?.state).toBe("queued");
    expect(s.getTaskByKey(WS, "k")).toBeNull();
  });
});

describe("retained edge paths", () => {
  it("lets evidence of delivery move an unknown receipt straight to delivered", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { attempt } = started(s, o, w);
    const r = s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "succeeded", result: 1 } });
    if (r.kind !== "recorded") throw new Error("not recorded");
    s.claimReceipt({ receiptId: r.receipt.receiptId, owner: o });
    s.markReceiptUnknown({ receiptId: r.receipt.receiptId, owner: o, reason: "timeout" });
    expect(s.markReceiptDelivered({ receiptId: r.receipt.receiptId, owner: o })).toMatchObject({ kind: "delivered", alreadyDelivered: false, receipt: { state: "delivered", reason: null } });
    expect(s.pendingReceipts()).toHaveLength(0);
    expect(s.unknownReceipts(WS)).toHaveLength(0);
  });

  it("moves a starting attempt to unknown when its worker session is replaced", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    expect(s.getAttempt(attempt.attemptId)?.state).toBe("starting");
    expect(s.replaceWorkerSession({ workstream: WS, expected: w, session: "sess-2" })).toMatchObject({ kind: "replaced" });
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "unknown", reason: "worker-session-changed" });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "blocked", reason: "attempt-open", attempt: { state: "unknown" } });
  });

  it("keeps an unknown attempt blocking a new attempt until the owner abandons it", () => {
    const s = open();
    const o = owner(s, ROOT_SCOPE, "own");
    const w = worker(s);
    const { task, attempt } = started(s, o, w);
    s.markUnknown({ attemptId: attempt.attemptId, owner: o, reason: "lost" });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2", owner: o })).toMatchObject({ kind: "blocked", reason: "attempt-open" });
    // Evidence from the bound session recovers it without a resubmission.
    expect(s.recordOutcome({ attemptId: attempt.attemptId, worker: w, outcome: { status: "failed", result: "x" } })).toMatchObject({ kind: "recorded", recoveredFromUnknown: true });
  });
});
