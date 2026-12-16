// Synthetic tests for the standalone execution store. Every file lives in a
// disposable temp directory. Nothing here touches a service, a worker or real data.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ExecutionStore, ROOT_SCOPE, attemptIdFor, ideaScope, receiptIdFor, taskIdFor,
  type ExecutionStoreOptions, type Json, type WorkerRef,
} from "../server/executionStore.ts";

const WS = "ws-synthetic";
const W1: WorkerRef = { worker: "w1", session: "sess-1" };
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
  vi.restoreAllMocks();
  for (const s of stores.splice(0)) { try { s.close(); } catch { /* already closed */ } }
  fs.rmSync(dir, { recursive: true, force: true });
});

function open(options: ExecutionStoreOptions = {}): ExecutionStore {
  const s = new ExecutionStore(file, { now: () => ++clock, ...options });
  stores.push(s);
  return s;
}
function raw(): DatabaseSync { return new DatabaseSync(file); }
function count(table: string): number {
  const db = raw();
  try { return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n); } finally { db.close(); }
}
function queued(s: ExecutionStore, key = "k1", attemptKey = "a1", scope = ROOT_SCOPE) {
  const t = s.submitTask({ workstream: WS, scope, idempotencyKey: key, payload: { n: key } });
  if (t.kind !== "created") throw new Error("task not created");
  const a = s.queueAttempt({ taskId: t.task.taskId, attemptKey });
  if (a.kind !== "queued") throw new Error("attempt not queued");
  return { task: t.task, attempt: a.attempt };
}
function started(s: ExecutionStore, key = "k1", attemptKey = "a1", worker = W1) {
  const q = queued(s, key, attemptKey);
  const b = s.beginStart({ attemptId: q.attempt.attemptId, worker });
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

describe("task records", () => {
  it("derives stable task, attempt and receipt ids that survive reopen", () => {
    const s = open();
    const { task, attempt } = queued(s);
    expect(task.taskId).toBe(taskIdFor(WS, "k1"));
    expect(attempt.attemptId).toBe(attemptIdFor(task.taskId, "a1"));
    expect(receiptIdFor(attempt.attemptId)).toMatch(/^rcp_[0-9a-f]{32}$/);
    s.close();
    const again = open();
    expect(again.getTaskByKey(WS, "k1")).toEqual(task);
    expect(again.getTask(task.taskId)?.payload).toEqual({ n: "k1" });
    expect(again.getAttempt(attempt.attemptId)).toEqual(attempt);
  });

  it("dedupes by workstream and key, ignoring key order in the payload", () => {
    const s = open();
    const first = s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: { a: 1, b: [1, { c: 2, d: 3 }] } });
    const dup = s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: { b: [1, { d: 3, c: 2 }], a: 1 } });
    expect(first.kind).toBe("created");
    expect(dup).toEqual({ kind: "duplicate", task: first.task });
    const other = s.submitTask({ workstream: "ws-other", scope: ROOT_SCOPE, idempotencyKey: "k", payload: { a: 1 } });
    expect(other.kind).toBe("created");
    expect(other.task.taskId).not.toBe(first.task.taskId);
    expect(count("tasks")).toBe(2);
  });

  it("returns a mismatch for a reused key and keeps the stored task unchanged", () => {
    const s = open();
    const scope = ideaScope("i1");
    const first = s.submitTask({ workstream: WS, scope, idempotencyKey: "k", payload: { v: 1 } });
    const payload = s.submitTask({ workstream: WS, scope, idempotencyKey: "k", payload: { v: 2 } });
    const otherScope = s.submitTask({ workstream: WS, scope: ideaScope("i2"), idempotencyKey: "k", payload: { v: 1 } });
    expect(payload).toEqual({ kind: "mismatch", reason: "payload-mismatch", task: first.task });
    expect(otherScope).toEqual({ kind: "mismatch", reason: "scope-mismatch", task: first.task });
    expect(s.getTaskByKey(WS, "k")).toEqual(first.task);
    expect(count("tasks")).toBe(1);
  });

  it("bounds the combined idea scope at the scope length limit", () => {
    const s = open();
    const longest = ideaScope("x".repeat(507));
    expect(longest).toHaveLength(512);
    expect(s.submitTask({ workstream: WS, scope: longest, idempotencyKey: "k", payload: 1 })).toMatchObject({ kind: "created", task: { scope: longest } });
    expect(() => ideaScope("x".repeat(508))).toThrow(TypeError);
    expect(() => s.submitTask({ workstream: WS, scope: `idea:${"x".repeat(508)}`, idempotencyKey: "k2", payload: 1 })).toThrow(TypeError);
    expect(count("tasks")).toBe(1);
  });

  it("rejects malformed identity parts and payloads before writing", () => {
    const s = open();
    const bad: Array<() => unknown> = [
      () => s.submitTask({ workstream: "", scope: ROOT_SCOPE, idempotencyKey: "k", payload: 1 }),
      () => s.submitTask({ workstream: "a\0b", scope: ROOT_SCOPE, idempotencyKey: "k", payload: 1 }),
      () => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k\0", payload: 1 }),
      () => s.submitTask({ workstream: WS, scope: "idea:", idempotencyKey: "k", payload: 1 }),
      () => s.submitTask({ workstream: WS, scope: "elsewhere", idempotencyKey: "k", payload: 1 }),
      () => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: Number.NaN }),
      // eslint-disable-next-line no-sparse-arrays
      () => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: [1, , 3] as Json }),
      () => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: new Date() as unknown as Json }),
      () => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: "x".repeat(256 * 1024) }),
      () => ideaScope(""),
    ];
    for (const call of bad) expect(call).toThrow();
    let deep: Json = 1;
    for (let i = 0; i < 40; i++) deep = [deep];
    expect(() => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k", payload: deep })).toThrow(/too deep/);
    expect(count("tasks")).toBe(0);
  });
});

