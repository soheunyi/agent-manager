import { afterEach, expect, it } from "vitest";
import { migrateMemory } from "../scripts/check-machine-migration.ts";
import { matchReportIdentity } from "../server/machineLookup.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

const opened: Registry[] = [];
afterEach(() => {
  for (const reg of opened.splice(0)) reg.close();
});

function fixture() {
  const reg = new Registry(":memory:");
  opened.push(reg);
  const db = reg.getDatabase();
  db.exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('cli','herdr','agy',NULL,'same','w1:p1',NULL,1,1),
      ('app','agy-app','agy','agy-app',NULL,NULL,'same',1,1),
      ('claude','herdr','claude',NULL,'same','w1:p2',NULL,1,1),
      ('desktop','claude-app','claude',NULL,NULL,NULL,'same',1,1);
  `);
  migrateMemory(db, "hub");
  db.exec("ALTER TABLE agents ADD COLUMN machine TEXT; UPDATE agents SET machine='hub'");
  return db;
}
const cli: HubAgent = { provider: "agy-cli", pane: "w1:p1", status: "idle", session: "same", revision: "r" };
const desktop: HubAgent = { ...cli, provider: "agy-app", pane: "agy-app:same", status: "recent" };

it("normalizes both spellings of legacy Herdr sessions without confusing distinct products", () => {
  const db = fixture();
  expect(matchReportIdentity(db, "hub", cli)).toBe("cli");
  expect(matchReportIdentity(db, "hub", desktop)).toBe("app");
  expect(matchReportIdentity(db, "hub", { ...cli, provider: "claude", pane: "w1:p2" })).toBe("claude");
  expect(matchReportIdentity(db, "hub", { ...desktop, provider: "claude-app", pane: "claude-app:same" })).toBe(
    "desktop",
  );
  db.exec("UPDATE agents SET kind='agy-cli' WHERE id='cli'");
  expect(matchReportIdentity(db, "hub", { ...cli, provider: "agy" })).toBe("cli");
  db.exec("UPDATE agents SET kind='unknown' WHERE id='claude'");
  expect(matchReportIdentity(db, "hub", cli)).toBeUndefined();
  db.exec("UPDATE agents SET kind='agy' WHERE id='claude'");
  expect(matchReportIdentity(db, "hub", cli)).toBeUndefined();
});

it.each([
  "product='claude-app'",
  "kind='codex'",
  "session_unknown=1",
  "pane_id='w1:p9'",
  "agent_session='other'",
  "ended_at=2",
])("rejects inconsistent desktop metadata (%s)", (set) => {
  const db = fixture();
  db.exec("UPDATE agents SET " + set + " WHERE id='app'");
  expect(matchReportIdentity(db, "hub", desktop)).toBeUndefined();
});

it.each([null, "", "bad identity"])("refuses unassigned desktop, pane and session aliases (machine %s)", (machine) => {
  const db = fixture();
  db.exec("DROP INDEX agents_external");
  const add = db.prepare(
    "INSERT INTO agents(id,source,kind,agent_session,pane_id,external_id,machine,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?,3,3)",
  );
  add.run("duplicate", "agy-app", "agy", null, null, "same", machine);
  expect(matchReportIdentity(db, "hub", desktop)).toBeUndefined();
  add.run("different", "herdr", "claude", "other", "w1:p1", null, machine);
  expect(matchReportIdentity(db, "hub", { ...cli, provider: "agy" })).toBeUndefined();
  db.exec("UPDATE agents SET ended_at=4 WHERE id='different'");
  add.run("other", "herdr", "agy-cli", "same", "w1:p9", null, machine);
  expect(matchReportIdentity(db, "hub", { ...cli, provider: "agy" })).toBeUndefined();
});

it("rejects a conflicting machine assignment on an otherwise distinct session sharing the pane", () => {
  const db = fixture();
  db.exec("UPDATE agents SET machine='laptop',pane_id='w1:p1' WHERE id='claude'");
  expect(matchReportIdentity(db, "hub", { ...cli, provider: "agy" })).toBeUndefined();
  expect(matchReportIdentity(db, "laptop", { ...cli, provider: "claude" })).toBeUndefined();
});
