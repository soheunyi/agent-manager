import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { migrateMemory, reverseMemory, withMachineRegistry } from "../scripts/check-machine-migration.ts";
import { HubStore } from "../server/hubStore.ts";
import { matchReportIdentity } from "../server/machineLookup.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.restoreAllMocks();
});

const start = 1_800_000_000_000;
const pane: HubAgent = { provider: "codex", session: "a", pane: "w1:p1", revision: "r0", status: "idle" };
const app: HubAgent = { provider: "codex-app", session: "a", pane: "codex-app:a", revision: "r0", status: "recent" };
const next: HubAgent = { ...pane, session: "b", pane: "w1:p2" };

function fixture() {
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  const registry = new Registry(":memory:");
  const db = registry.getDatabase();
  const hub = new HubStore(":memory:");
  cleanup.push(
    () => registry.close(),
    () => hub.close(),
  );
  const laptop = hub.enroll("laptop"),
    home = hub.enroll("hub");
  function poll(token: string, agents: HubAgent[], received = Date.now()) {
    return hub.poll(token, agents, [], () => false, received);
  }
  const sync = (machine = "laptop") => hub.syncRegistry(db, machine);
  const state = () =>
    ["agents", "status_events", "workstreams", "agent_ideas", "workstream_threads", "messages", "sqlite_schema"].map(
      (name) => db.prepare("SELECT * FROM " + name + " ORDER BY rowid").all(),
    );
  return { clock, db, registry, hub, laptop, home, poll, sync, state };
}

