import { afterEach, vi } from "vitest";
import type { ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRequest } from "../server/dispatch.ts";
import { type HerdrAgent, type ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

export const emptyBox = "──────\n❯\n──────\n  ⏵⏵ auto mode on (shift+tab to cycle)";

const registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); });

export function fixture(cap = 6, sharedDispatch?: Parameters<typeof createDispatchRuntime>[0]["sharedDispatch"]) {
  const prefix = sharedDispatch ? "w1:p" : "p";
  let now = 100;
  const registry = new Registry(":memory:");
  registries.push(registry);
  const ws = registry.createWorkstream("Project", null, now);
  const idea = registry.addIdea(ws.id, "Dispatch", "", "user", false, now);
  const actor = { ...herdrView("coordinator", "claude"), id: "coord-1" } as AgentView;
  const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [], coordinatorId: actor.id };
  const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], workstreams: [workstream],
    usage: [{ provider: "claude", plan: null, headroom: 80, updatedAt: now, stale: false, note: null, windows: [] }] };
  const occupants = new Map<string, HerdrAgent>();
  const screens = new Map<string, string>();
  const ansi = new Map<string, string>();
  const history = new Map<string, string>();
  async function refresh() {
    const views = [...occupants.values()].map(agent => herdrAgentToView(agent));
    const rows = registry.reconcile(views, ++now, true, { codexNames: new Map() });
    for (const row of registry.recentlyStoppedHerdr(0)) {
      const view = stoppedHerdrView(row);
      views.push(view);
      rows.set(view.key, row);
    }
    const finalized = finalizeKeys(views, rows);
    const ideas = registry.agentIdeas();
    const labels = registry.agentIdeaLabels();
    snapshot.agents = applyRegistry(finalized.views, finalized.rows, registry).map(v => ({
      ...v, ideaId: ideas.get(v.id), ideaLabel: labels.get(v.id),
    }));
    registry.recordStatuses(snapshot.agents, now);
    snapshot.generatedAt = now;
    if (sharedDispatch) snapshot.health = [
      { source: "herdr", ok: true, count: occupants.size, error: null },
      { source: "registry", ok: true, count: snapshot.agents.length, error: null },
    ];
  }
  // Bare shells wait in the workers tab; a start in one that never held a worker is a new pane.
  const panes = Array.from({ length: cap }, (_, i) => prefix + (i + 1));
  const usedPanes = new Set<string>();
  const newPanes: string[] = [];
  const startAgent = vi.fn(async (pane: string, name: string, kind: string) => {
    if (!usedPanes.has(pane)) newPanes.push(pane);
    usedPanes.add(pane);
    occupants.set(pane, { pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind, name,
      agent_status: "idle", focused: false, interactive_ready: true, agent_session: { value: "session-" + ++now } });
    screens.set(pane, emptyBox);
    history.set(pane, "");
  });
  const resetPaneToShell = vi.fn(async (pane: string, opts?: ResetPaneOptions) => {
    await opts?.onExitAttempt?.();
    occupants.delete(pane);
  });
  const promptAgent = vi.fn(async (pane: string, _text: string) => { occupants.get(pane)!.agent_status = "working"; });
  const getAgent = vi.fn(async (pane: string) => occupants.get(pane) ?? null);
  const herdr = {
    listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
    listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
    listPanes: async () => panes.map(p => ({ pane_id: p, tab_id: "workers", agent: occupants.get(p)?.agent ?? null })),
    createWorkspace: async () => { throw Error("unexpected workspace"); },
    createTab: async () => { throw Error("unexpected tab"); },
    splitTargetPane: async () => { throw Error("unexpected split beyond fixture capacity"); },
    getAgent,
    waitForAgentReady: async (pane: string) => occupants.get(pane)!,
    readWorkerScreen: vi.fn(async (pane: string) => screens.get(pane) ?? ""),
    readWorkerScreenAnsi: vi.fn(async (pane: string) => ansi.get(pane) ?? screens.get(pane) ?? ""),
    readAgent: vi.fn(async (pane: string) => history.get(pane) ?? ""),
    resetPaneToShell, startAgent, promptAgent,
  };
  const runtime = createDispatchRuntime({ registry, herdr, cap, sharedDispatch, bindAttempts: 1, bindDelayMs: 0,
    getSnapshot: () => snapshot, refresh, now: () => now, scheduleRefresh: () => {}, alertMain: async () => {} });
  const run = (label: string, options: Partial<DispatchRequest> = {}) => runtime.dispatchFromAction({
    actor, workstream, nodeId: idea.id, request: { idea: idea.id, label, brief: "Brief for " + label, ...options },
  });
  /** Starts `n` workers and ends each turn with a clean, idle composer. */
  async function idleWorkers(n: number) {
    for (let i = 1; i <= n; i++) await run("task-" + i);
    await refresh();
    for (let i = 1; i <= n; i++) occupants.get(prefix + i)!.agent_status = "done";
    await refresh();
    resetPaneToShell.mockClear();
    promptAgent.mockClear();
    startAgent.mockClear();
    newPanes.length = 0;
  }
  const actionCtx = (): ActionContext => ({
    registry, agents: [actor, ...snapshot.agents], parentOf: new Map(), prompt: async () => undefined,
    now: () => now, workstreams: snapshot.workstreams, usage: snapshot.usage,
    dispatchWorker: input => runtime.dispatchFromAction(input),
    dispatchQueue: wsId => runtime.queuedDispatches(wsId),
    cancelQueuedDispatch: (wsId, id) => runtime.cancelQueuedDispatch(wsId, id),
  });
  return { herdr, advance: (ms: number) => { now += ms; }, run, idleWorkers, registry, runtime, refresh, occupants, screens, ansi, history, promptAgent,
    resetPaneToShell, startAgent, newPanes, getAgent, ws, idea, snapshot, actor, actionCtx };
}
