import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeMigration, applyMigration } from "../scripts/identity-migrate.ts";
import { loadCoordinatorRotationConfig } from "../server/coordinatorRotation.ts";
import { Registry } from "../server/registry.ts";

const dirs: string[] = [];

function legacyFixture(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-upgrade-"));
  dirs.push(dir);
  const file = path.join(dir, "registry.db");
  const reg = new Registry(file);
  try {
    reg.getDatabase().exec(`
      alter table workstreams rename column coordinator_id to orchestrator_id;
      insert into agents (id, source, kind, role, created_at, last_seen_at, ended_at) values
        ('keeper', 'herdr', 'codex', 'orchestrator', 1, 2, 2),
        ('survivor', 'herdr', 'claude', 'unassigned', 1, 2, 2),
        ('duplicate', 'herdr', 'claude', 'orchestrator', 2, 3, 3);
      update agents set agent_session = 'same-session' where id in ('survivor','duplicate');
      insert into workstreams (id, name, orchestrator_id, created_at) values
        ('ws-a', 'A', 'keeper', 1), ('ws-b', 'B', 'duplicate', 1);
      insert into messages (to_agent_id, text, sent_at, via, outcome) values ('duplicate','preserve',2,'am','queued');
      insert into notification_deliveries
        (episode_id, episode_key, event_ref, kind, channel, status, created_at, updated_at)
        values ('episode', 'orchestrator_blocked:ws-a:keeper', 'ref', 'orchestrator_blocked', 'macos', 'delivered', 1, 2);
    `);
  } finally {
    reg.close();
  }
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("coordinator upgrades", () => {
  it("keeps legacy role-only links during offline cleanup and moves duplicate bindings and messages", () => {
    const file = legacyFixture();
    expect(analyzeMigration(file).junk).toHaveLength(0);
    expect(applyMigration(file).mergedRows).toBe(1);
    for (let i = 0; i < 2; i++) {
      const reg = new Registry(file);
      try {
        expect(reg.get("keeper")?.role).toBe("coordinator");
        expect(reg.getWorkstream("ws-a")?.coordinator_id).toBe("keeper");
        expect(reg.getWorkstream("ws-b")?.coordinator_id).toBe("survivor");
        expect(reg.messagesTo("survivor", 5).map((m) => m.text)).toEqual(["preserve"]);
        expect(reg.notifications.findActive("coordinator_blocked:ws-a:keeper", "macos")).toMatchObject({
          episode_id: "episode", event_ref: "ref", kind: "coordinator_blocked", status: "delivered",
        });
        expect(reg.getDatabase().prepare("pragma foreign_key_check").all()).toEqual([]);
      } finally {
        reg.close();
      }
    }
  });

  it("rejects conflicting mixed-schema bindings and reconciles missing or matching bindings", () => {
    const file = legacyFixture();
    const db = new DatabaseSync(file);
    try {
      db.exec("alter table workstreams add column coordinator_id text");
      db.exec("update workstreams set coordinator_id = 'survivor' where id = 'ws-b'");
      expect(() => new Registry(file)).toThrow("Conflicting coordinator bindings");
      expect(db.prepare("select coordinator_id from workstreams where id = 'ws-a'").get()?.coordinator_id).toBeNull();
      db.exec("update workstreams set coordinator_id = orchestrator_id where id = 'ws-b'");
    } finally {
      db.close();
    }
    const reg = new Registry(file);
    try {
      expect(reg.getWorkstream("ws-a")?.coordinator_id).toBe("keeper");
      expect(reg.getWorkstream("ws-b")?.coordinator_id).toBe("duplicate");
    } finally {
      reg.close();
    }
  });

  it("keeps old rotation opt-outs and accepts an explicit new setting", () => {
    const legacy = { AM_ORCH_AUTO_ROTATE: "off", AM_ORCH_ROTATE_WAKES: "8" };
    expect(loadCoordinatorRotationConfig(legacy)).toMatchObject({ enabled: false, maxWakes: 8 });
    expect(loadCoordinatorRotationConfig({ ...legacy, AM_COORD_AUTO_ROTATE: "yes" }).enabled).toBe(true);
  });
});
