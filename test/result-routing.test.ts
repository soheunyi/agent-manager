import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExecutionStore, ideaScope, receiptIdFor, type DeliveryTarget } from "../server/executionStore.ts";
import { forwardResults, type Completion, type DeliveryHost, type Report } from "../server/resultRouting.ts";

const ws = "test";
const owner = { workstream: ws, scope: ideaScope("a"), agent: "first", generation: 1 };
const second = { ...owner, agent: "replacement", generation: 2 };
const batch = { batch: "one", size: 3 };
let current: DeliveryTarget | null;
let db: ExecutionStore;
let dir: string;
let fault: string;

function open() {
  return new ExecutionStore(join(dir, "profile.db"), {
    deliveryTarget: () => current,
    hooks: { beforeCommit(op) { if (op === fault) throw Error("fault"); } },
  });
}
beforeEach(() => {
  current = owner;
  fault = "";
  dir = mkdtempSync(join(tmpdir(), "result-"));
  db = open();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
function queue(key: string, completion: Completion, actor = owner) {
  const { task } = db.submitLocalTask(actor, key, { request: { idea: "a" }, completion });
  const a = db.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
  if (a.kind !== "queued" && a.kind !== "duplicate") throw Error("not queued");
  return a.attempt.attemptId;
}
function finish(id: string, status: "succeeded" | "failed" = "succeeded") {
  const a = db.beginStart({ attemptId: id, worker: { worker: "worker", session: "session" },
    placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
  if (a.kind !== "started") throw Error("not started");
  const outcome = { status, result: "report for " + id };
  const result = db.recordResult({ attemptId: id, worker: a.attempt.worker!, outcome });
  if (result.kind !== "recorded") throw Error("not recorded");
  return result.receipt.receiptId;
}
function fixture() {
  return { current: vi.fn(() => current),
    send: vi.fn(async (_target: Readonly<DeliveryTarget>, _report: Report) => true) } satisfies DeliveryHost;
}

it("reserves independent results immediately without waiting for other assignments or delayed acknowledgments", async () => {
  const h = fixture();
  const first = queue("a", "individual");
  const next = queue("b", "individual");
  const open = queue("c", "individual");
  finish(next);
  finish(first);
  let resume!: (v: boolean) => void;
  h.send.mockImplementationOnce(() => new Promise(r => { resume = r; }));
  const run = forwardResults(db, ws, h);
  expect(h.send.mock.calls.map(([, report]) => report.results[0]?.attemptId)).toEqual([next, first]);
  expect(db.getAttempt(open)?.state).toBe("queued");
  expect(await forwardResults(db, ws, h)).toEqual({ accepted: 0, unknown: 0 });
  resume(true);
  expect(await run).toEqual({ accepted: 2, unknown: 0 });
  expect(h.send).toHaveBeenCalledTimes(2);
});

it("records 100 quiet successes without even resolving a recipient and never suppresses a failure", async () => {
  const h = fixture();
  for (let i = 0; i < 100; i++) {
    const id = finish(queue(String(i), "record-only"));
    expect(db.claimReceipt(id, owner).kind).toBe("unavailable");
    expect(db.claimReport(id, owner)).toBeNull();
  }
  await forwardResults(db, ws, h);
  expect(h.current).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
  const failed = finish(queue("f", "record-only"), "failed");
  db.close();
  db = open();
  expect(await forwardResults(db, ws, h)).toEqual({ accepted: 1, unknown: 0 });
  expect(h.send.mock.calls[0]?.[1].results[0]?.receiptId).toBe(failed);
  expect(db.pendingReceipts(200)).toHaveLength(100);
  expect(db.localCandidates(ws)).toEqual([]);
});

it("sends one mixed summary only when every member is final, including queued cancellation", async () => {
  const h = fixture();
  const a = queue("a", batch);
  const b = queue("b", batch);
  const id = finish(a);
  expect(db.claimReceipt(id, owner).kind).toBe("unavailable");
  await forwardResults(db, ws, h);
  expect(h.send).not.toHaveBeenCalled();
  expect(() => queue("c", { ...batch, size: 4 })).toThrow(/inconsistent/);
  const c = queue("c", batch);
  expect(() => queue("extra", batch)).toThrow(/Closed/);
  expect(queue("a", batch)).toBe(a);
  finish(b, "failed");
  await forwardResults(db, ws, h);
  expect(h.send).not.toHaveBeenCalled();
  expect(h.current).not.toHaveBeenCalled();
  db.abandonAttempt({ attemptId: c, reason: "cancelled" });
  await Promise.all([forwardResults(db, ws, h), forwardResults(db, ws, h)]);
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.send.mock.calls[0]?.[1]).toMatchObject({ batch: "one", cancelled: [c],
    results: [{ attemptId: a, payload: { status: "succeeded" } }, { attemptId: b, payload: { status: "failed" } }] });
  expect(db.pendingReceipts()).toEqual([]);
});

it("preserves original batch membership across replacement, with delivery only to the current owner", async () => {
  const h = fixture();
  const original = finish(queue("original", { ...batch, size: 1 }));
  current = null;
  await forwardResults(db, ws, h);
  expect(h.send).not.toHaveBeenCalled();
  current = second;
  finish(queue("other", batch, second));
  expect(db.claimReport(original, owner)).toBeNull();
  await forwardResults(db, "other", h);
  expect(h.send).not.toHaveBeenCalled();
  await forwardResults(db, ws, h);
  expect(h.send).toHaveBeenCalledTimes(1);
  expect(h.send.mock.calls[0]?.[0]).toEqual(second);
  expect(h.send.mock.calls[0]?.[1].results.map(r => r.receiptId)).toEqual([original]);
  expect(db.localCandidates(ws)).toHaveLength(0);
  expect(db.pendingReceipts()).toHaveLength(1);
});

it("never sends across scope or to an owner replaced after reservation", async () => {
  const h = fixture();
  const id = finish(queue("a", "individual"));
  h.current.mockReturnValueOnce({ ...owner, scope: ideaScope("b") });
  await forwardResults(db, ws, h);
  expect(db.deliveryHistory(id)).toHaveLength(0);
  h.current.mockReturnValueOnce(owner).mockReturnValueOnce(second);
  expect(await forwardResults(db, ws, h)).toEqual({ accepted: 0, unknown: 1 });
  expect(h.send).not.toHaveBeenCalled();
  expect(db.unknownDeliveries()).toHaveLength(1);
});

it.each(["claimReport", "finishReport"])("recovers atomic batch state after %s failure", async op => {
  const h = fixture();
  const ids = ["a", "b", "c"].map(key => finish(queue(key, batch)));
  fault = op;
  await expect(forwardResults(db, ws, h)).rejects.toThrow("fault");
  db.close();
  db = open();
  fault = "";
  const sent = op === "finishReport";
  expect(db.unknownDeliveries().map(c => c.receiptId)).toEqual(sent ? ids : []);
  expect(db.localCandidates(ws)).toHaveLength(sent ? 0 : 1);
  await forwardResults(db, ws, h);
  expect(h.send).toHaveBeenCalledTimes(1);
});

it("does not retry a partially reconciled batch after a lost acknowledgment", async () => {
  const h = fixture();
  h.send.mockRejectedValueOnce(new Error("timeout"));
  const ids = ["a", "b", "c"].map(key => finish(queue(key, batch)));
  expect(await forwardResults(db, ws, h)).toEqual({ accepted: 0, unknown: 1 });
  for (const id of ids) {
    await forwardResults(db, ws, h);
    expect(h.send).toHaveBeenCalledTimes(1);
    const claim = db.deliveryHistory(id)[0]!;
    db.resolveDelivery(id, claim.claimId, "absent", "fixture verified no delivery possible");
  }
  await forwardResults(db, ws, h);
  expect(h.send).toHaveBeenCalledTimes(2);
  expect(db.unknownDeliveries()).toEqual([]);
});

it("does not treat an unknown attempt as a cancellation", async () => {
  const h = fixture();
  finish(queue("a", batch));
  finish(queue("b", batch));
  const c = queue("c", batch);
  db.beginStart({ attemptId: c, worker: { worker: "worker", session: "session" },
    placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
  db.close();
  db = open();
  expect(db.getAttempt(c)?.state).toBe("unknown");
  await forwardResults(db, ws, h);
  expect(h.send).not.toHaveBeenCalled();
  expect(db.deliveryHistory(receiptIdFor(c))).toEqual([]);
});

it("keeps an abandoned execution distinct from a queued cancellation", async () => {
  const h = fixture();
  finish(queue("a", batch));
  const b = queue("b", batch);
  db.abandonAttempt({ attemptId: b, reason: "cancelled" });
  const c = queue("c", batch);
  db.beginStart({ attemptId: c, worker: { worker: "worker", session: "session" },
    placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
  db.markUnknown({ attemptId: c, reason: "no reply" });
  db.abandonAttempt({ attemptId: c, reason: "operator closed" });
  await forwardResults(db, ws, h);
  expect(h.send.mock.calls[0]?.[1]).toMatchObject({ batch: "one", cancelled: [b], abandonedAfterStart: [c] });
});

it("finishes other claims when one lookup fails", async () => {
  const h = fixture();
  h.current.mockImplementationOnce(() => { throw Error("lookup failure"); });
  const first = finish(queue("first", "individual"));
  finish(queue("second", "individual"));
  await expect(forwardResults(db, ws, h)).rejects.toThrow("lookup failure");
  expect(db.localCandidates(ws)).toEqual([{ scope: owner.scope, receiptId: first }]);
  expect(h.send).toHaveBeenCalledTimes(1);
});

it.each(["silent", null, false, { batch: " ", size: 2 }, { batch: "b", size: 1.5 }])
("rejects malformed local completion %# before writing", input => {
  expect(() => queue("a", input as Completion)).toThrow("Invalid completion");
  expect(db.getTaskByKey(ws, "a")).toBeNull();
});
