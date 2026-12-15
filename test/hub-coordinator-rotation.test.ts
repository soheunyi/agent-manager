// Use the same disposable rotation setup as coordinator-failover-handoff.
// Here the only project belongs to a different machine.
import { afterEach, expect, it, vi } from "vitest";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { CoordinatorRotationTracker } from "../server/coordinatorRotation.ts";
import { createCoordinatorRotationRuntime } from "../server/coordinatorRotationRuntime.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { Registry, applyRegistry } from "../server/registry.ts";
import { emptyRoleDefaults } from "../server/roleDefaults.ts";
import { RotationPanes } from "../server/rotationHandoff.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const now = 1_800_000_000_000;
const week = 7 * 24 * 60;
const source = "w7:p1";
const destination = "w7:p2";
const session = "00000000-0000-4000-8000-000000000001";
const worktree = "/repo";
const names = new Map([[session, "Original coordinator"]]);

function weekly(provider: ProviderUsage["provider"], remaining: number, minutes = week): ProviderUsage {
  return {
    provider, updatedAt: now, stale: false, headroom: remaining, plan: null, note: null,
    windows: [{ name: "weekly", usedPercent: 100 - remaining, resetsAt: now + minutes * 60_000, windowMinutes: week }],
  };
}
const broken = { ...weekly("codex", 60), authError: "sign-in required" };

const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
});

function harness(probe: boolean) {
  const registry = new Registry(":memory:");
  registries.push(registry);
  const guard = new RotationPanes();
  const main = view({ source: "claude-app", key: "claude-app:main", projects: [worktree] });
  const old: HerdrAgent = {
    pane_id: source, workspace_id: "w7", tab_id: "w7:t1", focused: false, cwd: worktree,
    name: "coord-demo", agent: "codex", agent_status: "idle", terminal_title_stripped: "Original coordinator | repo",
    interactive_ready: true, launch_pending: false, agent_session: null,
  };
  const panes = new Map<string, HerdrAgent>([[source, old]]);
  const getAgent = async (pane: string) => panes.get(pane)?.agent ? panes.get(pane)! : null;
  const live = () => [...panes.values()].filter((p) => p.agent);
  const reconcile = () => {
    const raw = [main, ...live().map(herdrAgentToView)];
    const rows = registry.reconcile(raw, now, true, { codexNames: names });
    const final = finalizeKeys(raw, rows);
    return applyRegistry(final.views, final.rows);
  };
  const [desktop, previous] = reconcile();
  const ws = registry.createWorkstream("Demo", desktop!.id, now);
  registry.setCoordinator(ws.id, previous!.id);
  const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], usage: [broken, weekly("agy", 60)] };
  const refresh = async () => {
    snapshot.agents = reconcile().map(a => a.id === desktop!.id ?
      { ...a, key: "machine:hub:claude-app:main", projects: ["/home-only"] } : { ...a, projects: [] });
    snapshot.workstreams = [{ id: ws.id, name: ws.name, mainId: desktop!.id, threadIds: [],
      coordinatorId: registry.getWorkstream(ws.id)!.coordinator_id }];
  };
  const split = vi.fn(async (pane: string, cwd: string | null, _env: Record<string, string>) => {
    expect(pane).toBe(source);
    panes.set(destination, { ...old, pane_id: destination, agent: null, name: null, cwd });
    return { pane_id: destination };
  });
  const start = vi.fn(async (pane: string, name: string, kind: string, args: string[]) => {
    for (const holder of panes.values()) {
      if (holder.name === name) throw new HerdrError("agent_name_taken", `candidates: pane_id=${holder.pane_id}`);
    }
    if (kind === "codex") expect(args).toContain(session);
    panes.set(pane, { ...old, pane_id: pane, agent: kind, name, terminal_title_stripped: kind === "codex" ? old.terminal_title_stripped : null,
      agent_session: kind === "codex" ? null : { value: "00000000-0000-4000-8000-000000000002" } });
  });
  const ready = vi.fn(async (_pane: string) => {});
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const runtime = createCoordinatorRotationRuntime({
    registry, getSnapshot: () => snapshot, refresh, rotationPanes: guard, rotationTracker: new CoordinatorRotationTracker(),
    roleDefaults: emptyRoleDefaults(), codexThreadNames: () => names, codexThreadLoaded: async () => false,
    isCoordinatorStarting: () => false, hasPendingNotice: () => false, isNoticeDelivering: () => false,
    alertMain: async () => {}, now: () => now, pause: async () => {},
    herdr: {
      listAgents: async () => live(), getAgent, startAgent: start, waitForShell: (launch) => launch(),
      waitForAgentReady: ready, promptAgent: prompt, foregroundPrograms: async (p) => [panes.get(p)?.agent ?? "zsh"],
      destinationShell: probe ? { probe: async () => true, close: async () => {} } : undefined,
      coordinatorPaneOps: {
        listWorkspaces: async () => [{ workspace_id: "w7", label: "Lab" }],
        listTabs: async () => [{ workspace_id: "w7", tab_id: "w7:t1", label: "coordinator" }],
        listPanes: async () => [...panes.values()], getAgent, foregroundPrograms: async () => ["zsh"],
        paneEnv: async () => ({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "180000" }),
        splitTargetPane: split,
        createWorkspacePane: async () => { throw new Error("left original workspace"); },
        createTab: async () => { throw new Error("left original tab"); },
      },
      resetOptions: {
        getPane: async (p) => ({ ...panes.get(p)!, terminal_id: p }), getPaneProcessInfo: async (p) =>
          ({ pane_id: p, foreground_processes: [{ pid: 10, name: panes.get(p)?.agent ?? "zsh" }] }),
        sendPaneText: async () => {}, sendPaneKeys: async (p, keys) => {
          if (keys.includes("enter")) panes.set(p, { ...panes.get(p)!, agent: null, terminal_title_stripped: null });
        }, sleep: async () => {},
      },
    },
  });
  const rotate = async () => { await refresh(); return runtime.rotate(ws.id); };
  const coordinator = () => registry.get(registry.getWorkstream(ws.id)!.coordinator_id!);
  return { guard, rotate, prompt, ready, split, start, coordinator, panes };
}

it.each([true, false])("keeps a reported Main path out of local rotation with probe=%s", async probe => {
  const h = harness(probe);
  expect((await h.rotate()).pane).toBe(destination);
  expect(h.split).toHaveBeenCalledExactlyOnceWith(source, null, {});
  expect(h.prompt).toHaveBeenCalledOnce();
});
