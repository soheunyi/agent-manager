import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createApprovedDispatchPool } from "../server/dispatch/approvedPool.ts";
import { dispatchDigest, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";
import { localCapacityObserver } from "../server/dispatch/localCapacityObserver.ts";
import { fixture } from "./idleWorkerFixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.restoreAllMocks();
});

async function setup() {
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  const dir = mkdtempSync(join(tmpdir(), "shared-dispatch-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => {
    const db = new DatabaseSync(join(dir, "ownership.db"));
    cleanup.push(() => { if (db.isOpen) db.close(); });
    return db;
  };
  const ledger = open();
  const coordinator = randomUUID();
  const runner = { machine: "cpu", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  let workstream = "";
  const current = () => ({ coordinator, generation: 1, providerAllowed: true, observedAt: Date.now(), workstream });
  const w = fixture(6, { ledger, current });
  await w.refresh();
  workstream = w.ws.id;
  const inventory = localCapacityObserver(w.registry, w.runtime.coordinator, () => w.snapshot);
  const second = open();
  const other = createApprovedDispatchPool(second, current, inventory);
  const local = w.runtime.sharedPool!;
  const scope: Scope = { role: "cpu", workstream, runner };
  const token = other.authority.enroll(scope);
  other.authority.exchange(token, { op: "poll", seq: 1, runner });
  function task() {
    const grant: Grant = { ...scope, task: { id: randomUUID(), worktree: randomUUID(),
      idea: randomUUID(), generation: 0, coordinator, coordinatorGeneration: 1,
      purpose: "cpu-task", revision: "a".repeat(40), provider: "codex", brief: "synthetic" } };
    relayOwnerCommand(second, ["register", grant.task.worktree, grant.task.idea, "cpu"]);
    other.approve(grant, { source: "user", digest: dispatchDigest(grant), approvedAt: Date.now() });
    return grant;
  }
  const reserve = (n: number) => Array.from({ length: n }, () => {
    const g = task();
    expect(other.authority.reserve(g)).toBe("reserved");
    return g;
  });
  const cancel = (g: Grant) => other.authority.resolve(g.task.id, dispatchDigest(g), "cancel-before-claim");
  const holds = () => second.prepare("SELECT id,agent FROM dispatch_local_slots WHERE released=0").all();
  return { ...w, ledger, second, local, other, task, reserve, cancel, holds, open, inventory, current };
}

it("defers reviews without tickets in the ordinary queue and retries ordinary requests exactly once", async () => {
  const w = await setup();
  const grants = w.reserve(6);
  await expect(w.run("review", { reviewAuthor: "codex" })).rejects.toMatchObject({ status: 409, code: "review_deferred" });
  expect(w.runtime.queue.size()).toBe(0);
  await expect(w.run("waiting")).resolves.toMatchObject({ queued: true });
  expect(w.startAgent).not.toHaveBeenCalled();
  expect(w.holds()).toEqual([]);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.promptAgent).not.toHaveBeenCalled();
  w.cancel(grants[0]!);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.runtime.queue.size()).toBe(0);
  expect(w.promptAgent).toHaveBeenCalledOnce();
  expect(w.holds()).toEqual([]);
  const g = w.task();
  expect(() => w.other.authority.reserve(g)).toThrow(/stale dispatch/);
});

it("holds the sixth slot before the first asynchronous start", async () => {
  const w = await setup();
  w.reserve(5);
  const g = w.task();
  const start = w.startAgent.getMockImplementation()!;
  w.startAgent.mockImplementation(async (...args) => {
    expect(w.holds()).toHaveLength(1);
    expect(() => w.other.authority.reserve(g)).toThrow(/stale dispatch/);
    await start(...args);
  });
  await expect(w.run("local")).resolves.toMatchObject({ decision: "new-slot" });
  expect(w.holds()).toEqual([]);
  expect(() => w.other.authority.reserve(g)).toThrow(/stale dispatch/);
});

