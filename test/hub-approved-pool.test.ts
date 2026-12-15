import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createApprovedDispatchPool } from "../server/dispatch/approvedPool.ts";
import { dispatchDigest, type Grant, type Scope } from "../server/dispatch/remoteAuthority.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.restoreAllMocks();
});

function fixture(hub = false) {
  const dir = mkdtempSync(join(tmpdir(), "pool-test-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const workstream = randomUUID(), coordinator = randomUUID(), id = randomUUID();
  let now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const runner = { machine: hub ? "hub" : "cpu", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  const scope: Scope = { workstream, role: hub ? "hub" : "cpu", runner };
  const grant: Grant = { ...scope, task: { id, coordinator, coordinatorGeneration: 1,
    idea: randomUUID(), worktree: randomUUID(), purpose: hub ? "emergency-relay" : "cpu-task", revision: "a".repeat(40),
    generation: hub ? 1 : 0, ...(hub ? { transferId: randomUUID() } : {}), provider: "codex", brief: "fixture-only note" } };
  const digest = dispatchDigest(grant);
  const decision = { digest, source: "user" as const, approvedAt: now };
  const seat = { coordinator, generation: 1, providerAllowed: true, workstream, observedAt: now };
  let delay = 0, seatDelay = 0;
  const open = () => {
    const db = new DatabaseSync(join(dir, "pool.db"));
    cleanup.push(() => { if (db.isOpen) db.close(); });
    return { db, ...createApprovedDispatchPool(db, () => { now += seatDelay; return { ...seat }; }, () => {
      now += delay;
      return { workstream, received: now, workers: [], reservations: [] };
    }) };
  };
  const one = open();
  relayOwnerCommand(one.db, ["register", grant.task.worktree, grant.task.idea, hub ? "laptop" : runner.machine]);
  const token = one.authority.enroll(scope);
  const poll = (pool = one) => pool.authority.exchange(token, { runner, op: "poll", seq: 1 });
  const step = (op: "claim" | "begin", pool = one) => pool.authority.exchange(token,
    { runner, op, seq: op === "claim" ? 2 : 3, id, digest });
  const reserve = () => { one.approve(grant, decision); poll(); one.authority.reserve(grant); };
  return { dir, one, open, poll, step, reserve, id, digest, seat, decision, grant, advance: (ms: number) => { now += ms; },
    delay: (ms: number) => { delay = ms; }, seatDelay: (ms: number) => { seatDelay = ms; } };
}

it("binds the exact digest and survives reopening without storing the brief in the approval", () => {
  const t = fixture();
  t.poll();
  expect(() => t.one.authority.reserve(t.grant)).toThrow();
  const approved = t.one.approve(t.grant, t.decision);
  expect(t.one.approve(t.grant, t.decision)).toEqual(approved);
  expect(JSON.stringify(t.one.db.prepare("SELECT * FROM dispatch_approvals").get())).not.toContain(t.grant.task.brief);
  t.one.db.close();
  const two = t.open();
  expect(two.authority.reserve(t.grant)).toBe("reserved");
  expect(t.step("claim", two)).toMatchObject({ grant: t.grant });
  expect(t.step("begin", two)).toMatchObject({ begin: t.id });
  expect(two.withdraw(t.id, t.digest).state).toBe("starting");
  expect(two.db.prepare("SELECT state FROM dispatch_operations").get()?.state).toBe("starting");
});

it("rejects a changed brief, destination, role or coordinator and never extends an older receipt", () => {
  const t = fixture();
  t.one.approve(t.grant, t.decision);
  t.poll();
  for (const g of [
    { ...t.grant, task: { ...t.grant.task, brief: "other" } },
    { ...t.grant, runner: { ...t.grant.runner, machine: "other" } },
    { ...t.grant, role: "hub" as const },
    { ...t.grant, task: { ...t.grant.task, coordinator: randomUUID() } },
  ]) {
    expect(() => t.one.approve(g, t.decision)).toThrow();
    expect(() => t.one.authority.reserve(g)).toThrow();
  }
  t.advance(20);
  expect(() => t.one.approve(t.grant, { ...t.decision, approvedAt: Date.now() })).toThrow();
  expect(() => t.one.withdraw(t.id, "b".repeat(64))).toThrow();
  expect(t.one.withdraw(t.id, t.digest).state).toBe("not-reserved");
  expect(() => t.one.approve(t.grant, t.decision)).toThrow();
  expect(() => t.one.authority.reserve(t.grant)).toThrow();
});

it("withdraws before claim across two connections and destroys the outstanding offer", () => {
  const t = fixture();
  t.reserve();
  const other = t.open();
  expect(other.withdraw(t.id, t.digest).state).toBe("cancelled");
  expect(t.one.withdraw(t.id, t.digest).state).toBe("cancelled");
  expect(() => t.step("claim")).toThrow();
  expect(t.one.db.prepare("SELECT grant_json FROM dispatch_operations").get()?.grant_json).toBeNull();
});

it("withdrawal after claim denies begin while retaining the claim until that decision", () => {
  const t = fixture();
  t.reserve();
  t.step("claim");
  expect(t.open().withdraw(t.id, t.digest).state).toBe("claimed");
  expect(t.step("begin")).toMatchObject({ begin: null });
  expect(t.one.db.prepare("SELECT state FROM dispatch_operations").get()?.state).toBe("cancelled");
});

it.each(["provider", "coordinator", "generation", "stale", "workstream", "clock"])("denies start on %s drift", change => {
  const t = fixture();
  t.reserve();
  t.step("claim");
  if (change === "provider") t.seat.providerAllowed = false;
  if (change === "coordinator") t.seat.coordinator = randomUUID();
  if (change === "generation") t.seat.generation++;
  if (change === "workstream") t.seat.workstream = randomUUID();
  if (change === "stale") t.seat.observedAt -= 45_000;
  if (change === "clock") t.advance(-1);
  expect(t.step("begin")).toMatchObject({ begin: null });
});

it("rechecks the five-minute decision after a slow capacity read on claim", () => {
  const t = fixture();
  t.one.approve(t.grant, t.decision);
  t.advance(299_999);
  t.seat.observedAt = Date.now();
  t.poll();
  t.one.authority.reserve(t.grant);
  t.delay(1);
  expect(t.step("claim")).toMatchObject({ grant: null });
  expect(() => t.one.approve(t.grant, t.decision)).toThrow();
});

it("requires an accepted emergency handoff even for an approved hub grant", () => {
  const t = fixture(true);
  t.one.approve(t.grant, t.decision);
  t.poll();
  const { worktree, transferId, revision } = t.grant.task;
  const report = join(t.dir, "report.json"), receipt = join(t.dir, "receipt.json");
  const snapshot = { revision, relayRef: "refs/relay/test" };
  writeFileSync(report, JSON.stringify(snapshot), { mode: 0o600 });
  writeFileSync(receipt, JSON.stringify({ ...snapshot, checkout: t.dir, transferId }), { mode: 0o600 });
  expect(() => t.one.authority.reserve(t.grant)).toThrow();
  relayOwnerCommand(t.one.db, ["begin", worktree, transferId!, "0", "laptop", "hub", report]);
  expect(() => t.one.authority.reserve(t.grant)).toThrow();
  relayOwnerCommand(t.one.db, ["accept", worktree, transferId!, "hub", receipt]);
  expect(t.one.authority.reserve(t.grant)).toBe("reserved");
  expect(t.step("claim")).toMatchObject({ grant: t.grant });
  expect(t.step("begin")).toMatchObject({ begin: t.id });
});

it("refuses retroactive approval, time reversal and unsupported decision sources", () => {
  const t = fixture();
  expect(() => t.one.approve(t.grant, { ...t.decision, source: "runner" as "user" })).toThrow();
  expect(() => t.one.approve(t.grant, { ...t.decision, approvedAt: Date.now() + 1 })).toThrow();
  t.reserve();
  t.one.db.prepare("DELETE FROM dispatch_approvals WHERE task=?").run(t.id);
  expect(() => t.one.approve(t.grant, t.decision)).toThrow();
  expect(t.step("claim")).toMatchObject({ grant: null });
});

it("refuses inventory that aged out during a delayed seat read", () => {
  const t = fixture();
  t.one.approve(t.grant, t.decision);
  t.poll();
  t.seatDelay(45_000);
  t.seat.observedAt += 45_000;
  expect(() => t.one.authority.reserve(t.grant)).toThrow();
});
