import { afterEach, expect, it } from "vitest";
import { migrateMemory } from "../scripts/check-machine-migration.ts";
import { matchReportIdentity } from "../server/machineLookup.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

const opened: Registry[] = [];
afterEach(() => {
  for (const registry of opened.splice(0)) registry.close();
});

const report: HubAgent = { pane: "w1:p1", session: "same", provider: "codex", revision: "r1", status: "idle" };
const desktop: HubAgent = { ...report, pane: "codex-app:same", provider: "codex-app", status: "recent" };

function fixture() {
  const registry = new Registry(":memory:");
  opened.push(registry);
  const db = registry.getDatabase();
  db.exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('home','herdr','codex','codex','same','w1:p1',NULL,1,1),
      ('app','codex-app','codex','codex-app',NULL,NULL,'same',1,1),
      ('antigravity','herdr','agy','agy-cli','session','w1:p3',NULL,1,1);
  `);
  migrateMemory(db, "hub");
  db.exec(`
    ALTER TABLE agents ADD COLUMN machine TEXT NOT NULL DEFAULT 'hub';
    DROP INDEX agents_external;
    DROP INDEX agents_product_session;
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at,machine) VALUES
      ('away','herdr','codex','codex','same','w1:p1',NULL,2,2,'laptop'),
      ('away-app','codex-app','codex','codex-app',NULL,NULL,'same',2,2,'laptop');
    INSERT INTO hub_agent_keys VALUES
      ('away','laptop','codex:same','machine:laptop:codex:same'),
      ('away-app','laptop','codex-app:same','machine:laptop:codex-app:same');
  `);
  return db;
}

it("matches by trusted machine, provider, pane and verified session even when the other row is newer", () => {
  const db = fixture();
  db.exec("PRAGMA query_only=ON");
  expect(matchReportIdentity(db, "hub", report)).toBe("home");
  expect(matchReportIdentity(db, "laptop", report)).toBe("away");
  expect(matchReportIdentity(db, "hub", desktop)).toBe("app");
  expect(matchReportIdentity(db, "laptop", desktop)).toBe("away-app");
  expect(matchReportIdentity(db, "hub", { ...report, pane: "w1:p3", provider: "agy", session: "session" })).toBe(
    "antigravity",
  );
  expect(matchReportIdentity(db, "cpu", report)).toBeUndefined();
  expect(() => matchReportIdentity(db, "laptop:other", report)).toThrow("Invalid machine");
  expect(() => matchReportIdentity(db, "hub", { ...report, pane: "private" })).toThrow("Invalid report");
  for (const change of [
    { session: "new" },
    { provider: "claude" },
    { pane: "w1:p4" },
    { status: "stopped" },
    { status: "unknown" },
  ] as const) {
    expect(matchReportIdentity(db, "hub", { ...report, ...change })).toBeUndefined();
  }
  expect(matchReportIdentity(db, "hub", { ...desktop, pane: "w1:p1" })).toBeUndefined();
});

it.each([
  "UPDATE agents SET ended_at=3 WHERE id='home'",
  "UPDATE agents SET session_unknown=1 WHERE id='home'",
  "UPDATE agents SET product='claude' WHERE id='home'",
  "UPDATE agents SET kind='unknown' WHERE id='home'",
  "UPDATE agents SET machine='cpu' WHERE id='home'",
  "UPDATE hub_agent_keys SET machine='cpu' WHERE agent_id='home'",
  "UPDATE hub_agent_keys SET local_key='codex:other' WHERE agent_id='home'",
  "UPDATE hub_agent_keys SET global_key='machine:cpu:codex:same' WHERE agent_id='home'",
  "DELETE FROM hub_agent_keys WHERE agent_id='home'",
  "UPDATE agents SET pane_id='w1:p1' WHERE id='antigravity'",
  "UPDATE agents SET product='codex',kind='codex',agent_session='same' WHERE id='antigravity'",
])("never falls back to another machine or guesses after identity drift (%s)", (change) => {
  const db = fixture();
  db.exec(change);
  expect(matchReportIdentity(db, "hub", report)).toBeUndefined();
  expect(matchReportIdentity(db, "laptop", report)).toBe("away");
});

it("ignores an ended occupant but rejects unkeyed live aliases on the same machine", () => {
  const db = fixture();
  db.exec(`
    INSERT INTO agents(id,source,external_id,pane_id,created_at,last_seen_at,ended_at) VALUES
      ('old','herdr',NULL,'w1:p1',3,3,4),
      ('other-app','codex-app','same',NULL,3,3,NULL);
  `);
  expect(matchReportIdentity(db, "hub", report)).toBe("home");
  expect(matchReportIdentity(db, "hub", desktop)).toBeUndefined();
  db.exec("UPDATE agents SET ended_at=NULL WHERE id='old'");
  expect(matchReportIdentity(db, "hub", report)).toBeUndefined();
});
