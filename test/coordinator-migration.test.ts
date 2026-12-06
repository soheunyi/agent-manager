// Verifies legacy SQLite databases with workstreams.orchestrator_id and agents.role='orchestrator'
// migrate cleanly to coordinator_id and role='coordinator' without losing data.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("legacy orchestrator -> coordinator SQLite migration", () => {
  it("renames workstreams.orchestrator_id to coordinator_id and updates agents.role in place", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-coord-mig-"));
    tmpDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");

    // Seed a legacy schema with orchestrator_id and role='orchestrator'.
    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      create table agents (
        id text primary key,
        source text not null,
        external_id text,
        agent_session text,
        pane_id text,
        kind text not null,
        role text not null default 'unassigned',
        role_note text,
        parent_id text,
        created_at integer not null,
        last_seen_at integer not null,
        ended_at integer
      );
      create table workstreams (
        id text primary key,
        name text not null,
        main_agent_id text,
        created_at integer not null,
        orchestrator_id text
      );
      insert into agents (id, source, kind, role, created_at, last_seen_at)
        values ('ag-1', 'herdr', 'codex', 'orchestrator', 1000, 2000);
      insert into workstreams (id, name, main_agent_id, created_at, orchestrator_id)
        values ('ws-1', 'Research', null, 1000, 'ag-1');
    `);
    seed.close();

    const reg = new Registry(dbPath);
    try {
      const ws = reg.getWorkstream("ws-1");
      expect(ws?.coordinator_id).toBe("ag-1");
      const agent = reg.get("ag-1");
      expect(agent?.role).toBe("coordinator");
    } finally {
      reg.close();
    }
  });
});
