import fs from "node:fs";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startLaptopResearchSync } from "../server/laptopResearchSync.ts";
import { Registry } from "../server/registry.ts";
import * as source from "../server/researchSource.ts";
import type { DeliverResearch } from "../server/researchSync.ts";

let storePin: string;
let home: string, directory: string, root: string, file: string, registry: Registry, id: string;
let host: NonNullable<Awaited<ReturnType<typeof startLaptopResearchSync>>>;
const deliver = vi.fn<DeliverResearch>();
const wait = <T>(fn: () => T) => expect.poll(fn, { timeout: 2000, interval: 15 });
const kinds = () => deliver.mock.calls.map(([work]) => work.kind);
const open = () => new Registry(join(home, "registry.db"), { cacheFile: ":memory:" });
async function start() {
  host = (await startLaptopResearchSync({ enabled: true, directory, storePin, home, registry, deliver }))!;
}
function replace(text: string) {
  fs.renameSync(root, root + ".original");
  fs.mkdirSync(join(root, "project-history"), { recursive: true });
  fs.writeFileSync(join(root, "project-history", "CURRENT.md"), text);
}
function partial() {
  registry.getDatabase().prepare("INSERT INTO atlas_projects VALUES(?,?,?)").run("orphan", root, 14);
}

beforeEach(async () => {
  home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "q410-")));
  directory = join(home, "queue");
  file = join(directory, "research-sync.db");
  fs.mkdirSync(directory, { mode: 0o700 });
  storePin = provisionResearchQueue({ home, directory });
  root = join(home, "project");
  fs.mkdirSync(join(root, "project-history"), { recursive: true });
  fs.writeFileSync(join(root, "project-history", "CURRENT.md"), "selected");
  registry = open();
  id = registry.createWorkstream("Synthetic").id;
  registry.atlas.choose(id, root, 1);
  deliver.mockReset().mockImplementation(async work => work.ticket);
  await start();
  await wait(kinds).toEqual(["change"]);
  await wait(host.pending).toEqual([]);
  deliver.mockClear();
});
afterEach(() => {
  registry.close();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

it.each(["wake", "restart"])("blocks same-path replacement through %s until explicit reselection", async mode => {
  if (mode === "wake") host.sleep();
  else registry.close();
  replace("replacement");
  if (mode === "wake") await host.wake();
  else { registry = open(); await start(); }
  await wait(() => kinds().length).toBeGreaterThan(0);
  expect(kinds()).toEqual(["incomplete"]);
  expect(deliver.mock.calls[0]![2]).toBeUndefined();
  registry.atlas.choose(id, root, 2);
  await wait(kinds).toEqual(["incomplete", "revoke", "change"]);
  expect(deliver.mock.calls[2]![2]?.localText("current")).toBe("replacement");
});

it("drains an opt-out with an unrelated orphan while content stays paused", async () => {
  partial();
  expect(await host.refresh()).toBe(false);
  host.setEnabled(id, false);
  expect(await host.reconnect()).toBe(false);
  await wait(host.pending).toEqual([]);
  expect(kinds()).toEqual(["revoke"]);
  expect(host.status).toBe("paused");
});

it("never recreates a missing queue after an acknowledged opt-out", async () => {
  host.setEnabled(id, false);
  await wait(kinds).toEqual(["revoke"]);
  await wait(host.pending).toEqual([]);
  host.close();
  fs.renameSync(file, file + ".lost");
  await expect(start()).rejects.toThrow();
  expect(fs.existsSync(file)).toBe(false);
});

it("does not acquire a new identity from a first missing folder or by toggling enable", async () => {
  const missing = root + ".missing";
  registry.atlas.choose(id, missing, 5);
  await wait(kinds).toEqual(["revoke", "incomplete"]);
  fs.mkdirSync(missing);
  host.setEnabled(id, false);
  await wait(host.pending).toEqual([]);
  host.setEnabled(id, true);
  await wait(() => kinds().at(-1)).toBe("incomplete");
  expect(kinds()).not.toContain("change");
  registry.atlas.choose(id, missing, 6);
  await wait(() => kinds().at(-1)).toBe("change");
});

it("rechecks the original identity after asynchronous preparation even for identical content", async () => {
  deliver.mockImplementation(async () => new Promise(() => {}));
  await host.reconnect();
  await wait(kinds).toEqual(["change"]);
  const [, signal, checked] = deliver.mock.calls[0]!;
  expect(await checked!.revalidate()).toBe(true);
  replace("selected");
  expect(await checked!.revalidate()).toBe(false);
  expect(signal.aborted).toBe(true);
  await wait(kinds).toEqual(["change", "incomplete"]);
});

it("keeps a pending revoke through sleep, closure, unavailable selection and restart", async () => {
  host.sleep();
  registry.getDatabase().exec("ALTER TABLE atlas_projects RENAME TO unavailable");
  host.setEnabled(id, false);
  const ticket = host.pending()[0]!.ticket;
  expect(await host.reconnect()).toBe(false);
  expect(kinds()).toEqual([]);
  deliver.mockImplementation(async () => new Promise(() => {}));
  expect(await host.wake()).toBe(false);
  await wait(kinds).toEqual(["revoke"]);
  const [, signal] = deliver.mock.calls[0]!;
  host.close();
  expect(signal.aborted).toBe(true);
  expect(await host.reconnect()).toBe(false);
  deliver.mockReset().mockImplementation(async work => work.ticket);
  await start();
  await wait(host.pending).toEqual([]);
  expect(kinds()).toEqual(["revoke"]);
  expect(deliver.mock.calls[0]![0].ticket).toBe(ticket);
  expect(host.status).toBe("paused");
});

it("blocks revokes on lost authority and refuses a late acknowledgement", async () => {
  partial();
  await host.refresh();
  const db = registry.getDatabase();
  db.exec("CREATE TABLE hub_cutover_hold(id TEXT)");
  host.setEnabled(id, false);
  await host.reconnect();
  expect(kinds()).toEqual([]);
  const [held] = host.pending();
  expect(held?.kind).toBe("revoke");
  db.exec("DROP TABLE hub_cutover_hold");
  let finish!: (ticket: number) => void;
  deliver.mockImplementation(async () => new Promise(resolve => { finish = resolve; }));
  await host.refresh();
  await wait(kinds).toEqual(["revoke"]);
  db.exec("CREATE TABLE hub_cutover_hold(id TEXT)");
  finish(held!.ticket);
  await wait(() => deliver.mock.calls[0]![1].aborted).toBe(true);
  expect(host.pending()).toEqual([held]);
});

it("drains a revoke without resuming an unrelated project on a malformed partial selection", async () => {
  const second = registry.createWorkstream("Second").id;
  registry.atlas.choose(second, root, 2);
  await wait(kinds).toEqual(["change"]);
  partial();
  await host.refresh();
  deliver.mockClear();
  host.setEnabled(id, false);
  await wait(kinds).toEqual(["revoke"]);
  await wait(host.pending).toEqual([]);
  expect(await host.reconnect()).toBe(false);
  expect(kinds()).toEqual(["revoke"]);
});

it("distinguishes first provisioning from reopening even when another valid store exists", async () => {
  host.setEnabled(id, false);
  await wait(host.pending).toEqual([]);
  host.close();
  expect(() => provisionResearchQueue({ home, directory })).toThrow();
  fs.renameSync(file, file + ".pinned");
  const fresh = provisionResearchQueue({ home, directory });
  expect(fresh).not.toBe(storePin);
  await expect(start()).rejects.toThrow();
  fs.renameSync(file, file + ".other");
  fs.copyFileSync(file + ".pinned", file);
  await expect(start()).rejects.toThrow();
  fs.renameSync(file + ".pinned", file);
  await start();
  expect(host.status).toBe("ready");
  const second = registry.createWorkstream("Second").id;
  registry.atlas.choose(second, root, 200);
  await wait(kinds).toEqual(["revoke", "change"]);
  expect(deliver.mock.calls[1]![0].projectId).toBe(second);
  expect(host.pending()).toEqual([]);
});

it("pauses when the pinned database disappears under a running owner", async () => {
  fs.renameSync(file, file + ".away");
  expect(await host.reconnect()).toBe(false);
  expect(host.status).toBe("paused");
  expect(() => host.setEnabled(id, false)).toThrow();
  expect(kinds()).toEqual([]);
  expect(fs.existsSync(file)).toBe(false);
});

it("rejects a capture from the replacement even when the original is already back at revalidation", async () => {
  deliver.mockImplementation(async () => new Promise(() => {}));
  await host.reconnect();
  await wait(kinds).toEqual(["change"]);
  const [, signal, checked] = deliver.mock.calls[0]!;
  const read = source.readResearchSource;
  vi.spyOn(source, "readResearchSource").mockImplementationOnce(async (...args) => {
    replace("selected");
    const result = await read(...args);
    fs.renameSync(root, root + ".replacement");
    fs.renameSync(root + ".original", root);
    return result;
  });
  expect(await checked!.revalidate()).toBe(false);
  expect(signal.aborted).toBe(true);
});

it("holds an in-flight change if the store is removed before revalidation", async () => {
  deliver.mockImplementation(async () => new Promise(() => {}));
  await host.reconnect();
  await wait(kinds).toEqual(["change"]);
  const [, signal, checked] = deliver.mock.calls[0]!;
  fs.renameSync(file, file + ".away");
  expect(await checked!.revalidate()).toBe(false);
  expect(signal.aborted).toBe(true);
  await wait(() => host.status).toBe("paused");
  expect(fs.existsSync(file)).toBe(false);
});
