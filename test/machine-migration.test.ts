import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { migrateMemory, reverseMemory } from "../scripts/check-machine-migration.ts";
import { localPath, machineKey, splitMachineKey } from "../shared/machineIdentity.ts";
import { Registry } from "../server/registry.ts";

it("round-trips live, stopped and app identities without changing existing IDs, links or messages", () => {
  const registry = new Registry(":memory:");
  try {
    const db = registry["db"];
    db.exec(`
      INSERT INTO agents(id,source,kind,pane_id,product,agent_session,external_id,created_at,last_seen_at,ended_at) VALUES
        ('a','herdr','codex','w1:p1','codex','session-a',NULL,1,2,NULL),
        ('b','herdr','unknown','w1:p2',NULL,NULL,NULL,1,2,NULL),
        ('c','herdr','claude','w1:p2',NULL,NULL,NULL,1,2,2),
        ('d','codex-app','codex',NULL,NULL,NULL,'session-a',1,2,NULL);
      UPDATE agents SET parent_id='a' WHERE id='b';
      INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES ('b','a','example',2,'am','queued');
    `);
    const original = () => ["agents", "messages", "sqlite_master"].map(table => db.prepare("SELECT * FROM " + table).all());
    const before = original();
    expect(migrateMemory(db, "laptop")).toBe(4);
    expect(db.prepare("SELECT global_key FROM hub_agent_keys ORDER BY agent_id").all().map(r => r.global_key))
      .toEqual(["machine:laptop:codex:session-a", "machine:laptop:pane:w1:p2", "machine:laptop:herdr-stopped:c",
        "machine:laptop:codex-app:session-a"]);
    reverseMemory(db);
    expect(original()).toEqual(before);
    db.exec("INSERT INTO agents(id,source,pane_id,created_at,last_seen_at) VALUES('dup','herdr','w1:p2',3,4)");
    expect(() => migrateMemory(db, "laptop")).toThrow(/Ambiguous/);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='hub_agent_keys'").get()).toBeUndefined();
  } finally { registry.close(); }
});

it("refuses files and attached databases without modifying them", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hub-rehearsal-"));
  const file = path.join(dir, "empty.db");
  const disk = new DatabaseSync(file);
  const memory = new DatabaseSync(":memory:");
  try {
    memory.prepare("ATTACH DATABASE ? AS side").run(file);
    for (const db of [disk, memory]) {
      expect(() => migrateMemory(db, "laptop")).toThrow(/disposable/);
      expect(() => reverseMemory(db)).toThrow(/disposable/);
    }
    expect(disk.prepare("SELECT * FROM sqlite_master").all()).toEqual([]);
  } finally {
    memory.close();
    disk.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("separates matching panes and paths on two machines", () => {
  const key = "pane:w1:p1";
  expect(machineKey("cpu", key)).not.toBe(machineKey("laptop", key));
  expect(splitMachineKey(machineKey("cpu", key))).toEqual({ machine: "cpu", localKey: key });
  expect(() => machineKey("a:b", key)).toThrow();
  const root = { machine: "cpu", path: "/shared/project" };
  expect(localPath("cpu", root)).toBe(root.path);
  expect(() => localPath("laptop", root)).toThrow();
});
