import { afterEach, expect, it } from "vitest";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import type { Completion } from "../server/resultRouting.ts";

const owner = { workstream: "ws", scope: ideaScope("a"), agent: "owner", generation: 1 };
const stores: ExecutionStore[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.close(); });

function fixture() {
  let time = 1000;
  const db = new ExecutionStore(":memory:", { deliveryTarget: () => owner, now: () => time });
  stores.push(db);
  function result(key: string, completion: Completion = "individual", status: "failed" | "succeeded" = "succeeded") {
    const { task } = db.submitLocalTask(owner, key, { completion });
    const queued = db.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
    if (queued.kind !== "queued") throw Error();
    const attemptId = queued.attempt.attemptId;
    const started = db.beginStart({ attemptId, worker: { worker: "worker", session: "s" },
      placement: { machine: "m", pane: "p", provider: "agy", accountKey: null } });
    if (started.kind !== "started") throw Error();
    const event = { attemptId, worker: started.attempt.worker!, outcome: { status, result: "private" } };
    const recorded = db.recordResult(event);
    if (recorded.kind !== "recorded") throw Error();
    expect(db.recordResult(event).kind).toBe("duplicate");
    return recorded.receipt.receiptId;
  }
  return { db, result, stats: () => db.localDeliveryMetrics("ws"), tick: (ms: number) => { time += ms; } };
}

it("counts one local receipt per result even after duplicate submissions and repeated reads", () => {
  const h = fixture();
  expect(h.stats().acknowledgedLatencyMs).toEqual({ samples: 0, median: null, p90: null });
  for (let i = 1; i <= 10; i++) {
    const receipt = h.result("job" + i);
    const sent = h.db.claimReport(receipt, owner)!;
    h.tick(i * 10);
    h.db.finishReport(sent.claims, true);
  }
  expect(h.stats()).toMatchObject({ receipts: 10, delivered: 10, pending: 0,
    acknowledgedLatencyMs: { samples: 10, median: 55, p90: 90 } });
  expect(h.stats()).toEqual(h.stats());
  expect(h.db.localDeliveryMetrics("elsewhere").receipts).toBe(0);
  expect(JSON.stringify(h.stats())).not.toContain("private");
});

it("counts each batch member separately from quiet successes, failures and pending groups", () => {
  const h = fixture();
  const batch = { batch: "b", size: 2 };
  h.result("quiet", "record-only");
  h.result("failed", "record-only", "failed");
  const first = h.result("one", batch);
  expect(h.stats()).toMatchObject({ suppressed: 1, pending: 2 });
  h.tick(50);
  h.result("two", batch);
  const send = h.db.claimReport(first, owner)!;
  expect(h.stats().claimed).toBe(2);
  h.db.finishReport(send.claims, true);
  expect(h.stats()).toMatchObject({ delivered: 2, pending: 1, suppressed: 1,
    acknowledgedLatencyMs: { samples: 2, median: 25, p90: 50 } });
});

it("excludes absence, unknown receipts and manual resolution times from acknowledgment latency", () => {
  const h = fixture();
  const receipt = h.result("job");
  for (const state of ["absent","absent","delivered"] as const) {
    const { claims } = h.db.claimReport(receipt, owner)!;
    h.db.finishReport(claims, false);
    expect(h.stats()).toMatchObject({ receipts: 1, unknown: 1, delivered: 0 });
    h.tick(20);
    h.db.resolveDelivery(receipt, claims[0]!.claimId, state, "fixture");
    if (state === "absent") expect(h.stats().pending).toBe(1);
  }
  expect(h.stats()).toMatchObject({ receipts: 1, delivered: 1, reconciled: 1,
    acknowledgedLatencyMs: { samples: 0, median: null, p90: null } });
});

it("does not credit a reversed clock as a fast delivery", () => {
  const h = fixture();
  const receipt = h.result("job");
  h.tick(20);
  const { claims } = h.db.claimReport(receipt, owner)!;
  h.tick(-10);
  h.db.finishReport(claims, true);
  expect(h.stats()).toMatchObject({ delivered: 1, invalidClock: 1, acknowledgedLatencyMs: { samples: 0 } });
});
