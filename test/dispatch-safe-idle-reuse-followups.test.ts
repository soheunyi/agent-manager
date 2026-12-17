// Follow-up regressions for PR #125 (issues #123 and #124), from the independent review of efa9d6d:
// reply summaries with nonempty history, warm follow-up retries and their handoff, dispatch-cancel
// while a queued start is in flight, idle workers with unread messages, legacy readiness,
// reset errors before and after the exit command, and failed Herdr agent reads.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRequest } from "../server/dispatch.ts";
import { HerdrError, type HerdrAgent, type ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { composerInputLines, composerState, stripAnsi } from "../server/workerReadiness.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const ESC = "\x1b";
const MIN = 60_000;
const emptyBox = "──────\n❯\n──────\n  ⏵⏵ auto mode on (shift+tab to cycle)";
const box = (text: string) => emptyBox.replace("❯", "❯ " + text);
const dimBox = (text: string) => emptyBox.replace("❯", `❯ ${ESC}[0m${ESC}[2m${text}${ESC}[0m`);
const shellFooter = "──────\n❯\n──────\n  ⏵⏵ auto mode on · 1 shell · esc to interrupt";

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
    queuedMessages, promptAgent, resetPaneToShell, startAgent, newPanes, getAgent, ws, idea, snapshot, actor, actionCtx };
}

describe("input box parsing (finding 3)", () => {
  const typed = `──────\n❯ ${ESC}[0mkeep this unsent${ESC}[0m\n──────\n  ⏵⏵ auto mode on`;
  const suggestion = `──────\n❯ ${ESC}[0m${ESC}[2mTell Main the review is clean${ESC}[0m\n──────\n  ⏵⏵ auto mode on`;

  it("ignores trailing lines that hold only reset codes", () => {
    for (const tail of [`\n${ESC}[0m`, `\n${ESC}[0m\n${ESC}[m\n`, `\n  ${ESC}[39;49m  `]) {
      expect(composerState(stripAnsi(suggestion + tail), suggestion + tail)).toBe("suggestion");
      expect(composerState(stripAnsi(typed + tail), typed + tail)).toBe("draft");
      expect(composerState(stripAnsi(emptyBox + tail), emptyBox + tail)).toBe("empty");
    }
  });

  it("reads colon-delimited SGR colors and still protects colored typed text", () => {
    const withColor = (sgr: string) => `──────\n❯ ${ESC}[${sgr}mTell Main${ESC}[39m\n──────\n  ⏵⏵ auto mode on`;
    expect(stripAnsi(withColor("38:5:245"))).toBe(box("Tell Main").replace(emptyBox.split("\n").at(-1)!, "  ⏵⏵ auto mode on"));
    expect(composerState(stripAnsi(withColor("38:5:245")), withColor("38:5:245"))).toBe("suggestion");
    expect(composerState(stripAnsi(withColor("38:2::128:128:128")), withColor("38:2::128:128:128"))).toBe("suggestion");
    expect(composerState(stripAnsi(withColor("38:2:120:120:120")), withColor("38:2:120:120:120"))).toBe("suggestion");
    expect(composerState(stripAnsi(withColor("1;38:5:8")), withColor("1;38:5:8"))).toBe("suggestion");
    // Saturated or unknown colors are typed text.
    expect(composerState(stripAnsi(withColor("38:5:196")), withColor("38:5:196"))).toBe("draft");
    expect(composerState(stripAnsi(withColor("38:2::220:60:60")), withColor("38:2::220:60:60"))).toBe("draft");
    expect(composerState(stripAnsi(withColor("38:9:1")), withColor("38:9:1"))).toBe("draft");
    // An underline style sub-parameter does not make typed text a suggestion.
    expect(composerState(stripAnsi(withColor("4:3")), withColor("4:3"))).toBe("draft");
  });

  it("returns the input box lines without the chrome below", () => {
    expect(composerInputLines(dimBox("Tell Main"))).toEqual(["❯ Tell Main"]);
    expect(composerInputLines(emptyBox)).toEqual(["❯"]);
    expect(composerInputLines("⏺ Done.")).toBeNull();
  });
});

