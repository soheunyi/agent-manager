import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ExecutionStore, ideaScope, type DeliveryTarget, type ExecutionStoreOptions } from "../server/executionStore.ts";

const target: DeliveryTarget = { workstream: "ws", scope: ideaScope("a"), agent: "agent", generation: 1 };
const worker = { worker: "worker", session: "one" };
const outcome = { status: "succeeded", result: "fixture" } as const;
let dir: string;
let file: string;
let live: DeliveryTarget | null;
const stores = new Set<ExecutionStore>();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "delivery-"));
  file = join(dir, "fixture.db");
  live = target;
});
afterEach(() => {
  for (const db of stores) db.close();
  stores.clear();
  rmSync(dir, { force: true, recursive: true });
});
function open(options: ExecutionStoreOptions = {}) {
  const db = new ExecutionStore(file, { deliveryTarget: () => live, ...options });
  stores.add(db);
  return db;
}
function close(db: ExecutionStore) { db.close(); stores.delete(db); }
function complete(db: ExecutionStore, key = "one") {
  const submitted = db.submitTask({ workstream: "ws", scope: target.scope, idempotencyKey: key, payload: key });
  if (submitted.kind !== "created") throw Error("unexpected task");
  const next = db.queueAttempt({ taskId: submitted.task.taskId, attemptKey: "first" });
  if (next.kind !== "queued") throw Error("unexpected attempt");
  const { attemptId } = next.attempt;
  db.beginStart({ attemptId, worker });
  const done = db.recordResult({ attemptId, worker, outcome });
  if (done.kind !== "recorded") throw Error("missing result");
  return done.receipt;
}
function claim(db: ExecutionStore, id: string, who = target) {
  const r = db.claimReceipt(id, who);
  if (r.kind !== "claimed") throw Error("missing claim");
  return r.claim;
}

it("claims only pending receipts for the verified current owner", () => {
  const db = open();
  const first = complete(db);
  const second = complete(db, "two");
  for (const bad of [{ ...target, generation: 2 }, { ...target, agent: "other" },
    { ...target, scope: ideaScope("other") }, { ...target, workstream: "other" }]) {
    expect(db.claimReceipt(first.receiptId, bad).kind).toBe("unavailable");
  }
  live = null;
  expect(db.claimReceipt(first.receiptId, target).kind).toBe("unavailable");
  expect(db.deliveryHistory(first.receiptId)).toEqual([]);
  live = target;
  const c = claim(db, first.receiptId);
  expect(c.target).toEqual(target);
  expect(db.pendingReceipts(1)).toEqual([second]);
  expect(db.receipts(first.taskId)[0]?.state).toBe("claimed");
  expect(db.claimReceipt(first.receiptId, target).kind).toBe("unavailable");
  expect(db.finishDelivery(second.receiptId, c.claimId, "delivered", "ack")).toBeNull();
  expect(db.finishDelivery(first.receiptId, c.claimId, "delivered", "ack")?.state).toBe("delivered");
  expect(db.resolveDelivery(first.receiptId, c.claimId, "absent", "invalid replay")).toBeNull();
  expect(db.recordResult({ attemptId: first.attemptId, worker, outcome })).toMatchObject({
    kind: "duplicate", receipt: { state: "delivered", payload: first.payload },
  });
  close(db);
  const next = open();
  expect(next.claimReceipt(first.receiptId, target).kind).toBe("unavailable");
  expect(next.deliveryHistory(first.receiptId)).toHaveLength(1);
  expect(next.pendingReceipts()).toEqual([second]);
});

