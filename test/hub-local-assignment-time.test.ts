import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { localCapacityObserver } from "../server/dispatch/localCapacityObserver.ts";
import { createSharedDispatchPool } from "../server/dispatch/sharedCapacity.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

it("binds a live worker assigned a millisecond after refresh without accepting future assignments", () => {
  const registry = new Registry(":memory:");
  const ledger = new DatabaseSync(":memory:");
  const generatedAt = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(generatedAt + 1);
  try {
    const ws = registry.createWorkstream("fixture", null, generatedAt - 1).id;
    const views = [herdrView("w1:p1", "claude", randomUUID())];
    const rows = registry.reconcile(views, generatedAt, true);
    const finalized = finalizeKeys(views, rows);
    const snapshot: Snapshot = {
      generatedAt,
      agents: applyRegistry(finalized.views, finalized.rows, registry),
      health: [
        { source: "herdr", ok: true, error: null, count: 1 },
        { source: "registry", ok: true, error: null, count: 1 },
      ],
    };
    const observe = localCapacityObserver(registry, { reservations: () => [] }, () => snapshot);
    const pool = createSharedDispatchPool(ledger, () => undefined, observe);
    const hold = randomUUID();
    expect(pool.reserveLocal(ws, hold)).toBe(true);
    const worker = snapshot.agents[0]!.id;
    registry.markDispatched(worker, ws, null, null, generatedAt + 1);
    expect(observe(ws)).toMatchObject({ received: generatedAt, workers: [{ agent_id: worker }] });
    expect(pool.bindLocal(ws, hold, worker)).toBe(true);

    registry.markDispatched(worker, ws, null, null, generatedAt + 2);
    expect(observe(ws)).toBeUndefined();
    expect(pool.bindLocal(ws, hold, worker)).toBe(false);
  } finally {
    clock.mockRestore();
    ledger.close();
    registry.close();
  }
});