describe("reply summary for handoffs (finding 1)", () => {
  const reply = "⏺ Fixed the parser.\n  > Note: the quoted line stays.\n  Tests pass.";

  it("keeps a reply that follows the user prompt when history has no trailing input box", async () => {
    const w = fixture();
    await w.idleWorkers(1);
    w.history.set("p1", "❯ Brief for task-1\n\n" + reply);
    await w.advance(16 * MIN);
    await expect(w.run("next", { followUp: "p1" })).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    const text = w.promptTo("p1");
    expect(text).toContain("cold follow-up");
    expect(text).toContain("Fixed the parser.");
    expect(text).toContain("> Note: the quoted line stays.");
    expect(text).toContain("Tests pass.");
  });

  it("removes only the trailing suggestion from the history", async () => {
    const w = fixture();
    await w.idleWorkers(1);
    w.screens.set("p1", box("Tell Main the review is clean"));
    w.ansi.set("p1", dimBox("Tell Main the review is clean"));
    w.history.set("p1", "❯ Brief for task-1\n\n" + reply + "\n\n" + box("Tell Main the review is clean"));
    await w.advance(16 * MIN);
    await expect(w.run("next", { followUp: "p1" })).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    const text = w.promptTo("p1");
    expect(text).toContain("Fixed the parser.");
    expect(text).toContain("Tests pass.");
    expect(text).not.toContain("Tell Main the review is clean");
  });

  it("records no summary when the history does not end with the visible suggestion", async () => {
    const w = fixture();
    await w.idleWorkers(1);
    w.screens.set("p1", box("Tell Main"));
    w.ansi.set("p1", dimBox("Tell Main"));
    // A draft typed after the screen read: never include it as the summary.
    w.history.set("p1", reply + "\n\n" + box("my private draft"));
    await w.advance(16 * MIN);
    await expect(w.run("next", { followUp: "p1" })).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    const text = w.promptTo("p1");
    expect(text).not.toContain("my private draft");
    expect(text).toContain("(no final summary recorded)");
  });
});

describe("warm follow-up retry (finding 2 of the handoff path)", () => {
  it("moves to another idle pane with the reason and the reply when the warm pane starts background work", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.history.set("p1", "⏺ Implemented the queue fix.");
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      w.screens.set("p1", shellFooter);
      return w.occupants.get(pane) ?? null;
    });
    await expect(w.run("next", { followUp: "p1" })).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.occupants.get("p1")).toBeDefined();
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
    const text = w.promptTo("p2");
    expect(text).toContain("prior worker not reusable: pane p1 still runs background work (1 shell)");
    expect(text).toContain("Implemented the queue fix.");
    expect(w.newPanes).toEqual([]);
  });

  it("omits the cached reply when the warm pane fails the recheck with a draft", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.history.set("p1", "⏺ Implemented the queue fix.");
    w.getAgent.mockImplementationOnce(async (pane: string) => {
      w.screens.set("p1", box("secret draft"));
      return w.occupants.get(pane) ?? null;
    });
    await expect(w.run("next", { followUp: "p1" })).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    const text = w.promptTo("p2");
    expect(text).toContain("prior worker not reusable: pane p1 has unsent text");
    expect(text).not.toContain("secret draft");
    expect(text).toContain("(no final summary recorded)");
  });
});

