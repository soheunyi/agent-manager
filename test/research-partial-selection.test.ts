import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startLaptopResearchSync } from "../server/laptopResearchSync.ts";
import { provisionResearchQueue } from "../server/researchQueue.ts";
import { Registry } from "../server/registry.ts";
import type { DeliverResearch } from "../server/researchSync.ts";

let home: string, root: string, directory: string, storePin: string, registry: Registry;
let a: string, b: string, original: string;
let host: NonNullable<Awaited<ReturnType<typeof startLaptopResearchSync>>>;
const deliver = vi.fn<DeliverResearch>();
const wait = <T>(fn: () => T) => expect.poll(fn, { timeout: 2000, interval: 15 });
const open = () => new Registry(join(home, "registry.db"), { cacheFile: ":memory:" });
async function start() {
  host = (await startLaptopResearchSync({ registry, enabled: true, directory, home, storePin, deliver }))!;
}
async function restart() {
  registry.close();
  registry = open();
  await start();
}
async function repair() {
  registry.getDatabase().exec("DELETE FROM atlas_projects WHERE workstream_id='orphan'");
  expect(await host.refresh()).toBe(true);
}
const sent = (id: string) => deliver.mock.calls.filter(([w]) => w.projectId === id).map(([w]) => w);
const kinds = (id: string) => sent(id).map(w => w.kind);
beforeEach(async () => {
  home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "sel-")));
  root = join(home, "project");
  directory = join(home, "private");
  fs.mkdirSync(root);
  fs.mkdirSync(directory, { mode: 0o700 });
  storePin = provisionResearchQueue({ home, directory });
  registry = open();
  a = registry.createWorkstream("A").id;
  b = registry.createWorkstream("B").id;
  registry.atlas.choose(a, root, 5);
  deliver.mockReset().mockImplementation(async w => w.ticket);
  await start();
  await wait(() => kinds(a)).toEqual(["change"]);
  original = sent(a)[0]!.generation;
  deliver.mockClear();
  registry.getDatabase().prepare("INSERT INTO atlas_projects VALUES('orphan',?,42)").run(root);
  expect(await host.refresh()).toBe(false);
});
afterEach(() => {
  registry.close();
  fs.rmSync(home, { recursive: true, force: true });
});

it.each([false, true])("pins a choice before repair and never adopts a replacement, restart=%s", async reboot => {
  const folder = join(home, "new");
  fs.mkdirSync(folder);
  registry.atlas.choose(b, folder, 7);
  fs.renameSync(folder, folder + ".away");
  fs.mkdirSync(folder);
  if (reboot) await restart();
  expect(deliver).not.toHaveBeenCalled();
  await repair();
  await wait(() => kinds(b).length).toBe(1);
  expect(kinds(b)).toEqual(["incomplete"]);
  expect(sent(a)[0]?.generation ?? original).toBe(original);
  registry.atlas.choose(b, folder, 8);
  await wait(() => kinds(b)).toEqual(["incomplete", "revoke", "change"]);
});

it("retires a committed forget before repair and keeps its ticket across same-stamp reselection and restart", async () => {
  deliver.mockResolvedValue(null);
  registry.atlas.forget(a);
  await wait(() => kinds(a)).toEqual(["revoke"]);
  const revoke = sent(a)[0]!;
  expect(revoke.generation).toBe(original);
  registry.atlas.choose(a, root, 5);
  expect(host.pending()).toEqual([revoke]);
  await restart();
  expect(host.status).toBe("paused");
  expect(host.pending()).toEqual([revoke]);
  deliver.mockReset().mockImplementation(async w => w.ticket);
  expect(await host.reconnect()).toBe(false);
  await wait(host.pending).toEqual([]);
  expect(sent(a)).toEqual([revoke]);
  await repair();
  await wait(() => kinds(a)).toEqual(["revoke", "change"]);
  expect(sent(a)[1]!.generation).not.toBe(original);
});

it("does not retire a rolled-back delete or forget and drains a committed deletion while paused", async () => {
  const db = registry.getDatabase();
  db.exec("BEGIN");
  registry.atlas.forget(a);
  db.exec("ROLLBACK");
  db.exec("CREATE TRIGGER prevent_delete BEFORE DELETE ON workstreams BEGIN SELECT RAISE(ABORT,'rollback'); END");
  expect(() => registry.deleteWorkstream(a)).toThrow("rollback");
  expect(await host.reconnect()).toBe(false);
  expect(host.pending()).toEqual([]);
  expect(deliver).not.toHaveBeenCalled();
  db.exec("DROP TRIGGER prevent_delete");
  registry.deleteWorkstream(a);
  await wait(() => kinds(a)).toEqual(["revoke"]);
  expect(sent(a)[0]!.generation).toBe(original);
  await restart();
  await repair();
  expect(kinds(a)).toEqual(["revoke"]);
});

it("keeps a committed retirement asleep, then refuses delivery on lost authority", async () => {
  host.sleep();
  registry.atlas.forget(a);
  expect(host.pending().map(w => w.kind)).toEqual(["revoke"]);
  registry.getDatabase().exec("CREATE TABLE hub_cutover_hold(id TEXT)");
  expect(await host.wake()).toBe(false);
  expect(deliver).not.toHaveBeenCalled();
  registry.getDatabase().exec("DROP TABLE hub_cutover_hold");
  expect(await host.reconnect()).toBe(false);
  await wait(() => kinds(a)).toEqual(["revoke"]);
});

it("never acquires another identity through a rolled-back same-path choice", async () => {
  const db = registry.getDatabase();
  fs.renameSync(root, root + ".selected");
  fs.mkdirSync(root);
  db.exec("BEGIN");
  registry.atlas.choose(a, root, 5);
  db.exec("ROLLBACK");
  expect(await host.refresh()).toBe(false);
  expect(host.pending()).toEqual([]);
  await restart();
  await repair();
  await wait(() => kinds(a)).toEqual(["incomplete"]);
  expect(sent(a)[0]!.generation).toBe(original);
});

it("does not infer a detach or reset opt-outs when another project changes", async () => {
  host.setEnabled(a, false);
  await wait(() => kinds(a)).toEqual(["revoke"]);
  await wait(host.pending).toEqual([]);
  registry.atlas.choose(b, root, 7);
  registry.atlas.forget(a);
  registry.atlas.choose(a, root, 5);
  await restart();
  await repair();
  await wait(() => kinds(b)).toEqual(["change"]);
  expect(kinds(a)).toEqual(["revoke"]);
});

it("defers outer transactions and retires only after a committed forget", async () => {
  const db = registry.getDatabase();
  db.exec("BEGIN");
  registry.atlas.forget(a);
  expect(await host.refresh()).toBe(false);
  expect(host.pending()).toEqual([]);
  db.exec("COMMIT");
  expect(await host.refresh()).toBe(false);
  await wait(() => kinds(a)).toEqual(["revoke"]);
  expect(sent(a)[0]!.generation).toBe(original);
});
