// Regression tests for PR #82 Round 3 review findings:
// P1-1: restorableSession rejects ambiguous Codex titles (duplicate indexed titles or duplicate live panes)
//       when no resolved session.id exists, using codexPaneSession uniqueness checks.
// P1-2: Start coordinator (placeAndStartCoordinator) retries with a suffix when moving away from a
//       bare-shell previous pane (e.g. legacy workers tab or agy env split) that still holds the launch name.
// P2-1: restoreAndRebindCoordinator does not report restored:true until the live coordinator is discovered
//       and its workstream binding is confirmed; retries across delayed scans and fails closed when unverified.
// P2-2: Creating a new workspace for the first coordinator labels/creates a "coordinator" tab so the
//       returned launch pane belongs to the named tab.
// P2-3: An existing agy pane is not reused unless its AGY_CLI_AUTO_COMPACT_OVERRIDE is verified to match
//       the requested value; otherwise a fresh pane is opened with the requested env.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COORDINATOR_TAB_LABEL,
  coordinatorPane,
  placeAndStartCoordinator,
  withCoordinatorPaneEnvTracking,
  type CoordinatorPaneInput,
  type CoordinatorPaneOps,
} from "../server/coordinatorPlacement.ts";
import {
  restorableSession,
  restoreAndRebindCoordinator,
  type RestoreAfterFailedRotationOps,
} from "../server/coordinatorRestore.ts";
import { retryWorkerName } from "../server/dispatch.ts";
import {
  createTab,
  createWorkspacePane,
  getAgent,
  getPaneProcessInfo,
  HerdrError,
  LineSplitter,
  listPanes,
  listTabs,
  listWorkspaces,
  splitTargetPane,
} from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const T0 = 1_800_300_000_000;
const SID_A = "00000000-0000-4000-8000-000000000011";
const SID_B = "00000000-0000-4000-8000-000000000012";

