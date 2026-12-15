import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeMigration, applyMigration, formatReport } from "../scripts/identity-migrate.ts";
import { createDispatchRuntime, type DispatchRuntimeHerdr } from "../server/dispatch.ts";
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

  it("defers adoption without throwing on insert-path livePaneRow and liveUnknown reconcile paths when a legacy seat references the source row", () => {
    const reg = new Registry(":memory:");
    const db = reg.getDatabase();
    createLegacySeatsSchema(db);
    db.prepare("insert into boards (id, workstream_id, created_at, updated_at) values (?, ?, ?, ?)").run(
      "board-1",
      "ws-1",
      T0,
      T0,
    );

    // 2. Insert-path liveUnknown (winnerIdx) and fallback-path liveUnknown (fallbackIdx) referenced by seats.agent_id.
    const unkWinnerView = herdrView("w1:p2", "unknown", null);
    const unkFallbackView = herdrView("w1:p3", "unknown", null);
    const seedRows = reg.reconcile([unkWinnerView, unkFallbackView], T0 + 100, true);
    const unkWinnerId = seedRows.get(unkWinnerView.key)!.id;
    const unkFallbackId = seedRows.get(unkFallbackView.key)!.id;

    // 1. Insert-path livePaneRow with session_unknown=1 and a non-null session referenced by seats.agent_id
    // (inserted after seedRows so fallbackIdx does not clear session_unknown=1 before the test poll).
    insertRawAgent(db, {
      id: "pane-unknown-sess",
      source: "herdr",
      kind: "claude",
      agent_session: "old-claude-sess",
      pane_id: "w1:p1",
      product: "claude",
      created_at: T0,
      ended_at: null,
    });
    db.prepare("update agents set session_unknown = 1 where id = ?").run("pane-unknown-sess");
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-p1", "board-1", "s1", "S1", "", "claude", "w1:p1", "pane-unknown-sess", 1, T0, T0);
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-p2", "board-1", "s2", "S2", "", "claude", "w1:p2", unkWinnerId, 1, T0, T0);
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-p3", "board-1", "s3", "S3", "", "claude", "w1:p3", unkFallbackId, 1, T0, T0);

    // Reconcile across two polls with:
    // - w1:p1 reporting a brand-new session (winnerIdx insert-path adoptRowInto(livePaneRow, row))
    // - w1:p2 transitioning unknown -> claude with session (winnerIdx insert-path adoptRowInto(liveUnknown, row))
    // - w1:p3 transitioning unknown -> sessionless claude (fallbackIdx insert-path adoptRowInto(liveUnknown, row))
    const v1 = herdrView("w1:p1", "claude", "new-claude-sess");
    const v2 = herdrView("w1:p2", "claude", "known-from-unknown");
    const v3 = herdrView("w1:p3", "claude", null);

    for (const ts of [T0 + 1000, T0 + 2000]) {
      const rows = reg.reconcile([v1, v2, v3], ts, true);
      expect(rows.get(v1.key)?.id).toBe("pane-unknown-sess");
      expect(rows.get(v2.key)?.id).toBe(unkWinnerId);
      expect(rows.get(v3.key)?.id).toBe(unkFallbackId);
      expect(reg.get("pane-unknown-sess")?.ended_at).toBeNull();
      expect(reg.get(unkWinnerId)?.ended_at).toBeNull();
      expect(reg.get(unkFallbackId)?.ended_at).toBeNull();
    }

    // No extra rows were inserted and all legacy seat rows remain untouched.
    const totalAgents = (db.prepare("select count(*) as cnt from agents").get() as { cnt: number }).cnt;
    expect(totalAgents).toBe(3);
    const seats = db
      .prepare("select id, agent_id, updated_at from seats order by id")
      .all() as Array<{ id: string; agent_id: string; updated_at: number }>;
    expect(seats).toEqual([
      { id: "seat-p1", agent_id: "pane-unknown-sess", updated_at: T0 },
      { id: "seat-p2", agent_id: unkWinnerId, updated_at: T0 },
      { id: "seat-p3", agent_id: unkFallbackId, updated_at: T0 },
    ]);

    // Caps hint skips metadata probing when caller already knows no legacy seats exist,
    // and enforces the guard when hasLegacySeats: true.
    expect(Registry.agentLinkConflicts(db, "pane-unknown-sess", "other-target", { hasLegacySeats: true })).toHaveLength(1);
    expect(Registry.agentLinkConflicts(db, "pane-unknown-sess", "other-target", { hasLegacySeats: false })).toEqual([]);
    reg.close();
  });

  it("allows followRotatedSessions to follow a rotated dispatch worker even when its ended old row is referenced by legacy seats.agent_id", () => {
    const dir = createDisposableDir("am-legacy-seat-rotate-");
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

    const ws = reg.createWorkstream("WS", null, T0);
    const idea = reg.addIdea(ws.id, "Idea", "Desc", "user", false, T0);

    // Original live dispatched worker row that also has an archived legacy seat reference.
    const oldView = herdrView("w5:p1", "claude", "sess-rot-1");
    const oldId = reg.reconcile([oldView], T0, true).get(oldView.key)!.id;
    reg.markDispatched(oldId, ws.id, "worker-1", "run checks", T0);
    reg.setAgentIdea(oldId, idea.id, "coord-1", T0, "worker-1");
    db.prepare(
      "insert into seats (id, board_id, name, label, role_text, kind, pane_id, agent_id, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("seat-rot", "board-1", "old-seat", "Old Seat", "", "claude", "w5:p1", oldId, 0, T0, T0);

    // Worker rotates session mid-run in the same pane: oldId ends (not deleted), newId is inserted live.
    const newView = herdrView("w5:p1", "claude", "sess-rot-2");
    const newId = reg.reconcile([newView], T0 + 1000, true).get(newView.key)!.id;
    expect(newId).not.toBe(oldId);
    expect(reg.get(oldId)?.ended_at).toBe(T0 + 1000);

    const stubHerdr = {} as DispatchRuntimeHerdr;
    const runtime = createDispatchRuntime({
      registry: reg,
      herdr: stubHerdr,
      getSnapshot: () => ({ generatedAt: T0 + 1000, agents: [], health: [], workstreams: [], ideas: [] }),
      refresh: async () => undefined,
      scheduleRefresh: () => undefined,
      alertMain: async () => undefined,
      now: () => T0 + 1000,
    });

    const moved = runtime.followRotatedSessions();
    expect(moved).toEqual([{ fromId: oldId, toId: newId, paneId: "w5:p1" }]);

    // Dispatch worker and idea link moved to newId, while oldId remains in agents and seat is untouched.
    expect(reg.dispatchedWorkers(ws.id).map((d) => d.agent_id)).toEqual([newId]);
    expect(reg.agentIdeas().get(newId)).toBe(idea.id);
    expect(reg.get(oldId)).toBeDefined();
    const seatAfter = db.prepare("select agent_id, updated_at from seats where id = ?").get("seat-rot") as {
      agent_id: string;
      updated_at: number;
    };
    expect(seatAfter).toEqual({ agent_id: oldId, updated_at: T0 });
    reg.close();

    // Subsequent identity-migrate still retains oldId (never orphans seat-rot).
    const res = applyMigration(dbPath, { livePath: fakeLivePath });
    expect(res.deletedJunkRows).toBe(0);
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(verifyDb.prepare("select id from agents where id = ?").get(oldId)).toEqual({ id: oldId });
    } finally {
      verifyDb.close();
    }
  });
});
