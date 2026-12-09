// Regression tests for PR #82 review findings (issue #77):
// 1. restorableSession uses reconciled current.session?.id when herdr.agentSession is null or stale (Codex).
// 2. restoreAndRebindCoordinator rebinds coordinator_id when the resumed session gets a new registry row
//    before herdr.agentSession is populated (matching by herdr.name or session.id).
// 3. coordinatorPane refuses duplicate coordinators on stopped views / Codex daemon sessions and fails closed
//    when foregroundPrograms returns null or listTabs fails.
// 4. restoreAndRebindCoordinator does not launch the old session when coordinator_id already changed.
// 5. Switching provider to agy-cli with pane env (AGY_CLI_AUTO_COMPACT_OVERRIDE) opens a fresh pane with env
//    instead of reusing a non-agy shell pane.

import { describe, expect, it, vi } from "vitest";
import {
  COORDINATOR_TAB_LABEL,
  coordinatorPane,
  CoordinatorStillRunningError,
  previousCoordinatorOf,
  type CoordinatorPaneInput,
  type CoordinatorPaneOps,
} from "../server/coordinatorPlacement.ts";
import {
  findRestoredCoordinator,
  restorableSession,
  restoreAndRebindCoordinator,
  type RestoreAfterFailedRotationOps,
} from "../server/coordinatorRestore.ts";
import { retryWorkerName } from "../server/dispatch.ts";
import { HerdrError } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const T0 = 1_800_200_000_000;
const SID_TRUE = "00000000-0000-4000-8000-000000000001";
const SID_OTHER = "00000000-0000-4000-8000-000000000002";
const CODEX_NAMES = new Map<string, string>([
  [SID_TRUE, "Coordinate demo project"],
  [SID_OTHER, "Unrelated worker thread"],
]);

describe("restorableSession with reconciled Codex session.id (Finding 1)", () => {
  it("restores a live Codex coordinator whose current.session.id is resolved while herdr.agentSession is null", () => {
    const reg = new Registry(":memory:");
    try {
      const raw = herdrAgentToView({
        pane_id: "w6:pE",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        name: "coord-demo-project-alpha",
        terminal_title_stripped: "Coordinate demo project | demo_repo",
        agent_session: null,
      });
      const rows = reg.reconcile([raw], T0, true, { codexNames: CODEX_NAMES });
      const { views } = finalizeKeys([raw], rows);
      const current = views[0]!;
      expect(current.herdr?.agentSession).toBeNull();
      expect(current.session?.id).toBe(SID_TRUE);
      expect(restorableSession(current, CODEX_NAMES)).toBe(SID_TRUE);
    } finally {
      reg.close();
    }
  });

  it("restores a live Codex coordinator whose current.session.id is true while herdr.agentSession points to another pane's thread", () => {
    const reg = new Registry(":memory:");
    try {
      const raw = herdrAgentToView({
        pane_id: "w6:pE",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        name: "coord-demo-project-alpha",
        terminal_title_stripped: "Coordinate demo project | demo_repo",
        agent_session: { value: SID_OTHER },
      });
      const rows = reg.reconcile([raw], T0, true, { codexNames: CODEX_NAMES });
      const { views } = finalizeKeys([raw], rows);
      const current = views[0]!;
      expect(current.herdr?.agentSession).toBe(SID_OTHER);
      expect(current.session?.id).toBe(SID_TRUE);
      expect(restorableSession(current, CODEX_NAMES)).toBe(SID_TRUE);
    } finally {
      reg.close();
    }
  });

  it("still rejects a Codex session when the live pane title does not match the thread name", () => {
    expect(
      restorableSession(
        {
          kind: "codex",
          session: { id: SID_TRUE },
          herdr: { agentSession: null, terminalTitle: "coord-demo-project-alpha" },
        },
        CODEX_NAMES,
      ),
    ).toBeNull();
  });

  it("uses session.id for non-Codex coordinators when herdr.agentSession is null", () => {
    expect(
      restorableSession({ kind: "claude", session: { id: SID_TRUE }, herdr: { agentSession: null } }, CODEX_NAMES),
    ).toBe(SID_TRUE);
  });
});

