import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startLaptopResearchSync } from "../server/laptopResearchSync.ts";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { openResearchSync, type CheckedChange, type DeliverResearch, type ResearchInventory } from "../server/researchSync.ts";
import { Registry } from "../server/registry.ts";

let home: string, directory: string, storePin: string, a: string, b: string, first: string, second: string;
let registry: Registry;
const open = () => new Registry(join(home, "registry.db"), { cacheFile: ":memory:" });
const deliver = vi.fn<DeliverResearch>();
const sent = (id: string) => deliver.mock.calls.filter(([w]) => w.projectId === id).map(([w]) => w);
const kinds = (id: string) => sent(id).map(w => w.kind);
const wait = <T>(fn: () => T) => expect.poll(fn, { timeout: 2_000, interval: 15 });
const start = async () => (await startLaptopResearchSync({ enabled: true, home, directory, storePin, registry, deliver }))!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "refresh-")));
  directory = join(home, "queue");
  fs.mkdirSync(directory, { mode: 0o700 });
  storePin = provisionResearchQueue({ home, directory });
  first = join(home, "first");
  second = join(home, "second");
  fs.mkdirSync(first);
  registry = open();
  a = registry.createWorkstream("A").id;
  b = registry.createWorkstream("B").id;
  registry.atlas.choose(a, first, 1);
  registry.atlas.choose(b, second, 2);
  deliver.mockReset().mockImplementation(async work => work.ticket);
});

afterEach(() => {
  registry.close();
  fs.rmSync(home, { recursive: true, force: true });
});

it("withdraws a checked change while waiting for an asynchronous inventory but still drains opt-outs", async () => {
  const inventory: ResearchInventory = { state: "complete", sourceGeneration: 1,
    projects: [{ projectId: a, root: first }, { projectId: b, root: second }] };
  const next = deferred<ResearchInventory>();
  const reply = deferred<number>();
  const offered = deferred<{ checked: CheckedChange; signal: AbortSignal; ticket: number }>();
  let bindings: ResearchInventory | Promise<ResearchInventory> = inventory;
  const sync = openResearchSync({ home, directory, storePin, bindings: () => bindings });
  try {
    await sync.refresh();
    await wait(() => sync.pending().length).toBe(2);
    const pass = sync.drain((work, signal, checked) => {
      if (work.projectId !== a) return Promise.resolve(null);
      offered.resolve({ checked: checked!, signal, ticket: work.ticket });
      return reply.promise;
    });
    const old = await offered.promise;
    bindings = next.promise;
    const refreshing = sync.refresh();
    expect(await old.checked.revalidate()).toBe(false);
    expect(old.signal.aborted).toBe(true);
    reply.resolve(old.ticket);
    expect(await pass).toBe(0);
    sync.setEnabled(b, false);
    expect(await sync.drain(deliver)).toBe(1);
    expect(kinds(b)).toEqual(["revoke"]);
    expect(kinds(a)).toEqual([]);
    expect(sync.pending().map(w => w.ticket)).toEqual([old.ticket]);
    next.resolve(inventory);
    expect(await refreshing).toBe(true);
    expect(await sync.drain(deliver)).toBe(1);
    expect(sent(a)[0]?.ticket).toBe(old.ticket);
    expect(await old.checked.revalidate()).toBe(false);
  } finally {
    sync.close();
  }
});

it.each(["orphan", "malformed", "invalid timestamp", "missing note table"])(
  "remembers available and missing directories through a partial startup and restart (%s)", async problem => {
    const db = registry.getDatabase();
    if (problem === "missing note table") db.exec("ALTER TABLE atlas_note_links RENAME TO saved");
    else if (problem === "invalid timestamp") {
      db.prepare("INSERT INTO atlas_projects VALUES(?,?,9223372036854775807)").run(registry.createWorkstream("Bad").id, first);
    } else if (problem === "malformed") registry.atlas.choose(registry.createWorkstream("Bad").id, "relative", 3);
    else db.prepare("INSERT INTO atlas_projects VALUES('orphan',?,3)").run(first);
    expect((await start()).status).toBe("paused");
    registry.close();
    fs.renameSync(first, first + ".selected");
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    registry = open();
    const host = await start();
    expect(host.status).toBe("paused");
    expect(deliver).not.toHaveBeenCalled();
    if (problem === "missing note table") registry.getDatabase().exec("ALTER TABLE saved RENAME TO atlas_note_links");
    else registry.getDatabase().exec("DELETE FROM atlas_projects WHERE chosen_at>=3");
    expect(await host.refresh()).toBe(true);
    await wait(() => deliver.mock.calls.length).toBe(2);
    expect(kinds(a)).toEqual(["incomplete"]);
    expect(kinds(b)).toEqual(["incomplete"]);
    fs.renameSync(first, first + ".replacement");
    fs.renameSync(first + ".selected", first);
    await host.reconnect();
    await wait(() => kinds(a)).toEqual(["incomplete", "change"]);
    expect(sent(a)[1]!.generation).toBe(sent(a)[0]!.generation);
    await wait(() => kinds(b)).toEqual(["incomplete", "incomplete"]);
    registry.atlas.choose(b, second, 4);
    await wait(() => kinds(b)).toEqual(["incomplete", "incomplete", "revoke", "change"]);
  });

it.each(["forget", "delete"])("isolates a failed retirement from an unrelated committed %s", async action => {
  const queue = new DatabaseSync(join(directory, "research-sync.db"));
  queue.exec(`CREATE TRIGGER fail_first BEFORE INSERT ON pending
    WHEN NEW.kind='revoke' AND NEW.projectId='${a}'
    BEGIN SELECT RAISE(ABORT,'simulated write failure'); END`);
  queue.close();
  fs.mkdirSync(second);
  const host = await start();
  await wait(() => deliver.mock.calls.length).toBe(2);
  await wait(host.pending).toEqual([]);
  const original = sent(b)[0]!.generation;
  deliver.mockClear();
  registry.atlas.forget(a);
  if (action === "forget") registry.atlas.forget(b);
  else registry.deleteWorkstream(b);
  expect(host.pending().map(w => [w.projectId, w.kind, w.generation])).toEqual([[b, "revoke", original]]);
  await wait(() => kinds(b)).toEqual(["revoke"]);
  expect(host.status).toBe("paused");
  expect(kinds(a)).toEqual([]);
  await wait(host.pending).toEqual([]);
  host.close();
  const repaired = new DatabaseSync(join(directory, "research-sync.db"));
  repaired.exec("DROP TRIGGER fail_first");
  repaired.close();
  await start();
  await wait(() => kinds(a)).toEqual(["revoke"]);
  expect(kinds(b)).toEqual(["revoke"]);
});
