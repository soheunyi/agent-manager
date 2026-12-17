// Regressions for the independent review of PR #125 at b22e673 (issues #123 and #124):
// panes that leave idle before any input, a queue item cancelled while drain starts an earlier one,
// unread messages that arrive after selection, and semicolon-form SGR colors in the input box.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRequest, type QueuedDispatch } from "../server/dispatch.ts";
import { HerdrError, type HerdrAgent, type ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { composerState, stripAnsi } from "../server/workerReadiness.ts";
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
    queuedMessages, alerts, promptAgent, resetPaneToShell, startAgent, newPanes, getAgent, ws, idea, snapshot, actor, actionCtx };
}


/** Queues an unread inbox message for the worker in `pane`. */
function queueMessage(w: ReturnType<typeof fixture>, pane: string) {
  const to = w.registry.liveByPane(pane)!.id;
  w.registry.logMessage({ from_agent_id: null, to_agent_id: to, text: "late message", sent_at: 1, via: "am", outcome: "queued", error: null });
}

const reservedPanes = (w: ReturnType<typeof fixture>) => w.runtime.coordinator.reservations(w.ws.id).map(r => `${r.pane}:${r.status}`);

describe("a pane that leaves idle before any input (finding 1)", () => {
  it.each(["working", "blocked"] as const)("tries another idle pane when the chosen one turns %s before the occupant check", async status => {
    const w = fixture(6);
    await w.idleWorkers(2);
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      w.occupants.get(pane)!.agent_status = status;
      return w.occupants.get(pane) ?? null;
    });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
    expect(reservedPanes(w)).not.toContain("p1:failed_occupied");
    expect(w.newPanes).toEqual([]);
  });

  it("opens a new pane when the only idle pane turns working before the occupant check and capacity allows", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      w.occupants.get(pane)!.agent_status = "working";
      return w.occupants.get(pane) ?? null;
    });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "new-slot", pane: "p2" });
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
    expect(reservedPanes(w)).not.toContain("p1:failed_occupied");
  });

  it.each([
    ["ordinary", {}],
    ["review", { reviewAuthor: "codex" as const }],
  ])("%s dispatch opens a new pane when the only idle pane is refused as busy before the exit command", async (_kind, options) => {
    const w = fixture(6);
    await w.idleWorkers(1);
    w.resetPaneToShell.mockImplementationOnce(async (pane: string) => {
      throw new HerdrError("agent_busy", `pane ${pane} is working, not available to reset`);
    });
    await expect(w.run("next", options)).resolves.toMatchObject({ decision: "new-slot", pane: "p2" });
    expect(w.registry.liveByPane("p1")).toBeTruthy();
    expect(reservedPanes(w)).not.toContain("p1:failed_occupied");
  });
});

describe("dispatch-cancel while drain starts an earlier item (finding 2)", () => {
  it("skips the cancelled item and evaluates the next one, without a drop notice", async () => {
    const w = fixture(1);
    await w.run("first");
    await w.run("second");
    const third = await w.run("third") as { id: string };
    const fourth = await w.run("fourth") as { id: string };
    const items = new Map(w.runtime.queue.list(w.ws.id).map(i => [i.id, i] as [string, QueuedDispatch]));
    await w.refresh();
    w.occupants.get("p1")!.agent_status = "done";
    await w.refresh();

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    w.resetPaneToShell.mockImplementationOnce(async (pane: string, opts?: ResetPaneOptions) => {
      await gate;
      await opts?.onExitAttempt?.();
      w.occupants.delete(pane);
    });
    const draining = w.runtime.drainWorkstream(w.snapshot, w.ws.id);
    await vi.waitFor(() => expect(w.resetPaneToShell).toHaveBeenCalled());

    expect(ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel", id: third.id }))
      .toMatchObject({ cancelled: { id: third.id } });
    const cancelled = items.get(third.id)!;
    const next = items.get(fourth.id)!;
    cancelled.reason = "cancelled marker";
    next.reason = "stale";
    release();
    const result = await draining;

    expect(cancelled.reason).toBe("cancelled marker"); // drain never evaluated the cancelled item
    expect(cancelled.waitingForWorkerInput).toBeUndefined();
    expect(next.reason).not.toBe("stale"); // the real next item was evaluated
    expect(w.runtime.queue.list(w.ws.id).map(i => i.id)).toEqual([fourth.id]);
    expect(result.dispatched.map(d => d.item.request.label)).toEqual(["second"]);
    expect(w.promptAgent.mock.calls.map(([, text]) => text).join("\n")).not.toContain("Brief for third");
    expect(w.alerts).toEqual([]);
  });
});

describe("unread messages that arrive after selection (finding 3)", () => {
  it("rechecks the inbox at the occupant check and uses another idle pane", async () => {
    const w = fixture(6);
    await w.idleWorkers(2);
    const original = w.registry.liveByPane("p1")!.id;
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      queueMessage(w, pane);
      return w.occupants.get(pane) ?? null;
    });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.registry.liveByPane("p1")?.id).toBe(original);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
  });

  it("rechecks the inbox immediately before the exit command", async () => {
    const w = fixture(6);
    await w.idleWorkers(2);
    let first = true;
    w.resetPaneToShell.mockImplementation(async (pane: string, opts?: ResetPaneOptions) => {
      if (first) {
        first = false;
        queueMessage(w, pane);
      }
      await opts?.onExitAttempt?.();
      w.occupants.delete(pane);
    });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.occupants.get("p1")).toBeDefined(); // p1 got no exit command
    expect(w.newPanes).toEqual([]);
  });

  it("defers with the reason when the only idle worker gets a message after selection", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      queueMessage(w, pane);
      return w.occupants.get(pane) ?? null;
    });
    await expect(w.run("next")).resolves.toMatchObject({ queued: true, reason: expect.stringContaining("pane p1 has 1 unread message waiting") });
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
    expect(w.newPanes).toEqual([]);
  });
});

describe("semicolon-form SGR colors (finding 4)", () => {
  const state = (ansi: string) => composerState(stripAnsi(ansi), ansi);
  const boxed = (styled: string) => emptyBox.replace("❯", "❯ " + styled);

  it("treats a truncated 38;2 color as typed text", () => {
    expect(state(boxed(`${ESC}[38;2mtyped text${ESC}[0m`))).toBe("draft");
    expect(state(boxed(`${ESC}[38;2;;;mtyped text${ESC}[0m`))).toBe("draft");
    expect(state(boxed(`${ESC}[38;2;136;136mtyped text${ESC}[0m`))).toBe("draft");
  });

  it("does not read an underline color as dim", () => {
    expect(state(boxed(`${ESC}[58;5;2mtyped text${ESC}[0m`))).toBe("draft");
    expect(state(boxed(`${ESC}[4;58;2;2;2;2mtyped text${ESC}[0m`))).toBe("draft");
  });

  it("still reads a complete gray color as a suggestion", () => {
    expect(state(boxed(`${ESC}[38;2;136;136;136mTell Main${ESC}[0m`))).toBe("suggestion");
    expect(state(boxed(`${ESC}[58;5;2;2mTell Main${ESC}[0m`))).toBe("suggestion");
  });
});
