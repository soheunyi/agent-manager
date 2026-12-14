import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { migrateMemory, rehearseMachineIndexes, reverseMemory } from "../scripts/check-machine-migration.ts";
import { Registry } from "../server/registry.ts";
import { splitMachineKey } from "../shared/machineIdentity.ts";

function seed(db: DatabaseSync) {
  db.exec(`
    INSERT INTO agents(id,source,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('owner','herdr','codex','chat','w2:p3',NULL,1,2),
      ('app','codex-app',NULL,NULL,NULL,'chat',1,2);
    UPDATE agents SET parent_id='owner' WHERE id='app';
    INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome)
      VALUES ('owner','app','example',2,'am','queued');
  `);
}

function snapshot(db: DatabaseSync) {
  return ["sqlite_master", "agents", "messages"].map(name =>
    db.prepare("SELECT * FROM " + name + " ORDER BY rowid").all());
}

function assertOriginalConstraints(db: DatabaseSync) {
  expect(() => db.exec(`INSERT INTO agents(id,source,product,agent_session,pane_id,created_at,last_seen_at)
    VALUES ('dup','herdr','codex','chat','w2:p4',1,2)`)).toThrow(/agents.product, agents.agent_session/);
  expect(() => db.exec(`INSERT INTO agents(id,source,external_id,created_at,last_seen_at)
    VALUES ('dup','codex-app','chat',1,2)`)).toThrow(/agents.source, agents.external_id/);
}

it.each(["laptop", "cpu"])("scopes native session IDs starting from %s and restores both original indexes", machine => {
  const registry = new Registry(":memory:");
  const db = registry["db"];
  try {
    seed(db);
    const before = snapshot(db);
    expect(migrateMemory(db, machine)).toBe(2);
    const mapped = snapshot(db);
    const checks = rehearseMachineIndexes(db);
    expect(new Set(checks.map(c => c.global)).size).toBe(4);
    for (const source of ["herdr", "codex-app"]) {
      const keys = checks.filter(c => c.source === source).map(c => splitMachineKey(c.global));
      expect(keys.map(k => k.machine).sort()).toEqual(["cpu", "laptop"]);
      expect(keys[0]!.localKey).toBe(keys[1]!.localKey);
    }
    expect(snapshot(db)).toEqual(mapped);
    expect(db.prepare("SELECT count(*) AS n FROM hub_agent_keys").get()?.n).toBe(2);
    reverseMemory(db);
    expect(snapshot(db)).toEqual(before);
    assertOriginalConstraints(db);
  } finally { registry.close(); }
});

it("rolls back the changed indexes and all fixture writes on a mid-rehearsal failure", () => {
  const registry = new Registry(":memory:");
  const db = registry["db"];
  try {
    seed(db);
    db.exec(`CREATE TRIGGER stop_after_two BEFORE INSERT ON agents
      WHEN (SELECT count(*) FROM agents) >= 4 BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    const original = snapshot(db);
    migrateMemory(db, "laptop");
    const mapped = snapshot(db);
    const keys = db.prepare("SELECT * FROM hub_agent_keys ORDER BY agent_id").all();
    expect(() => rehearseMachineIndexes(db)).toThrow(/injected failure/);
    expect(snapshot(db)).toEqual(mapped);
    expect(db.prepare("SELECT * FROM hub_agent_keys ORDER BY agent_id").all()).toEqual(keys);
    reverseMemory(db);
    expect(snapshot(db)).toEqual(original);
    assertOriginalConstraints(db);
  } finally { registry.close(); }
});

it("refuses unmapped rows and preserves them on failure", () => {
  const registry = new Registry(":memory:");
  const db = registry["db"];
  try {
    migrateMemory(db, "laptop");
    seed(db);
    const before = snapshot(db);
    expect(() => rehearseMachineIndexes(db)).toThrow(/Incomplete machine mapping/);
    expect(() => reverseMemory(db)).toThrow(/changed after migration/);
    expect(snapshot(db)).toEqual(before);
  } finally { registry.close(); }
});

it("refuses a disk registry or an attached database before attempting any DDL", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-index-"));
  const file = path.join(dir, "test.sqlite");
  const memory = new DatabaseSync(":memory:");
  const disk = new DatabaseSync(file);
  try {
    expect(() => rehearseMachineIndexes(disk)).toThrow(/disposable/);
    memory.prepare("ATTACH DATABASE ? AS other").run(file);
    expect(() => rehearseMachineIndexes(memory)).toThrow(/disposable/);
    expect(disk.prepare("SELECT * FROM sqlite_master").all()).toEqual([]);
  } finally {
    memory.close();
    disk.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
