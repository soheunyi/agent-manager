import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, stoppedHerdrView } from "../server/snapshot.ts";
import { createSharedDispatchPool } from "../server/dispatch/sharedCapacity.ts";
import { localCapacityObserver } from "../server/dispatch/localCapacityObserver.ts";
import type { SlotReservation } from "../server/dispatch/placement.ts";
import type { Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const registry = new Registry(":memory:");
  const db = new DatabaseSync(":memory:");
  cleanup.push(
    () => registry.close(),
    () => db.close(),
  );
  let at = Date.now() - 10000;
  const ws = registry.createWorkstream("fixture", null, at).id;
  const reservations: SlotReservation[] = [];
  function refresh(names: string[], retain = true): Snapshot {
    const views = names.map((name, i) => herdrView("w1:p" + (i + 1), "claude", name));
    const rows = registry.reconcile(views, ++at, true);
    if (retain)
      for (const row of registry.recentlyStoppedHerdr(0)) {
        const stopped = stoppedHerdrView(row);
        views.push(stopped);
        rows.set(stopped.key, row);
      }
    const finalized = finalizeKeys(views, rows);
    const agents = applyRegistry(finalized.views, finalized.rows, registry);
    return {
      generatedAt: at,
      agents,
      health: [
        { source: "herdr", ok: true, error: null, count: names.length },
        { source: "registry", ok: true, error: null, count: agents.length },
      ],
    };
  }
  let latest = refresh([]);
  const update = (names: string[], retain = true) => (latest = refresh(names, retain));
  const assign = (id: string) => registry.markDispatched(id, ws, "private label", "private brief", at);
  const observe = localCapacityObserver(registry, { reservations: () => reservations }, () => latest);
  const pool = createSharedDispatchPool(db, () => undefined, observe);
  return { registry, ws, assign, update, reservations, observe, pool };
}

it("counts only verified current workers when four of ten open dispatch rows belong to prior sessions", () => {
  const { registry, ws, assign, update, observe, pool } = fixture();
  const old = update(["a", "b", "c", "d"]);
  old.agents.forEach((a) => assign(a.id));
  const current = ["r1", "r2", "r3", "r4", "r5", "r6"];
  const replaced = update(current);
  expect(observe(ws)).toBeUndefined();
  for (const agent of replaced.agents) if (!agent.stopped) assign(agent.id);
  const before = registry.dispatchedWorkers(ws);
  expect(before).toHaveLength(10);
  expect(observe(ws)?.workers).toHaveLength(6);
  expect(JSON.stringify(observe(ws))).not.toContain("private");
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
  update(current.slice(0, 5), false);
  expect(observe(ws)?.workers).toHaveLength(5);
  expect(pool.reserveLocal(ws, randomUUID())).toBe(true);
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
  expect(registry.dispatchedWorkers(ws)).toEqual(before);
});

it("retains failed reservations and durable holds independently of historical rows", () => {
  const { registry, ws, assign, update, reservations, observe, pool } = fixture();
  const first = update(["a", "b", "c", "d"]);
  first.agents.forEach((a) => assign(a.id));
  const hold = randomUUID();
  expect(pool.reserveLocal(ws, hold)).toBe(true);
  const now = update(["a", "b", "c", "d", "e"]);
  const agent = now.agents[4]!.id;
  assign(agent);
  expect(pool.bindLocal(ws, hold, agent)).toBe(true);
  reservations.push({
    pane: "w1:p6",
    workstreamId: ws,
    status: "failed_occupied",
    agentId: null,
    label: "private reservation",
  } as SlotReservation);
  update(["a", "b", "c", "d"]);
  expect(observe(ws)?.workers).toHaveLength(4);
  expect(observe(ws)?.reservations).toHaveLength(1);
  expect(JSON.stringify(observe(ws))).not.toContain("private");
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
  expect(pool.releaseLocal(ws, hold, "confirmed-stopped")).toBe(true);
  expect(pool.reserveLocal(ws, randomUUID())).toBe(true);
  expect(registry.dispatchedWorkers(ws)).toHaveLength(5);
});

it.each([
  "missing",
  "stale",
  "future",
  "reader",
  "registry",
  "count",
  "other machine",
  "different pane",
  "newer inventory",
  "orphan",
  "transaction",
])("refuses admission on unavailable or conflicting local evidence (%s)", (scenario) => {
  const { registry, ws, assign, update, observe, pool } = fixture();
  const snapshot = update(["a"]);
  const worker = snapshot.agents[0]!;
  assign(worker.id);
  expect(observe(ws)?.workers).toHaveLength(1);
  const db = registry.getDatabase();
  if (scenario === "missing") snapshot.agents = [];
  if (scenario === "stale") snapshot.generatedAt -= 45000;
  if (scenario === "future") snapshot.generatedAt += 100000;
  if (scenario === "reader") snapshot.health[0]!.ok = false;
  if (scenario === "registry") snapshot.health[1]!.ok = false;
  if (scenario === "count") snapshot.health[0]!.count++;
  if (scenario === "other machine") worker.key = "machine:cpu:" + worker.key;
  if (scenario === "different pane") worker.location = { kind: "herdr", paneId: "w1:p2" };
  if (scenario === "newer inventory") registry.reconcile([], snapshot.generatedAt + 1, true);
  if (scenario === "orphan") assign(randomUUID());
  if (scenario === "transaction") db.exec("BEGIN");
  expect(observe(ws)).toBeUndefined();
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
  if (scenario === "transaction") {
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK");
  }
});

it("refuses an unresolved pane replacement, stale stop evidence and a conflicting local reservation", () => {
  const { registry, ws, update, assign, reservations, observe, pool } = fixture();
  const previous = update(["old"]).agents[0]!;
  assign(previous.id);
  const other = registry.createWorkstream("other").id;
  const fresh = update(["new"], false);
  const current = fresh.agents[0]!;
  registry.markDispatched(current.id, other, null, null, fresh.generatedAt);
  expect(observe(ws)).toBeUndefined();
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
  expect(observe(other)?.workers).toHaveLength(1);
  expect(observe(randomUUID())).toBeUndefined();
  assign(current.id);
  expect(observe(ws)?.workers).toHaveLength(1);
  reservations.push({ workstreamId: ws, pane: "w1:p2", status: "busy", agentId: current.id } as SlotReservation);
  expect(observe(ws)).toBeUndefined();
  reservations.pop();
  registry.markDispatched(previous.id, ws, null, null, fresh.generatedAt + 1);
  update([], false);
  expect(observe(ws)).toBeUndefined();
});

it("ignores inactive history only after a complete healthy empty inventory", () => {
  const { ws, assign, update, observe, pool } = fixture();
  for (const agent of update(["a", "b"]).agents) assign(agent.id);
  const empty = update([], false);
  expect(observe(ws)?.workers).toHaveLength(0);
  empty.health[0]!.ok = false;
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
  empty.health[0]!.ok = true;
  for (let i = 0; i < 6; i++) expect(pool.reserveLocal(ws, randomUUID())).toBe(true);
  expect(pool.reserveLocal(ws, randomUUID())).toBe(false);
});
