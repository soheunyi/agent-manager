// Regressions for the independent review of PR #125 at b6433867 (issues #123 and #124):
// an idle worker with unread messages while its turn reservation is still held, transient Herdr
// read failures in the occupant check with getPane wired, "1 background process", and black text.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRequest } from "../server/dispatch.ts";
import { HerdrError, type HerdrAgent, type ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { backgroundWork, composerState, stripAnsi } from "../server/workerReadiness.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const ESC = "\x1b";
const emptyBox = "──────\n❯\n──────\n  ⏵⏵ auto mode on (shift+tab to cycle)";

const registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); });

function fixture(cap = 6) {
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
  const queuedMessages = new Map<string, number>();
  const alerts: string[] = [];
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
    snapshot.agents = applyRegistry(finalized.views, finalized.rows, registry).map(v => {
      const pane = v.herdr?.paneId;
      const queued = pane && !v.stopped ? queuedMessages.get(pane) : undefined;
      return { ...v, ideaId: ideas.get(v.id), ideaLabel: labels.get(v.id), ...(queued ? { queued } : {}) };
    });
    registry.recordStatuses(snapshot.agents, now);
    snapshot.generatedAt = now;
  }
  const panes = Array.from({ length: cap }, (_, i) => "p" + (i + 1));
  const usedPanes = new Set<string>();
  const newPanes: string[] = [];
  const startAgent = vi.fn(async (pane: string, name: string, kind: string) => {
    if (!usedPanes.has(pane)) newPanes.push(pane);
    usedPanes.add(pane);
    occupants.set(pane, { pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind, name,
      agent_status: "idle", focused: false, interactive_ready: true, agent_session: { value: "session-" + ++now } });
    screens.set(pane, emptyBox);
    ansi.delete(pane);
    history.set(pane, "");
  });
  const resetPaneToShell = vi.fn(async (pane: string, opts?: ResetPaneOptions) => {
    await opts?.onExitAttempt?.();
    occupants.delete(pane);
  });
  const promptAgent = vi.fn(async (pane: string, _text: string) => { occupants.get(pane)!.agent_status = "working"; });
  const getAgent = vi.fn(async (pane: string) => occupants.get(pane) ?? null);
  // Wired as in production: null for a missing pane.
  const getPane = vi.fn(async (pane: string) => {
    const a = occupants.get(pane);
    return a ? { pane_id: pane, terminal_id: "t-" + pane, workspace_id: "w", tab_id: "workers", focused: false,
      agent: a.agent, agent_status: a.agent_status, agent_session: a.agent_session ?? null } : null;
  });
  const herdr = {
    listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
    listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
    listPanes: async () => panes.map(p => ({ pane_id: p, tab_id: "workers", agent: occupants.get(p)?.agent ?? null })),
    createWorkspace: async () => { throw Error("unexpected workspace"); },
    createTab: async () => { throw Error("unexpected tab"); },
    splitTargetPane: async () => { throw Error("unexpected split beyond fixture capacity"); },
    getAgent,
    getPane,
    waitForAgentReady: async (pane: string) => occupants.get(pane)!,
    readWorkerScreen: vi.fn(async (pane: string) => screens.get(pane) ?? ""),
    readWorkerScreenAnsi: vi.fn(async (pane: string) => ansi.get(pane) ?? screens.get(pane) ?? ""),
    readAgent: vi.fn(async (pane: string) => history.get(pane) ?? ""),
    resetPaneToShell, startAgent, promptAgent,
  };
  const runtime = createDispatchRuntime({ registry, herdr, cap, bindAttempts: 1, bindDelayMs: 0,
    getSnapshot: () => snapshot, refresh, now: () => now, scheduleRefresh: () => {},
    alertMain: async (_s, _ws, text) => { alerts.push(text); } });
  const run = (label: string, options: Partial<DispatchRequest> = {}) => runtime.dispatchFromAction({
    actor, workstream, nodeId: idea.id, request: { idea: idea.id, label, brief: "Brief for " + label, ...options },
  });
  /** Starts `n` workers and ends each turn with a clean, idle composer. */
  async function idleWorkers(n: number) {
    for (let i = 1; i <= n; i++) await run("task-" + i);
    await refresh();
    for (let i = 1; i <= n; i++) occupants.get("p" + i)!.agent_status = "done";
    await refresh();
    resetPaneToShell.mockClear();
    promptAgent.mockClear();
    startAgent.mockClear();
    getAgent.mockClear();
    newPanes.length = 0;
  }
  /** Moves the clock forward (for cold follow-ups). */
  async function advance(ms: number) {
    now += ms;
    await refresh();
  }
  /** Text typed into a pane by its most recent prompt. */
  const promptTo = (pane: string) => promptAgent.mock.calls.filter(([p]) => p === pane).at(-1)?.[1] ?? "";
  const actionCtx = (): ActionContext => ({
    registry, agents: [actor, ...snapshot.agents], parentOf: new Map(), prompt: async () => undefined,
    now: () => now, workstreams: snapshot.workstreams, usage: snapshot.usage,
    dispatchWorker: input => runtime.dispatchFromAction(input),
    dispatchQueue: wsId => runtime.queuedDispatches(wsId),
    cancelQueuedDispatch: (wsId, id) => runtime.cancelQueuedDispatch(wsId, id),
  });
  return { run, idleWorkers, advance, promptTo, registry, runtime, refresh, occupants, screens, ansi, history,
    queuedMessages, alerts, promptAgent, resetPaneToShell, startAgent, newPanes, getAgent, getPane, ws, idea, snapshot, actor, actionCtx };
}


