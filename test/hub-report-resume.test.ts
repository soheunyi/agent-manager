import { afterEach, expect, it, vi } from "vitest";
import { migrateMemory, reverseMemory, withMachineRegistry } from "../scripts/check-machine-migration.ts";
import { HubStore } from "../server/hubStore.ts";
import { matchReportIdentity } from "../server/machineLookup.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

const start = 1_800_000_000_000;
const first: HubAgent = { provider: "codex", session: "a", pane: "w1:p1", revision: "a", status: "idle" };
const second: HubAgent = { ...first, provider: "claude", session: "b" };
const close: (() => void)[] = [];
afterEach(() => {
  for (const fn of close.splice(0).reverse()) fn();
  vi.restoreAllMocks();
});

function setup() {
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const registry = new Registry(":memory:");
  const store = new HubStore(":memory:");
  const db = registry.getDatabase();
  const token = store.enroll("hub");
  migrateMemory(db, "laptop");
  close.push(
    () => registry.close(),
    () => store.close(),
    () => reverseMemory(db),
  );
  const sync = () => store.syncRegistry(db, "hub");
  function report(agents: HubAgent[], received: number) {
    store.poll(token, agents, [], () => false, received, "hub");
    return sync();
  }
  return { clock, registry, store, db, report, sync };
}

it.each(["resume first", "move first", "displaced"])(
  "restores the original occupant on a reused pane (%s)",
  (order) => {
    const { clock, db, registry, report, sync } = setup();
    withMachineRegistry(db, () => {
      const original = report([first], start - 3).agents[0]!.id;
      report([{ ...first, status: "stopped" }], start - 2);
      const replacement = report([second], start - 1).agents[0]!.id;
      const moved = { ...second, pane: "w1:p2" };
      const agents = order === "displaced" ? [first] : order === "resume first" ? [first, moved] : [moved, first];
      const resumed = report(agents, start);
      expect(sync()).toEqual(resumed);
      expect(matchReportIdentity(db, "hub", first)).toBe(original);
      expect(registry.get(original)?.ended_at).toBeNull();
      expect(registry.get(replacement)).toMatchObject({
        pane_id: order === "displaced" ? null : moved.pane,
        ended_at: null,
      });
      expect(registry.statusHistory(original).map((r) => r.status)).toEqual(["idle", "stopped", "idle"]);
      clock.mockReturnValue(start + 1);
      expect(report([first, moved], start + 1).agents.map((a) => a.id)).toEqual([original, replacement]);
    });
  },
);

it("pins an offline first enrollment but never writes stale agent rows", () => {
  const { db, store, report, sync } = setup();
  withMachineRegistry(db, () => {
    expect(report([first], start - 45000)).toEqual({
      machine: "hub",
      received: start - 45000,
      offline: true,
      agents: [],
    });
    store.revoke("hub");
    store.poll(store.enroll("hub"), [first], [], () => false, start);
    expect(sync).toThrow(/enrollment changed/);
    for (const table of ["agents", "status_events", "hub_agent_keys"])
      expect(db.prepare("SELECT COUNT(*) n FROM " + table).get()?.n).toBe(0);
  });
});

it.each([0, 45000])("checks offline receipts before returning, including after a first sync aged %i ms", (age) => {
  const { db, clock, report, sync } = setup();
  withMachineRegistry(db, () => {
    const at = start - age;
    report([first], at);
    clock.mockReturnValue(at + 45000);
    expect(sync().offline).toBe(true);
    expect(() => report([second], at)).toThrow(/Conflicting device receipt/);
    expect(() => report([second], at - 1)).toThrow(/Out-of-order/);
    expect(db.prepare("SELECT received FROM hub_report_cursors").get()?.received).toBe(at);
    expect(report([second], at + 45000).agents).toHaveLength(1);
  });
});

it("rejects providers in reserved key namespaces and guards remaining single-machine readers", () => {
  const { db, registry, report } = setup();
  withMachineRegistry(db, () => {
    for (const provider of ["pane", "herdr-stopped", "agent", "claude-subagent", "other", "unknown"]) {
      expect(() => report([{ ...first, provider }], start)).toThrow("Unsupported report identity");
    }
    expect(db.prepare("SELECT count(*) n FROM hub_report_cursors").get()?.n).toBe(0);
    expect(() => registry.recentlyStoppedHerdr(0)).toThrow(/machine-scoped/);
    expect(() => registry.retainedStoppedHerdr(0)).toThrow(/machine-scoped/);
    expect(() => registry.threadExternalIds()).toThrow(/machine-scoped/);
    expect(report([{ ...first, provider: "agy-cli" }], start).agents[0]?.key).toBe("machine:hub:agy-cli:a");
  });
  expect(registry.recentlyStoppedHerdr(0)).toEqual([]);
  expect(registry.threadExternalIds().size).toBe(0);
});
