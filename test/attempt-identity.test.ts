import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ExecutionStore, ideaScope, type Placement, type DeliveryTarget, type WorkerRef } from "../server/executionStore.ts";

const owner = { workstream: "ws", scope: ideaScope("idea"), agent: "owner", generation: 3 };
const worker = { worker: "worker", session: "session" };
const placement: Placement = { machine: "machine", provider: "codex", pane: "actual", accountKey: "second" };
const outcome = { status: "succeeded", result: "summary" } as const;
let current: DeliveryTarget | null;
let dir: string;
let db: ExecutionStore;
let failure = "";

function open() {
  return new ExecutionStore(join(dir, "profile.db"), {
    now: () => 10, deliveryTarget: () => current,
    hooks: { beforeCommit(op) { if (op === failure) throw Error("injected"); } },
  });
}
beforeEach(() => {
  current = owner;
  failure = "";
  dir = mkdtempSync(join(tmpdir(), "local-attempt-"));
  db = open();
});
afterEach(() => {
  db.close();
  rmSync(dir, { force: true, recursive: true });
});
function queue(key: string) {
  const t = db.submitLocalTask(owner, key, { brief: "check" });
  if (t.kind === "mismatch") throw Error("task mismatch");
  const a = db.queueAttempt({ taskId: t.task.taskId, attemptKey: "initial" });
  if (a.kind !== "queued") throw Error("not queued");
  return a.attempt.attemptId;
}
function start(attemptId: string, w = worker, p = placement) {
  const result = db.beginStart({ attemptId, worker: w, placement: p });
  if (result.kind !== "started") throw Error("not started");
  return result.attempt.worker!;
}

it("writes one verified placement and the start intent in the same transaction", () => {
  const attemptId = queue("a");
  failure = "beginStart";
  expect(() => start(attemptId)).toThrow("injected");
  expect(db.getAttempt(attemptId)).toMatchObject({ state: "queued", worker: null });
  expect(db.latestAssignment(worker.worker)).toBeNull();
  failure = "";
  const confirmed = start(attemptId);
  expect(confirmed).toEqual({ ...worker, assignment: { ...placement, generation: 1 } });
  db.close();
  db = open();
  expect(db.latestAssignment(worker.worker)).toMatchObject({ state: "unknown", worker: confirmed });
  expect(db.openAttempts("ws")).toHaveLength(1);
  expect(db.beginStart({ attemptId, worker: confirmed })).toMatchObject({ mayDispatch: false });
  expect(db.recordResult({ attemptId, worker: confirmed, outcome })).toMatchObject({ kind: "recorded", afterUnknown: true });
  expect(db.openAttempts("ws")).toEqual([]);
});

it("rejects stale owners both before submission and between queue and start", () => {
  const attemptId = queue("a");
  for (const invalid of [null, { ...owner, generation: 4 }, { ...owner, agent: "other" },
    { ...owner, scope: "root" }, { ...owner, workstream: "other" }]) {
    current = invalid;
    expect(() => queue("b")).toThrow("stale assignment owner");
    expect(db.beginStart({ attemptId, worker, placement })).toEqual({ kind: "stale-owner" });
    expect(db.getAttempt(attemptId)?.state).toBe("queued");
  }
  expect(db.getTaskByKey("ws", "b")).toBeNull();
});

it("requires complete placement with a verified Codex account or explicitly non-Codex provider", () => {
  const attemptId = queue("a");
  expect(() => db.beginStart({ attemptId, worker })).toThrow();
  for (const bad of [{ accountKey: null }, { accountKey: "third" }, { machine: "" }, { pane: " " },
    { provider: "agy" }, { provider: "claude" }, { provider: "unknown" }]) {
    expect(() => db.beginStart({ attemptId, worker, placement: { ...placement, ...bad } as Placement })).toThrow();
  }
  expect(start(attemptId, worker, { ...placement, provider: "agy", accountKey: null }).assignment?.provider).toBe("agy");
});

it("excludes unknown workers, their panes and aliases of the same account session", () => {
  const first = queue("a");
  const second = queue("b");
  start(first);
  db.markUnknown({ attemptId: first, reason: "lost acknowledgment" });
  for (const [id, session, pane] of [["worker", "other", "other"], ["other", "other", "actual"], ["other", "session", "other"]] as const) {
    expect(db.beginStart({ attemptId: second, worker: { worker: id, session }, placement: { ...placement, pane } }))
      .toEqual({ kind: "worker-busy" });
  }
  expect(db.openAttempts("ws").map(a => a.attemptId)).toEqual([first, second]);
  const other = start(second, { ...worker, worker: "other" }, { ...placement, pane: "other", accountKey: "primary" });
  expect(other.assignment?.accountKey).toBe("primary");
});

it("never accepts a different generation, account, provider, machine or pane on a warm assignment", () => {
  const first = queue("a");
  const original = start(first);
  db.recordResult({ attemptId: first, worker: original, outcome });
  const attemptId = queue("b");
  const second = start(attemptId);
  expect(second.assignment!.generation).toBeGreaterThan(original.assignment!.generation);
  const bad: WorkerRef[] = [original, worker];
  for (const patch of [{ accountKey: "primary" as const }, { machine: "other" }, { pane: "other" },
    { provider: "claude" as const, accountKey: null }]) {
    bad.push({ ...worker, assignment: { ...second.assignment!, ...patch } });
  }
  for (const wrong of bad) {
    expect(db.markRunning({ attemptId, worker: wrong }).kind).toBe("worker-mismatch");
    expect(db.recordResult({ attemptId, worker: wrong, outcome }).kind).toBe("worker-mismatch");
  }
  expect(db.recordResult({ attemptId, worker: second, outcome }).kind).toBe("recorded");
  expect(db.pendingReceipts()).toHaveLength(2);
  expect(db.latestAssignment(worker.worker)?.attemptId).toBe(attemptId);
});

it("upgrades v2-shaped rows without fabricating a placement or losing claim records", () => {
  const t = db.submitTask({ workstream: owner.workstream, scope: owner.scope, idempotencyKey: "before", payload: "legacy" });
  const a = db.queueAttempt({ taskId: t.task.taskId, attemptKey: "first" });
  if (a.kind !== "queued") throw Error("not queued");
  const id = a.attempt.attemptId;
  db.beginStart({ attemptId: id, worker });
  const r = db.recordResult({ attemptId: id, worker, outcome });
  if (r.kind !== "recorded") throw Error("no result");
  const claim = db.claimReceipt(r.receipt.receiptId, owner);
  if (claim.kind !== "claimed") throw Error("no claim");
  db.close();
  const old = new DatabaseSync(join(dir, "profile.db"));
  try { old.exec("DROP TABLE assignments; PRAGMA user_version=2"); } finally { old.close(); }
  failure = "assignmentSchema";
  expect(() => open()).toThrow("injected");
  failure = "";
  db = open();
  expect(db.getAttempt(id)?.worker).toEqual(worker);
  expect(db.latestAssignment(worker.worker)).toBeNull();
  expect(db.unknownDeliveries()).toMatchObject([{ claimId: claim.claim.claimId }]);
  expect(db.pendingReceipts()).toEqual([]);
  expect(start(queue("new")).assignment?.generation).toBe(1);
});
