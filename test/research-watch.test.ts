import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeMap, mapPath } from "../server/researchMap.ts";
import { readResearchSource } from "../server/researchSource.ts";
import { watchResearch } from "../server/researchWatch.ts";

type Watch = ReturnType<typeof watchResearch>;
type Options = Parameters<typeof watchResearch>[0];
type Reading = Awaited<ReturnType<typeof readResearchSource>>;

describe("external saves in a temporary project without a browser", () => {
  let home: string;
  let root: string;
  let history: string;
  let current: string;
  let map: string;
  let watch: Watch;
  let changes: string[];

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "atlas-watch-")));
    root = path.join(home, "example");
    history = path.join(root, "project-history");
    current = path.join(history, "CURRENT.md");
    map = mapPath(root, home);
    fs.mkdirSync(root);
    fs.mkdirSync(path.dirname(path.dirname(map)), { recursive: true });
    changes = [];
  });

  afterEach(() => {
    watch?.stop();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const observe = (count: number) => expect.poll(() => changes.length, { timeout: 3_000 }).toBe(count);
  const start = async () => {
    watch = watchResearch({ root, home, onChange: ({ revision }) => { changes.push(revision); }, onRevoke() {} });
    await observe(1);
  };
  const replace = (file: string, data: string | Buffer) => {
    fs.writeFileSync(file + ".tmp", data);
    fs.renameSync(file + ".tmp", file);
  };

  it("finds History after creation, saves to CURRENT, record renames, replacement folders and deletion", async () => {
    await start();
    fs.mkdirSync(history);
    fs.writeFileSync(current, "First");
    await observe(2);
    replace(current, "Other");
    await observe(3);
    const record = path.join(history, "2026-04-01_example.md");
    replace(record, "# Example");
    await observe(4);
    const renamed = path.join(history, "2026-04-01_revised.md");
    fs.renameSync(record, renamed);
    await observe(5);
    fs.unlinkSync(renamed);
    await observe(6);
    expect(changes[5]).toBe(changes[2]);
    fs.renameSync(history, path.join(root, "moved"));
    fs.mkdirSync(history);
    fs.writeFileSync(current, "New directory");
    await observe(7);
    fs.writeFileSync(current, "Still watched");
    await observe(8);
    fs.unlinkSync(current);
    await observe(9);
    fs.rmdirSync(history);
    await observe(10);
    expect(changes[9]).toBe(changes[0]);
  }, 15_000);

  it("follows the app's separate map folder through atomic saves, replacement and deletion", async () => {
    const save = (text: string) => replace(map, encodeMap({
      notes: [{ text, id: "n", color: "blue", group: null, files: [], history: [], x: 1, y: 1 }],
      view: { x: 0, y: 0, zoom: 1 }, edges: [],
    }));
    await start();
    fs.mkdirSync(path.dirname(map));
    save("One");
    await observe(2);
    save("Two");
    await observe(3);
    fs.renameSync(path.dirname(map), path.join(home, "moved"));
    fs.mkdirSync(path.dirname(map));
    save("Three");
    await observe(4);
    save("Four");
    await observe(5);
    fs.unlinkSync(map);
    await observe(6);
    expect(changes[5]).toBe(changes[0]);
  }, 12_000);

  it("keeps the previous complete observation across excluded files and invalid saves", async () => {
    fs.mkdirSync(history);
    fs.writeFileSync(current, "One");
    await start();
    const prior = watch.lastComplete;
    const file = path.join(history, "2026-04-02_bad.md");
    fs.symlinkSync(current, file);
    await expect.poll(() => watch.problem, { timeout: 3_000 }).toBe("partial");
    expect(watch.lastComplete).toBe(prior);
    replace(file, "");
    await expect.poll(() => watch.problem, { timeout: 3_000 }).toBe("incomplete");
    expect(watch.lastComplete).toBe(prior);
    replace(file, "A complete record");
    await observe(2);
    expect(watch.problem).toBeNull();
  }, 10_000);

  it("recovers a missed save on the poll after asynchronous watch errors", async () => {
    vi.useFakeTimers();
    try {
      let closed = 0;
      class BrokenWatch extends EventEmitter {
        close() { closed++; }
        ref() { return this; }
        unref() { return this; }
      }
      const attached = vi.spyOn(fs, "watch").mockImplementation(() => {
        const watcher = new BrokenWatch();
        queueMicrotask(() => watcher.emit("error", new Error("EMFILE")));
        return watcher;
      });
      const initial = deferred<void>();
      const updated = deferred<void>();
      watch = watchResearch({
        root, home,
        onChange({ revision }) {
          changes.push(revision);
          if (changes.length === 1) initial.resolve();
          else updated.resolve();
        },
        onRevoke() {},
      });
      await advance(0);
      await initial.promise;
      expect(closed).toBeGreaterThan(0);
      const before = attached.mock.calls.length;
      fs.mkdirSync(history);
      fs.writeFileSync(current, "Missed save");
      await advance(29_999);
      expect(attached).toHaveBeenCalledTimes(before);
      await advance(1);
      await updated.promise;
      expect(changes[1]).not.toBe(changes[0]);
      expect(attached.mock.calls.length).toBeGreaterThan(before);
    } finally {
      watch?.stop();
      vi.useRealTimers();
    }
  });

  it("can rescan on wake even if native watches cannot be installed", async () => {
    vi.spyOn(fs, "watch").mockImplementation(() => { throw new Error("watch limit"); });
    await start();
    fs.mkdirSync(history);
    fs.writeFileSync(current, "Return");
    watch.wake();
    await observe(2);
    expect(changes[0]).not.toBe(changes[1]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sample = (digest: string) => ({
  state: "complete" as const, omissions: [],
  metadata: { current: { id: "current", digest, mentions: { ids: [], unresolved: 0 } }, history: [], mapDigest: null, notes: null, edges: null },
  localText: () => "private text", *localFiles() { throw new Error("the watcher must never request raw files"); },
});

describe("scheduling and cancellation with a simulated clock", () => {
  let watch: Watch;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  function setup() {
    const read = vi.fn<typeof readResearchSource>().mockResolvedValue(sample("a"));
    const onChange = vi.fn<Options["onChange"]>();
    const onRevoke = vi.fn<Options["onRevoke"]>();
    const detach = vi.fn();
    let event: () => void;
    const listen = vi.fn((_root: string, _home: string, emit: () => void) => {
      event = emit;
      return detach;
    });
    watch = watchResearch({ root: "/fake/project", home: "/fake", onChange, onRevoke }, { read, listen });
    return { read, event: () => event(), listen, detach, onChange, onRevoke };
  }

  it("coalesces a burst without pushing the deadline out, then polls for missed changes", async () => {
    const { read, event, onChange } = setup();
    await advance(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onChange.mock.calls)).not.toMatch(/private|fake|current/);
    for (let i = 0; i < 10; i++) {
      event();
      await advance(19);
    }
    expect(read).toHaveBeenCalledTimes(1);
    await advance(10);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(sample("b"));
    await advance(30_000);
    expect(onChange).toHaveBeenCalledTimes(2);
    await advance(30_000);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("coalesces wake and reconnect, and reannounces the same revision only on reconnect", async () => {
    const { read, event, onChange } = setup();
    await advance(0);
    event();
    watch.wake();
    await advance(0);
    expect(onChange).toHaveBeenCalledTimes(1);
    watch.reconnect();
    watch.reconnect();
    await advance(1_000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[0]![0].revision).toBe(onChange.mock.calls[1]![0].revision);
  });

  it("serializes slow reads and callbacks and does one trailing read for each burst", async () => {
    const { read, event, onChange } = setup();
    const first = deferred<Reading>();
    const delivery = deferred<void>();
    read.mockReturnValueOnce(first.promise).mockResolvedValue(sample("b"));
    onChange.mockReturnValueOnce(delivery.promise);
    await advance(0);
    event();
    event();
    await advance(90_000);
    expect(read).toHaveBeenCalledTimes(1);
    first.resolve(sample("a"));
    await advance(1);
    expect(onChange).not.toHaveBeenCalled();
    await advance(200);
    expect(onChange).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(sample("c"));
    event();
    watch.wake();
    await advance(90_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(watch.lastComplete).toBeNull();
    delivery.resolve();
    await advance(250);
    expect(read).toHaveBeenCalledTimes(3);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(watch.lastComplete).toBe(onChange.mock.calls[1]![0]);
  });

  it("backs off after failures, falls back to periodic reads and resets on recovery", async () => {
    const { read, onChange } = setup();
    read.mockRejectedValue(new Error("private path"));
    await advance(7_000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(watch.problem).toBe("read");
    expect(watch.lastComplete).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    await advance(29_999);
    expect(read).toHaveBeenCalledTimes(4);
    read.mockResolvedValue(sample("ok"));
    await advance(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(watch.problem).toBeNull();
    read.mockResolvedValueOnce({ state: "incomplete", reason: "changed" });
    watch.wake();
    await advance(1_000);
    expect(read).toHaveBeenCalledTimes(7);
    expect(watch.problem).toBeNull();
  });

  it("retries failed delivery even when a save reverts to the last accepted revision", async () => {
    const { read, onChange } = setup();
    await advance(0);
    const first = watch.lastComplete;
    read.mockResolvedValueOnce(sample("b"));
    onChange.mockRejectedValueOnce(new Error("offline"));
    watch.wake();
    await advance(0);
    expect(watch.problem).toBe("delivery");
    expect(watch.lastComplete).toBe(first);
    await advance(1_000);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(watch.lastComplete?.revision).toBe(first?.revision);
    expect(watch.problem).toBeNull();
  });

  it("stops without revoking, removes watches and ignores callbacks from before shutdown", async () => {
    const { read, event, listen, detach, onChange, onRevoke } = setup();
    await advance(0);
    event();
    watch.stop();
    watch.stop();
    event();
    watch.reconnect();
    await advance(90_000);
    expect(detach).toHaveBeenCalledTimes(listen.mock.calls.length);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![1].aborted).toBe(true);
    expect(onRevoke).not.toHaveBeenCalled();
  });

  it("opts out before the initial scan, without waiting for a successful connection", async () => {
    const { read, onRevoke } = setup();
    onRevoke.mockRejectedValueOnce(new Error("local queue full"));
    await expect(watch.optOut()).rejects.toThrow("local queue full");
    await Promise.all([watch.optOut(), watch.optOut()]);
    expect(onRevoke).toHaveBeenCalledTimes(2);
    await advance(90_000);
    expect(read).not.toHaveBeenCalled();
  });

  it("invalidates an in-flight read on opt-out and never publishes the late result", async () => {
    const { read, onChange, onRevoke } = setup();
    const pending = deferred<Reading>();
    read.mockReturnValueOnce(pending.promise);
    await advance(0);
    watch.reconnect();
    await watch.optOut();
    pending.resolve(sample("late"));
    await advance(90_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(watch.lastComplete).toBeNull();
  });

  it("signals revocation even while offline delivery is blocked and ignores its late completion", async () => {
    const { onChange, onRevoke, detach } = setup();
    const pending = deferred<void>();
    onChange.mockReturnValueOnce(pending.promise);
    await advance(0);
    const signal = onChange.mock.calls[0]![1];
    await Promise.all([watch.optOut(), watch.optOut()]);
    expect(signal.aborted).toBe(true);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    pending.resolve();
    await advance(90_000);
    expect(watch.lastComplete).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
