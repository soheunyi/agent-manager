import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { localCapacityObserver } from "../server/dispatch/localCapacityObserver.ts";
import { createSharedDispatchPool } from "../server/dispatch/sharedCapacity.ts";
import { applyReadOnlyCoordinators } from "./legacyProjection.ts";
import { Registry, applyRegistry } from "../server/registry.ts";
import { collect, finalizeKeys, herdrAgentToView, livePaneOf, stoppedHerdrView } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";

it("counts the actual panes when a different workstream has a read-only coordinator and a retained exit", async () => {
  const registry = new Registry(":memory:");
  const ledger = new DatabaseSync(":memory:");
  try {
    const now = Date.now();
    const local = registry.createWorkstream("local", null, now - 5000).id;
    const other = registry.createWorkstream("other", null, now - 5000).id;
    const view = (pane: string, session: string) =>
      herdrAgentToView({
        pane_id: pane,
        workspace_id: "w1",
        tab_id: "w1:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        agent_session: { value: session },
      });
    const coord = view("w1:p1", randomUUID());
    const past = view("w1:p3", randomUUID());
    const worker = view("w1:p2", randomUUID());
    const before = registry.reconcile([coord, past], now - 2500, true, { codexNames: new Map() });
    const coordinatorId = before.get(coord.key)!.id;
    registry.setCoordinator(other, coordinatorId);
    registry.markDispatched(before.get(past.key)!.id, other, null, null, now - 2500);

    const raw = await collect({ herdr: async () => [coord, worker] }, now);
    const rows = registry.reconcile(raw.agents, now, true, { codexNames: new Map() });
    const workerId = rows.get(worker.key)!.id;
    registry.markDispatched(workerId, local, null, null, now);
    const liveIds = new Set([...rows.values()].map((row) => row.id));
    const stopped = registry.retainedStoppedHerdr(now - 5000, liveIds).map((row) => {
      const v = stoppedHerdrView(row);
      rows.set(v.key, row);
      return v;
    });
    expect(stopped).toHaveLength(1);
    const finalized = finalizeKeys([...raw.agents, ...stopped], rows);
    const agents = applyRegistry(finalized.views, finalized.rows, registry);
    const snapshot: Snapshot = {
      generatedAt: now,
      agents: applyReadOnlyCoordinators(agents, new Map([[coordinatorId, { pane: "w1:p1", reason: "read-only" }]])),
      health: [...raw.health, { source: "registry", ok: true, error: null, count: agents.length }],
    };
    const shown = snapshot.agents.find((a) => a.id === coordinatorId)!;
    expect(shown.status).toBe("stopped");
    expect(livePaneOf(shown)).toBe("w1:p1");
    expect(shown.stopped).toBeUndefined();

    const observe = localCapacityObserver(registry, { reservations: () => [] }, () => snapshot);
    expect(observe(local)?.workers.map((row) => row.agent_id)).toEqual([workerId]);
    expect(observe(other)?.workers).toEqual([]);
    const pool = createSharedDispatchPool(ledger, () => undefined, observe);
    expect(pool.reserveLocal(local, randomUUID())).toBe(true);
    // A presentation override cannot make an occupied dispatch slot disappear either.
    snapshot.agents = applyReadOnlyCoordinators(agents, new Map([[workerId, { pane: "w1:p2", reason: "test" }]]));
    expect(observe(local)?.workers.map((row) => row.agent_id)).toEqual([workerId]);
  } finally {
    ledger.close();
    registry.close();
  }
});
