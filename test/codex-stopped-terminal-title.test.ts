// Issue #77 follow-up: store the last native terminal title on agents rows so revive can verify a
// stopped Codex coordinator whose herdr launch name differs from its Codex thread name.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { coordinatorChanges, resumeCommand, safeResumeSession, SETTLE_MS } from "../server/health.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { openTarget } from "../server/open.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";

const T0 = 1_800_000_000_000;
const tempDirs: string[] = [];

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-terminal-title-"));
  tempDirs.push(dir);
  return path.join(dir, "registry.db");
}

function codexHerdrAgent(overrides: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: "w1:p2",
    workspace_id: "w1",
    tab_id: "w1:t1",
    agent: "codex",
    agent_status: "idle",
    cwd: "/repo",
    foreground_cwd: "/repo",
    focused: false,
    name: "coord-am",
    terminal_title_stripped: "Coordinate Agent Manager | agent_manager",
    agent_session: { value: "019a-coord-sid" },
    ...overrides,
  };
}

function stoppedSnapshotView(reg: Registry, since: number): AgentView[] {
  const stoppedRows = reg.recentlyStoppedHerdr(since);
  const rows = new Map<string, (typeof stoppedRows)[number]>();
  const views = stoppedRows.map((r) => {
    const v = stoppedHerdrView(r);
    rows.set(v.key, r);
    return v;
  });
  const finalized = finalizeKeys(views, rows);
  return applyRegistry(finalized.views, finalized.rows);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("stored last terminal title for stopped Codex agents", () => {
  it("persists terminal_title across an unexpected exit so revive can verify a named Codex coordinator", () => {
    const reg = new Registry(tempDbPath());
    try {
      const codexNames = new Map([["019a-coord-sid", "Coordinate Agent Manager"]]);
      const liveRaw = herdrAgentToView(codexHerdrAgent());
      const rows = reg.reconcile([liveRaw], T0, true, { codexNames });
      const coordRow = rows.get(liveRaw.key)!;
      expect(coordRow.title).toBe("coord-am");
      expect(coordRow.terminal_title).toBe("Coordinate Agent Manager | agent_manager");

      const wsRow = reg.createWorkstream("Agent Manager", null, T0);
      reg.setCoordinator(wsRow.id, coordRow.id);
      const ws: WorkstreamView = {
        id: wsRow.id,
        name: wsRow.name,
        mainId: null,
        threadIds: [],
        coordinatorId: coordRow.id,
      };

      const liveFinal = finalizeKeys([liveRaw], rows);
      const liveViews = applyRegistry(liveFinal.views, liveFinal.rows);
      let memo = coordinatorChanges(new Map(), liveViews, [ws], T0).memo;

      // Unexpected exit: herdr no longer lists the pane.
      reg.reconcile([], T0 + 1_000, true, { codexNames });
      const stoppedViews = stoppedSnapshotView(reg, T0);
      expect(stoppedViews).toHaveLength(1);
      const stopped = stoppedViews[0]!;
      expect(stopped.id).toBe(coordRow.id);
      expect(stopped.title).toBe("coord-am");
      expect(stopped.stopped?.terminalTitle).toBe("Coordinate Agent Manager | agent_manager");

      // Coordinator stop settles and requests a server revive.
      memo = coordinatorChanges(memo, stoppedViews, [ws], T0 + 2_000).memo;
      const settled = coordinatorChanges(memo, stoppedViews, [ws], T0 + 2_000 + SETTLE_MS + 1);
      expect(settled.events).toHaveLength(1);
      expect(settled.events[0]).toMatchObject({ kind: "stopped", revive: true });

      const target = openTarget(stopped, new Map([[stopped.key, stopped]]));
      expect(target).toMatchObject({ kind: "resume", agentKind: "codex", paneId: "w1:p2", session: "019a-coord-sid" });
      expect(safeResumeSession(stopped, codexNames)).toBe("019a-coord-sid");
      expect(resumeCommand(stopped, codexNames)).toBe("codex resume 019a-coord-sid");
    } finally {
      reg.close();
    }
  });

  it("updates terminal_title when a live Codex thread is renamed", () => {
    const reg = new Registry(tempDbPath());
    try {
      const codexNames = new Map([["019a-coord-sid", "Initial Thread"]]);
      const v1 = herdrAgentToView(codexHerdrAgent({ terminal_title_stripped: "Initial Thread | repo" }));
      reg.reconcile([v1], T0, true, { codexNames });

      codexNames.set("019a-coord-sid", "Renamed Thread");
      const v2 = herdrAgentToView(codexHerdrAgent({ terminal_title_stripped: "Renamed Thread | repo" }));
      const rows2 = reg.reconcile([v2], T0 + 100, true, { codexNames });
      expect(rows2.get(v2.key)?.terminal_title).toBe("Renamed Thread | repo");

      reg.reconcile([], T0 + 200, true, { codexNames });
      const [stopped] = stoppedSnapshotView(reg, T0);
      expect(stopped!.stopped?.terminalTitle).toBe("Renamed Thread | repo");
      expect(safeResumeSession(stopped!, codexNames)).toBe("019a-coord-sid");
      expect(safeResumeSession(stopped!, new Map([["019a-coord-sid", "Initial Thread"]]))).toBeNull();
    } finally {
      reg.close();
    }
  });

  it("keeps the last non-placeholder terminal_title across scans with missing, blank, or pane-ID titles", () => {
    const reg = new Registry(tempDbPath());
    try {
      const codexNames = new Map([["019a-coord-sid", "Coordinate Agent Manager"]]);
      const good = herdrAgentToView(codexHerdrAgent());
      reg.reconcile([good], T0, true, { codexNames });

      for (const [idx, title] of [undefined, null, "", "   ", "w1:p2", "herdr:w1:p2"].entries()) {
        const scan = herdrAgentToView(codexHerdrAgent({ terminal_title_stripped: title }));
        const rows = reg.reconcile([scan], T0 + (idx + 1) * 10, true, { codexNames });
        expect(rows.get(scan.key)?.terminal_title).toBe("Coordinate Agent Manager | agent_manager");
      }

      reg.reconcile([], T0 + 100, true, { codexNames });
      const [stopped] = stoppedSnapshotView(reg, T0);
      expect(stopped!.stopped?.terminalTitle).toBe("Coordinate Agent Manager | agent_manager");
      expect(safeResumeSession(stopped!, codexNames)).toBe("019a-coord-sid");
    } finally {
      reg.close();
    }
  });

  it("refuses to resume when stored terminal_title disagrees with the Codex thread index", () => {
    const reg = new Registry(tempDbPath());
    try {
      // Suppose the stored session belongs to a different thread (shared-daemon mismatch).
      const liveNames = new Map([["019a-other-sid", "Other Thread"]]);
      const spoofed = herdrAgentToView(
        codexHerdrAgent({
          name: "Other Thread",
          terminal_title_stripped: "Real Coordinator Thread | repo",
          agent_session: { value: "019a-other-sid" },
        }),
      );
      reg.reconcile([spoofed], T0, true, { codexNames: liveNames });
      reg.reconcile([], T0 + 50, true, { codexNames: liveNames });

      const [stopped] = stoppedSnapshotView(reg, T0);
      // Even if a.title happened to equal the other thread name, terminalTitle takes precedence.
      expect(stopped!.title).toBe("Other Thread");
      expect(stopped!.stopped?.terminalTitle).toBe("Real Coordinator Thread | repo");
      expect(
        safeResumeSession(
          { ...stopped!, stopped: { ...stopped!.stopped!, agentSession: "019a-other-sid" } },
          liveNames,
        ),
      ).toBeNull();
    } finally {
      reg.close();
    }
  });

  it("adds terminal_title additively to an older registry.db without altering existing rows", () => {
    const dbPath = tempDbPath();
    // Create a pre-migration agents table without terminal_title and seed two existing rows.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      create table agents (
        id            text primary key,
        source        text not null,
        external_id   text,
        agent_session text,
        pane_id       text,
        kind          text,
        product       text,
        session_unknown integer not null default 0,
        role          text not null default 'unassigned',
        role_note     text not null default '',
        parent_id     text,
        created_at    integer not null,
        last_seen_at  integer not null,
        ended_at      integer,
        title         text,
        cwd           text
      );
      insert into agents (id, source, agent_session, pane_id, kind, product, role, created_at, last_seen_at, ended_at, title, cwd)
      values
        ('legacy-unnamed', 'herdr', 'sid-legacy-1', 'w1:p8', 'codex', 'codex', 'unassigned', ${T0}, ${T0}, ${T0 + 5}, 'Legacy Thread | repo', '/repo'),
        ('legacy-named', 'herdr', 'sid-legacy-2', 'w1:p9', 'codex', 'codex', 'coordinator', ${T0}, ${T0}, ${T0 + 5}, 'coord-legacy', '/repo');
    `);
    rawDb.close();

    const reg = new Registry(dbPath);
    try {
      const unnamed = reg.get("legacy-unnamed");
      const named = reg.get("legacy-named");
      expect(unnamed).toMatchObject({
        id: "legacy-unnamed",
        title: "Legacy Thread | repo",
        cwd: "/repo",
        terminal_title: null,
      });
      expect(named).toMatchObject({
        id: "legacy-named",
        title: "coord-legacy",
        cwd: "/repo",
        terminal_title: null,
      });

      const names = new Map([
        ["sid-legacy-1", "Legacy Thread"],
        ["sid-legacy-2", "Legacy Coordinator"],
      ]);
      const unnamedView = stoppedHerdrView(unnamed!);
      const namedView = stoppedHerdrView(named!);
      expect(unnamedView.stopped).not.toHaveProperty("terminalTitle");
      expect(namedView.stopped).not.toHaveProperty("terminalTitle");
      // Fallback to a.title keeps unnamed legacy rows working while named ones stay unverified.
      expect(safeResumeSession(unnamedView, names)).toBe("sid-legacy-1");
      expect(safeResumeSession(namedView, names)).toBeNull();
    } finally {
      reg.close();
    }
  });

  it("leaves non-Codex stopped views unchanged without terminalTitle", () => {
    const reg = new Registry(tempDbPath());
    try {
      const claude = herdrAgentToView({
        pane_id: "w2:p1",
        workspace_id: "w2",
        tab_id: "w2:t1",
        agent: "claude",
        agent_status: "idle",
        cwd: "/repo",
        focused: false,
        name: "coord-claude",
        terminal_title_stripped: "Claude Title",
        agent_session: { value: "claude-sid-1" },
      });
      reg.reconcile([claude], T0, true);
      reg.reconcile([], T0 + 50, true);
      const [stopped] = stoppedSnapshotView(reg, T0);
      expect(stopped!.stopped).not.toHaveProperty("terminalTitle");
      expect(safeResumeSession(stopped!, new Map())).toBe("claude-sid-1");
    } finally {
      reg.close();
    }
  });
});