describe("P1-1: restorableSession Codex uniqueness checks", () => {
  it("fails closed when two indexed Codex threads share the pane title and session.id is unresolved", () => {
    const dupNames = new Map<string, string>([
      [SID_A, "Shared coordinator thread"],
      [SID_B, "Shared coordinator thread"],
    ]);
    const live = {
      kind: "codex",
      source: "herdr",
      session: null,
      herdr: {
        paneId: "w6:pE",
        // Herdr's shared Codex daemon reported another thread's ID that happens to share the title.
        agentSession: SID_B,
        terminalTitle: "Shared coordinator thread | repo",
      },
    };
    expect(restorableSession(live, dupNames, [live])).toBeNull();
  });

  it("fails closed when two live herdr Codex panes share the same title and session.id is unresolved", () => {
    const uniqueNames = new Map<string, string>([[SID_A, "Shared coordinator thread"]]);
    const coordPane = {
      kind: "codex",
      source: "herdr",
      session: null,
      herdr: {
        paneId: "w6:pE",
        agentSession: SID_A,
        terminalTitle: "Shared coordinator thread | repo",
      },
    };
    const twinPane = {
      kind: "codex",
      source: "herdr",
      session: null,
      herdr: {
        paneId: "w6:pF",
        agentSession: SID_A,
        terminalTitle: "Shared coordinator thread | repo",
      },
    };
    // Both when the live pane is inside liveAgents and when only peers are passed.
    expect(restorableSession(coordPane, uniqueNames, [coordPane, twinPane])).toBeNull();
    expect(restorableSession(coordPane, uniqueNames, [twinPane])).toBeNull();
  });

  it("fails closed when sessionUnknown is true even if session.id is present", () => {
    const dupNames = new Map<string, string>([
      [SID_A, "Shared coordinator thread"],
      [SID_B, "Shared coordinator thread"],
    ]);
    const live = {
      kind: "codex",
      source: "herdr",
      sessionUnknown: true,
      session: { id: SID_A },
      herdr: {
        paneId: "w6:pE",
        agentSession: SID_B,
        terminalTitle: "Shared coordinator thread | repo",
      },
    };
    expect(restorableSession(live, dupNames, [live])).toBeNull();
  });

  it("rejects a retained session.id when duplicate indexed titles make the current Codex thread ambiguous", () => {
    const dupNames = new Map<string, string>([
      [SID_A, "Shared coordinator thread"],
      [SID_B, "Shared coordinator thread"],
    ]);
    const live = {
      kind: "codex",
      source: "herdr",
      session: { id: SID_A },
      herdr: {
        paneId: "w6:pE",
        agentSession: SID_B,
        terminalTitle: "Shared coordinator thread | repo",
      },
    };
    expect(restorableSession(live, dupNames, [live])).toBeNull();
  });

  it("returns the unique pane-verified match and ignores another pane's herdr.agentSession", () => {
    const names = new Map<string, string>([
      [SID_A, "Unique coordinator thread"],
      [SID_B, "Unrelated worker thread"],
    ]);
    const live = {
      kind: "codex",
      source: "herdr",
      session: null,
      herdr: {
        paneId: "w6:pE",
        agentSession: SID_B,
        terminalTitle: "Unique coordinator thread | repo",
      },
    };
    const other = {
      kind: "codex",
      source: "herdr",
      session: null,
      herdr: {
        paneId: "w6:pW",
        agentSession: SID_B,
        terminalTitle: "Unrelated worker thread | repo",
      },
    };
    expect(restorableSession(live, names, [live, other])).toBe(SID_A);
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
  workspaces?: { workspace_id: string; label?: string | null }[];
  tabs?: { tab_id: string; workspace_id: string; label: string }[];
  panes?: FakePane[];
  paneEnv?: CoordinatorPaneOps["paneEnv"];
}) {
  const workspaces = opts.workspaces ?? [{ workspace_id: "w6", label: "Demo" }];
  const tabs = opts.tabs ?? [
    { tab_id: "w6:t1", workspace_id: "w6", label: COORDINATOR_TAB_LABEL },
    { tab_id: "w6:t5", workspace_id: "w6", label: "workers" },
  ];
  const panes = opts.panes ?? [];
  let splitSeq = 0;
  const calls = {
    createTab: [] as { workspaceId: string; label: string; env: Record<string, string> }[],
    split: [] as { paneId: string; env: Record<string, string>; createdPaneId: string }[],
    createWorkspace: [] as { label: string | null; env: Record<string, string>; tabLabel?: string }[],
  };
  const ops: CoordinatorPaneOps = {
    listWorkspaces: async () => workspaces,
    listTabs: async (ws) => tabs.filter((t) => ws === null || t.workspace_id === ws),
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
      const p = panes.find((x) => x.pane_id === id);
      if (!p?.agent) return null;
      return { agent: p.agent, name: p.name ?? null, agent_session: p.session ? { value: p.session } : null };
    },
    foregroundPrograms: async (id) => {
      const p = panes.find((x) => x.pane_id === id);
      return p ? (p.programs === undefined ? ["-zsh"] : p.programs) : null;
    },
    ...(opts.paneEnv ? { paneEnv: opts.paneEnv } : {}),
    createTab: async (workspaceId, label, cwd, env) => {
      calls.createTab.push({ workspaceId, label, env });
      const paneId = `${workspaceId}:pNEWTAB`;
      panes.push({ pane_id: paneId, tab_id: `${workspaceId}:tNEW`, agent: null, cwd: cwd ?? "/repo" });
      return { root_pane: { pane_id: paneId } };
    },
    splitTargetPane: async (paneId, cwd, env) => {
      splitSeq++;
      const createdPaneId = `w6:pSPLIT${splitSeq}`;
      calls.split.push({ paneId, env, createdPaneId });
      const target = panes.find((p) => p.pane_id === paneId);
      panes.push({ pane_id: createdPaneId, tab_id: target?.tab_id ?? "w6:t1", agent: null, cwd: cwd ?? "/repo" });
      return { pane_id: createdPaneId };
    },
    createWorkspacePane: async (_cwd, label, env, tabLabel) => {
      calls.createWorkspace.push({ label, env, tabLabel });
      return "w9:p1";
    },
  };
  return { ops, calls };
}

function placementInput(previous: CoordinatorPaneInput["previous"], env: Record<string, string> = {}): CoordinatorPaneInput {
  return { workspaceId: "w6", workspaceName: "Transport", cwd: "/repo", env, previous };
}

describe("P1-2: Start coordinator retries stale launch name held by old pane after move", () => {
  it("moves a stopped coordinator out of the legacy workers tab and retries when the old pane still holds the launch name", async () => {
    const { ops } = makePlacementOps({
      panes: [
        { pane_id: "w6:pW", tab_id: "w6:t5", agent: null }, // bare shell in workers tab
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null }, // free shell in coordinator tab
      ],
    });
    const starts: { paneId: string; name: string }[] = [];
    const result = await placeAndStartCoordinator(
      {
        ...ops,
        waitForShell: (launch) => launch(),
        startAgent: async (paneId, name) => {
          starts.push({ paneId, name });
          if (name === "coord-transport") {
            throw new HerdrError(
              "agent_name_taken",
              `agent name ${name} is already used; candidates: terminal_id=t1 pane_id=w6:pW workspace_id=w6 tab_id=w6:t5`,
            );
          }
        },
      },
      {
        ...placementInput({ pane: "w6:pW", kind: "codex", name: "coord-transport", session: SID_A }),
        baseName: "coord-transport",
      },
    );

    expect(result.pane).toBe("w6:pE");
    expect(result.name).toBe(retryWorkerName("coord-transport", 1));
    expect(starts).toEqual([
      { paneId: "w6:pE", name: "coord-transport" },
      { paneId: "w6:pE", name: retryWorkerName("coord-transport", 1) },
    ]);
  });

  it("retries when switching to agy opens a fresh pane while the previous bare-shell pane holds the old name", async () => {
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const { ops } = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
      paneEnv: async () => null,
    });
    const starts: { paneId: string; name: string }[] = [];
    const result = await placeAndStartCoordinator(
      {
        ...ops,
        waitForShell: (launch) => launch(),
        startAgent: async (paneId, name) => {
          starts.push({ paneId, name });
          if (name === "coord-transport") {
            throw new HerdrError("agent_name_taken", `agent name ${name} is already used; candidates: pane_id=w6:pE`);
          }
        },
      },
      {
        ...placementInput({ pane: "w6:pE", kind: "agy", name: "coord-transport", session: null }, agyEnv),
        baseName: "coord-transport",
      },
    );

    expect(result.pane).toBe("w6:pSPLIT1");
    expect(result.name).toBe(retryWorkerName("coord-transport", 1));
    expect(starts).toEqual([
      { paneId: "w6:pSPLIT1", name: "coord-transport" },
      { paneId: "w6:pSPLIT1", name: retryWorkerName("coord-transport", 1) },
    ]);
  });

  it("still fails when agent_name_taken is held by an unrelated third pane", async () => {
    const { ops } = makePlacementOps({
      panes: [
        { pane_id: "w6:pW", tab_id: "w6:t5", agent: null },
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null },
      ],
    });
    await expect(
      placeAndStartCoordinator(
        {
          ...ops,
          waitForShell: (launch) => launch(),
          startAgent: async (_paneId, name) => {
            throw new HerdrError("agent_name_taken", `agent name ${name} is already used; candidates: pane_id=w9:pZ`);
          },
        },
        {
          ...placementInput({ pane: "w6:pW", kind: "codex", name: "coord-transport", session: SID_A }),
          baseName: "coord-transport",
        },
      ),
    ).rejects.toThrow(/agent_name_taken/);
  });
});