describe("attempt records", () => {
  it("allows one open attempt per task and none after a success", () => {
    const s = open();
    const { task, attempt } = started(s);
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a1" })).toMatchObject({ kind: "duplicate", attempt: { attemptId: attempt.attemptId } });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2" })).toMatchObject({ kind: "blocked", reason: "attempt-open" });
    expect(s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } }).kind).toBe("recorded");
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a2" })).toMatchObject({ kind: "blocked", reason: "task-succeeded", attempt: { attemptId: attempt.attemptId } });
    expect(s.queueAttempt({ taskId: "tsk_missing", attemptKey: "a3" })).toEqual({ kind: "not-found" });
    expect(s.listAttempts(task.taskId)).toHaveLength(1);
  });

  it("allows a new attempt after a failure or an abandon, numbered in order", () => {
    const s = open();
    const { task, attempt } = started(s);
    s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "failed", result: "boom" } });
    const second = s.queueAttempt({ taskId: task.taskId, attemptKey: "a2" });
    expect(second).toMatchObject({ kind: "queued", attempt: { number: 2, state: "queued" } });
    if (second.kind !== "queued") throw new Error("not queued");
    expect(s.abandonAttempt({ attemptId: second.attempt.attemptId, reason: "operator" })).toMatchObject({ kind: "abandoned", duplicate: false });
    expect(s.queueAttempt({ taskId: task.taskId, attemptKey: "a3" })).toMatchObject({ kind: "queued", attempt: { number: 3 } });
    expect(s.listAttempts(task.taskId).map(a => a.state)).toEqual(["failed", "abandoned", "queued"]);
  });

  it("returns mayDispatch exactly once and binds the starting worker", () => {
    const s = open();
    const { attempt } = queued(s);
    const first = s.beginStart({ attemptId: attempt.attemptId, worker: W1 });
    expect(first).toMatchObject({ kind: "started", mayDispatch: true, attempt: { state: "starting", worker: W1 } });
    expect(s.beginStart({ attemptId: attempt.attemptId, worker: W1 })).toMatchObject({ kind: "already-started", mayDispatch: false });
    expect(s.beginStart({ attemptId: attempt.attemptId, worker: { worker: "w2", session: "s" } })).toEqual({ kind: "invalid-state", state: "starting" });
    expect(s.beginStart({ attemptId: attempt.attemptId, worker: { worker: "w1", session: "other" } })).toEqual({ kind: "invalid-state", state: "starting" });
    expect(s.beginStart({ attemptId: "att_missing", worker: W1 })).toEqual({ kind: "not-found" });
    expect(() => s.beginStart({ attemptId: attempt.attemptId, worker: { worker: "", session: "s" } })).toThrow(TypeError);
    expect(() => s.beginStart({ attemptId: attempt.attemptId, worker: null as unknown as WorkerRef })).toThrow(TypeError);
    expect(s.getAttempt(attempt.attemptId)?.worker).toEqual(W1);
  });

  it("marks running only for the bound worker and only from starting", () => {
    const s = open();
    const { attempt } = started(s);
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: { worker: "w1", session: "other" } })).toEqual({ kind: "worker-mismatch" });
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: W1 })).toMatchObject({ kind: "running", attempt: { state: "running" } });
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: W1 })).toMatchObject({ kind: "running" });
    const other = queued(s, "k2");
    expect(s.markRunning({ attemptId: other.attempt.attemptId, worker: W1 })).toEqual({ kind: "worker-mismatch" });
    s.markUnknown({ attemptId: attempt.attemptId, reason: "lost" });
    expect(s.markRunning({ attemptId: attempt.attemptId, worker: W1 })).toEqual({ kind: "invalid-state", state: "unknown" });
    expect(s.markRunning({ attemptId: "att_missing", worker: W1 })).toEqual({ kind: "not-found" });
  });

  it("moves only started attempts to unknown and only queued or unknown ones to abandoned", () => {
    const s = open();
    const q = queued(s);
    expect(s.markUnknown({ attemptId: q.attempt.attemptId, reason: "x" })).toEqual({ kind: "invalid-state", state: "queued" });
    expect(s.abandonAttempt({ attemptId: q.attempt.attemptId, reason: "x" })).toMatchObject({ kind: "abandoned", duplicate: false });
    expect(s.abandonAttempt({ attemptId: q.attempt.attemptId, reason: "x" })).toMatchObject({ kind: "abandoned", duplicate: true });

    const r = started(s, "k2");
    expect(s.abandonAttempt({ attemptId: r.attempt.attemptId, reason: "x" })).toEqual({ kind: "invalid-state", state: "starting" });
    expect(s.markUnknown({ attemptId: r.attempt.attemptId, reason: "ack lost" })).toMatchObject({ kind: "unknown", attempt: { state: "unknown", reason: "ack lost" } });
    expect(s.markUnknown({ attemptId: r.attempt.attemptId, reason: "again" })).toMatchObject({ kind: "unknown", attempt: { reason: "ack lost" } });
    // An unknown attempt keeps the task blocked until a result or an abandon.
    expect(s.queueAttempt({ taskId: r.task.taskId, attemptKey: "a2" })).toMatchObject({ kind: "blocked", reason: "attempt-open" });
    expect(s.abandonAttempt({ attemptId: r.attempt.attemptId, reason: "operator" })).toMatchObject({ kind: "abandoned" });

    const done = started(s, "k3");
    s.recordResult({ attemptId: done.attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: null } });
    expect(s.markUnknown({ attemptId: done.attempt.attemptId, reason: "x" })).toEqual({ kind: "invalid-state", state: "succeeded" });
    expect(s.abandonAttempt({ attemptId: done.attempt.attemptId, reason: "x" })).toEqual({ kind: "invalid-state", state: "succeeded" });
    expect(s.markUnknown({ attemptId: "att_missing", reason: "x" })).toEqual({ kind: "not-found" });
    expect(s.abandonAttempt({ attemptId: "att_missing", reason: "x" })).toEqual({ kind: "not-found" });
    expect(() => s.markUnknown({ attemptId: done.attempt.attemptId, reason: "" })).toThrow(TypeError);
  });
});