describe("restoreAndRebindCoordinator orchestration (Findings 2 & 4)", () => {
  function setupRegistry() {
    const reg = new Registry(":memory:");
    const mainRaw = view({ key: "codex-app:main", source: "codex-app", projects: ["/repo"], app: { id: "main", model: null } });
    const coordRaw = herdrAgentToView({
      pane_id: "w6:pE",
      workspace_id: "w6",
      tab_id: "w6:t1",
      agent: "codex",
      agent_status: "idle",
      focused: false,
      name: "coord-demo",
      terminal_title_stripped: "Coordinate demo project | repo",
      agent_session: null,
    });
    const rows = reg.reconcile([mainRaw, coordRaw], T0, true, { codexNames: CODEX_NAMES });
    const { views, rows: finalRows } = finalizeKeys([mainRaw, coordRaw], rows);
    const applied = applyRegistry(views, finalRows);
    const main = applied.find((a) => a.source === "codex-app")!;
    const coord = applied.find((a) => a.source === "herdr")!;
    const ws = reg.createWorkstream("transport", main.id, T0);
    reg.setCoordinator(ws.id, coord.id);
    return { reg, ws, mainRaw, previousId: coord.id };
  }

  it("rebinds coordinator_id when the resumed Codex session gets a new registry row before herdr.agentSession is reported", async () => {
    const { reg, ws, mainRaw, previousId } = setupRegistry();
    try {
      // Simulate the rotation reset observing a bare shell, ending previousId.
      reg.reconcile([mainRaw], T0 + 1000, true, { codexNames: CODEX_NAMES });
      expect(reg.get(previousId)?.ended_at).not.toBeNull();

      let launchedName = "";
      let startCalls = 0;
      const ops: RestoreAfterFailedRotationOps = {
        getAgent: async () => null,
        foregroundPrograms: async () => ["-zsh"],
        startAgent: async (_pane, name) => {
          startCalls++;
          if (startCalls === 1) {
            throw new HerdrError("agent_name_taken", `agent name ${name} is already used; candidates: pane_id=w6:pE`);
          }
          launchedName = name;
        },
        waitReady: async () => {},
        waitForShell: (launch) => launch(),
        getCoordinatorId: () => reg.getWorkstream(ws.id)?.coordinator_id ?? null,
        refresh: async () => {
          // On first refresh after waitReady, herdr reports the resumed coordinator by name,
          // without agent_session and before Codex restores its thread terminal title, so reconcile
          // allocates a fresh registry row instead of reviving previousId.
          const resumedRaw = herdrAgentToView({
            pane_id: "w6:pE",
            workspace_id: "w6",
            tab_id: "w6:t1",
            agent: "codex",
            agent_status: "idle",
            focused: false,
            name: launchedName,
            terminal_title_stripped: null,
            agent_session: null,
          });
          const rows = reg.reconcile([mainRaw, resumedRaw], T0 + 2000, true, { codexNames: CODEX_NAMES });
          const { views, rows: finalRows } = finalizeKeys([mainRaw, resumedRaw], rows);
          return applyRegistry(views, finalRows);
        },
        setCoordinator: (agentId) => reg.setCoordinator(ws.id, agentId),
      };

      const res = await restoreAndRebindCoordinator(ops, {
        previousId,
        pane: "w6:pE",
        kind: "codex",
        baseName: "coord-transport",
        sid: SID_TRUE,
        args: ["resume", SID_TRUE],
      });

      expect(launchedName).toBe(retryWorkerName("coord-transport", 1));
      expect(res.restored).toBe(true);
      expect(res.reboundTo).toBeTruthy();
      expect(res.reboundTo).not.toBe(previousId);
      expect(reg.getWorkstream(ws.id)?.coordinator_id).toBe(res.reboundTo);
      expect(reg.get(res.reboundTo!)?.ended_at).toBeNull();
    } finally {
      reg.close();
    }
  });

  it("matches a restored coordinator by reconciled session.id when herdr.name is missing and herdr.agentSession is stale", () => {
    const found = findRestoredCoordinator(
      [
        {
          id: "new-row",
          kind: "codex",
          location: { kind: "herdr", paneId: "w6:pE" },
          session: { id: SID_TRUE },
          herdr: { paneId: "w6:pE", name: null, agentSession: SID_OTHER },
        },
      ],
      "w6:pE",
      "codex",
      "coord-transport",
      SID_TRUE,
    );
    expect(found?.id).toBe("new-row");
  });

  it("does not launch the old session when coordinator_id already changed away from previousId (Finding 4)", async () => {
    const startAgent = vi.fn(async () => {});
    const waitReady = vi.fn(async () => {});
    const setCoordinator = vi.fn();
    const res = await restoreAndRebindCoordinator(
      {
        getAgent: async () => null,
        foregroundPrograms: async () => ["-zsh"],
        startAgent,
        waitReady,
        waitForShell: (launch) => launch(),
        getCoordinatorId: () => "other-coordinator-id",
        refresh: async () => [],
        setCoordinator,
      },
      {
        previousId: "old-coordinator-id",
        pane: "w6:pE",
        kind: "codex",
        baseName: "coord-transport",
        sid: SID_TRUE,
        args: ["resume", SID_TRUE],
      },
    );
    expect(res.restored).toBe(false);
    expect(res.note).toMatch(/binding changed/);
    expect(startAgent).not.toHaveBeenCalled();
    expect(waitReady).not.toHaveBeenCalled();
    expect(setCoordinator).not.toHaveBeenCalled();
  });
});