describe("P2-1: restoreAndRebindCoordinator confirms binding before reporting restored:true", () => {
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
    const names = new Map([[SID_A, "Coordinate demo project"]]);
    const rows = reg.reconcile([mainRaw, coordRaw], T0, true, { codexNames: names });
    const { views, rows: finalRows } = finalizeKeys([mainRaw, coordRaw], rows);
    const applied = applyRegistry(views, finalRows);
    const main = applied.find((a) => a.source === "codex-app")!;
    const coord = applied.find((a) => a.source === "herdr")!;
    const ws = reg.createWorkstream("transport", main.id, T0);
    reg.setCoordinator(ws.id, coord.id);
    // Simulate rotation reset ending previousId.
    reg.reconcile([mainRaw], T0 + 1000, true, { codexNames: names });
    return { reg, ws, mainRaw, previousId: coord.id, names };
  }

  it("reports restored:false when scans stay empty and coordinator binding cannot be verified", async () => {
    const setCoordinator = vi.fn();
    let scans = 0;
    const ops: RestoreAfterFailedRotationOps = {
      getAgent: async () => null,
      foregroundPrograms: async () => ["-zsh"],
      startAgent: async () => {},
      waitReady: async () => {},
      waitForShell: (launch) => launch(),
      getCoordinatorId: () => "old-stopped-id",
      refresh: async () => {
        scans++;
        return [];
      },
      setCoordinator,
      pause: async () => {},
      maxRefreshAttempts: 3,
    };

    const res = await restoreAndRebindCoordinator(ops, {
      previousId: "old-stopped-id",
      pane: "w6:pE",
      kind: "codex",
      baseName: "coord-transport",
      sid: SID_A,
      args: ["resume", SID_A],
    });

    expect(scans).toBe(3);
    expect(res.restored).toBe(false);
    expect(res.reboundTo).toBeNull();
    expect(res.note).toMatch(/could not be verified/i);
    expect(setCoordinator).not.toHaveBeenCalled();
  });

  it("retries across delayed scans, rebinds coordinator_id, and only then reports restored:true", async () => {
    const { reg, ws, mainRaw, previousId, names } = setupRegistry();
    try {
      let scans = 0;
      let launchedName = "";
      const ops: RestoreAfterFailedRotationOps = {
        getAgent: async () => null,
        foregroundPrograms: async () => ["-zsh"],
        startAgent: async (_pane, name) => {
          launchedName = name;
        },
        waitReady: async () => {},
        waitForShell: (launch) => launch(),
        getCoordinatorId: () => reg.getWorkstream(ws.id)?.coordinator_id ?? null,
        refresh: async () => {
          scans++;
          if (scans < 3) return []; // Transient empty/unavailable scans before discovery.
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
          const rows = reg.reconcile([mainRaw, resumedRaw], T0 + 2000, true, { codexNames: names });
          const { views, rows: finalRows } = finalizeKeys([mainRaw, resumedRaw], rows);
          return applyRegistry(views, finalRows);
        },
        setCoordinator: (agentId) => reg.setCoordinator(ws.id, agentId),
        pause: async () => {},
        maxRefreshAttempts: 5,
      };

      const res = await restoreAndRebindCoordinator(ops, {
        previousId,
        pane: "w6:pE",
        kind: "codex",
        baseName: "coord-transport",
        sid: SID_A,
        args: ["resume", SID_A],
      });

      expect(scans).toBe(3);
      expect(res.restored).toBe(true);
      expect(res.reboundTo).toBeTruthy();
      expect(res.reboundTo).not.toBe(previousId);
      expect(reg.getWorkstream(ws.id)?.coordinator_id).toBe(res.reboundTo);
    } finally {
      reg.close();
    }
  });

  it("reports restored:false if the coordinator binding changed while waiting for the scan", async () => {
    let currentCoord = "old-id";
    const setCoordinator = vi.fn((id: string) => {
      currentCoord = id;
    });
    const ops: RestoreAfterFailedRotationOps = {
      getAgent: async () => null,
      foregroundPrograms: async () => ["-zsh"],
      startAgent: async () => {},
      waitReady: async () => {},
      waitForShell: (launch) => launch(),
      getCoordinatorId: () => currentCoord,
      refresh: async () => {
        currentCoord = "someone-else";
        return [
          {
            id: "resumed-id",
            kind: "codex",
            location: { kind: "herdr", paneId: "w6:pE" },
            herdr: { paneId: "w6:pE", name: "coord-transport", agentSession: SID_A },
          },
        ];
      },
      setCoordinator,
      pause: async () => {},
      maxRefreshAttempts: 2,
    };

    const res = await restoreAndRebindCoordinator(ops, {
      previousId: "old-id",
      pane: "w6:pE",
      kind: "codex",
      baseName: "coord-transport",
      sid: SID_A,
      args: ["resume", SID_A],
    });

    expect(res.restored).toBe(false);
    expect(res.reboundTo).toBeNull();
    expect(setCoordinator).not.toHaveBeenCalled();
  });
});

