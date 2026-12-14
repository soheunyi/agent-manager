// Issues #123 and #124: safe reuse of idle workers for ordinary and review dispatch,
// with Herdr status and interactive readiness as the primary signals.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRequest } from "../server/dispatch.ts";
import { HerdrError, type HerdrAgent, type ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { assessIdleWorker, backgroundWork, composerState } from "../server/workerReadiness.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const ESC = "\x1b";
const emptyBox = "──────\n❯\n──────\n  ⏵⏵ auto mode on (shift+tab to cycle)";
const box = (text: string) => emptyBox.replace("❯", "❯ " + text);
const shellFooter = "──────\n❯\n──────\n  ⏵⏵ auto mode on · 1 shell · esc to interrupt";
// A completed reply that contains the nullish coalescing operator (the December 13 replay).
const codeReply = "⏺ Done. The fallback is `const v = cached ?? fresh;` and tests pass.";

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
  }
  // Bare shells wait in the workers tab; a start in one that never held a worker is a new pane.
  const panes = Array.from({ length: cap }, (_, i) => "p" + (i + 1));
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
  const runtime = createDispatchRuntime({ registry, herdr, cap, bindAttempts: 1, bindDelayMs: 0,
    getSnapshot: () => snapshot, refresh, now: () => now, scheduleRefresh: () => {}, alertMain: async () => {} });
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
    newPanes.length = 0;
  }
  const actionCtx = (): ActionContext => ({
    registry, agents: [actor, ...snapshot.agents], parentOf: new Map(), prompt: async () => undefined,
    now: () => now, workstreams: snapshot.workstreams, usage: snapshot.usage,
    dispatchWorker: input => runtime.dispatchFromAction(input),
    dispatchQueue: wsId => runtime.queuedDispatches(wsId),
    cancelQueuedDispatch: (wsId, id) => runtime.cancelQueuedDispatch(wsId, id),
  });
  return { run, idleWorkers, registry, runtime, refresh, occupants, screens, ansi, history, promptAgent,
    resetPaneToShell, startAgent, newPanes, getAgent, ws, idea, snapshot, actor, actionCtx };
}

describe("worker readiness signals", () => {
  it("does not read the reply: code punctuation and a missing final reply leave an empty composer free", () => {
    expect(assessIdleWorker({ pane: "p1", status: "done", interactiveReady: true, screen: codeReply + "\n" + emptyBox })).toBeNull();
    expect(assessIdleWorker({ pane: "p1", status: "idle", interactiveReady: true, screen: "⏺ Which branch?\n" + emptyBox })).toBeNull();
    expect(assessIdleWorker({ pane: "p1", status: "idle", interactiveReady: true, screen: emptyBox })).toBeNull();
  });

  it("uses Herdr status and interactive readiness first", () => {
    expect(assessIdleWorker({ pane: "p1", status: "working", interactiveReady: true, screen: emptyBox })?.code).toBe("not_idle");
    expect(assessIdleWorker({ pane: "p1", status: "blocked", interactiveReady: true, screen: emptyBox })?.code).toBe("not_idle");
    expect(assessIdleWorker({ pane: "p1", status: "idle", interactiveReady: false, screen: emptyBox })?.code).toBe("not_interactive");
  });

  it("tells a dim suggestion from a typed draft only when ANSI styling is available", () => {
    const claudeSuggestion = `──────\n❯ ${ESC}[0m${ESC}[2mTell Main the review is clean${ESC}[0m\n──────\n  ⏵⏵ auto mode on`;
    const agyHint = `──────\n${ESC}[38;5;12m>${ESC}[0m ${ESC}[38;5;8mAccept-edits mode: file edits auto-approved${ESC}[0m\n──────\n? for shortcuts`;
    const typed = `──────\n❯ ${ESC}[0mkeep this unsent${ESC}[0m\n──────\n  ⏵⏵ auto mode on`;
    const mixed = `──────\n❯ ${ESC}[2mTell Main${ESC}[0m and also this\n──────\n  ⏵⏵ auto mode on`;
    const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    expect(composerState(plain(claudeSuggestion), claudeSuggestion)).toBe("suggestion");
    expect(composerState(plain(agyHint), agyHint)).toBe("suggestion");
    expect(composerState(plain(typed), typed)).toBe("draft");
    expect(composerState(plain(mixed), mixed)).toBe("draft");
    // Plain text alone cannot tell them apart: protect it as a draft.
    expect(composerState(plain(claudeSuggestion))).toBe("draft");
    expect(composerState("⏺ Done.")).toBe("unreadable");
  });

  it("finds background work counters below the input box, not in the reply", () => {
    expect(backgroundWork(shellFooter)).toBe("1 shell");
    expect(backgroundWork("──\n>\n──\n? for shortcuts · 2 tasks")).toBe("2 tasks");
    expect(backgroundWork("──\n›\n  1 background terminal running · /ps to view")).toBe("1 background terminal");
    expect(backgroundWork("⏺ I ran · 3 tasks earlier\n" + emptyBox)).toBeNull();
    expect(backgroundWork("──\n❯\n──\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent")).toBeNull();
  });
});

