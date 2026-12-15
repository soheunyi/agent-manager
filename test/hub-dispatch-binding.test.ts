import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createSharedDispatchPool } from "../server/dispatch/sharedCapacity.ts";

it("keeps the last local slot reserved when handed an agent that predates this allocation", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const workstream = randomUUID();
    const worker = (agent_id = randomUUID()) => ({ workstream_id: workstream, agent_id, closed_at: null });
    const existing = worker();
    const byPane = worker();
    const snapshot = {
      workstream,
      workers: [existing, worker(), worker(), worker()],
      reservations: [{ agentId: byPane.agent_id, workstreamId: workstream, pane: "w1:p2", status: "busy" as const }],
      received: Date.now(),
    };
    const open = () =>
      createSharedDispatchPool(
        db,
        () => undefined,
        () => snapshot,
      );
    const id = randomUUID();
    expect(open().reserveLocal(workstream, id)).toBe(true);
    const resumed = open();
    expect(resumed.bindLocal(workstream, id, existing.agent_id)).toBe(false);
    snapshot.workers.push(byPane);
    snapshot.reservations = [];
    expect(resumed.bindLocal(workstream, id, byPane.agent_id)).toBe(false);
    expect(resumed.reserveLocal(workstream, randomUUID())).toBe(false);
    const assigned = worker();
    snapshot.workers.push(assigned);
    expect(resumed.bindLocal(workstream, id, assigned.agent_id)).toBe(true);
    expect(resumed.bindLocal(workstream, id, assigned.agent_id)).toBe(true);
    expect(resumed.reserveLocal(workstream, randomUUID())).toBe(false);
  } finally {
    db.close();
  }
});

type Snapshot = NonNullable<ReturnType<Parameters<typeof createSharedDispatchPool>[2]>>;

it("rejects duplicate assignments, replacements, unobserved agents and bindings after release", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const workstream = randomUUID(),
      first = randomUUID(),
      second = randomUUID();
    const worker = () => ({ agent_id: randomUUID(), workstream_id: workstream, closed_at: null });
    const a = worker(),
      b = worker();
    let snapshot: Snapshot | undefined = { workstream, received: Date.now(), workers: [], reservations: [] };
    const pool = createSharedDispatchPool(
      db,
      () => undefined,
      () => snapshot,
    );
    expect(pool.reserveLocal(workstream, first)).toBe(true);
    expect(pool.reserveLocal(workstream, second)).toBe(true);
    expect(pool.bindLocal(workstream, first, a.agent_id)).toBe(false);
    snapshot.workers = [a, b];
    expect(pool.bindLocal(workstream, first, a.agent_id)).toBe(true);
    expect(pool.bindLocal(workstream, second, a.agent_id)).toBe(false);
    expect(pool.bindLocal(workstream, first, b.agent_id)).toBe(false);
    expect(pool.bindLocal(workstream, second, b.agent_id)).toBe(true);
    const absent = { ...snapshot, workers: [b] };
    for (const observation of [
      undefined,
      { ...absent, received: Date.now() - 45000 },
      { ...absent, workstream: randomUUID() },
    ]) {
      snapshot = observation;
      expect(pool.releaseLocal(workstream, first, "confirmed-stopped")).toBe(false);
    }
    snapshot = absent;
    expect(pool.releaseLocal(workstream, first, "confirmed-stopped")).toBe(true);
    snapshot.workers = [a, b];
    expect(pool.bindLocal(workstream, first, a.agent_id)).toBe(false);
  } finally {
    db.close();
  }
});

it("rejects incomplete worker or reservation inventories without consuming the operation ID", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const workstream = randomUUID(),
      id = randomUUID();
    const open = { agent_id: randomUUID(), workstream_id: workstream, closed_at: null };
    const pane = { workstreamId: workstream, pane: "w1:p2", status: "busy" as const, agentId: null };
    const good = { workstream, received: Date.now(), workers: [open], reservations: [pane] };
    let snapshot: Snapshot | undefined;
    const pool = createSharedDispatchPool(
      db,
      () => undefined,
      () => snapshot,
    );
    const bad: (Snapshot | undefined)[] = [
      undefined,
      { ...good, workers: [{ ...open, closed_at: 1 }] },
      { ...good, workers: [open, open] },
      { ...good, workers: [{ ...open, workstream_id: randomUUID() }] },
      { ...good, reservations: [pane, pane] },
      { ...good, reservations: [{ ...pane, pane: "unverified" }] },
      { ...good, reservations: [{ ...pane, status: "unknown" as "busy" }] },
      { ...good, reservations: [{ ...pane, workstreamId: randomUUID() }] },
      {
        ...good,
        reservations: [
          { ...pane, agentId: open.agent_id },
          { ...pane, pane: "w1:p3", agentId: open.agent_id },
        ],
      },
    ];
    for (snapshot of bad) expect(pool.reserveLocal(workstream, id)).toBe(false);
    snapshot = good;
    expect(pool.reserveLocal(workstream, id)).toBe(true);
  } finally {
    db.close();
  }
});

it("counts a new hold in addition to visible workers until the coordinator binds the exact assignment", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const workstream = randomUUID(),
      id = randomUUID(),
      next = randomUUID();
    const worker = () => ({ agent_id: randomUUID(), workstream_id: workstream, closed_at: null });
    const workers = Array.from({ length: 4 }, worker);
    const received = Date.now();
    const pool = createSharedDispatchPool(
      db,
      () => undefined,
      () => ({ workstream, received, workers, reservations: [] }),
    );
    expect(pool.reserveLocal(workstream, id)).toBe(true);
    const assigned = worker();
    workers.push(assigned);
    expect(pool.reserveLocal(workstream, next)).toBe(false);
    expect(pool.bindLocal(workstream, id, assigned.agent_id)).toBe(true);
    expect(pool.reserveLocal(workstream, next)).toBe(true);
  } finally {
    db.close();
  }
});
