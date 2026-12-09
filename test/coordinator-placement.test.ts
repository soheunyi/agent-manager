// Issue #77: a replacement coordinator was started in the workspace's focused tab, which was the
// "workers" tab, while the previous coordinator's pane in the "coordinator" tab sat empty.
// coordinatorPane must reuse that pane or the coordinator tab, never the workers tab, and must refuse
// to start a second coordinator while the previous one still runs.

import { describe, expect, it } from "vitest";
import { COORDINATOR_TAB_LABEL, coordinatorPane, CoordinatorStillRunningError, type CoordinatorPaneOps, type CoordinatorPaneInput } from "../server/coordinatorPlacement.ts";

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

interface Calls {
  createTab: { workspaceId: string; label: string; env: Record<string, string> }[];
  split: { paneId: string; env: Record<string, string> }[];
  createWorkspace: { label: string | null }[];
}

function fakeOps(opts: {
  workspaces?: { workspace_id: string; label?: string | null }[];
  tabs?: { tab_id: string; workspace_id: string; label: string }[];
  panes?: FakePane[];
}): { ops: CoordinatorPaneOps; calls: Calls } {
  const workspaces = opts.workspaces ?? [{ workspace_id: "w6", label: "Demo Project Alpha" }];
  const tabs = opts.tabs ?? [];
  const panes = opts.panes ?? [];
  const calls: Calls = { createTab: [], split: [], createWorkspace: [] };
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
    createTab: async (workspaceId, label, _cwd, env) => {
      calls.createTab.push({ workspaceId, label, env });
      return { root_pane: { pane_id: `${workspaceId}:pNEWTAB` } };
    },
    splitTargetPane: async (paneId, _cwd, env) => {
      calls.split.push({ paneId, env });
      return { pane_id: "w6:pSPLIT" };
    },
    createWorkspacePane: async (_cwd, label) => {
      calls.createWorkspace.push({ label });
      return "w9:p1";
    },
  };
  return { ops, calls };
}

const W6_TABS = [
  { tab_id: "w6:t1", workspace_id: "w6", label: COORDINATOR_TAB_LABEL },
  { tab_id: "w6:t5", workspace_id: "w6", label: "workers" },
];

function input(previous: CoordinatorPaneInput["previous"], env: Record<string, string> = {}): CoordinatorPaneInput {
  return { workspaceId: "w6", workspaceName: "Demo Project Alpha", cwd: "/repo", env, previous };
}

const STOPPED_CODEX = { pane: "w6:pE", kind: "codex", name: "coord-demo-project-alpha", session: "00000000-0000-4000-8000-000000000001" };

describe("coordinatorPane (issue #77)", () => {
  it("reuses the previous coordinator's bare shell in the coordinator tab, not the workers tab", async () => {
    const { ops, calls } = fakeOps({
      tabs: W6_TABS,
      panes: [
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null },
        { pane_id: "w6:pM", tab_id: "w6:t5", agent: "codex", name: "wrk-a" },
      ],
    });
    const pick = await coordinatorPane(ops, input(STOPPED_CODEX));
    expect(pick).toMatchObject({ pane: "w6:pE", reused: true });
    expect(calls.createTab).toEqual([]);
    expect(calls.split).toEqual([]);
  });

  it("refuses to start a second coordinator while herdr still lists the previous one in its pane", async () => {
    const { ops, calls } = fakeOps({
      tabs: W6_TABS,
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: "codex", name: STOPPED_CODEX.name, programs: ["codex"] }],
    });
    await expect(coordinatorPane(ops, input(STOPPED_CODEX))).rejects.toBeInstanceOf(CoordinatorStillRunningError);
    expect(calls.createTab).toEqual([]);
    expect(calls.split).toEqual([]);
  });

  it("refuses when herdr lost the agent but a process of the previous kind is still in the foreground", async () => {
    const { ops } = fakeOps({
      tabs: W6_TABS,
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null, programs: ["codex"] }],
    });
    await expect(coordinatorPane(ops, input(STOPPED_CODEX))).rejects.toThrow(/still runs in w6:pE/);
  });

  it("refuses when the previous coordinator's session still runs in its pane under another name", async () => {
    const { ops } = fakeOps({
      tabs: W6_TABS,
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: "codex", name: "coord-x-r1", session: STOPPED_CODEX.session }],
    });
    await expect(coordinatorPane(ops, input(STOPPED_CODEX))).rejects.toBeInstanceOf(CoordinatorStillRunningError);
  });

  it("does not reuse a previous coordinator pane that sits in the workers tab", async () => {
    const { ops, calls } = fakeOps({
      tabs: W6_TABS,
      panes: [
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null },
        { pane_id: "w6:pW", tab_id: "w6:t5", agent: null },
      ],
    });
    const pick = await coordinatorPane(ops, input({ pane: "w6:pW", kind: "claude", name: "coord-x", session: null }));
    expect(pick.pane).toBe("w6:pE");
    expect(calls.createTab).toEqual([]);
  });

  it("leaves a pane that another agent took over alone and uses the coordinator tab", async () => {
    const { ops, calls } = fakeOps({
      tabs: W6_TABS,
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: "claude", name: "someone-else", programs: ["claude"] }],
    });
    const pick = await coordinatorPane(ops, input(STOPPED_CODEX, { AGY_X: "1" }));
    expect(pick).toMatchObject({ pane: "w6:pSPLIT", reused: false });
    expect(calls.split).toEqual([{ paneId: "w6:pE", env: { AGY_X: "1" } }]);
  });

  it("creates a coordinator tab (with the pane env) when the workspace has none, instead of splitting the focused tab", async () => {
    const { ops, calls } = fakeOps({
      tabs: [{ tab_id: "w6:t5", workspace_id: "w6", label: "workers" }],
      panes: [{ pane_id: "w6:pM", tab_id: "w6:t5", agent: "codex" }],
    });
    const pick = await coordinatorPane(ops, input(null, { AGY_X: "1" }));
    expect(pick).toMatchObject({ pane: "w6:pNEWTAB", reused: false });
    expect(calls.createTab).toEqual([{ workspaceId: "w6", label: COORDINATOR_TAB_LABEL, env: { AGY_X: "1" } }]);
    expect(calls.split).toEqual([]);
  });

  it("creates a new workspace when the workstream has none", async () => {
    const { ops, calls } = fakeOps({ workspaces: [] });
    const pick = await coordinatorPane(ops, input(null));
    expect(pick.pane).toBe("w9:p1");
    expect(calls.createWorkspace).toEqual([{ label: "Demo Project Alpha" }]);
  });
});