describe("P2-2: first coordinator in a new workspace uses a named coordinator tab", () => {
  const servers: net.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startFakeHerdr(opts: { omitInitialTab?: boolean } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-herdr-r3-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "herdr.sock");
    const workspaces: { workspace_id: string; label?: string | null }[] = [];
    const tabs: { tab_id: string; workspace_id: string; number: number; label: string; focused: boolean; pane_count: number; agent_status: "unknown" }[] = [];
    const panes: { pane_id: string; terminal_id: string; workspace_id: string; tab_id: string; focused: boolean; agent: string | null; agent_status: "unknown"; env?: Record<string, string> }[] = [];
    const methods: { method: string; params: Record<string, unknown> }[] = [];

    const server = net.createServer((sock) => {
      const splitter = new LineSplitter();
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        for (const line of splitter.push(chunk)) {
          const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
          methods.push({ method: req.method, params: req.params });
          let result: unknown = {};
          if (req.method === "workspace.list") {
            result = { workspaces };
          } else if (req.method === "tab.list") {
            const wsId = req.params.workspace_id as string | undefined;
            result = { tabs: tabs.filter((t) => !wsId || t.workspace_id === wsId) };
          } else if (req.method === "pane.list") {
            const wsId = req.params.workspace_id as string | undefined;
            result = { panes: panes.filter((p) => !wsId || p.workspace_id === wsId) };
          } else if (req.method === "workspace.create") {
            const wsId = `w${workspaces.length + 1}`;
            const tabId = `${wsId}:t1`;
            const paneId = `${wsId}:p1`;
            const ws = { workspace_id: wsId, label: (req.params.label as string | null) ?? null };
            const tab = { tab_id: tabId, workspace_id: wsId, number: 1, label: "", focused: true, pane_count: 1, agent_status: "unknown" as const };
            const pane = {
              pane_id: paneId,
              terminal_id: `term-${paneId}`,
              workspace_id: wsId,
              tab_id: tabId,
              focused: true,
              agent: null,
              agent_status: "unknown" as const,
              env: (req.params.env as Record<string, string> | undefined) ?? undefined,
            };
            workspaces.push(ws);
            tabs.push(tab);
            panes.push(pane);
            result = opts.omitInitialTab ? { workspace: ws, root_pane: pane } : { workspace: ws, tab, root_pane: pane };
          } else if (req.method === "tab.rename") {
            const tab = tabs.find((t) => t.tab_id === req.params.tab_id);
            if (!tab) {
              sock.write(JSON.stringify({ id: req.id, error: { code: "tab_not_found", message: "missing tab" } }) + "\n");
              continue;
            }
            tab.label = String(req.params.label ?? "");
            result = { tab };
          } else if (req.method === "tab.create") {
            const wsId = String(req.params.workspace_id);
            const tabId = `${wsId}:t${tabs.length + 1}`;
            const paneId = `${wsId}:p${panes.length + 1}`;
            const tab = {
              tab_id: tabId,
              workspace_id: wsId,
              number: tabs.length + 1,
              label: String(req.params.label ?? ""),
              focused: Boolean(req.params.focus),
              pane_count: 1,
              agent_status: "unknown" as const,
            };
            const pane = {
              pane_id: paneId,
              terminal_id: `term-${paneId}`,
              workspace_id: wsId,
              tab_id: tabId,
              focused: Boolean(req.params.focus),
              agent: null,
              agent_status: "unknown" as const,
              env: (req.params.env as Record<string, string> | undefined) ?? undefined,
            };
            tabs.push(tab);
            panes.push(pane);
            result = { tab, root_pane: pane };
          } else if (req.method === "agent.get") {
            sock.write(JSON.stringify({ id: req.id, error: { code: "agent_not_found", message: "none" } }) + "\n");
            continue;
          } else if (req.method === "pane.process_info") {
            result = { process_info: { pane_id: req.params.pane_id, foreground_processes: [{ pid: 1, name: "-zsh" }] } };
          }
          sock.write(JSON.stringify({ id: req.id, result }) + "\n");
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    servers.push(server);
    return { socketPath, workspaces, tabs, panes, methods };
  }

  function realHerdrOps(socketPath: string): CoordinatorPaneOps {
    return withCoordinatorPaneEnvTracking({
      listWorkspaces: () => listWorkspaces(socketPath),
      listTabs: (wsId) => listTabs(wsId, socketPath),
      listPanes: (wsId) => listPanes(wsId, socketPath),
      getAgent: (paneId) => getAgent(paneId, socketPath),
      foregroundPrograms: async (paneId) => {
        const info = await getPaneProcessInfo(paneId, socketPath);
        return info ? (info.foreground_processes ?? []).map((p) => p.argv?.[0] ?? p.name) : null;
      },
      createTab: (wsId, label, cwd, env) => createTab(wsId, label, cwd, false, socketPath, env),
      splitTargetPane: (paneId, cwd, env) => splitTargetPane(paneId, cwd, "right", false, socketPath, env),
      createWorkspacePane: (cwd, label, env, tabLabel) =>
        createWorkspacePane(cwd, label, socketPath, env, tabLabel ?? COORDINATOR_TAB_LABEL),
    });
  }

  it("labels the new workspace's initial tab 'coordinator' and returns a pane in that tab", async () => {
    const herdr = await startFakeHerdr();
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const pick = await coordinatorPane(realHerdrOps(herdr.socketPath), {
      workspaceId: null,
      workspaceName: "Fresh Workstream",
      cwd: "/repo",
      env: agyEnv,
      previous: null,
    });

    const launchPane = herdr.panes.find((p) => p.pane_id === pick.pane);
    expect(launchPane).toBeDefined();
    expect(launchPane?.env).toEqual(agyEnv);
    const launchTab = herdr.tabs.find((t) => t.tab_id === launchPane?.tab_id);
    expect(launchTab?.label).toBe(COORDINATOR_TAB_LABEL);
    expect(herdr.workspaces).toEqual([{ workspace_id: "w1", label: "Fresh Workstream" }]);
    expect(herdr.methods.map((m) => m.method)).toContain("tab.rename");
  });

  it("creates a 'coordinator' tab with env if workspace.create does not return the initial tab", async () => {
    const herdr = await startFakeHerdr({ omitInitialTab: true });
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const pick = await coordinatorPane(realHerdrOps(herdr.socketPath), {
      workspaceId: null,
      workspaceName: "Fallback Workstream",
      cwd: "/repo",
      env: agyEnv,
      previous: null,
    });

    const launchPane = herdr.panes.find((p) => p.pane_id === pick.pane);
    expect(launchPane).toBeDefined();
    expect(launchPane?.env).toEqual(agyEnv);
    const launchTab = herdr.tabs.find((t) => t.tab_id === launchPane?.tab_id);
    expect(launchTab?.label).toBe(COORDINATOR_TAB_LABEL);
    expect(herdr.methods.map((m) => m.method)).toContain("tab.create");
  });
});

describe("P2-3: agy pane reuse requires verified matching AGY_CLI_AUTO_COMPACT_OVERRIDE", () => {
  it("opens a fresh pane when a previous agy pane was started by hand (no verified env)", async () => {
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const { ops, calls } = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
    });
    const tracked = withCoordinatorPaneEnvTracking(ops);

    const pick = await coordinatorPane(
      tracked,
      placementInput({ pane: "w6:pE", kind: "agy", name: "coord-transport", session: null }, agyEnv),
    );

    expect(pick).toMatchObject({ pane: "w6:pSPLIT1", reused: false });
    expect(calls.split).toEqual([{ paneId: "w6:pE", env: agyEnv, createdPaneId: "w6:pSPLIT1" }]);
  });

  it("opens a fresh pane when a previous agy pane has a different AGY_CLI_AUTO_COMPACT_OVERRIDE", async () => {
    const known = new Map<string, Record<string, string>>([
      ["w6:pE", { AGY_CLI_AUTO_COMPACT_OVERRIDE: "120000" }],
    ]);
    const requestedEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const { ops, calls } = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
    });
    const tracked = withCoordinatorPaneEnvTracking(ops, known);

    const pick = await coordinatorPane(
      tracked,
      placementInput({ pane: "w6:pE", kind: "agy", name: "coord-transport", session: null }, requestedEnv),
    );

    expect(pick).toMatchObject({ pane: "w6:pSPLIT1", reused: false });
    expect(calls.split).toEqual([{ paneId: "w6:pE", env: requestedEnv, createdPaneId: "w6:pSPLIT1" }]);
    // The newly split pane is now tracked with 180000, so a subsequent restart with 180000 reuses it.
    const secondPick = await coordinatorPane(
      tracked,
      placementInput({ pane: "w6:pSPLIT1", kind: "agy", name: "coord-transport", session: null }, requestedEnv),
    );
    expect(secondPick).toMatchObject({ pane: "w6:pSPLIT1", reused: true });
    expect(calls.split).toHaveLength(1);
  });

  it("reuses a previous agy pane only when its AGY_CLI_AUTO_COMPACT_OVERRIDE matches", async () => {
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const known = new Map<string, Record<string, string>>([
      ["w6:pE", { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" }],
    ]);
    const { ops, calls } = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
    });
    const tracked = withCoordinatorPaneEnvTracking(ops, known);

    const pick = await coordinatorPane(
      tracked,
      placementInput({ pane: "w6:pE", kind: "agy", name: "coord-transport", session: null }, agyEnv),
    );

    expect(pick).toMatchObject({ pane: "w6:pE", reused: true });
    expect(calls.split).toEqual([]);
  });

  it("fails closed when paneEnv throws or returns an empty env object", async () => {
    const agyEnv = { AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" };
    const throwing = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
      paneEnv: async () => {
        throw new Error("env unavailable");
      },
    });
    const pick1 = await coordinatorPane(
      throwing.ops,
      placementInput({ pane: "w6:pE", kind: "agy", name: "coord-transport", session: null }, agyEnv),
    );
    expect(pick1).toMatchObject({ pane: "w6:pSPLIT1", reused: false });

    const missing = makePlacementOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
      paneEnv: async () => ({}),
    });
    const pick2 = await coordinatorPane(
      missing.ops,
      placementInput({ pane: "w6:pE", kind: "agy", name: "coord-transport", session: null }, agyEnv),
    );
    expect(pick2).toMatchObject({ pane: "w6:pSPLIT1", reused: false });
  });
});