it("preserves capacity while a replacement pane is a shell, without requiring a seventh slot", async () => {
  const w = await setup();
  await w.idleWorkers(1);
  w.reserve(5);
  const g = w.task();
  const old = w.registry.liveByPane("w1:p1")!.id;
  const start = w.startAgent.getMockImplementation()!;
  w.startAgent.mockImplementation(async (...args) => {
    await w.refresh();
    expect(w.holds()).toMatchObject([{ agent: old }]);
    expect(() => w.other.authority.reserve(g)).toThrow(/stale dispatch/);
    await start(...args);
  });
  await expect(w.run("replace")).resolves.toMatchObject({ decision: "fresh-session" });
  expect(w.promptAgent).toHaveBeenCalledOnce();
  expect(w.holds()).toEqual([]);
  expect(() => w.other.authority.reserve(g)).toThrow(/stale dispatch/);
});

it("refuses unavailable capacity before exit and before allocation", async () => {
  const w = await setup();
  await w.idleWorkers(1);
  w.snapshot.health = [];
  await expect(w.run("replace")).resolves.toMatchObject({ queued: true });
  expect(w.occupants.get("w1:p1")!.agent_status).toBe("done");
  expect(w.promptAgent).not.toHaveBeenCalled();
  expect(w.startAgent).not.toHaveBeenCalled();
  expect(w.holds()).toEqual([]);
  await w.refresh();
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.promptAgent).toHaveBeenCalledOnce();
});

it("does not replay a queued start after an ambiguous prompt, even after reopening the ledger", async () => {
  const w = await setup();
  const grants = w.reserve(6);
  await w.run("queued");
  w.cancel(grants[0]!);
  w.promptAgent.mockRejectedValueOnce(Error("lost receipt"));
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.runtime.queue.size()).toBe(0);
  expect(w.holds()).toHaveLength(1);
  w.ledger.close();
  const reopened = createApprovedDispatchPool(w.open(), w.current, w.inventory);
  expect(reopened.reserveLocal(w.ws.id, randomUUID())).toBe(false);
  expect(w.promptAgent).toHaveBeenCalledOnce();
});

it("leaves the default runtime local and creates no shared authority", () => {
  expect(fixture().runtime.sharedPool).toBeUndefined();
});

it("allows cancellation while a separate writer blocks local admission", async () => {
  const w = await setup();
  w.second.exec("BEGIN IMMEDIATE");
  await expect(w.run("waiting")).resolves.toMatchObject({ queued: true });
  const item = w.runtime.queue.peek(w.ws.id)!;
  expect(item.waitingForSharedCapacity).toBe(true);
  w.runtime.cancelQueuedDispatch(w.ws.id, item.id);
  w.second.exec("ROLLBACK");
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.startAgent).not.toHaveBeenCalled();
  expect(w.holds()).toEqual([]);
});

it("keeps a successful prompt and a durable hold if confirmation loses its inventory", async () => {
  const w = await setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const prompt = w.promptAgent.getMockImplementation()!;
  w.promptAgent.mockImplementationOnce(async (...args) => {
    await prompt(...args);
    w.snapshot.health = [];
  });
  await expect(w.run("once")).resolves.toMatchObject({ decision: "new-slot" });
  const holds = w.holds();
  expect(holds).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith("Reconcile shared worker reservation", w.ws.id, holds[0]!.id);
  await w.refresh();
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.promptAgent).toHaveBeenCalledOnce();
  expect(w.holds()).toEqual(holds);
  const agent = w.registry.liveByPane("w1:p1")!.id;
  expect(w.local.confirmLocal(w.ws.id, String(holds[0]!.id), null, agent)).toBe(true);
  expect(w.holds()).toEqual([]);
});

it("rejects a registry as ownership storage before adding any tables", async () => {
  const w = await setup();
  const ledger = w.registry.getDatabase();
  expect(() => fixture(6, { ledger, current: w.current })).toThrow(/separate ownership ledger/);
  expect(ledger.prepare("SELECT 1 FROM sqlite_schema WHERE name='dispatch_approvals'").get()).toBeUndefined();
});