it("leaves an unknown delivery fenced across malformed reconciliation requests", () => {
  const db = open();
  const { receiptId: id } = complete(db);
  const c = claim(db, id);
  for (const x of [undefined, null, true, false, {}, ["delivered"], "delivery", "", "unknown ", "absent", 0]) {
    expect(() => db.finishDelivery(id, c.claimId, x as "delivered", "proof")).toThrow(TypeError);
  }
  expect(db.resolveDelivery(id, c.claimId, "absent", "too early")).toBeNull();
  db.finishDelivery(id, c.claimId, "unknown", "response lost");
  for (const x of [undefined, null, true, false, {}, ["absent"], 1, "unknown", "not-delivered", "", "ABSENT", "absent "]) {
    expect(() => db.resolveDelivery(id, c.claimId, x as "absent", "proof")).toThrow(TypeError);
  }
  for (const x of ["", "  ", null, "x".repeat(513), true, undefined]) {
    expect(() => db.resolveDelivery(id, c.claimId, "absent", x as string)).toThrow(TypeError);
  }
  for (const x of [true, 0, 1.1, "1", NaN, -1]) {
    expect(() => db.resolveDelivery(id, x as number, "absent", "proof")).toThrow(TypeError);
  }
  expect(db.pendingReceipts()).toEqual([]);
  expect(db.unknownDeliveries()).toMatchObject([{ claimId: c.claimId, evidence: "response lost" }]);
  expect(db.claimReceipt(id, target).kind).toBe("unavailable");
  expect(db.resolveDelivery(id, c.claimId, "delivered", "receipt verified")?.state).toBe("delivered");
  expect(db.unknownDeliveries()).toEqual([]);
  expect(db.pendingReceipts()).toEqual([]);
});

it("requires explicit evidence after owner replacement and rejects late acknowledgments", () => {
  const db = open();
  const { receiptId: id } = complete(db);
  const first = claim(db, id);
  live = { ...target, generation: 2, agent: "next" };
  db.finishDelivery(id, first.claimId, "unknown", "interrupted");
  expect(db.claimReceipt(id, live).kind).toBe("unavailable");
  expect(db.resolveDelivery(id, first.claimId, "absent", "verified stopped and never accepted")?.state).toBe("absent");
  expect(db.claimReceipt(id, target).kind).toBe("unavailable");
  const second = claim(db, id, live);
  expect(second.claimId).toBeGreaterThan(first.claimId);
  expect(db.finishDelivery(id, first.claimId, "delivered", "late")).toBeNull();
  expect(db.resolveDelivery(id, first.claimId, "absent", "replayed")).toBeNull();
  expect(db.deliveryHistory(id).map(c => c.state)).toEqual(["absent", "claimed"]);
  expect(db.deliveryHistory(id)[0]).toMatchObject({ evidence: "interrupted", resolutionEvidence: "verified stopped and never accepted" });
  expect(db.pendingReceipts()).toEqual([]);
});

it("restores interrupted claims to unknown after a hard process exit", () => {
  const db = open();
  const { receiptId: id } = complete(db);
  close(db);
  const child = join(dir, "child.mjs");
  writeFileSync(child, `
    import { ExecutionStore } from ${JSON.stringify(resolve("server/executionStore.ts"))};
    const [file, id, raw] = process.argv.slice(2);
    const owner = JSON.parse(raw);
    const db = new ExecutionStore(file, {deliveryTarget: () => owner});
    if (db.claimReceipt(id, owner).kind !== "claimed") throw Error("missing claim");
    process.kill(process.pid, "SIGKILL");
  `);
  const result = spawnSync(process.execPath, [child, file, id, JSON.stringify(target)], {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir },
  });
  expect(result.signal).toBe("SIGKILL");
  const again = open();
  expect(again.unknownDeliveries()).toMatchObject([{ receiptId: id, state: "unknown", evidence: "crash-recovery" }]);
  expect(again.pendingReceipts()).toEqual([]);
  expect(again.claimReceipt(id, target).kind).toBe("unavailable");
  close(again);
  expect(open().unknownDeliveries()).toHaveLength(1);
});

it("preserves earlier pending receipts when opening a pre-delivery store", () => {
  const db = open();
  const receipt = complete(db);
  close(db);
  const old = new DatabaseSync(file);
  try { old.exec("DROP TABLE assignments; DROP TABLE delivery_claims; PRAGMA user_version=1"); } finally { old.close(); }
  const next = open({ deliveryTarget: undefined });
  expect(next.pendingReceipts()).toEqual([receipt]);
  expect(next.claimReceipt(receipt.receiptId, target).kind).toBe("unavailable");
  expect(next.unknownDeliveries()).toEqual([]);
});