describe("dispatch-cancel during a queued start (finding 2)", () => {
  it("refuses to cancel an item while drain starts it, then reports it as started", async () => {
    const w = fixture(1);
    await w.run("first");
    const queued = await w.run("second") as { id: string };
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

    expect(() => ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel", id: queued.id }))
      .toThrow(new RegExp(`${queued.id} is starting now`));
    expect(w.runtime.queue.list(w.ws.id).map(i => i.id)).toEqual([queued.id]);

    release();
    await draining;
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
    expect(w.promptTo("p1")).toContain("Brief for second");
    expect(() => ideaAction(w.actionCtx(), { actor: w.actor.id, op: "dispatch-cancel", id: queued.id }))
      .toThrow(new RegExp(`${queued.id} already started in pane p1`));
  });

  it("keeps workstreams apart while a start is in flight", async () => {
    const w = fixture(1);
    await w.run("first");
    const queued = await w.run("second") as { id: string };
    const other = w.registry.createWorkstream("Other", null, 100);
    const otherItem = w.runtime.queue.enqueue(other.id, { idea: "x", label: "elsewhere", brief: "b" }, 100);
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

    // The in-flight ID does not exist in the other workstream, and the other queue stays cancellable.
    expect(() => w.runtime.cancelQueuedDispatch(other.id, queued.id)).toThrow(/no queued dispatch/);
    expect(w.runtime.cancelQueuedDispatch(other.id, otherItem.id)).toEqual({ id: otherItem.id, label: "elsewhere", idea: "x" });
    expect(w.runtime.queue.size(other.id)).toBe(0);

    release();
    await draining;
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
  });

  it("does not start an item cancelled before its turn in the drain", async () => {
    const w = fixture(1);
    await w.run("first");
    const second = await w.run("second") as { id: string };
    const third = await w.run("third") as { id: string };
    expect(w.runtime.cancelQueuedDispatch(w.ws.id, third.id)).toMatchObject({ id: third.id });
    await w.refresh();
    w.occupants.get("p1")!.agent_status = "done";
    await w.refresh();
    await w.runtime.drainWorkstream(w.snapshot, w.ws.id);
    expect(w.runtime.queue.list(w.ws.id)).toEqual([]);
    expect(w.promptAgent.mock.calls.map(([, text]) => text).join("\n")).not.toContain("Brief for third");
    expect(() => w.runtime.cancelQueuedDispatch(w.ws.id, second.id)).toThrow(/already started in pane p1/);
  });
});

describe("idle workers with unread messages (finding 4)", () => {
  /**
   * Two idle workers. A dispatch reuses p2, which also clears p1's finished dispatch reservation.
   * Then p1 receives unread messages while it stays idle.
   */
  async function idleWithMessages(w: ReturnType<typeof fixture>, n: number) {
    await w.idleWorkers(2);
    w.screens.set("p1", box("hold p1 for one dispatch"));
    await expect(w.run("occupy-p2")).resolves.toMatchObject({ pane: "p2" });
    w.screens.set("p1", emptyBox);
    w.queuedMessages.set("p1", n);
    await w.refresh();
    w.resetPaneToShell.mockClear();
    w.newPanes.length = 0;
  }

  it("defers with a reason instead of opening a pane, then reuses the worker once the messages are read", async () => {
    const w = fixture(6);
    await idleWithMessages(w, 2);
    const result = await w.run("next");
    expect(result).toMatchObject({ queued: true, reason: expect.stringContaining("pane p1 has 2 unread messages waiting") });
    expect(w.newPanes).toEqual([]);
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
    const health = ideaAction(w.actionCtx(), { actor: w.actor.id, op: "health" }) as { dispatchQueue: { reason: string }[] };
    expect(health.dispatchQueue[0]?.reason).toContain("pane p1 has 2 unread messages waiting");

    w.queuedMessages.delete("p1");
    await w.refresh();
    await w.runtime.onRecoveryRefresh(w.snapshot);
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p1"]);
    expect(w.newPanes).toEqual([]);
  });

  it("defers a review with the reason", async () => {
    const w = fixture(6);
    await idleWithMessages(w, 1);
    await expect(w.run("review-pr-9", { reviewAuthor: "codex" })).rejects.toMatchObject({
      code: "review_deferred",
      message: expect.stringContaining("pane p1 has 1 unread message waiting"),
    });
    expect(w.newPanes).toEqual([]);
  });
});

describe("legacy readiness (no interactive_ready from Herdr)", () => {
  function legacy(w: ReturnType<typeof fixture>, pane: string) {
    delete (w.occupants.get(pane) as { interactive_ready?: boolean }).interactive_ready;
  }

  it("still reuses a pane with a completed reply and an empty input box", async () => {
    const w = fixture();
    await w.idleWorkers(1);
    legacy(w, "p1");
    w.history.set("p1", "⏺ All done.\n" + emptyBox);
    await w.refresh();
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    expect(w.newPanes).toEqual([]);
  });

  it("keeps the older rule for unread messages: the pane is skipped without a deferral", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.screens.set("p1", box("hold p1 for one dispatch"));
    await expect(w.run("occupy-p2")).resolves.toMatchObject({ pane: "p2" });
    w.screens.set("p1", emptyBox);
    legacy(w, "p1");
    w.queuedMessages.set("p1", 1);
    await w.refresh();
    w.resetPaneToShell.mockClear();
    await expect(w.run("next")).resolves.toMatchObject({ decision: "new-slot", pane: "p3" });
    expect(w.resetPaneToShell).not.toHaveBeenCalled();
  });
});

