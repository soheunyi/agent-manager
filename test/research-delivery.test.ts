import fs from "node:fs";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startLaptopResearchSync } from "../server/laptopResearchSync.ts";
import { Registry } from "../server/registry.ts";
import * as reader from "../server/researchSource.ts";
import type { CheckedChange, DeliverResearch } from "../server/researchSync.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const wait = <T>(fn: () => T) => expect.poll(fn, { timeout: 4_000, interval: 10 });
const original = reader.readResearchSource;

describe("a queued observation at the laptop publisher boundary", () => {
  let home: string;
  let directory: string;
  let storePin: string;
  let root: string;
  let other: string;
  let registry: Registry;
  let id: string;
  let host: NonNullable<Awaited<ReturnType<typeof startLaptopResearchSync>>>;
  const deliver = vi.fn<DeliverResearch>();
  const calls = () => deliver.mock.calls;
  const kinds = () => calls().map(([work]) => work.kind);
  const pending = () => host.pending().map(work => work.kind);

  function save(text: string) {
    const current = path.join(other, "project-history", "CURRENT.md");
    fs.writeFileSync(current + ".tmp", text);
    fs.renameSync(current + ".tmp", current);
  }

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "sync-boundary-")));
    directory = path.join(home, "private");
    root = path.join(home, "one");
    other = path.join(home, "two");
    fs.mkdirSync(directory, { mode: 0o700 });
    storePin = provisionResearchQueue({ home, directory });
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(other, "project-history"), { recursive: true });
    save("prior text");
    registry = new Registry(path.join(home, "registry.db"), { cacheFile: ":memory:" });
    id = registry.createWorkstream("Synthetic").id;
    registry.atlas.choose(id, root);
    deliver.mockReset().mockImplementation(async item => item.ticket);
  });

  afterEach(() => {
    registry.close();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function behindRevoke() {
    host = (await startLaptopResearchSync({ enabled: true, registry, home, directory, storePin, deliver }))!;
    await wait(kinds).toEqual(["change"]);
    const delayed = deferred<number>();
    deliver.mockImplementationOnce(() => delayed.promise);
    registry.atlas.choose(id, other);
    await wait(pending).toEqual(["revoke", "change"]);
    expect(kinds()).toEqual(["change", "revoke"]);
    const [revoke, change] = host.pending();
    expect(calls()[1]![2]).toBeUndefined();
    return { change: change!, acknowledge: () => delayed.resolve(revoke!.ticket) };
  }

  it("never offers a pre-save revision when the revoke ACK beats the debounced file event", async () => {
    const { change, acknowledge } = await behindRevoke();
    save("new private text");
    acknowledge();
    await wait(kinds).toEqual(["change", "revoke", "change"]);
    const [work, , checked] = calls()[2]!;
    expect(work.ticket).toBeGreaterThan(change.ticket);
    expect(work.revision).not.toBe(change.revision);
    expect(checked!.localText("current")).toBe("new private text");
    expect(reader.researchRevision(checked!.metadata)).toBe(work.revision);
    expect(checked).not.toHaveProperty("localFiles");
    expect(JSON.stringify(work)).not.toMatch(/private text|sync-boundary|localText|metadata|CURRENT/);
    await wait(pending).toEqual([]);
  });

  it("reconfirms identical content after a transient mismatch even with no filesystem notification", async () => {
    vi.spyOn(fs, "watch").mockImplementation(() => { throw new Error("missed notification"); });
    const { change, acknowledge } = await behindRevoke();
    const attempts = vi.spyOn(reader, "readResearchSource");
    save("transient");
    attempts.mockImplementationOnce(async (...args) => {
      const seen = await original(...args);
      save("prior text");
      return seen;
    });
    acknowledge();
    await wait(() => attempts.mock.calls.length).toBeGreaterThan(0);
    expect(kinds()).toEqual(["change", "revoke"]);
    await wait(kinds).toEqual(["change", "revoke", "change"]);
    expect(calls()[2]![0].revision).toBe(change.revision);
    expect(calls()[2]![2]!.localText("current")).toBe("prior text");
    await wait(pending).toEqual([]);
  });

  it("holds an unreadable change, reports the problem and resumes the identical revision", async () => {
    const { change, acknowledge } = await behindRevoke();
    save("");
    acknowledge();
    await wait(kinds).toEqual(["change", "revoke", "incomplete"]);
    expect(calls()[2]![2]).toBeUndefined();
    save("prior text");
    await wait(kinds).toEqual(["change", "revoke", "incomplete", "change"]);
    expect(calls()[3]![0].revision).toBe(change.revision);
  });

  it("reuses one checked read and invalidates a later asynchronous step after a second save", async () => {
    vi.spyOn(fs, "watch").mockImplementation(() => { throw new Error("missed notification"); });
    const { acknowledge } = await behindRevoke();
    const reads = vi.spyOn(reader, "readResearchSource");
    const adapter = deferred<CheckedChange>();
    const reply = deferred<number>();
    deliver.mockImplementationOnce(async (_, __, checked) => {
      adapter.resolve(checked!);
      return reply.promise;
    });
    acknowledge();
    const checked = await adapter.promise;
    expect(checked.localText("current")).toBe("prior text");
    expect(reads).toHaveBeenCalledTimes(1);
    expect(await checked.revalidate()).toBe(true);
    save("next");
    expect(await checked.revalidate()).toBe(false);
    const [stale, signal] = calls()[2]!;
    expect(signal.aborted).toBe(true);
    reply.resolve(stale.ticket);
    expect(host.pending()[0]!.ticket).toBe(stale.ticket);
    await wait(kinds).toEqual(["change", "revoke", "change", "change"]);
    expect(calls()[3]![2]!.localText("current")).toBe("next");
    expect(await checked.revalidate()).toBe(false);
  });

  it("retires the binding during an outstanding check without waiting for its file read", async () => {
    const { acknowledge } = await behindRevoke();
    const waiting = deferred<void>();
    const finish = deferred<void>();
    vi.spyOn(reader, "readResearchSource").mockImplementationOnce(async (...args) => {
      const capture = await original(...args);
      waiting.resolve();
      await finish.promise;
      return capture;
    });
    acknowledge();
    await waiting.promise;
    registry.atlas.forget(id);
    await wait(kinds).toEqual(["change", "revoke", "revoke"]);
    finish.resolve();
    await wait(pending).toEqual([]);
    expect(kinds()).toEqual(["change", "revoke", "revoke"]);
  });

  it("consults the committed selection again after a read even without a binding event", async () => {
    const { acknowledge } = await behindRevoke();
    vi.spyOn(reader, "readResearchSource").mockImplementationOnce(async (...args) => {
      const capture = await original(...args);
      registry.getDatabase().prepare("DELETE FROM atlas_projects WHERE workstream_id=?").run(id);
      return capture;
    });
    acknowledge();
    await wait(kinds).toEqual(["change", "revoke", "revoke"]);
    await wait(pending).toEqual([]);
  });
});