describe("first result and pending receipt", () => {
  it("writes the result, the attempt state and one pending receipt together", () => {
    const s = open();
    const { task, attempt } = started(s);
    s.markRunning({ attemptId: attempt.attemptId, worker: W1 });
    const r = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: { b: 2, a: [1] } } });
    if (r.kind !== "recorded") throw new Error(`expected recorded, got ${r.kind}`);
    expect(r.afterUnknown).toBe(false);
    expect(r.attempt).toMatchObject({ state: "succeeded", result: { status: "succeeded", result: { a: [1], b: 2 } } });
    expect(r.receipt).toMatchObject({
      receiptId: receiptIdFor(attempt.attemptId), workstream: WS, scope: ROOT_SCOPE, taskId: task.taskId,
      attemptId: attempt.attemptId, kind: "attempt-result", state: "pending",
      payload: { status: "succeeded", digest: r.attempt.result!.digest, result: { a: [1], b: 2 } },
    });
    expect(s.pendingReceipts()).toEqual([r.receipt]);
    expect(s.receipts(task.taskId)).toEqual([r.receipt]);
    expect([count("results"), count("outbox")]).toEqual([1, 1]);
  });

  it("keeps the first result: a replay is a duplicate and a different result writes nothing", () => {
    const s = open();
    const { attempt } = started(s);
    const first = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: { v: 1 } } });
    if (first.kind !== "recorded") throw new Error("not recorded");
    const replay = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: { v: 1 } } });
    expect(replay).toEqual({ kind: "duplicate", attempt: first.attempt, receipt: first.receipt });
    const otherValue = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: { v: 2 } } });
    const otherStatus = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "failed", result: { v: 1 } } });
    expect(otherValue).toEqual({ kind: "result-mismatch", attempt: first.attempt });
    expect(otherStatus).toEqual({ kind: "result-mismatch", attempt: first.attempt });
    expect(s.getAttempt(attempt.attemptId)).toEqual(first.attempt);
    expect([count("results"), count("outbox")]).toEqual([1, 1]);
  });

  it("refuses to update or delete a stored result at the database level", () => {
    const s = open();
    const { attempt } = started(s);
    s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } });
    const db = raw();
    try {
      expect(() => db.prepare("UPDATE results SET result='2'").run()).toThrow(/immutable/);
      expect(() => db.prepare("DELETE FROM results").run()).toThrow(/immutable/);
      expect(() => db.prepare("INSERT INTO results(attempt_id,status,digest,result,recorded_at) VALUES(?,?,?,?,?)").run(attempt.attemptId, "failed", "d", "0", 1)).toThrow();
      expect(() => db.prepare("INSERT INTO outbox(receipt_id,workstream,scope,task_id,attempt_id,kind,state,payload,created_at) SELECT 'x',workstream,scope,task_id,attempt_id,kind,'delivered',payload,1 FROM outbox").run()).toThrow();
    } finally { db.close(); }
    expect(s.getAttempt(attempt.attemptId)?.result?.result).toBe(1);
  });

  it("accepts the bound worker only, even when that session is reported again later", () => {
    const s = open();
    const { attempt } = started(s);
    for (const worker of [{ worker: "w2", session: "sess-1" }, { worker: "w1", session: "sess-2" }])
      expect(s.recordResult({ attemptId: attempt.attemptId, worker, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "worker-mismatch" });
    const notStarted = queued(s, "k2");
    expect(s.recordResult({ attemptId: notStarted.attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "worker-mismatch" });
    expect(s.recordResult({ attemptId: "att_missing", worker: W1, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "not-found" });
    expect([count("results"), count("outbox")]).toEqual([0, 0]);
  });

  it("records the first result of an unknown attempt as evidence", () => {
    const s = open();
    const { task, attempt } = started(s);
    s.markUnknown({ attemptId: attempt.attemptId, reason: "ack lost" });
    const r = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "failed", result: "late" } });
    expect(r).toMatchObject({ kind: "recorded", afterUnknown: true, attempt: { state: "failed", reason: "result-after-unknown" } });
    expect(s.receipts(task.taskId)).toHaveLength(1);
  });

  it("writes nothing for a result after an abandon, so a later attempt is unaffected", () => {
    const s = open();
    const { task, attempt } = started(s);
    s.markUnknown({ attemptId: attempt.attemptId, reason: "ack lost" });
    const abandoned = s.abandonAttempt({ attemptId: attempt.attemptId, reason: "operator" });
    if (abandoned.kind !== "abandoned") throw new Error("not abandoned");
    const second = s.queueAttempt({ taskId: task.taskId, attemptKey: "a2" });
    if (second.kind !== "queued") throw new Error("not queued");
    s.beginStart({ attemptId: second.attempt.attemptId, worker: { worker: "w2", session: "s2" } });
    const late = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } });
    expect(late).toEqual({ kind: "late", attempt: abandoned.attempt });
    expect(s.getAttempt(attempt.attemptId)).toEqual(abandoned.attempt);
    expect(s.getAttempt(second.attempt.attemptId)?.state).toBe("starting");
    expect([count("results"), count("outbox")]).toEqual([0, 0]);
  });

  it("rejects a result for a queued attempt and malformed outcomes", () => {
    const s = open();
    const { attempt } = queued(s);
    const db = raw();
    // A queued attempt never has a bound worker through the API; bind one to reach the state check.
    try { db.prepare("UPDATE attempts SET worker='w1', worker_session='sess-1' WHERE attempt_id=?").run(attempt.attemptId); } finally { db.close(); }
    expect(s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } })).toEqual({ kind: "invalid-state", state: "queued" });
    const r = started(s, "k2");
    const bad: unknown[] = [
      { status: "done", result: 1 }, { status: "succeeded", result: Number.POSITIVE_INFINITY }, null, undefined,
    ];
    for (const outcome of bad)
      expect(() => s.recordResult({ attemptId: r.attempt.attemptId, worker: W1, outcome: outcome as never })).toThrow();
    expect([count("results"), count("outbox")]).toEqual([0, 0]);
  });

  it("rolls back the result and attempt state when the receipt write fails", () => {
    const s = open();
    const { attempt } = started(s);
    const db = raw();
    try { db.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'injected outbox failure'); END;"); } finally { db.close(); }
    expect(() => s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } })).toThrow(/injected outbox failure/);
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "starting", result: null });
    expect([count("results"), count("outbox")]).toEqual([0, 0]);
    const fix = raw();
    try { fix.exec("DROP TRIGGER fail_outbox"); } finally { fix.close(); }
    expect(s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } }).kind).toBe("recorded");
    expect([count("results"), count("outbox")]).toEqual([1, 1]);
  });

  it("rolls back every write when a commit fails", () => {
    let failOn = "";
    const s = open({ hooks: { beforeCommit: op => { if (op === failOn) throw new Error(`injected ${op}`); } } });
    failOn = "submitTask";
    expect(() => s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "k1", payload: 1 })).toThrow(/injected/);
    expect(count("tasks")).toBe(0);
    failOn = "";
    const { attempt } = started(s);
    failOn = "recordResult";
    expect(() => s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } })).toThrow(/injected/);
    expect(s.getAttempt(attempt.attemptId)).toMatchObject({ state: "starting", result: null });
    expect([count("results"), count("outbox")]).toEqual([0, 0]);
    failOn = "beginStart";
    const other = queued(s, "k2");
    expect(() => s.beginStart({ attemptId: other.attempt.attemptId, worker: W1 })).toThrow(/injected/);
    expect(s.getAttempt(other.attempt.attemptId)).toMatchObject({ state: "queued", worker: null });
  });

  it("records a result at the depth limit with its receipt, and rejects one level deeper", () => {
    const nest = (levels: number): Json => { let v: Json = "leaf"; for (let i = 0; i < levels; i++) v = [v]; return v; };
    const s = open();
    // The leaf of nest(32) is at depth 32, the deepest value a task payload accepts.
    expect(s.submitTask({ workstream: WS, scope: ROOT_SCOPE, idempotencyKey: "deep", payload: nest(32) }).kind).toBe("created");
    const { task, attempt } = started(s);
    const r = s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: nest(32) } });
    if (r.kind !== "recorded") throw new Error(`expected recorded, got ${r.kind}`);
    expect(r.attempt.result?.result).toEqual(nest(32));
    expect(r.receipt.payload).toEqual({ status: "succeeded", digest: r.attempt.result!.digest, result: nest(32) });
    expect(s.receipts(task.taskId)).toEqual([r.receipt]);
    const other = started(s, "k2");
    expect(() => s.recordResult({ attemptId: other.attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: nest(33) } })).toThrow(/too deep/);
    expect(s.getAttempt(other.attempt.attemptId)).toMatchObject({ state: "starting", result: null });
    expect([count("results"), count("outbox")]).toEqual([1, 1]);
  });

  it("lists pending receipts in write order, with a limit", () => {
    const s = open();
    const ids: string[] = [];
    for (const key of ["k1", "k2", "k3"]) {
      const { attempt } = started(s, key);
      s.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: key } });
      ids.push(receiptIdFor(attempt.attemptId));
    }
    expect(s.pendingReceipts().map(r => r.receiptId)).toEqual(ids);
    expect(s.pendingReceipts(2).map(r => r.receiptId)).toEqual(ids.slice(0, 2));
    expect(() => s.pendingReceipts(0)).toThrow(RangeError);
  });
});