describe("ordinary dispatch", () => {
  it("reuses an idle worker whose reply contains ?? and lies outside the captured tail", async () => {
    const w = fixture();
    await w.idleWorkers(1);
    w.history.set("p1", "  ...truncated tool output\n  ⎿  42 lines"); // no extractable final reply
    w.screens.set("p1", codeReply + "\n" + emptyBox);
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    expect(w.newPanes).toEqual([]);
    expect(w.resetPaneToShell).toHaveBeenCalledTimes(1);
  });

  it("reuses a pane whose input box holds only a dim suggestion", async () => {
    const w = fixture();
    await w.idleWorkers(1);
    w.screens.set("p1", box("Tell Main the review is clean"));
    w.ansi.set("p1", emptyBox.replace("❯", `❯ ${ESC}[0m${ESC}[2mTell Main the review is clean${ESC}[0m`));
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    expect(w.newPanes).toEqual([]);
  });

  it("skips a pane with a typed draft and uses another idle pane instead of opening one", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.screens.set("p1", box("keep this unsent"));
    const original = w.registry.liveByPane("p1")!;
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.newPanes).toEqual([]);
    expect(w.registry.liveByPane("p1")?.id).toBe(original.id);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
  });

  it("defers with per-pane reasons instead of opening a new pane while idle workers exist", async () => {
    const w = fixture(6);
    await w.idleWorkers(3);
    w.screens.set("p1", box("keep this unsent"));
    w.screens.set("p2", shellFooter);
    w.occupants.get("p3")!.interactive_ready = false;
    await w.refresh();
    const result = await w.run("next");
    expect(result).toMatchObject({ queued: true, reason: expect.stringContaining("no idle worker can be reused safely") });
    const reason = (result as { reason: string }).reason;
    expect(reason).toContain("pane p1 has unsent text");
    expect(reason).toContain("pane p2 still runs background work (1 shell)");
    expect(reason).toContain("pane p3 is not interactive_ready");
    expect(w.newPanes).toEqual([]);
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
    expect(w.promptAgent).not.toHaveBeenCalled();

    // The queue shows the reason in op:"health", then drains once a pane is safe again.
    const health = ideaAction(w.actionCtx(), { actor: w.actor.id, op: "health" }) as { dispatchQueue: { id: string; reason: string }[] };
    expect(health.dispatchQueue).toEqual([expect.objectContaining({ id: (result as { id: string }).id, reason })]);
    w.screens.set("p1", emptyBox);
    await w.runtime.onRecoveryRefresh(w.snapshot);
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p1"]);
    expect(w.newPanes).toEqual([]);
  });

  it("rechecks before replacement and moves to another idle pane when a draft appears", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    // Selection sees p1 clean; the draft appears before the occupant check.
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      w.screens.set("p1", box("typed just now"));
      return w.occupants.get(pane) ?? null;
    });
    const original = w.registry.liveByPane("p1")!;
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.registry.liveByPane("p1")?.id).toBe(original.id);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
    expect(w.newPanes).toEqual([]);
  });

  it("protects background work that starts just before the exit command", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    let firstExit = true;
    w.resetPaneToShell.mockImplementation(async (pane: string, opts?: ResetPaneOptions) => {
      if (firstExit) {
        firstExit = false;
        w.screens.set(pane, shellFooter);
      }
      await opts?.onExitAttempt?.();
      w.occupants.delete(pane);
    });
    const result = await w.run("next");
    expect(result).toMatchObject({ decision: "fresh-session" });
    const [first, second] = w.resetPaneToShell.mock.calls.map(([p]) => p);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(w.occupants.get(first!)).toBeDefined(); // the pane with the background job kept its worker
    expect(w.newPanes).toEqual([]);
  });

  it("leaves an exit prompt unanswered and reports it", async () => {
    const w = fixture(1);
    await w.idleWorkers(1);
    w.resetPaneToShell.mockImplementation(async (pane: string, opts?: ResetPaneOptions) => {
      await opts?.onExitAttempt?.();
      throw new HerdrError("agent_blocked", `pane ${pane} is blocked at an approval or question; refusing to type keys`);
    });
    await expect(w.run("next")).rejects.toMatchObject({ code: "worker_exit_blocked", message: expect.stringContaining("left unanswered") });
    expect(w.startAgent).not.toHaveBeenCalled();
    expect(w.promptAgent).not.toHaveBeenCalled();
  });
});

