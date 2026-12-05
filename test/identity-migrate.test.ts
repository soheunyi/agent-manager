import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  analyzeMigration,
  applyMigration,
  formatReport,
  isLiveRegistryPath,
} from "../scripts/identity-migrate.ts";
import { Registry, REGISTRY_FILE } from "../server/registry.ts";

const T0 = 1_800_000_000_000;
const temps: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "identity-migrate-test-"));
  temps.push(dir);
  return dir;
}

function withTempRegistry(fn: (reg: Registry, db: DatabaseSync, dbPath: string, dir: string) => void): string {
  const dir = makeTempDir();
  const dbPath = path.join(dir, "registry.db");
  const reg = new Registry(dbPath);
  try {
    fn(reg, reg.getDatabase(), dbPath, dir);
  } finally {
    reg.close();
  }
  return dbPath;
}

function insertRawAgent(
  db: DatabaseSync,
  row: {
    id: string;
    source: string;
    external_id?: string | null;
    agent_session?: string | null;
    pane_id?: string | null;
    kind?: string | null;
    role?: string;
    role_note?: string;
    parent_id?: string | null;
    created_at: number;
    last_seen_at?: number;
    ended_at?: number | null;
    product?: string | null;
  },
): void {
  db.prepare(
    `insert into agents (id, source, external_id, agent_session, pane_id, kind, role, role_note, parent_id, created_at, last_seen_at, ended_at, product)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.source,
    row.external_id ?? null,
    row.agent_session ?? null,
    row.pane_id ?? null,
    row.kind ?? null,
    row.role ?? "unassigned",
    row.role_note ?? "",
    row.parent_id ?? null,
    row.created_at,
    row.last_seen_at ?? row.created_at,
    row.ended_at ?? null,
    row.product ?? null,
  );
}

afterEach(() => {
  while (temps.length > 0) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("identity Step 4: migration CLI and library", () => {
  it("dry run is strictly read-only, non-mutating, and creates no WAL/SHM sidecars", () => {
    const dbPath = withTempRegistry((_reg, db) => {
      insertRawAgent(db, {
        id: "a-old",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-1",
        pane_id: "w1:p1",
        created_at: T0,
        ended_at: T0 + 10,
      });
      insertRawAgent(db, {
        id: "a-new",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-1",
        pane_id: "w1:p2",
        created_at: T0 + 20,
        ended_at: null,
      });
      insertRawAgent(db, {
        id: "junk-1",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        pane_id: "w1:p9",
        created_at: T0 + 5,
        ended_at: T0 + 15,
      });
      db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("junk-1", "idle", T0 + 6);
    });

    // Ensure no sidecar files exist before dry run.
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
    const bytesBefore = fs.readFileSync(dbPath);

    const plan = analyzeMigration(dbPath);
    expect(plan.counts.duplicateGroups).toBe(1);
    expect(plan.counts.duplicateRowsToMerge).toBe(1);
    expect(plan.counts.junkRows).toBe(1);

    const stdout = execFileSync("node", ["scripts/identity-migrate.ts", dbPath], { encoding: "utf8" });
    expect(stdout).toContain("DRY RUN (read-only)");
    expect(stdout).toContain("agy-cli:sess-1");
    expect(stdout).toContain("junk-1");

    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
    expect(fs.readFileSync(dbPath).equals(bytesBefore)).toBe(true);
  });

  it("groups by derived product + agent_session, preserves Q6 separation, and keeps oldest deterministic row", () => {
    const dbPath = withTempRegistry((_reg, db) => {
      // Same session ID across claude-app and herdr claude must stay separate (Q6).
      insertRawAgent(db, {
        id: "app-claude",
        source: "claude-app",
        external_id: "shared-1",
        agent_session: "shared-1",
        kind: "claude",
        created_at: T0,
      });
      insertRawAgent(db, {
        id: "herdr-claude-1",
        source: "herdr",
        kind: "claude",
        agent_session: "shared-1",
        pane_id: "w1:p1",
        created_at: T0 + 10,
        ended_at: T0 + 20,
      });
      insertRawAgent(db, {
        id: "herdr-claude-2",
        source: "herdr",
        kind: "claude",
        agent_session: "shared-1",
        pane_id: "w1:p2",
        created_at: T0 + 30,
        ended_at: null,
      });

      // Same created_at tie-break uses id ASC deterministically.
      insertRawAgent(db, {
        id: "agy-b",
        source: "herdr",
        kind: "agy",
        agent_session: "agy-tie",
        pane_id: "w2:p1",
        created_at: T0 + 100,
        ended_at: T0 + 110,
      });
      insertRawAgent(db, {
        id: "agy-a",
        source: "herdr",
        kind: "agy",
        agent_session: "agy-tie",
        pane_id: "w2:p2",
        created_at: T0 + 100,
        ended_at: null,
      });
    });

    const plan = analyzeMigration(dbPath);
    expect(plan.groups).toHaveLength(2);

    const claudeGroup = plan.groups.find((g) => g.product === "claude" && g.agentSession === "shared-1");
    expect(claudeGroup).toBeDefined();
    expect(claudeGroup!.survivor.row.id).toBe("herdr-claude-1");
    expect(claudeGroup!.duplicates.map((d) => d.row.id)).toEqual(["herdr-claude-2"]);

    const agyGroup = plan.groups.find((g) => g.product === "agy-cli" && g.agentSession === "agy-tie");
    expect(agyGroup).toBeDefined();
    expect(agyGroup!.survivor.row.id).toBe("agy-a");
    expect(agyGroup!.duplicates.map((d) => d.row.id)).toEqual(["agy-b"]);

    const result = applyMigration(dbPath);
    expect(result.mergedGroups).toBe(2);
    expect(result.mergedRows).toBe(2);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ids = (verifyDb.prepare("select id from agents order by id").all() as { id: string }[]).map((r) => r.id);
      expect(ids).toEqual(["agy-a", "app-claude", "herdr-claude-1"]);
    } finally {
      verifyDb.close();
    }
  });

  it("merges duplicates in one transaction while retaining all links across every table", () => {
    const dbPath = withTempRegistry((reg, db) => {
      // Group 1: worker/thread/idea/messages/tasks/status/children/main_agent_id
      insertRawAgent(db, {
        id: "w-oldest",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-worker",
        pane_id: "w1:p1",
        created_at: T0,
        ended_at: T0 + 5,
      });
      insertRawAgent(db, {
        id: "w-dup-1",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-worker",
        pane_id: "w1:p1",
        created_at: T0 + 10,
        ended_at: T0 + 15,
      });
      insertRawAgent(db, {
        id: "w-dup-2",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-worker",
        pane_id: "w1:p3",
        created_at: T0 + 20,
        ended_at: null,
      });

      // Child pointing to duplicate
      insertRawAgent(db, {
        id: "child-1",
        source: "claude-subagent",
        external_id: "sub-1",
        agent_session: "sub-1",
        parent_id: "w-dup-1",
        created_at: T0 + 12,
      });

      // Group 2: orchestrator duplicate
      insertRawAgent(db, {
        id: "orch-oldest",
        source: "herdr",
        kind: "codex",
        agent_session: "sess-orch",
        pane_id: "w2:p1",
        created_at: T0,
        ended_at: T0 + 5,
      });
      insertRawAgent(db, {
        id: "orch-dup",
        source: "herdr",
        kind: "codex",
        agent_session: "sess-orch",
        pane_id: "w2:p2",
        created_at: T0 + 10,
        ended_at: null,
      });

      // Group 3: board seat duplicate
      insertRawAgent(db, {
        id: "seat-oldest",
        source: "herdr",
        kind: "claude",
        agent_session: "sess-seat",
        pane_id: "w3:p1",
        created_at: T0,
        ended_at: T0 + 5,
      });
      insertRawAgent(db, {
        id: "seat-dup",
        source: "herdr",
        kind: "claude",
        agent_session: "sess-seat",
        pane_id: "w3:p2",
        created_at: T0 + 10,
        ended_at: null,
      });

      const ws = reg.createWorkstream("Core", "w-dup-1", T0);
      reg.setOrchestrator(ws.id, "orch-dup");
      reg.addThread(ws.id, "w-dup-2", T0 + 21);
      reg.rememberThreadTitles([{ id: "w-dup-2", title: "Worker Thread Title" }]);

      const idea = reg.addIdea(ws.id, "Idea One", "", "user", false, T0);
      reg.setAgentIdea("w-dup-1", idea.id, "user", T0 + 11, "step4");

      reg.logMessage({
        from_agent_id: "orch-dup",
        to_agent_id: "w-dup-1",
        text: "go",
        sent_at: T0 + 12,
        via: "am",
        outcome: "submitted",
        error: null,
      });
      reg.logMessage({
        from_agent_id: "w-dup-2",
        to_agent_id: "orch-oldest",
        text: "done",
        sent_at: T0 + 22,
        via: "am",
        outcome: "submitted",
        error: null,
      });

      reg.setTask("w-dup-1", "Migrate DB", "orchestrator", T0 + 13);
      db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("w-dup-1", "working", T0 + 11);
      db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("w-dup-2", "idle", T0 + 25);

      const { board } = reg.boards.ensureBoard(ws.id, { now: T0 });
      reg.boards.addSeat(
        board.id,
        { name: "critic", label: "Critic", kind: "claude", agentId: "seat-dup" },
        T0 + 14,
      );
    });

    const plan = analyzeMigration(dbPath);
    const report = formatReport(plan);
    expect(report).toContain("idea=");
    expect(report).toContain('label="step4"');
    expect(report).toContain("thread=");
    expect(report).toContain("messages_in=1");
    expect(report).toContain("messages_out=1");
    expect(report).toContain("tasks=1");
    expect(report).toContain("children=child-1");
    expect(report).toContain("main_of=");
    expect(report).toContain("orchestrator_of=");
    expect(report).toContain("seats=critic(active=1)");

    const res = applyMigration(dbPath);
    expect(res.mergedGroups).toBe(3);
    expect(res.mergedRows).toBe(4);
    expect(res.skippedConflictedGroups).toBe(0);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const survivor = verifyDb.prepare("select * from agents where id = ?").get("w-oldest") as Record<string, unknown>;
      expect(survivor.ended_at).toBeNull();
      expect(survivor.pane_id).toBe("w1:p3");

      const ideaRow = verifyDb.prepare("select * from agent_ideas where agent_id = ?").get("w-oldest") as Record<
        string,
        unknown
      >;
      expect(ideaRow.label).toBe("step4");

      const threadRow = verifyDb.prepare("select * from workstream_threads where agent_id = ?").get("w-oldest") as Record<
        string,
        unknown
      >;
      expect(threadRow.title).toBe("Worker Thread Title");

      const msgIn = verifyDb.prepare("select * from messages where to_agent_id = ?").all("w-oldest");
      const msgOut = verifyDb.prepare("select * from messages where from_agent_id = ?").all("w-oldest");
      expect(msgIn).toHaveLength(1);
      expect(msgOut).toHaveLength(1);

      const tasks = verifyDb.prepare("select * from agent_tasks where agent_id = ?").all("w-oldest");
      expect(tasks).toHaveLength(1);

      const events = verifyDb.prepare("select * from status_events where agent_id = ?").all("w-oldest");
      expect(events).toHaveLength(2);

      const seats = verifyDb.prepare("select * from seats where agent_id = ?").all("seat-oldest");
      expect(seats).toHaveLength(1);

      const child = verifyDb.prepare("select parent_id from agents where id = ?").get("child-1") as { parent_id: string };
      expect(child.parent_id).toBe("w-oldest");

      const wsRow = verifyDb.prepare("select main_agent_id, orchestrator_id from workstreams").get() as {
        main_agent_id: string;
        orchestrator_id: string;
      };
      expect(wsRow.main_agent_id).toBe("w-oldest");
      expect(wsRow.orchestrator_id).toBe("orch-oldest");
    } finally {
      verifyDb.close();
    }
  });

  it("identifies and deletes only true junk rows (ended herdr, no session, no links)", () => {
    const dbPath = withTempRegistry((reg, db) => {
      // True junk
      insertRawAgent(db, {
        id: "junk-true",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        pane_id: "w1:p1",
        created_at: T0,
        ended_at: T0 + 10,
      });
      db.prepare("insert into status_events (agent_id, status, at) values (?, ?, ?)").run("junk-true", "idle", T0 + 1);

      // Live session-less herdr -> NOT junk
      insertRawAgent(db, {
        id: "keep-live",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        pane_id: "w1:p2",
        created_at: T0,
        ended_at: null,
      });

      // Ended session-less with outgoing message -> NOT junk
      insertRawAgent(db, {
        id: "keep-msg-out",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        pane_id: "w1:p3",
        created_at: T0,
        ended_at: T0 + 10,
      });
      reg.logMessage({
        from_agent_id: "keep-msg-out",
        to_agent_id: "keep-live",
        text: "hi",
        sent_at: T0 + 2,
        via: "am",
        outcome: "submitted",
        error: null,
      });

      // Ended session-less with child -> NOT junk
      insertRawAgent(db, {
        id: "keep-parent",
        source: "herdr",
        kind: "claude",
        agent_session: null,
        pane_id: "w1:p4",
        created_at: T0,
        ended_at: T0 + 10,
      });
      insertRawAgent(db, {
        id: "child-of-keep",
        source: "claude-subagent",
        external_id: "sub-x",
        agent_session: "sub-x",
        parent_id: "keep-parent",
        created_at: T0 + 3,
      });
    });

    const plan = analyzeMigration(dbPath);
    expect(plan.junk.map((j) => j.row.id)).toEqual(["junk-true"]);

    const res = applyMigration(dbPath);
    expect(res.deletedJunkRows).toBe(1);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ids = (verifyDb.prepare("select id from agents order by id").all() as { id: string }[]).map((r) => r.id);
      expect(ids).toEqual(["child-of-keep", "keep-live", "keep-msg-out", "keep-parent"]);
      const orphanEvents = verifyDb.prepare("select * from status_events where agent_id = ?").all("junk-true");
      expect(orphanEvents).toHaveLength(0);
    } finally {
      verifyDb.close();
    }
  });

  it("reports conflicts and skips conflicted groups without losing links", () => {
    const dbPath = withTempRegistry((reg, db) => {
      insertRawAgent(db, {
        id: "c-1",
        source: "herdr",
        kind: "claude",
        agent_session: "sess-conflict",
        pane_id: "w1:p1",
        created_at: T0,
        ended_at: T0 + 5,
      });
      insertRawAgent(db, {
        id: "c-2",
        source: "herdr",
        kind: "claude",
        agent_session: "sess-conflict",
        pane_id: "w1:p2",
        created_at: T0 + 10,
        ended_at: T0 + 15,
      });

      const ws = reg.createWorkstream("WS", null, T0);
      const idea1 = reg.addIdea(ws.id, "Idea A", "", "user", false, T0);
      const idea2 = reg.addIdea(ws.id, "Idea B", "", "user", false, T0);
      reg.setAgentIdea("c-1", idea1.id, "user", T0 + 1, "a");
      reg.setAgentIdea("c-2", idea2.id, "user", T0 + 11, "b");
    });

    const plan = analyzeMigration(dbPath);
    expect(plan.counts.conflictedGroups).toBe(1);
    expect(plan.counts.mergeableGroups).toBe(0);
    expect(plan.groups[0]?.conflicts.length).toBeGreaterThan(0);

    const res = applyMigration(dbPath);
    expect(res.mergedGroups).toBe(0);
    expect(res.skippedConflictedGroups).toBe(1);
    expect(res.conflicts).toHaveLength(1);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ideas = verifyDb.prepare("select agent_id, idea_id from agent_ideas order by agent_id").all();
      expect(ideas).toHaveLength(2);
    } finally {
      verifyDb.close();
    }
  });

  it("rolls back the entire transaction on mid-apply failure", () => {
    const dbPath = withTempRegistry((_reg, db) => {
      insertRawAgent(db, {
        id: "ok-1",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-ok",
        created_at: T0,
        ended_at: T0 + 5,
      });
      insertRawAgent(db, {
        id: "ok-2",
        source: "herdr",
        kind: "agy",
        agent_session: "sess-ok",
        created_at: T0 + 10,
        ended_at: T0 + 15,
      });
      insertRawAgent(db, {
        id: "junk-boom",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        created_at: T0 + 20,
        ended_at: T0 + 25,
      });
      db.exec(`
        create trigger block_junk_delete before delete on agents
        when old.id = 'junk-boom'
        begin
          select raise(abort, 'simulated failure');
        end;
      `);
    });

    expect(() => applyMigration(dbPath)).toThrow(/simulated failure/);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ids = (verifyDb.prepare("select id from agents order by id").all() as { id: string }[]).map((r) => r.id);
      expect(ids).toEqual(["junk-boom", "ok-1", "ok-2"]);
    } finally {
      verifyDb.close();
    }
  });

  it("refuses live registry path and aliases unless --i-have-user-approval is set", () => {
    const dir = makeTempDir();
    const simulatedLive = path.join(dir, "live-registry.db");
    const reg = new Registry(simulatedLive);
    reg.close();

    const symlinkAlias = path.join(dir, "alias-symlink.db");
    fs.symlinkSync(simulatedLive, symlinkAlias);

    const hardlinkAlias = path.join(dir, "alias-hardlink.db");
    fs.linkSync(simulatedLive, hardlinkAlias);

    expect(isLiveRegistryPath(REGISTRY_FILE)).toBe(true);
    expect(isLiveRegistryPath(symlinkAlias, simulatedLive)).toBe(true);
    expect(isLiveRegistryPath(hardlinkAlias, simulatedLive)).toBe(true);
    expect(isLiveRegistryPath(path.join(dir, ".", "live-registry.db"), simulatedLive)).toBe(true);

    expect(() => applyMigration(symlinkAlias, { livePath: simulatedLive })).toThrow(/Refusing --apply/);
    expect(() => applyMigration(hardlinkAlias, { livePath: simulatedLive })).toThrow(/Refusing --apply/);

    const approved = applyMigration(symlinkAlias, { livePath: simulatedLive, iHaveUserApproval: true });
    expect(approved.applied).toBe(true);
  });

  it("plans inside BEGIN IMMEDIATE so a concurrent writer adding a task prevents junk deletion", async () => {
    const dbPath = withTempRegistry((_reg, db) => {
      insertRawAgent(db, {
        id: "junk-saved",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        pane_id: "w1:p1",
        created_at: T0,
        ended_at: T0 + 10,
      });
    });

    const childScript = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("pragma busy_timeout = 5000; begin immediate;");
      process.stdout.write("LOCKED\\n");
      setTimeout(() => {
        db.prepare("insert into agent_tasks (agent_id, task, at, by) values (?, ?, ?, ?)").run("junk-saved", "late task", ${T0 + 50}, "orchestrator");
        db.exec("commit");
        db.close();
      }, 150);
    `;

    const child = spawn("node", ["--input-type=module", "-e", childScript, dbPath], {
      stdio: ["ignore", "pipe", "inherit"],
    });

    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("LOCKED")) resolve();
      });
      child.on("error", reject);
    });

    const result = applyMigration(dbPath);
    await new Promise<void>((resolve) => child.on("close", () => resolve()));

    expect(result.deletedJunkRows).toBe(0);
    expect(result.plan.junk).toHaveLength(0);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyDb.prepare("select id from agents where id = ?").get("junk-saved");
      expect(row).toBeDefined();
    } finally {
      verifyDb.close();
    }
  });

  it("fails clearly if the source DB or WAL changes concurrently during dry-run snapshot", () => {
    // 1. immutable=1 path: -wal appears/grows during read
    const dbPath1 = withTempRegistry((_reg, db) => {
      insertRawAgent(db, {
        id: "a1",
        source: "herdr",
        kind: "agy",
        agent_session: null,
        created_at: T0,
        ended_at: T0 + 5,
      });
    });
    fs.rmSync(`${dbPath1}-wal`, { force: true });
    fs.rmSync(`${dbPath1}-shm`, { force: true });

    expect(() =>
      analyzeMigration(dbPath1, {
        _onSnapshotRead: () => {
          fs.writeFileSync(`${dbPath1}-wal`, "concurrent-wal-frame");
        },
      }),
    ).toThrow(/Consistent read snapshot failed/);

    // 2. Copy path (-wal without -shm): -wal changes during read
    const dir2 = makeTempDir();
    const dbPath2 = path.join(dir2, "copy.db");
    const srcReg = new Registry(path.join(dir2, "src.db"));
    insertRawAgent(srcReg.getDatabase(), {
      id: "a2",
      source: "herdr",
      kind: "agy",
      agent_session: null,
      created_at: T0,
      ended_at: T0 + 5,
    });
    fs.copyFileSync(path.join(dir2, "src.db"), dbPath2);
    fs.copyFileSync(path.join(dir2, "src.db-wal"), `${dbPath2}-wal`);
    srcReg.close();

    expect(() =>
      analyzeMigration(dbPath2, {
        _onSnapshotRead: () => {
          fs.appendFileSync(`${dbPath2}-wal`, "concurrent-append");
        },
      }),
    ).toThrow(/Consistent read snapshot failed/);
  });
});