describe("crash recovery", () => {
  it("moves a starting attempt to unknown after a crash and never re-dispatches it", () => {
    const s = open();
    const { attempt } = queued(s);
    s.close();
    crashChild(`s.beginStart({ attemptId: a.attemptId, worker: a.worker });`, { attemptId: attempt.attemptId, worker: W1 });
    const again = open();
    expect(again.recovered).toEqual([attempt.attemptId]);
    expect(again.getAttempt(attempt.attemptId)).toMatchObject({ state: "unknown", reason: "crash-recovery", worker: W1 });
    expect(again.beginStart({ attemptId: attempt.attemptId, worker: W1 })).toMatchObject({ kind: "already-started", mayDispatch: false });
    expect(again.recordResult({ attemptId: attempt.attemptId, worker: W1, outcome: { status: "succeeded", result: 1 } })).toMatchObject({ kind: "recorded", afterUnknown: true });
  });

  it("keeps running attempts running and a recorded result after a crash", () => {
    const s = open();
    const running = started(s, "k1");
    s.markRunning({ attemptId: running.attempt.attemptId, worker: W1 });
    const done = queued(s, "k2");
    s.close();
    crashChild(`
      s.beginStart({ attemptId: a.done, worker: a.worker });
      s.recordResult({ attemptId: a.done, worker: a.worker, outcome: { status: "succeeded", result: "ok" } });
    `, { done: done.attempt.attemptId, worker: W1 });
    const again = open();
    expect(again.recovered).toEqual([]);
    expect(again.getAttempt(running.attempt.attemptId)?.state).toBe("running");
    expect(again.getAttempt(done.attempt.attemptId)).toMatchObject({ state: "succeeded", result: { result: "ok" } });
    expect(again.pendingReceipts().map(r => r.attemptId)).toEqual([done.attempt.attemptId]);
  });
});