describe("review dispatch", () => {
  it("defers a review while the only idle worker runs a background job, without typing into it", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    w.screens.set("p1", shellFooter);
    await expect(w.run("review-pr-1", { reviewAuthor: "codex" })).rejects.toMatchObject({
      code: "review_deferred",
      message: expect.stringMatching(/^review deferred: no idle worker can be reused safely: pane p1 still runs background work/),
    });
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
    expect(w.promptAgent).not.toHaveBeenCalled();
    expect(w.newPanes).toEqual([]);
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
  });

  it("reviews on a free idle worker and leaves the busy-in-background one alone", async () => {
    const w = fixture(6);
    await w.idleWorkers(2);
    w.screens.set("p1", shellFooter);
    w.screens.set("p2", codeReply + "\n" + emptyBox);
    await expect(w.run("review-pr-2", { reviewAuthor: "codex" })).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
    expect(w.newPanes).toEqual([]);
  });

  it("does not count the reviewed implementer's own idle pane as a reason to defer", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    const implementer = w.registry.liveByPane("p1")!.id;
    await expect(w.run("review-pr-3", { reviewAuthor: "codex", reviewImplementer: implementer }))
      .resolves.toMatchObject({ decision: "new-slot", pane: "p2" });
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
  });
});

describe("dispatch-cancel", () => {
  it("cancels a queued item, rejects an unknown ID, and names the pane of a started item", async () => {
    const w = fixture(1);
    await w.run("first");
    const queued = await w.run("second") as { id: string };
    const toCancel = await w.run("third") as { id: string };
    expect(w.runtime.queue.size(w.ws.id)).toBe(2);

    expect(ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel", id: toCancel.id }))
      .toEqual({ cancelled: { id: toCancel.id, label: "third", idea: w.idea.id } });
    expect(w.runtime.queue.list(w.ws.id).map(i => i.id)).toEqual([queued.id]);

    expect(() => ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel", id: "dq-999" }))
      .toThrow(/no queued dispatch dq-999/);
    expect(() => ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel" })).toThrow(/id is required/);

    // Let "second" start, then try to cancel it.
    await w.refresh();
    w.occupants.get("p1")!.agent_status = "done";
    await w.refresh();
    await w.runtime.drainWorkstream(w.snapshot, w.ws.id);
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
    expect(() => ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel", id: queued.id }))
      .toThrow(new RegExp(`${queued.id} already started in pane p1`));
  });
});
