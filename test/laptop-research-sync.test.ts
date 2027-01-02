import fs from "node:fs";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLaptopResearchSync } from "../server/laptopResearchSync.ts";
import { Registry } from "../server/registry.ts";
import type { DeliverResearch } from "../server/researchSync.ts";

const wait = <T>(fn: () => T) => expect.poll(fn, { timeout: 4_000, interval: 20 });

describe("opt-in sync on the running laptop registry", () => {
  let home: string;
  let directory: string;
  let storePin: string | undefined;
  let first: string;
  let second: string;
  let registry: Registry;
  let a: string;
  let b: string;
  type Host = NonNullable<Awaited<ReturnType<typeof startLaptopResearchSync>>>;
  let host: Host;
  const deliver = vi.fn<DeliverResearch>();
  const calls = () => deliver.mock.calls.map(([item]) => item);
  const kinds = () => calls().map(item => item.kind);
  const current = () => path.join(first, "project-history", "CURRENT.md");
  const open = () => new Registry(path.join(home, "registry.db"), { cacheFile: ":memory:" });
  async function start() {
    storePin ??= provisionResearchQueue({ home, directory });
    host = (await startLaptopResearchSync({ enabled: true, registry, home, directory, storePin, deliver }))!;
  }
  async function restart() {
    registry.close();
    expect(host.status).toBe("closed");
    registry = open();
    await start();
  }

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "host-synthetic-")));
    directory = path.join(home, "private");
    fs.mkdirSync(directory, { mode: 0o700 });
    storePin = undefined;
    first = path.join(home, "first-root");
    second = path.join(home, "second-root");
    fs.mkdirSync(path.dirname(current()), { recursive: true });
    fs.mkdirSync(second);
    fs.writeFileSync(current(), "private-first");
    registry = open();
    a = registry.createWorkstream("Synthetic A").id;
    b = registry.createWorkstream("Synthetic B").id;
    deliver.mockReset().mockImplementation(async item => item.ticket);
  });

  afterEach(() => {
    registry.close();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("does nothing without opt-in, and subscribes before the first folder choice", async () => {
    const handle = vi.spyOn(registry, "getDatabase");
    expect(await startLaptopResearchSync({ enabled: false })).toBeNull();
    expect(handle).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toEqual([]);
    await start();
    expect(handle).toHaveBeenCalledTimes(1);
    expect(calls()).toEqual([]);
    registry.atlas.choose(a, first, 80);
    await wait(kinds).toEqual(["change"]);
    const prior = host.sourceGeneration;
    registry.atlas.choose(b, second, 10);
    await wait(kinds).toEqual(["change", "change"]);
    expect(calls().map(item => item.projectId)).toEqual([a, b]);
    expect(host.sourceGeneration).toBeGreaterThan(prior);
    fs.writeFileSync(current(), "private-edited");
    await wait(kinds).toEqual(["change", "change", "change"]);
    expect(calls()[2]!.revision).not.toBe(calls()[0]!.revision);
    expect(JSON.stringify(calls())).not.toMatch(/private-|first-root|second-root|CURRENT|host-synthetic/);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("sees live WAL bindings without writes, skips unconnected workstreams and advances on restart", async () => {
    registry.atlas.choose(a, first, 50);
    const db = registry.getDatabase();
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    const state = () => [db.prepare("SELECT total_changes() AS n").get(),
      db.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all()];
    const before = state();
    await start();
    await wait(kinds).toEqual(["change"]);
    expect(calls()[0]!.projectId).toBe(a);
    const generation = host.sourceGeneration;
    expect(await host.refresh()).toBe(true);
    expect(host.sourceGeneration).toBe(generation);
    expect(state()).toEqual(before);
    await restart();
    expect(host.sourceGeneration).toBeGreaterThan(generation);
    await wait(kinds).toEqual(["change", "change"]);
    expect(calls()[1]!.generation).toBe(calls()[0]!.generation);
  });

  it("aborts delivery synchronously on rebind and does not clear a revoke with a late reply", async () => {
    registry.atlas.choose(a, first, 100);
    let finish!: (ticket: number) => void;
    deliver.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(null);
    await start();
    await wait(kinds).toEqual(["change"]);
    const [old, signal] = deliver.mock.calls[0]!;
    registry.atlas.choose(a, second, 20);
    expect(signal.aborted).toBe(true);
    finish(old.ticket);
    await wait(() => host.pending().map(item => item.kind)).toEqual(["revoke", "change"]);
    const [revoke, replacement] = host.pending();
    expect(revoke!.generation).toBe(old.generation);
    expect(replacement!.generation).not.toBe(old.generation);
    expect(calls().slice(1).every(item => item.ticket === revoke!.ticket)).toBe(true);
    deliver.mockReset().mockImplementation(async item => item.ticket);
    await host.reconnect();
    await wait(kinds).toEqual(["revoke", "change"]);
    expect(calls()[0]!.ticket).toBe(revoke!.ticket);
    expect(calls()[1]!.generation).toBe(replacement!.generation);
    await wait(() => host.pending()).toEqual([]);
  });

  it("persists a same-turn detach before an identical reattach and retires a deleted workstream", async () => {
    registry.atlas.choose(a, first, 10);
    await start();
    await wait(kinds).toEqual(["change"]);
    registry.atlas.forget(a);
    registry.atlas.choose(a, first, 10);
    await wait(kinds).toEqual(["change", "revoke", "change"]);
    expect(calls()[2]!.generation).not.toBe(calls()[0]!.generation);
    registry.deleteWorkstream(a);
    await wait(kinds).toEqual(["change", "revoke", "change", "revoke"]);
    expect(calls()[3]!.generation).toBe(calls()[2]!.generation);
    expect(host.status).toBe("ready");
  });

  it("retains the opt-out and its pending revoke across restart and further folder changes", async () => {
    registry.atlas.choose(a, first);
    await start();
    await wait(kinds).toEqual(["change"]);
    deliver.mockResolvedValue(null);
    host.setEnabled(a, false);
    await wait(kinds).toEqual(["change", "revoke"]);
    const ticket = calls()[1]!.ticket;
    await restart();
    await wait(() => calls().length).toBeGreaterThan(2);
    expect(host.pending()[0]!.ticket).toBe(ticket);
    registry.atlas.choose(a, second);
    registry.atlas.choose(b, first);
    await wait(() => calls().some(item => item.projectId === b)).toBe(true);
    expect(calls().slice(1).filter(item => item.projectId === a).every(item => item.ticket === ticket)).toBe(true);
    deliver.mockReset().mockImplementation(async item => item.ticket);
    await host.reconnect();
    await wait(() => host.pending()).toEqual([]);
    host.setEnabled(a, true);
    await wait(() => calls().some(item => item.projectId === a && item.kind === "change")).toBe(true);
  });

  it("keeps delivery off during sleep but preserves a detach across a same-folder reattach", async () => {
    registry.atlas.choose(a, first, 10);
    await start();
    await wait(kinds).toEqual(["change"]);
    host.sleep();
    registry.atlas.forget(a);
    registry.atlas.choose(a, first, 10);
    expect(host.pending().map(item => item.kind)).toEqual(["revoke"]);
    expect(await host.refresh()).toBe(false);
    expect(kinds()).toEqual(["change"]);
    await host.wake();
    await wait(kinds).toEqual(["change", "revoke", "change"]);
    expect(calls()[2]!.generation).not.toBe(calls()[0]!.generation);
  });

  it("ignores a rolled-back workstream deletion and detects a later selection while stopped", async () => {
    registry.atlas.choose(a, first, 100);
    await start();
    await wait(kinds).toEqual(["change"]);
    const db = registry.getDatabase();
    const generation = host.sourceGeneration;
    db.exec("CREATE TRIGGER keep_project BEFORE DELETE ON workstreams BEGIN SELECT RAISE(ABORT,'keep'); END");
    expect(() => registry.deleteWorkstream(a)).toThrow("keep");
    expect(registry.atlas.project(a)).toBe(first);
    expect(host.sourceGeneration).toBe(generation);
    expect(host.pending()).toEqual([]);
    host.close();
    registry.atlas.forget(a);
    registry.atlas.choose(a, first, 20);
    await start();
    await wait(kinds).toEqual(["change", "revoke", "change"]);
    expect(host.sourceGeneration).toBeGreaterThan(generation);
  });

  it("distinguishes a temporarily missing or redirected folder from a real detach", async () => {
    registry.atlas.choose(a, first);
    await start();
    await wait(kinds).toEqual(["change"]);
    const saved = first + "-away";
    fs.renameSync(first, saved);
    await host.wake();
    await wait(kinds).toEqual(["change", "incomplete"]);
    fs.symlinkSync(second, first);
    await host.reconnect();
    await wait(kinds).toEqual(["change", "incomplete", "incomplete"]);
    fs.unlinkSync(first);
    fs.renameSync(saved, first);
    await host.wake();
    await wait(kinds).toEqual(["change", "incomplete", "incomplete", "change"]);
    expect(calls()[3]!.revision).toBe(calls()[0]!.revision);
    expect(new Set(calls().map(item => item.generation)).size).toBe(1);
    registry.atlas.forget(a);
    await wait(() => kinds().at(-1)).toBe("revoke");
  });

  it("does not publish a transaction, a partial result or a damaged inventory as a disconnect", async () => {
    registry.atlas.choose(a, first);
    await start();
    await wait(kinds).toEqual(["change"]);
    const db = registry.getDatabase();
    const before = host.sourceGeneration;
    db.exec("BEGIN");
    registry.atlas.forget(a);
    expect(await host.refresh()).toBe(false);
    db.exec("ROLLBACK");
    db.prepare("INSERT INTO atlas_projects VALUES(?,?,?)").run("orphan", second, 500);
    expect(await host.refresh()).toBe(false);
    expect(host.status).toBe("paused");
    db.exec("DELETE FROM atlas_projects WHERE workstream_id='orphan'; ALTER TABLE atlas_projects RENAME TO unavailable");
    expect(await host.refresh()).toBe(false);
    expect(host.sourceGeneration).toBe(before);
    expect(host.pending()).toEqual([]);
    db.exec("ALTER TABLE unavailable RENAME TO atlas_projects");
    expect(await host.refresh()).toBe(true);
    await wait(kinds).toEqual(["change", "change"]);
    expect(calls()[1]!.generation).toBe(calls()[0]!.generation);
  });

  it("rechecks a lost local authority before accepting a delayed reply and refuses a suspended start", async () => {
    registry.atlas.choose(a, first);
    let finish!: (ticket: number) => void;
    deliver.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await start();
    await wait(kinds).toEqual(["change"]);
    registry.getDatabase().exec("CREATE TABLE hub_cutover_hold(id TEXT)");
    finish(calls()[0]!.ticket);
    await wait(() => host.status).toBe("paused");
    expect(host.pending()).toEqual(calls());
    host.close();
    await expect(start()).rejects.toThrow(/suspended/);
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("cancels on sleep, reads fresh files on wake, and closes without publishing a late event", async () => {
    registry.atlas.choose(a, first);
    deliver.mockImplementationOnce(() => new Promise(() => {}));
    await start();
    await wait(kinds).toEqual(["change"]);
    host.sleep();
    expect(deliver.mock.calls[0]![1].aborted).toBe(true);
    fs.writeFileSync(current(), "edited while asleep");
    expect(await host.reconnect()).toBe(false);
    expect(await host.wake()).toBe(true);
    await wait(kinds).toEqual(["change", "change"]);
    expect(calls()[1]!.revision).not.toBe(calls()[0]!.revision);
    deliver.mockImplementationOnce(() => new Promise(() => {}));
    await host.reconnect();
    await wait(kinds).toEqual(["change", "change", "change"]);
    const signal = deliver.mock.calls[2]![1];
    const late = host.refresh();
    host.close();
    expect(signal.aborted).toBe(true);
    expect(await late).toBe(false);
    expect(await host.wake()).toBe(false);
    expect(host.status).toBe("closed");
    registry.atlas.choose(b, first);
    expect(registry.atlas.project(b)).toBe(first);
    expect(deliver).toHaveBeenCalledTimes(3);
  });
});