interface FakePane {
  pane_id: string;
  tab_id: string;
  agent: string | null;
  name?: string | null;
  session?: string | null;
  programs?: string[] | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
}

function makePlacementOps(opts: {
  tabs?: { tab_id: string; workspace_id: string; label: string }[];
  panes?: FakePane[];
  listTabsAllError?: Error;
  getAgentError?: Error;
  foregroundErrorPanes?: Set<string>;
  paneEnv?: CoordinatorPaneOps["paneEnv"];
}) {
  const tabs = opts.tabs ?? [
    { tab_id: "w6:t1", workspace_id: "w6", label: COORDINATOR_TAB_LABEL },
    { tab_id: "w6:t5", workspace_id: "w6", label: "workers" },
  ];
  const panes = opts.panes ?? [];
  const calls = {
    createTab: [] as { workspaceId: string; label: string; env: Record<string, string> }[],
    split: [] as { paneId: string; env: Record<string, string> }[],
  };
  const ops: CoordinatorPaneOps = {
    listWorkspaces: async () => [{ workspace_id: "w6", label: "Demo" }],
    listTabs: async (ws) => {
      if (ws === null && opts.listTabsAllError) throw opts.listTabsAllError;
      return tabs.filter((t) => ws === null || t.workspace_id === ws);
    },
    listPanes: async (ws) =>
      panes
        .filter((p) => ws === null || p.pane_id.startsWith(`${ws}:`))
        .map((p) => ({
          pane_id: p.pane_id,
          tab_id: p.tab_id,
          agent: p.agent,
          cwd: p.cwd === undefined ? "/repo" : p.cwd,
          foreground_cwd: p.foreground_cwd,
        })),
    getAgent: async (id) => {
      if (opts.getAgentError) throw opts.getAgentError;
      const p = panes.find((x) => x.pane_id === id);
      if (!p?.agent) return null;
      return { agent: p.agent, name: p.name ?? null, agent_session: p.session ? { value: p.session } : null };
    },
    foregroundPrograms: async (id) => {
      if (opts.foregroundErrorPanes?.has(id)) throw new Error("process_info failed");
      const p = panes.find((x) => x.pane_id === id);
      return p ? (p.programs === undefined ? ["-zsh"] : p.programs) : null;
    },
    ...(opts.paneEnv ? { paneEnv: opts.paneEnv } : {}),
    createTab: async (workspaceId, label, _cwd, env) => {
      calls.createTab.push({ workspaceId, label, env });
      return { root_pane: { pane_id: `${workspaceId}:pNEWTAB` } };
    },
    splitTargetPane: async (paneId, _cwd, env) => {
      calls.split.push({ paneId, env });
      return { pane_id: "w6:pSPLIT" };
    },
    createWorkspacePane: async () => "w9:p1",
  };
  return { ops, calls };
}

function placementInput(previous: CoordinatorPaneInput["previous"], env: Record<string, string> = {}): CoordinatorPaneInput {
  return { workspaceId: "w6", workspaceName: "Demo", cwd: "/repo", env, previous };
}

