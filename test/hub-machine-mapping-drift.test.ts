import { expect, it } from "vitest";
import { migrateMemory, rehearseMachineIndexes, reverseMemory } from "../scripts/check-machine-migration.ts";
import { Registry } from "../server/registry.ts";

it.each([
  ["a different machine prefix", "UPDATE hub_agent_keys SET global_key='machine:cpu:pane:w1:p1'"],
  ["a reassigned pane", "UPDATE agents SET pane_id='w1:p9'"],
  ["a matching edit to both sides", `UPDATE agents SET pane_id='w1:p9';
    UPDATE hub_agent_keys SET local_key='pane:w1:p9', global_key='machine:laptop:pane:w1:p9'`],
  ["a second origin", "INSERT INTO hub_identity_origin SELECT 'cpu',count,digest FROM hub_identity_origin"],
])("preserves evidence and rejects %s even when the mapping count stays constant", (_, change) => {
  const registry = new Registry(":memory:");
  const db = registry.getDatabase();
  try {
    db.exec("INSERT INTO agents(id,source,pane_id,created_at,last_seen_at) VALUES('one','herdr','w1:p1',1,2)");
    migrateMemory(db, "laptop");
    db.exec(change);
    const snapshot = () => ["agents", "hub_agent_keys", "hub_identity_origin", "sqlite_master"].map(table =>
      db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all());
    const changed = snapshot();
    expect(() => rehearseMachineIndexes(db)).toThrow("changed after migration");
    expect(() => reverseMemory(db)).toThrow("changed after migration");
    expect(snapshot()).toEqual(changed);
    expect(db.isTransaction).toBe(false);
  } finally { registry.close(); }
});