const reservedPanes = (w: ReturnType<typeof fixture>) => w.runtime.coordinator.reservations(w.ws.id).map(r => `${r.pane}:${r.status}`);

describe("idle worker with unread messages while its turn reservation is held (finding 1)", () => {
  /** One dispatched worker finishes its turn with messages waiting; no other dispatch clears its reservation. */
  async function finishWithMessages(w: ReturnType<typeof fixture>, n: number) {
    await w.run("task-1");
    await w.refresh(); // working
    w.queuedMessages.set("p1", n);
    w.occupants.get("p1")!.agent_status = "done";
    await w.refresh();
    expect(reservedPanes(w)).toEqual(["p1:busy"]);
    w.resetPaneToShell.mockClear();
    w.newPanes.length = 0;
  }

  it("defers an ordinary dispatch instead of opening a pane, then reuses the worker once the messages are read", async () => {
    const w = fixture(6);
    await finishWithMessages(w, 2);
    await expect(w.run("next")).resolves.toMatchObject({ queued: true, reason: expect.stringContaining("pane p1 has 2 unread messages waiting") });
    expect(w.newPanes).toEqual([]);
    expect(w.resetPaneToShell).not.toHaveBeenCalled();

    w.queuedMessages.delete("p1");
    await w.refresh();
    await w.runtime.onRecoveryRefresh(w.snapshot);
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p1"]);
    expect(w.newPanes).toEqual([]);
  });

  it("defers a review with the reason", async () => {
    const w = fixture(6);
    await finishWithMessages(w, 1);
    await expect(w.run("review-pr-7", { reviewAuthor: "codex" })).rejects.toMatchObject({
      code: "review_deferred",
      message: expect.stringContaining("pane p1 has 1 unread message waiting"),
    });
    expect(w.newPanes).toEqual([]);
  });
});

describe("transient Herdr read failures in the occupant check (finding 2)", () => {
  function failReadsOnce(w: ReturnType<typeof fixture>) {
    w.getAgent.mockImplementationOnce(async () => { throw new HerdrError("timeout", "herdr did not answer in 5000 ms"); });
    w.getPane.mockImplementationOnce(async () => { throw new HerdrError("timeout", "herdr did not answer in 5000 ms"); });
  }

  it("rejects the pane as unreadable and uses another idle pane, without poisoning it", async () => {
    const w = fixture(6);
    await w.idleWorkers(2);
    failReadsOnce(w);
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(reservedPanes(w)).not.toContain("p1:failed_occupied");
    expect(w.registry.liveByPane("p1")).toBeTruthy();
  });

  it("defers with the agent_unreadable reason when it is the only idle pane", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    failReadsOnce(w);
    await expect(w.run("next")).resolves.toMatchObject({ queued: true, reason: expect.stringContaining("could not be read from Herdr") });
    expect(reservedPanes(w)).not.toContain("p1:failed_occupied");
    expect(w.newPanes).toEqual([]);
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
  });

  it("still reports a pane that Herdr says is gone as pane_not_found", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    w.getAgent.mockImplementationOnce(async () => null);
    w.getPane.mockImplementationOnce(async () => null);
    await expect(w.run("next")).rejects.toMatchObject({ message: expect.stringContaining("no longer exists") });
  });
});

describe("footer and color edge cases (findings 3 and 4)", () => {
  it("finds a singular background process", () => {
    expect(backgroundWork("──\n›\n  1 background process running")).toBe("1 background process");
    expect(backgroundWork("──\n›\n  2 background processes running")).toBe("2 background processes");
  });

  it("treats black and near-black text as typed text, and mid gray as a suggestion", () => {
    const state = (styled: string) => {
      const ansi = emptyBox.replace("❯", "❯ " + styled);
      return composerState(stripAnsi(ansi), ansi);
    };
    expect(state(`${ESC}[38;2;0;0;0mtyped text${ESC}[0m`)).toBe("draft");
    expect(state(`${ESC}[38;2;20;20;20mtyped text${ESC}[0m`)).toBe("draft");
    expect(state(`${ESC}[38;5;232mtyped text${ESC}[0m`)).toBe("draft");
    expect(state(`${ESC}[38:2::0:0:0mtyped text${ESC}[0m`)).toBe("draft");
    expect(state(`${ESC}[38;2;136;136;136mTell Main${ESC}[0m`)).toBe("suggestion");
    expect(state(`${ESC}[38;5;244mTell Main${ESC}[0m`)).toBe("suggestion");
    expect(state(`${ESC}[38;5;8mTell Main${ESC}[0m`)).toBe("suggestion");
  });
});