describe("store file and initialization", () => {
  it("creates an owner-only file and refuses unsafe files", () => {
    open().close();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const loose = path.join(dir, "loose.db");
    fs.writeFileSync(loose, "");
    fs.chmodSync(loose, 0o644);
    expect(() => new ExecutionStore(loose)).toThrow(/Unsafe/);
    const link = path.join(dir, "link.db");
    fs.symlinkSync(file, link);
    expect(() => new ExecutionStore(link)).toThrow(/Unsafe/);
    const hard = path.join(dir, "hard.db");
    fs.linkSync(file, hard);
    expect(() => new ExecutionStore(hard)).toThrow(/Unsafe/);
  });

  it("refuses an unsafe pre-existing sidecar before opening the database", () => {
    open().close();
    const outside = path.join(dir, "outside");
    fs.writeFileSync(outside, "", { mode: 0o600 });
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecar = file + suffix;
      const cases: Array<() => void> = [
        () => fs.symlinkSync(outside, sidecar),
        () => fs.linkSync(outside, sidecar),
        () => { fs.writeFileSync(sidecar, ""); fs.chmodSync(sidecar, 0o644); },
        () => fs.mkdirSync(sidecar),
      ];
      for (const make of cases) {
        make();
        const close = vi.spyOn(DatabaseSync.prototype, "close");
        expect(() => new ExecutionStore(file)).toThrow(/Unsafe/);
        // The check runs before the database opens, so there is nothing to close.
        expect(close).not.toHaveBeenCalled();
        close.mockRestore();
        fs.rmSync(sidecar, { recursive: true, force: true });
      }
    }
    // An owner-only sidecar is accepted.
    fs.writeFileSync(file + "-journal", "", { mode: 0o600 });
    expect(open().recovered).toEqual([]);
  });

  it("leaves a rejected database unchanged, without WAL or sidecars", () => {
    for (const version of [2, 3, 4, -1]) {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
      const db = raw();
      try { db.exec(`CREATE TABLE foreign_data(x); INSERT INTO foreign_data VALUES (1); PRAGMA user_version=${version};`); } finally { db.close(); }
      fs.chmodSync(file, 0o600);
      const before = fs.readFileSync(file);
      expect(() => new ExecutionStore(file)).toThrow(/Unsupported execution store version/);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      for (const suffix of ["-journal", "-wal", "-shm"]) expect(fs.existsSync(file + suffix)).toBe(false);
      const check = raw();
      try { expect((check.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("delete"); } finally { check.close(); }
    }
  });

  it("refuses a schema version that is too high or negative and closes the database", () => {
    for (const version of [99, 4, -1]) {
      fs.rmSync(file, { force: true });
      open().close();
      const db = raw();
      try { db.exec(`PRAGMA user_version=${version}`); } finally { db.close(); }
      const close = vi.spyOn(DatabaseSync.prototype, "close");
      expect(() => new ExecutionStore(file)).toThrow(/Unsupported execution store version/);
      expect(close).toHaveBeenCalledTimes(1);
      close.mockRestore();
    }
    // A negative version on a file without tables is refused too, and no schema is created.
    fs.rmSync(file, { force: true });
    const db = raw();
    try { db.exec("PRAGMA user_version=-1"); } finally { db.close(); }
    fs.chmodSync(file, 0o600);
    expect(() => new ExecutionStore(file)).toThrow(/Unsupported execution store version/);
    const check = raw();
    try { expect(check.prepare("SELECT name FROM sqlite_master").all()).toEqual([]); } finally { check.close(); }
  });

  it("closes the database and leaves no partial schema when schema creation fails", () => {
    const db = raw();
    try { db.exec("CREATE TABLE results(x)"); } finally { db.close(); }
    fs.chmodSync(file, 0o600);
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    expect(() => new ExecutionStore(file)).toThrow(/already exists/);
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
    const check = raw();
    try {
      expect(Number((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version)).toBe(0);
      expect(check.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => (r as { name: string }).name)).toEqual(["results"]);
    } finally { check.close(); }
  });

  it("closes the database when recovery fails, and a later open recovers", () => {
    const s = open();
    const { attempt } = started(s);
    s.close();
    // Simulate a crash with the attempt still starting.
    const db = raw();
    try { db.prepare("UPDATE attempts SET state='starting' WHERE attempt_id=?").run(attempt.attemptId); } finally { db.close(); }
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    expect(() => new ExecutionStore(file, { hooks: { beforeCommit: op => { if (op === "recover") throw new Error("injected recover"); } } })).toThrow(/injected recover/);
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
    const again = open();
    expect(again.recovered).toEqual([attempt.attemptId]);
    expect(again.getAttempt(attempt.attemptId)?.state).toBe("unknown");
  });
});