it("keeps the coordinator, user thread and inbox on their original machine across colliding reports and rollback", () => {
  const { db, registry, hub, home, laptop, poll, sync, state } = fixture();
  db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
    ('coord','herdr','codex','codex','a','w1:p1',NULL,1,2),
    ('chat','codex-app','codex','codex-app',NULL,NULL,'a',1,2),
    ('main','claude-app','claude','claude-app',NULL,NULL,'main',1,2);
    INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES ('main','chat','fixture',3,'am','queued');`);
  const ws = registry.createWorkstream("fixture", "main", 3).id;
  registry.setCoordinator(ws, "coord");
  const idea = registry.addIdea(ws, "test", "", "user", false, 4);
  registry.setAgentIdea("chat", idea.id, "user", 5);
  const before = state();
  migrateMemory(db, "laptop");
  expect(() => hub.poll(laptop, [pane], [], () => false, start, "hub")).toThrow("Invalid device");
  poll(laptop, [pane, app]);
  poll(home, [pane, app]);
  expect(() => sync()).toThrow(/scoped registry/);
  withMachineRegistry(db, () => {
    const source = sync(),
      target = sync("hub");
    expect(source.agents.map((a) => a.id)).toEqual(["coord", "chat"]);
    expect(new Set([...source.agents, ...target.agents].map((a) => a.id)).size).toBe(4);
    expect(target.agents.map((a) => a.key)).toEqual(["machine:hub:codex:a", "machine:hub:codex-app:a"]);
    expect(matchReportIdentity(db, "hub", pane)).toBe(target.agents[0]!.id);
    expect(matchReportIdentity(db, "laptop", pane)).toBe("coord");
    expect(registry.getWorkstream(ws)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });
    expect(registry.workstreamOf("chat")).toBe(ws);
    expect(registry.workstreamOf(target.agents[1]!.id)).toBeNull();
    expect(db.prepare("SELECT to_agent_id FROM messages").all()).toEqual([{ to_agent_id: "chat" }]);
    expect(() => registry.liveByPane(pane.pane)).toThrow(/machine-scoped/);
    expect(() => registry.liveRowsInPane(pane.pane)).toThrow(/machine-scoped/);
    expect(() => registry.recordPaneExit("coord", pane.pane, start)).toThrow(/machine-scoped/);
    expect(() => registry.reconcile([], start, true)).toThrow(/machine-scoped/);
    expect(() => registry.moveAgentLinks("chat", target.agents[1]!.id)).toThrow(/machine-scoped/);
    expect(() => registry.recordStatuses([], start)).toThrow(/machine-scoped/);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
  reverseMemory(db);
  expect(state()).toEqual(before);
  expect(registry.liveByPane(pane.pane)?.id).toBe("coord");
});

it("distinguishes missing, offline, stopped and resumed workers and never stops a peer on another machine", () => {
  const { clock, db, registry, home, laptop, poll, sync } = fixture();
  migrateMemory(db, "hub");
  withMachineRegistry(db, () => {
    poll(home, [pane]);
    poll(laptop, [pane]);
    const other = sync("hub").agents[0]!.id;
    const id = sync().agents[0]!.id;
    clock.mockReturnValue(start + 44999);
    expect(sync().offline).toBe(false);
    clock.mockReturnValue(start + 45000);
    expect(sync()).toMatchObject({ offline: true, agents: [] });
    poll(laptop, []);
    expect(sync()).toMatchObject({ offline: false, agents: [] });
    clock.mockReturnValue(start + 45001);
    poll(laptop, [{ ...pane, status: "unknown" }]);
    expect(sync().agents).toEqual([]);
    expect(registry.get(id)).toMatchObject({ ended_at: null, last_seen_at: start });
    clock.mockReturnValue(start + 45002);
    poll(laptop, [{ ...pane, status: "stopped" }]);
    expect(sync().agents[0]?.status).toBe("stopped");
    expect(registry.get(id)?.ended_at).toBe(start + 45002);
    expect(registry.get(other)?.ended_at).toBeNull();
    clock.mockReturnValue(start + 45003);
    poll(laptop, [{ ...pane, pane: "w1:p2" }]);
    expect(sync().agents[0]?.id).toBe(id);
    expect(registry.get(id)).toMatchObject({ ended_at: null, pane_id: "w1:p2" });
    expect(registry.statusHistory(id).map((e) => e.status)).toEqual(["idle", "stopped", "idle"]);
  });
});

it("preserves IDs across pane swaps and reuse, rejecting an unverified late stop", () => {
  const { clock, db, registry, laptop, poll, sync } = fixture();
  migrateMemory(db, "hub");
  withMachineRegistry(db, () => {
    poll(laptop, [pane, next]);
    const ids = sync().agents.map((a) => a.id);
    clock.mockReturnValue(start + 1);
    poll(laptop, [
      { ...pane, pane: next.pane },
      { ...next, pane: pane.pane },
    ]);
    expect(sync().agents.map((a) => a.id)).toEqual(ids);
    clock.mockReturnValue(start + 2);
    poll(laptop, [{ ...pane, session: "new" }]);
    const replacement = sync().agents[0]!.id;
    expect(ids).not.toContain(replacement);
    expect(registry.get(ids[1]!)).toMatchObject({ pane_id: null, ended_at: null });
    clock.mockReturnValue(start + 3);
    poll(laptop, [{ ...next, pane: pane.pane, status: "stopped" }]);
    expect(() => sync()).toThrow(/identity/);
    expect(registry.get(replacement)).toMatchObject({ pane_id: pane.pane, ended_at: null });
  });
});

it("limits retained metadata and rejects conflicting receipts, rollback in time and device re-enrollment", () => {
  const { db, hub, clock, laptop, poll, sync, state } = fixture();
  migrateMemory(db, "hub");
  withMachineRegistry(db, () => {
    expect(() => sync()).toThrow(/receipt/);
    poll(laptop, [{ ...pane, status: "blocked", summary: "private summary", approval: "private prompt" }]);
    const first = sync();
    expect(sync()).toEqual(first);
    expect(db.prepare("SELECT count(*) n FROM status_events").get()?.n).toBe(1);
    expect(JSON.stringify([first, state(), db.prepare("SELECT * FROM hub_report_cursors").all()])).not.toMatch(
      /private summary|private prompt|amd_/,
    );
    poll(laptop, [next]);
    expect(() => sync()).toThrow(/Conflicting/);
    poll(laptop, [next], start - 1);
    expect(() => sync()).toThrow(/Out-of-order/);
    poll(laptop, [next], start + 1);
    expect(() => sync()).toThrow(/Out-of-order/);
    hub.revoke("laptop");
    expect(() => sync()).toThrow(/not enrolled/);
    clock.mockReturnValue(start + 10);
    poll(hub.enroll("laptop"), [pane]);
    expect(() => sync()).toThrow(/enrollment changed/);
    expect(db.prepare("SELECT count(*) n FROM agents").get()?.n).toBe(1);
  });
});

it("rolls back the whole batch and watermark on an ambiguous or failed write", () => {
  const { db, clock, laptop, poll, sync, state } = fixture();
  migrateMemory(db, "hub");
  const mapped = state();
  expect(() =>
    withMachineRegistry(db, () => {
      poll(laptop, [pane]);
      sync();
      const snapshot = () => [
        state(),
        db.prepare("SELECT * FROM hub_agent_keys").all(),
        db.prepare("SELECT * FROM hub_report_cursors").all(),
      ];
      const before = snapshot();
      clock.mockReturnValue(start + 1);
      poll(laptop, [pane, { ...pane, pane: next.pane }]);
      expect(() => sync()).toThrow(/Ambiguous/);
      expect(snapshot()).toEqual(before);
      poll(laptop, [next, { ...app, status: "stopped" }]);
      expect(() => sync()).toThrow(/identity/);
      expect(snapshot()).toEqual(before);
      poll(laptop, [
        { ...pane, provider: "agy" },
        { ...next, session: pane.session, provider: "agy-cli" },
      ]);
      expect(() => sync()).toThrow(/Ambiguous/);
      expect(snapshot()).toEqual(before);
      poll(laptop, [next, app]);
      expect(sync().agents).toHaveLength(2);
      throw Error("outer failure");
    }),
  ).toThrow("outer failure");
  expect(state()).toEqual(mapped);
  expect(db.isTransaction).toBe(false);
  reverseMemory(db);
});

it("rejects disk-backed stores and attached registries", () => {
  const { db, poll, laptop } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "am-machine-sandbox-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const disk = new HubStore(join(dir, "devices.db"));
  cleanup.push(() => disk.close());
  migrateMemory(db, "hub");
  poll(laptop, [app]);
  withMachineRegistry(db, () => {
    expect(() => disk.syncRegistry(db, "hub")).toThrow(/disposable/);
  });
  db.prepare("ATTACH DATABASE ? AS extra").run(join(dir, "extra.db"));
  expect(() => withMachineRegistry(db, () => {})).toThrow(/disposable/);
});

it("keeps earlier assignments intact when a later pane move in the batch conflicts", () => {
  const { db, laptop, poll, sync, clock, state } = fixture();
  migrateMemory(db, "hub");
  withMachineRegistry(db, () => {
    poll(laptop, [pane, next]);
    const first = sync();
    const old = first.agents[0]!.id;
    db.prepare("INSERT INTO status_events(agent_id,status,at) VALUES(?,?,?)").run(old, "working", start + 4);
    const prior = state();
    clock.mockReturnValue(start + 1);
    poll(laptop, [
      { ...next, pane: pane.pane },
      { ...pane, pane: "w1:p3" },
    ]);
    expect(() => sync()).toThrow(/identity/);
    expect(state()).toEqual(prior);
    expect(matchReportIdentity(db, "laptop", pane)).toBe(old);
    expect(matchReportIdentity(db, "laptop", next)).toBe(first.agents[1]!.id);
    expect(db.prepare("SELECT received FROM hub_report_cursors").get()?.received).toBe(start);
  });
});

it("rejects a report when an existing pane's identity mapping has been damaged", () => {
  const { db, laptop, poll, sync, clock, state } = fixture();
  migrateMemory(db, "hub");
  withMachineRegistry(db, () => {
    poll(laptop, [pane]);
    const old = sync().agents[0]!.id;
    db.prepare("DELETE FROM hub_agent_keys WHERE agent_id=?").run(old);
    const prior = state();
    clock.mockReturnValue(start + 1);
    poll(laptop, [{ ...next, pane: pane.pane }]);
    expect(() => sync()).toThrow(/identity/);
    expect(state()).toEqual(prior);
  });
});
