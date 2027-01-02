import fs from "node:fs";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalWork } from "../server/researchQueue.ts";
import { openResearchSync, type ResearchInventory } from "../server/researchSync.ts";
import { watchResearch } from "../server/researchWatch.ts";
import { readResearchSource } from "../server/researchSource.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const ack = async (item: LocalWork) => item.ticket;
const poll = <T>(fn: () => T) => expect.poll(fn, { timeout: 4_000, interval: 20 });

describe("local laptop sync with no browser or network", () => {
  let home: string;
  let directory: string;
  let storePin: string;
  let first: string;
  let second: string;
  let file: string;
  let sync: ReturnType<typeof openResearchSync>;
  let supply: () => ResearchInventory | Promise<ResearchInventory>;
  const complete = (sourceGeneration: number, ...roots: string[]): ResearchInventory => ({
    state: "complete", sourceGeneration, projects: roots.map((root, i) => ({ projectId: i ? "B" : "A", root })),
  });
  const open = () => openResearchSync({ directory, storePin, home, bindings: () => supply() });
  const restart = () => { sync.close(); sync = open(); };
  const kinds = () => sync.pending().map(item => item.kind);
  const head = () => sync.pending()[0]!;
  const start = async () => {
    expect(await sync.refresh()).toBe(true);
    await poll(kinds).toEqual(["change"]);
    return head();
  };
  const save = (data: string | Buffer) => {
    fs.writeFileSync(file + ".new", data);
    fs.renameSync(file + ".new", file);
  };

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "sync-synthetic-")));
    first = path.join(home, "local-one");
    second = path.join(home, "local-two");
    file = path.join(first, "project-history", "CURRENT.md");
    directory = path.join(home, "private");
    fs.mkdirSync(directory, { mode: 0o700 });
    storePin = provisionResearchQueue({ home, directory });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(second);
    save("personal-prose");
    supply = () => complete(1, first);
    sync = open();
  });

  afterEach(() => {
    sync.close();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("watches every binding, coalesces real saves, and persists no source names, roots or prose", async () => {
    supply = () => complete(1, first, second);
    await sync.refresh();
    await poll(() => sync.pending().map(item => item.projectId).sort()).toEqual(["A", "B"]);
    const seen = sync.pending().find(item => item.projectId === "A")!;
    save("second-private-edit");
    const latest = () => sync.pending().find(item => item.projectId === "A")!;
    await poll(() => latest().ticket).toBeGreaterThan(seen.ticket);
    expect(latest().revision).not.toBe(seen.revision);
    const other = latest().ticket;
    save("personal-prose");
    await poll(() => latest().ticket).toBeGreaterThan(other);
    expect(latest().revision).toBe(seen.revision);
    expect(sync.pending()).toHaveLength(2);
    expect(await sync.drain(async item => {
      expect(Object.keys(item).sort()).toEqual(["generation", "kind", "observedAt", "projectId", "revision", "ticket"]);
      return item.ticket;
    })).toBe(2);
    sync.close();
    for (const filename of fs.readdirSync(directory)) {
      const location = path.join(directory, filename);
      expect(fs.statSync(location).mode & 0o077).toBe(0);
      expect(fs.readFileSync(location).toString("latin1")).not.toMatch(/local-one|local-two|CURRENT|personal-prose|second-private|sync-synthetic/);
    }
  });

  it("persists opt-out and retries a lost revoke across offline restarts even without an inventory", async () => {
    await start();
    sync.setEnabled("A", false);
    const revoke = head();
    expect(kinds()).toEqual(["revoke"]);
    expect(await sync.drain(async () => { throw new Error("offline"); })).toBe(0);
    restart();
    supply = () => { throw new Error("private root"); };
    expect(await sync.refresh()).toBe(false);
    expect(sync.pending()).toEqual([revoke]);
    expect(await sync.drain(async () => null)).toBe(0);
    restart();
    expect(await sync.drain(ack)).toBe(1);
    supply = () => complete(2, second, first);
    await sync.refresh();
    await poll(kinds).toEqual(["change"]);
    expect(head().projectId).toBe("B");
    sync.setEnabled("A", true);
    await poll(() => sync.pending().length).toBe(2);
    expect(head().projectId).toBe("B");
  });

  it("preserves one revoke across repeated opt-ins and edits and drains it first", async () => {
    await start();
    sync.setEnabled("A", false);
    const revoke = head();
    sync.setEnabled("A", true);
    await poll(kinds).toEqual(["revoke", "change"]);
    sync.setEnabled("A", false);
    sync.setEnabled("A", true);
    await poll(kinds).toEqual(["revoke", "change"]);
    expect(head()).toEqual(revoke);
    const later = sync.pending()[1]!;
    const reply = deferred<number>();
    const attempt = sync.drain(() => reply.promise);
    save("new content");
    await poll(() => sync.pending()[1]?.ticket).toBeGreaterThan(later.ticket);
    expect(await sync.drain(ack)).toBe(0);
    reply.resolve(revoke.ticket);
    expect(await attempt).toBe(1);
    expect(kinds()).toEqual(["change"]);
    expect(await sync.drain(ack)).toBe(1);
  });

  it("retires the old binding on a rebind and a disconnect, including a late ACK", async () => {
    const before = await start();
    const reply = deferred<number>();
    const started = deferred<AbortSignal>();
    const sending = sync.drain((_, signal) => { started.resolve(signal); return reply.promise; });
    const signal = await started.promise;
    supply = () => complete(2, second);
    await sync.refresh();
    expect(signal.aborted).toBe(true);
    expect(await sending).toBe(0);
    await poll(kinds).toEqual(["revoke", "change"]);
    expect(head().generation).toBe(before.generation);
    expect(sync.pending()[1]!.generation).not.toBe(before.generation);
    reply.resolve(before.ticket);
    expect(await sync.drain(async () => before.ticket)).toBe(0);
    expect(await sync.drain(ack)).toBe(1);
    const bound = head();
    expect(await sync.drain(ack)).toBe(1);
    supply = () => complete(3);
    await sync.refresh();
    restart();
    await sync.refresh();
    expect(kinds()).toEqual(["revoke"]);
    expect(head().generation).toBe(bound.generation);
  });

  it("holds pending work on partial, unavailable, invalid or stale inventory and ignores late results", async () => {
    const before = await start();
    const late = deferred<ResearchInventory>();
    supply = () => late.promise;
    const refresh = sync.refresh();
    supply = () => complete(3, first);
    expect(await sync.refresh()).toBe(true);
    late.resolve(complete(2));
    expect(await refresh).toBe(false);
    for (const result of [
      { state: "unavailable" }, { state: "partial" }, complete(3), complete(2),
      complete(4, first, second, first), complete(4, "not-absolute"),
    ] as ResearchInventory[]) {
      supply = () => result;
      expect(await sync.refresh()).toBe(false);
      expect(sync.pending()).toEqual([before]);
      expect(await sync.drain(ack)).toBe(0);
    }
    restart();
    supply = () => complete(2);
    expect(await sync.refresh()).toBe(false);
    supply = () => complete(4, first);
    expect(await sync.refresh()).toBe(true);
    await poll(() => sync.drain(ack)).toBe(1);
  });

  it("rechecks a pending signal on restart, retries its ticket and confirms identical content on reconnect", async () => {
    const before = await start();
    expect(await sync.drain(async () => null)).toBe(0);
    restart();
    expect(await sync.drain(ack)).toBe(0);
    await sync.refresh();
    const offered: LocalWork[] = [];
    await poll(() => sync.drain(async work => { offered.push(work); return work.ticket; })).toBe(1);
    expect(offered).toEqual([before]);
    await sync.reconnect();
    await poll(kinds).toEqual(["change"]);
    expect(head().ticket).toBeGreaterThan(before.ticket);
    expect(head().revision).toBe(before.revision);
    restart();
    save("edited while stopped");
    await sync.refresh();
    await poll(() => head().revision).not.toBe(before.revision);
    expect(kinds()).toEqual(["change"]);
  });

  it("does not let a lost or aborted ACK consume a retried ticket, even when the number matches", async () => {
    const before = await start();
    const pending = deferred<number>();
    const controller = new AbortController();
    const sent = deferred<AbortSignal>();
    const run = sync.drain((_, signal) => { sent.resolve(signal); return pending.promise; }, controller.signal);
    const signal = await sent.promise;
    controller.abort();
    expect(signal.aborted).toBe(true);
    expect(await run).toBe(0);
    const later = deferred<number>();
    const retry = sync.drain(() => later.promise);
    pending.resolve(before.ticket);
    await sync.reconnect();
    expect(await retry).toBe(0);
    later.resolve(before.ticket);
    await poll(() => sync.drain(ack)).toBe(1);
    expect(sync.pending()).toEqual([]);
  });

  it("reports incomplete and partial captures and confirms identical content after each recovery", async () => {
    const initial = await start();
    for (const [bytes, kind] of [["", "incomplete"], [Buffer.from([0]), "partial"]] as const) {
      expect(await sync.drain(ack)).toBe(1);
      save(bytes);
      await poll(kinds).toEqual([kind]);
      expect(head().revision).toBeNull();
      expect(await sync.drain(ack)).toBe(1);
      save("personal-prose");
      await poll(kinds).toEqual(["change"]);
      expect(head().revision).toBe(initial.revision);
      expect(head().ticket).toBeGreaterThan(initial.ticket);
    }
  }, 12_000);

  it("checks the current generation after a matching reply, including for revokes", async () => {
    await start();
    expect(await sync.drain(async item => {
      queueMicrotask(() => sync.setEnabled("A", false));
      return item.ticket;
    })).toBe(0);
    const revoke = head();
    expect(revoke.kind).toBe("revoke");
    expect(await sync.drain(async item => {
      queueMicrotask(() => sync.setEnabled("A", true));
      return item.ticket;
    })).toBe(0);
    await poll(kinds).toEqual(["revoke", "change"]);
    expect(head()).toEqual(revoke);
    expect(await sync.drain(ack)).toBe(1);
    expect(kinds()).toEqual(["change"]);
  });

  it("releases a superseded delivery even when its adapter loses the reply forever", async () => {
    const prior = await start();
    const waiting = deferred<AbortSignal>();
    const run = sync.drain((_, signal) => {
      waiting.resolve(signal);
      return new Promise(() => {});
    });
    const signal = await waiting.promise;
    save("superseding edit");
    await poll(() => signal.aborted).toBe(true);
    expect(await run).toBe(0);
    expect(head().ticket).toBeGreaterThan(prior.ticket);
    expect(await sync.drain(ack)).toBe(1);
  });

  it("rolls back the preference and prior queue item together if revocation cannot be stored", async () => {
    const original = await start();
    sync.close();
    const location = path.join(directory, "research-sync.db");
    const inject = new DatabaseSync(location);
    inject.exec(`CREATE TRIGGER block_revoke BEFORE INSERT ON pending WHEN NEW.kind='revoke'
      BEGIN SELECT RAISE(ABORT,'simulated write failure'); END`);
    inject.close();
    sync = open();
    expect(() => sync.setEnabled("A", false)).toThrow(/simulated/);
    restart();
    expect(sync.pending()).toEqual([original]);
    await sync.refresh();
    await poll(() => sync.drain(ack)).toBe(1);
  });

  it("can revoke another project while one is stalled and preserves both states on close", async () => {
    supply = () => complete(1, first, second);
    await sync.refresh();
    await poll(kinds).toEqual(["change", "change"]);
    sync.setEnabled("B", false);
    const waiting = deferred<AbortSignal>();
    const late = deferred<number>();
    const pass = sync.drain(async (work, signal) => {
      if (work.projectId === "B") return work.ticket;
      waiting.resolve(signal);
      return late.promise;
    });
    const signal = await waiting.promise;
    await poll(kinds).toEqual(["change"]);
    const before = head();
    restart();
    expect(signal.aborted).toBe(true);
    late.resolve(before.ticket);
    expect(await pass).toBe(1);
    await sync.refresh();
    await poll(() => sync.drain(ack)).toBe(1);
    expect(sync.pending()).toEqual([]);
  });

  it("keeps an unreadable binding and its generation until the trusted set actually removes it", async () => {
    const before = await start();
    expect(await sync.drain(ack)).toBe(1);
    const moved = path.join(home, "away");
    fs.renameSync(first, moved);
    await sync.wake();
    await poll(kinds).toEqual(["incomplete"]);
    expect(head().generation).toBe(before.generation);
    fs.renameSync(moved, first);
    await sync.wake();
    await poll(kinds).toEqual(["change"]);
    expect(head().revision).toBe(before.revision);
    expect(head().generation).toBe(before.generation);
  });

  it("refuses concurrent owners, linked stores and nonprivate directories", () => {
    expect(() => open()).toThrow(/private/);
    sync.close();
    fs.chmodSync(directory, 0o755);
    expect(() => open()).toThrow(/private/);
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, "research-sync.db");
    fs.renameSync(file, file + ".old");
    fs.symlinkSync(file + ".old", file);
    expect(() => open()).toThrow(/private/);
  });

  it("reports read exceptions without names and retries a failed local enqueue", async () => {
    const read = vi.fn<typeof readResearchSource>().mockImplementation(readResearchSource);
    const problems = vi.fn().mockRejectedValueOnce(new Error("unavailable"));
    const revisions: string[] = [];
    const watcher = watchResearch({
      root: first, home, onChange: change => { revisions.push(change.revision); },
      onProblem: problems, onRevoke() {},
    }, { read, listen: () => () => {} });
    try {
      await poll(() => revisions.length).toBe(1);
      read.mockRejectedValue(new Error("secret-name"));
      watcher.wake();
      await poll(() => watcher.problem).toBe("delivery");
      watcher.wake();
      await poll(() => watcher.problem).toBe("read");
      expect(problems.mock.calls.map(args => args[0])).toEqual(["read", "read"]);
      expect(JSON.stringify(problems.mock.calls)).not.toContain("secret-name");
      read.mockImplementation(readResearchSource);
      watcher.wake();
      await poll(() => revisions.length).toBe(2);
      expect(revisions[1]).toBe(revisions[0]);
    } finally {
      watcher.stop();
    }
  });
});
