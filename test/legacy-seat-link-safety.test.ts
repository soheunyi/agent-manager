import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeMigration,
  applyMigration,
  formatReport,
  type MigrationPlan,
  type RowReferences,
} from "../scripts/identity-migrate.ts";
import { Registry } from "../server/registry.ts";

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

describe("legacy seats.agent_id safety in scripts/identity-migrate.ts", () => {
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

  it("reports and refuses duplicate merges when a non-survivor duplicate holds a legacy seat, while allowing safe survivor-only merges without rewriting seats", () => {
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
    expect(report).toContain("legacy seats table still references duplicate agent dup-conflict-seat-holder");
    expect(report).toContain("legacy seats table still references duplicate agent both-seat-dup");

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

      const tasks = verifyDb.prepare("select task from agent_tasks where agent_id = ?").all("survivor-seat-only") as {
        task: string;
      }[];
      expect(tasks.map((t) => t.task)).toEqual(["preserved task"]);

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

  it("re-checks seats inside applyMigration so a stale analyzeMigration plan cannot delete newly seat-referenced rows", () => {
    const dir = createDisposableDir("am-legacy-seat-stale-");
    const dbPath = path.join(dir, "registry.db");
    const fakeLivePath = path.join(dir, "unrelated-live-registry.db");

    const reg = new Registry(dbPath);
    const db = reg.getDatabase();
    insertRawAgent(db, {
      id: "stale-surv",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-stale",
      pane_id: "w5:p1",
      created_at: T0,
      ended_at: T0 + 5,
    });
    insertRawAgent(db, {
      id: "stale-dup",
      source: "herdr",
      kind: "claude",
      agent_session: "sess-stale",
      pane_id: "w5:p2",
      created_at: T0 + 10,
      ended_at: null,
    });
    insertRawAgent(db, {
      id: "stale-junk",
      source: "herdr",
      kind: "codex",
      agent_session: null,
      pane_id: "w5:p3",
      created_at: T0 + 2,
      ended_at: T0 + 8,
    });
    reg.close();

    // Earlier dry-run plan saw no legacy seats table and marked both mergeable and junk.
    const stalePlan = analyzeMigration(dbPath);
    expect(stalePlan.counts.mergeableGroups).toBe(1);
    expect(stalePlan.counts.junkRows).toBe(1);

    // Before applyMigration runs, legacy seat references appear in the DB.
    const mutateDb = new DatabaseSync(dbPath);
    try {
      createLegacySeatsSchema(mutateDb);
      mutateDb.prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)").run(
        "board-stale",
        "ws-stale",
        T0,
        T0,
      );
      mutateDb.prepare(
        "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("seat-stale-dup", "board-stale", "d", "Dup", "", "claude", "w5:p2", "stale-dup", 1, T0, T0);
      mutateDb.prepare(
        "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("seat-stale-junk", "board-stale", "j", "Junk", "", "codex", "w5:p3", "stale-junk", 0, T0, T0);
    } finally {
      mutateDb.close();
    }

    // applyMigration re-plans under BEGIN IMMEDIATE, refuses the merge, and retains both agents.
    const res = applyMigration(dbPath, { livePath: fakeLivePath });
    expect(res.mergedGroups).toBe(0);
    expect(res.skippedConflictedGroups).toBe(1);
    expect(res.deletedJunkRows).toBe(0);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ids = (verifyDb.prepare("select id from agents order by id").all() as { id: string }[]).map((r) => r.id);
      expect(ids).toEqual(["stale-dup", "stale-junk", "stale-surv"]);
      const seats = verifyDb
        .prepare("select id, agent_id from seats order by id")
        .all() as Array<{ id: string; agent_id: string }>;
      expect(seats).toEqual([
        { id: "seat-stale-dup", agent_id: "stale-dup" },
        { id: "seat-stale-junk", agent_id: "stale-junk" },
      ]);
    } finally {
      verifyDb.close();
    }
  });

  it("handles missing seats table and seats table without agent_id column cleanly", () => {
    for (const createMalformedSeats of [false, true]) {
      const dir = createDisposableDir("am-no-legacy-seats-");
      const dbPath = path.join(dir, "registry.db");
      const fakeLivePath = path.join(dir, "unrelated-live-registry.db");

      const reg = new Registry(dbPath);
      const db = reg.getDatabase();
      if (createMalformedSeats) {
        db.exec("create table seats (id text primary key, name text not null)");
      } else {
        expect(db.prepare("select 1 from sqlite_master where type = 'table' and name = 'seats'").get()).toBeUndefined();
      }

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
      reg.close();

      const plan = analyzeMigration(dbPath);
      expect(plan.counts.mergeableGroups).toBe(1);
      expect(plan.counts.junkRows).toBe(1);

      const res = applyMigration(dbPath, { livePath: fakeLivePath });
      expect(res.mergedGroups).toBe(1);
      expect(res.mergedRows).toBe(1);
      expect(res.deletedJunkRows).toBe(1);
      expect(res.skippedConflictedGroups).toBe(0);
    }
  });

  it("keeps RowReferences.legacySeatCount optional and treats an omitted value as zero in formatReport", () => {
    const legacyCallerRefs: RowReferences = {
      ideaLink: null,
      thread: null,
      dispatch: null,
      label: null,
      messagesIn: [],
      messagesOut: [],
      tasks: [],
      statusEventCount: 1,
      children: [],
      parentId: null,
      mainOfWorkstreams: [],
      coordinatorOfWorkstreams: [],
    };
    const row = {
      id: "agent-1",
      source: "herdr",
      external_id: null,
      agent_session: "s1",
      pane_id: "w1:p1",
      kind: "claude",
      role: "unassigned",
      role_note: "",
      parent_id: null,
      created_at: T0,
      last_seen_at: T0,
      ended_at: null,
      title: null,
      cwd: null,
      product: "claude",
      session_unknown: 0,
    };
    const plan: MigrationPlan = {
      dbPath: "/tmp/synthetic.db",
      groups: [
        {
          product: "claude",
          agentSession: "s1",
          survivor: { row, refs: legacyCallerRefs },
          duplicates: [{ row: { ...row, id: "agent-2", created_at: T0 + 1 }, refs: legacyCallerRefs }],
          conflicts: [],
        },
      ],
      junk: [],
      counts: {
        totalAgents: 2,
        duplicateGroups: 1,
        mergeableGroups: 1,
        conflictedGroups: 0,
        duplicateRowsToMerge: 1,
        junkRows: 0,
        ideaLinksToMove: 0,
        labelsToMove: 0,
        threadsToMove: 0,
        messagesInToMove: 0,
        messagesOutToMove: 0,
        tasksToMove: 0,
        statusEventsToMove: 1,
        childrenToReparent: 0,
        workstreamMainToMove: 0,
        workstreamCoordinatorToMove: 0,
      },
    };

    const report = formatReport(plan);
    expect(report).toContain("status_events=1");
    expect(report).not.toContain("legacy_seats");
    expect(report).not.toContain("undefined");
  });
});
