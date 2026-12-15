import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeMigration, applyMigration, formatReport } from "../scripts/identity-migrate.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import { herdrView } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createDisposableDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createLegacySeatsSchema(db: DatabaseSync): void {
  db.exec(`
    create table if not exists boards (
      id            text primary key,
      workstream_id text not null unique,
      created_at    integer not null,
      updated_at    integer not null
    );
    create table if not exists seats (
      id         text primary key,
      board_id   text not null references boards(id) on delete cascade,
      name       text not null,
      label      text not null,
      role_text  text not null default '',
      kind       text not null,
      pane_id    text,
      agent_id   text,
      active     integer not null default 1,
      created_at integer not null,
      updated_at integer not null
    );
  `);
}

function insertRawAgent(
  db: DatabaseSync,
  row: {
    id: string;
    source: string;
    kind: string | null;
    agent_session: string | null;
    pane_id?: string | null;
    product?: string | null;
    created_at: number;
    ended_at: number | null;
  },
): void {
  db.prepare(
    `insert into agents
       (id, source, external_id, agent_session, pane_id, kind, role, role_note, parent_id, created_at, last_seen_at, ended_at, product, session_unknown)
     values (?, ?, null, ?, ?, ?, 'unassigned', '', null, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.source,
    row.agent_session,
    row.pane_id ?? null,
    row.kind,
    row.created_at,
    row.ended_at ?? row.created_at,
    row.ended_at,
    row.product ?? null,
    row.agent_session ? 0 : 1,
  );
}

describe("legacy seats.agent_id retention in identity-migrate and Registry.moveAgentLinks", () => {
  it("retains stopped sessionless agents referenced only by active or inactive legacy seats while deleting true junk", () => {
    const dir = createDisposableDir("am-legacy-seat-junk-");
    const dbPath = path.join(dir, "registry.db");
    const fakeLivePath = path.join(dir, "unrelated-live-registry.db");

    const reg = new Registry(dbPath);
    const db = reg.getDatabase();
    createLegacySeatsSchema(db);
    db.prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)").run(
      "board-1",
      "ws-1",
      T0,
      T0,
    );

    insertRawAgent(db, {
      id: "seat-active-stopped",
      source: "herdr",
      kind: "claude",
      agent_session: null,
      pane_id: "w1:p1",
      created_at: T0,
      ended_at: T0 + 10,
    });
    insertRawAgent(db, {
      id: "seat-inactive-stopped",
      source: "herdr",
      kind: "codex",
      agent_session: null,
      pane_id: "w1:p2",
      created_at: T0 + 1,
      ended_at: T0 + 11,
    });
    insertRawAgent(db, {
      id: "true-junk",
      source: "herdr",
      kind: "agy",
      agent_session: null,
      pane_id: "w1:p3",
      created_at: T0 + 2,
      ended_at: T0 + 12,
    });

    db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("seat-active-stopped", "idle", T0 + 5);
    db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("seat-inactive-stopped", "idle", T0 + 5);
    db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("true-junk", "idle", T0 + 5);

    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-1", "board-1", "skeptic", "Skeptic", "Review", "claude", "w1:p1", "seat-active-stopped", 1, T0, T0);
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-2", "board-1", "arch", "Architect", "History", "codex", "w1:p2", "seat-inactive-stopped", 0, T0, T0);
    reg.close();

    const plan = analyzeMigration(dbPath);
    expect(plan.junk.map((j) => j.row.id)).toEqual(["true-junk"]);

    const res = applyMigration(dbPath, { livePath: fakeLivePath });
    expect(res.deletedJunkRows).toBe(1);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const remainingIds = (
        verifyDb.prepare("select id from agents order by id").all() as { id: string }[]
      ).map((r) => r.id);
      expect(remainingIds).toEqual(["seat-active-stopped", "seat-inactive-stopped"]);

      const seatRows = verifyDb
        .prepare("select id, agent_id, active, updated_at from seats order by id")
        .all() as Array<{ id: string; agent_id: string; active: number; updated_at: number }>;
      expect(seatRows).toEqual([
        { id: "seat-1", agent_id: "seat-active-stopped", active: 1, updated_at: T0 },
        { id: "seat-2", agent_id: "seat-inactive-stopped", active: 0, updated_at: T0 },
      ]);
    } finally {
      verifyDb.close();
    }
  });

  it("excludes duplicate groups when a non-survivor duplicate is referenced by seats.agent_id, while allowing safe survivor-only merges without rewriting seats", () => {
    const dir = createDisposableDir("am-legacy-seat-merge-");
    const dbPath = path.join(dir, "registry.db");
    const fakeLivePath = path.join(dir, "unrelated-live-registry.db");

    const reg = new Registry(dbPath);
    const db = reg.getDatabase();
    createLegacySeatsSchema(db);
    db.prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)").run(
      "board-1",
      "ws-1",
      T0,
      T0,
    );

    // Group A (MUST SKIP): non-survivor duplicate holds a legacy seat reference.
    insertRawAgent(db, {
      id: "dup-conflict-survivor",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-dup-seat",
      pane_id: "w2:p1",
      created_at: T0,
      ended_at: T0 + 5,
    });
    insertRawAgent(db, {
      id: "dup-conflict-seat-holder",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-dup-seat",
      pane_id: "w2:p2",
      created_at: T0 + 10,
      ended_at: null,
    });
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-dup", "board-1", "critic", "Critic", "Check", "claude", "w2:p2", "dup-conflict-seat-holder", 1, T0, T0);

    // Group B (MUST SKIP): both survivor and duplicate hold legacy seat references.
    insertRawAgent(db, {
      id: "both-seat-survivor",
      source: "herdr",
      kind: "codex",
      agent_session: "sess-both-seat",
      pane_id: "w3:p1",
      created_at: T0,
      ended_at: T0 + 5,
    });
    insertRawAgent(db, {
      id: "both-seat-dup",
      source: "herdr",
      kind: "codex",
      agent_session: "sess-both-seat",
      pane_id: "w3:p2",
      created_at: T0 + 10,
      ended_at: null,
    });
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-both-1", "board-1", "s1", "S1", "", "codex", "w3:p1", "both-seat-survivor", 1, T0, T0);
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-both-2", "board-1", "s2", "S2", "", "codex", "w3:p2", "both-seat-dup", 0, T0, T0);

    // Group C (SAFE TO MERGE): only survivor holds a legacy seat; duplicate has no seat reference.
    insertRawAgent(db, {
      id: "survivor-seat-only",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-survivor-seat",
      pane_id: "w4:p1",
      created_at: T0,
      ended_at: T0 + 5,
    });
    insertRawAgent(db, {
      id: "unseated-dup",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-survivor-seat",
      pane_id: "w4:p2",
      created_at: T0 + 10,
      ended_at: null,
    });
    reg.setTask("unseated-dup", "preserved task", "user", T0 + 12);
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-surv", "board-1", "keeper", "Keeper", "", "claude", "w4:p1", "survivor-seat-only", 1, T0, T0);
    reg.close();

    const plan = analyzeMigration(dbPath);
    const report = formatReport(plan);
    expect(report).toContain("legacy_seats=1");
    expect(report).toContain("legacy seats table still references source agent dup-conflict-seat-holder");
    expect(report).toContain("legacy seats table still references source agent both-seat-dup");

    const res = applyMigration(dbPath, { livePath: fakeLivePath });
    expect(res.mergedGroups).toBe(1);
    expect(res.mergedRows).toBe(1);
    expect(res.skippedConflictedGroups).toBe(2);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const agents = new Set(
        (verifyDb.prepare("select id from agents").all() as { id: string }[]).map((r) => r.id),
      );
      expect(agents.has("dup-conflict-survivor")).toBe(true);
      expect(agents.has("dup-conflict-seat-holder")).toBe(true);
      expect(agents.has("both-seat-survivor")).toBe(true);
      expect(agents.has("both-seat-dup")).toBe(true);
      expect(agents.has("survivor-seat-only")).toBe(true);
      expect(agents.has("unseated-dup")).toBe(false);

      // Safe merge moved task onto survivor.
      const tasks = verifyDb.prepare("select task from agent_tasks where agent_id = ?").all("survivor-seat-only") as {
        task: string;
      }[];
      expect(tasks.map((t) => t.task)).toEqual(["preserved task"]);

      // Every single legacy seat row still points to an existing agent and was never rewritten.
      const seats = verifyDb
        .prepare("select id, agent_id, active, updated_at from seats order by id")
        .all() as Array<{ id: string; agent_id: string; active: number; updated_at: number }>;
      expect(seats).toEqual([
        { id: "seat-both-1", agent_id: "both-seat-survivor", active: 1, updated_at: T0 },
        { id: "seat-both-2", agent_id: "both-seat-dup", active: 0, updated_at: T0 },
        { id: "seat-dup", agent_id: "dup-conflict-seat-holder", active: 1, updated_at: T0 },
        { id: "seat-surv", agent_id: "survivor-seat-only", active: 1, updated_at: T0 },
      ]);
      for (const s of seats) {
        expect(agents.has(s.agent_id), `seat ${s.id} must not be orphaned`).toBe(true);
      }
    } finally {
      verifyDb.close();
    }
  });

  it("blocks Registry.moveAgentLinks and defers reconcile Case C adoption when source agent is referenced by seats.agent_id", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();
    createLegacySeatsSchema(db);
    db.prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)").run(
      "board-1",
      "ws-1",
      T0,
      T0,
    );

    // Stopped target row R with verified session.
    const oldView = herdrView("w6:p1", "agy", "agy-sess-seat-guard");
    const rId = reg.reconcile([oldView], T0 - 10_000, true).get(oldView.key)!.id;
    reg.reconcile([], T0 - 5_000, true);

    // Live sessionless row L referenced by legacy seats.agent_id + a message.
    const tempView = herdrView("w6:p2", "agy", null);
    const lId = reg.reconcile([tempView], T0, true).get(tempView.key)!.id;
    reg.logMessage({ from_agent_id: null, to_agent_id: lId, text: "keep-on-source", sent_at: T0, via: "web", outcome: "submitted", error: null });
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-reconcile", "board-1", "skeptic", "Skeptic", "", "agy", "w6:p2", lId, 1, T0, T0);

    // Direct moveAgentLinks fails with 409 before writing anything.
    expect(Registry.agentLinkConflicts(db, lId, rId)).toEqual([
      `legacy seats table still references source agent ${lId} (1 row)`,
    ]);
    expect(() => Registry.moveAgentLinks(db, lId, rId)).toThrow(RegistryError);
    expect(reg.messagesTo(lId)).toHaveLength(1);
    expect(reg.messagesTo(rId)).toHaveLength(0);

    // Reconcile Case C adoption defers cleanly: L stays live, R stays stopped, seat untouched.
    const revivedView = herdrView("w6:p2", "agy", "agy-sess-seat-guard");
    const rowsAfter = reg.reconcile([revivedView], T0 + 1000, true, { verifyAgySession: () => "verified" });
    expect(rowsAfter.get(revivedView.key)?.id).toBe(lId);
    expect(reg.get(lId)?.ended_at).toBeNull();
    expect(reg.get(rId)?.ended_at).toBe(T0 - 5_000);
    const seatAfter = db.prepare("select agent_id, updated_at from seats where id = ?").get("seat-reconcile") as {
      agent_id: string;
      updated_at: number;
    };
    expect(seatAfter).toEqual({ agent_id: lId, updated_at: T0 });
    reg.close();
  });

  it("handles absence of legacy seats table cleanly across analyzeMigration, applyMigration, and moveAgentLinks", () => {
    const dir = createDisposableDir("am-no-legacy-seats-");
    const dbPath = path.join(dir, "registry.db");
    const fakeLivePath = path.join(dir, "unrelated-live-registry.db");

    const reg = new Registry(dbPath);
    const db = reg.getDatabase();

    // Verify no legacy seats table exists in a fresh post-removal registry.
    expect(db.prepare("select 1 from sqlite_master where type = 'table' and name = 'seats'").get()).toBeUndefined();

    insertRawAgent(db, {
      id: "clean-surv",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-no-seats",
      pane_id: "w9:p1",
      created_at: T0,
      ended_at: T0 + 5,
    });
    insertRawAgent(db, {
      id: "clean-dup",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-no-seats",
      pane_id: "w9:p2",
      created_at: T0 + 10,
      ended_at: null,
    });
    insertRawAgent(db, {
      id: "clean-junk",
      source: "herdr",
      kind: "codex",
      agent_session: null,
      pane_id: "w9:p3",
      created_at: T0 + 2,
      ended_at: T0 + 8,
    });
    reg.setTask("clean-dup", "task-moves", "user", T0 + 12);

    expect(Registry.agentLinkConflicts(db, "clean-dup", "clean-surv")).toEqual([]);
    reg.close();

    const plan = analyzeMigration(dbPath);
    expect(plan.counts.mergeableGroups).toBe(1);
    expect(plan.counts.junkRows).toBe(1);

    const res = applyMigration(dbPath, { livePath: fakeLivePath });
    expect(res.mergedGroups).toBe(1);
    expect(res.mergedRows).toBe(1);
    expect(res.deletedJunkRows).toBe(1);
    expect(res.skippedConflictedGroups).toBe(0);
  });
});