describe("Herdr agent read failures and reset errors (finding 5)", () => {
  it("rejects reuse when the occupant check cannot read the agent, without reply parsing", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.history.set("p1", "⏺ All done.\n" + emptyBox); // a reply the legacy fallback would accept
    w.getAgent.mockImplementationOnce(async () => { throw new HerdrError("timeout", "agent.get timed out"); });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(w.occupants.get("p1")).toBeDefined();
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p2"]);
    expect(w.newPanes).toEqual([]);
  });

  it("rejects reuse when the agent read fails in the last check before the exit command", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.history.set("p1", "⏺ All done.\n" + emptyBox);
    w.getAgent
      .mockImplementationOnce(async (pane: string) => w.occupants.get(pane) ?? null) // occupant check
      .mockImplementationOnce(async () => { throw new HerdrError("timeout", "agent.get timed out"); }); // before exit
    let exited: string[] = [];
    w.resetPaneToShell.mockImplementation(async (pane: string, opts?: ResetPaneOptions) => {
      await opts?.onExitAttempt?.();
      exited.push(pane);
      w.occupants.delete(pane);
    });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p2" });
    expect(exited).toEqual(["p2"]);
    expect(w.occupants.get("p1")).toBeDefined();
    expect(w.newPanes).toEqual([]);
    exited = [];
  });

  it("defers with the reason when the only idle pane cannot be read, then recovers", async () => {
    const w = fixture(6);
    await w.idleWorkers(1);
    w.getAgent.mockImplementation(async () => { throw new HerdrError("timeout", "agent.get timed out"); });
    const result = await w.run("next");
    expect(result).toMatchObject({ queued: true, reason: expect.stringContaining("pane p1 agent state could not be read from Herdr") });
    expect(w.newPanes).toEqual([]);
    expect(w.resetPaneToShell).not.toHaveBeenCalled();

    w.getAgent.mockImplementation(async (pane: string) => w.occupants.get(pane) ?? null);
    await w.runtime.onRecoveryRefresh(w.snapshot);
    expect(w.runtime.queue.size(w.ws.id)).toBe(0);
    expect(w.resetPaneToShell.mock.calls.map(([p]) => p)).toEqual(["p1"]);
    expect(w.newPanes).toEqual([]);
  });

  it("tries another idle pane when the reset refuses before the exit command", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.resetPaneToShell.mockImplementationOnce(async (pane: string) => {
      throw new HerdrError("agent_busy", `pane ${pane} is working, not available to reset`);
    });
    await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session" });
    const [first, second] = w.resetPaneToShell.mock.calls.map(([p]) => p);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(w.occupants.get(first!)).toBeDefined();
    expect(w.newPanes).toEqual([]);
  });

  it("does not move on after the exit command was sent; a later error is reported, not retried", async () => {
    const w = fixture();
    await w.idleWorkers(2);
    w.resetPaneToShell.mockImplementationOnce(async (pane: string, opts?: ResetPaneOptions) => {
      await opts?.onExitAttempt?.();
      throw new HerdrError("timeout", `pane ${pane} did not return to its shell`);
    });
    await expect(w.run("next")).rejects.toMatchObject({ message: expect.stringContaining("did not return to its shell") });
    expect(w.resetPaneToShell).toHaveBeenCalledTimes(1);
    expect(w.startAgent).not.toHaveBeenCalled();
    expect(w.promptAgent).not.toHaveBeenCalled();
    expect(w.newPanes).toEqual([]);
  });
});