describe("coordinatorPane safety & stopped-view identity (Findings 3 & 5a)", () => {
  it("extracts launch name and session from stoppedHerdrView via previousCoordinatorOf", () => {
    const reg = new Registry(":memory:");
    try {
      const raw = herdrAgentToView({
        pane_id: "w6:pE",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        name: "coord-demo",
        terminal_title_stripped: "Coordinate demo project | repo",
        agent_session: null,
      });
      const rows = reg.reconcile([raw], T0, true, { codexNames: CODEX_NAMES });
      const coordId = rows.get(raw.key)!.id;
      // Next reconcile sees pane empty -> row ends.
      reg.reconcile([], T0 + 1000, true, { codexNames: CODEX_NAMES });
      const stoppedRow = reg.get(coordId)!;
      const stopped = stoppedHerdrView(stoppedRow);
      const { views } = finalizeKeys([stopped], new Map([[stopped.key, stoppedRow]]));
      const prev = previousCoordinatorOf(views[0]!);
      expect(prev).toEqual({
        pane: "w6:pE",
        kind: "codex",
        name: "coord-demo",
        session: SID_TRUE,
      });
    } finally {
      reg.close();
    }
  });

  it("refuses to start a duplicate coordinator when prevPane already runs a resumed coordinator with null prev.name or mismatched Codex session", async () => {
    // Case A: stopped view had name: null and session: null; resumed coordinator runs in w6:pE.
    const a = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: "codex", name: "coord-transport", session: SID_OTHER }],
    });
    await expect(
      coordinatorPane(a.ops, placementInput({ pane: "w6:pE", kind: "codex", name: null, session: null })),
    ).rejects.toBeInstanceOf(CoordinatorStillRunningError);
    expect(a.calls.split).toEqual([]);
    expect(a.calls.createTab).toEqual([]);

    // Case B: coordinator resumed with retry suffix (-r1) and Codex daemon reports another pane's session.
    const b = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: "codex", name: "coord-transport-r1", session: SID_OTHER }],
    });
    await expect(
      coordinatorPane(b.ops, placementInput({ pane: "w6:pE", kind: "codex", name: "coord-transport", session: SID_TRUE })),
    ).rejects.toBeInstanceOf(CoordinatorStillRunningError);
    expect(b.calls.split).toEqual([]);

    // Case C: user manually resumed unnamed codex in w6:pE.
    const c = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: "codex", name: null, session: null }],
    });
    await expect(
      coordinatorPane(c.ops, placementInput({ pane: "w6:pE", kind: "codex", name: "coord-transport", session: null })),
    ).rejects.toBeInstanceOf(CoordinatorStillRunningError);

    // Case D: a worker took over a workers-tab pane -> still leaves it alone and uses coordinator tab.
    const d = makePlacementOps({
      panes: [
        { pane_id: "w6:pW", tab_id: "w6:t5", agent: "codex", name: "wrk-a", session: null },
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null },
      ],
    });
    const pick = await coordinatorPane(
      d.ops,
      placementInput({ pane: "w6:pW", kind: "codex", name: "coord-transport", session: SID_TRUE }),
    );
    expect(pick).toMatchObject({ pane: "w6:pE", reused: true });
  });

  it("fails closed when foregroundPrograms returns null or throws (refuses unreadable previous pane and skips unknown free panes)", async () => {
    // Unreadable previous coordinator pane -> refuse rather than risk starting a second coordinator.
    const { ops, calls } = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null, programs: null }],
    });
    await expect(
      coordinatorPane(
        ops,
        placementInput({ pane: "w6:pE", kind: "codex", name: "coord-demo", session: null }),
      ),
    ).rejects.toBeInstanceOf(CoordinatorStillRunningError);
    expect(calls.split).toEqual([]);

    // Throwing foregroundPrograms on a free pane in coordinator tab -> skips it and splits instead.
    const errCase = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
      foregroundErrorPanes: new Set(["w6:pE"]),
    });
    const errPick = await coordinatorPane(errCase.ops, placementInput(null));
    expect(errPick).toMatchObject({ pane: "w6:pSPLIT", reused: false });
  });

  it("fails closed when listTabs(null) fails so a workers-tab pane is never reused", async () => {
    const { ops, calls } = makePlacementOps({
      panes: [
        { pane_id: "w6:pW", tab_id: "w6:t5", agent: null },
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null },
      ],
      listTabsAllError: new Error("herdr tab.list timeout"),
    });
    const pick = await coordinatorPane(
      ops,
      placementInput({ pane: "w6:pW", kind: "codex", name: "coord-demo", session: null }),
    );
    // Must NOT reuse w6:pW; falls through to the coordinator tab.
    expect(pick.pane).toBe("w6:pE");
    expect(calls.createTab).toEqual([]);
  });

  it("splits a fresh pane with env when switching from codex/claude to agy-cli with AGY_CLI_AUTO_COMPACT_OVERRIDE (Finding 5a)", async () => {
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const { ops, calls } = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
    });
    const pick = await coordinatorPane(
      ops,
      placementInput({ pane: "w6:pE", kind: "codex", name: "coord-demo", session: null }, agyEnv),
    );
    expect(pick).toMatchObject({ pane: "w6:pSPLIT", reused: false });
    expect(calls.split).toEqual([{ paneId: "w6:pE", env: agyEnv }]);

    // Restarting an agy coordinator reuses its own shell pane only when the override is verified to match.
    const sameAgy = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
      paneEnv: async () => agyEnv,
    });
    const agyPick = await coordinatorPane(
      sameAgy.ops,
      placementInput({ pane: "w6:pE", kind: "agy", name: "coord-demo", session: null }, agyEnv),
    );
    expect(agyPick).toMatchObject({ pane: "w6:pE", reused: true });
    expect(sameAgy.calls.split).toEqual([]);
  });
});