it("rolls every failed transaction back without authorizing any send", () => {
  let fail = "";
  const db = open({ hooks: { beforeCommit(op) { if (op === fail) throw Error("fault"); } } });
  const { receiptId: id } = complete(db);
  fail = "claimReceipt";
  expect(() => db.claimReceipt(id, target)).toThrow("fault");
  expect(db.deliveryHistory(id)).toEqual([]);
  fail = "finishDelivery";
  const c = claim(db, id);
  expect(() => db.finishDelivery(id, c.claimId, "delivered", "ack")).toThrow("fault");
  expect(db.deliveryHistory(id)[0]?.state).toBe("claimed");
  fail = "resolveDelivery";
  db.finishDelivery(id, c.claimId, "unknown", "lost");
  expect(() => db.resolveDelivery(id, c.claimId, "absent", "evidence")).toThrow("fault");
  expect(db.pendingReceipts()).toEqual([]);
  expect(db.unknownDeliveries()).toHaveLength(1);
});

it("does not add claims to an unrelated database with the same version number", () => {
  writeFileSync(file, "", { mode: 0o600 });
  const other = new DatabaseSync(file);
  try { other.exec("CREATE TABLE unrelated(x); PRAGMA user_version=1"); } finally { other.close(); }
  const bytes = readFileSync(file);
  expect(() => open()).toThrow();
  expect(readFileSync(file)).toEqual(bytes);
});

it("refuses malformed claim input before committing a claim", () => {
  const db = open();
  const { receiptId } = complete(db);
  for (const invalid of [null, undefined, {}, ...[0, 1.5, "1", true].map(generation => ({ ...target, generation })),
    ...[" ", null, "a\0b"].map(agent => ({ ...target, agent })), { ...target, scope: "invalid" }, { ...target, workstream: "" }]) {
    expect(() => db.claimReceipt(receiptId, invalid as DeliveryTarget)).toThrow(TypeError);
  }
  expect(db.claimReceipt("missing", target).kind).toBe("unavailable");
  live = { agent: target.agent } as DeliveryTarget;
  expect(db.claimReceipt(receiptId, target).kind).toBe("unavailable");
  expect(db.deliveryHistory(receiptId)).toEqual([]);
});

it("fences a live claim on explicit recovery or a second open", () => {
  const db = open();
  const { receiptId: id } = complete(db);
  const first = claim(db, id);
  db.recover();
  expect(db.finishDelivery(id, first.claimId, "delivered", "late")).toBeNull();
  expect(db.unknownDeliveries()).toHaveLength(1);
  db.resolveDelivery(id, first.claimId, "absent", "confirmed no send");
  const second = claim(db, id);
  const other = open();
  expect(other.unknownDeliveries()[0]?.claimId).toBe(second.claimId);
  expect(db.finishDelivery(id, second.claimId, "delivered", "late")).toBeNull();
  expect(other.pendingReceipts()).toEqual([]);
});

it("atomically upgrades v1 and refuses foreign claim tables or missing indexes", () => {
  const initial = open();
  const receipt = complete(initial);
  close(initial);
  const sql = (query: string) => {
    const handle = new DatabaseSync(file);
    try { handle.exec(query); return handle.prepare("PRAGMA user_version").get()?.user_version; }
    finally { handle.close(); }
  };
  sql("DROP TABLE assignments; DROP TABLE delivery_claims; PRAGMA user_version=1");
  expect(() => open({ hooks: { beforeCommit(op) { if (op === "deliverySchema") throw Error("interrupted"); } } }))
    .toThrow("interrupted");
  expect(sql("CREATE TABLE delivery_claims(x)")).toBe(1);
  expect(() => open()).toThrow(/delivery schema/);
  sql("DROP TABLE delivery_claims");
  const restored = open();
  expect(restored.pendingReceipts()).toEqual([receipt]);
  close(restored);
  expect(sql("DROP INDEX delivery_active")).toBe(3);
  expect(() => open()).toThrow(/delivery schema/);
  sql("DROP TABLE delivery_claims; CREATE TABLE delivery_claims(x)");
  expect(() => open()).toThrow(/delivery schema/);
});
