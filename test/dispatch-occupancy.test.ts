import { afterEach, expect, it, vi } from "vitest";
import { createDispatchRuntime, type DispatchRequest } from "../server/dispatch.ts";
import type { HerdrAgent, ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const cleanScreen = "⏺ The work is complete.\n──────\n❯\n──────\n? for shortcuts";
const registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); });

function fixture(cap = 6) {
  let now = 100;
  const registry = new Registry(":memory:");
  registries.push(registry);
  const ws = registry.createWorkstream("Project", null, now);
  const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
  const idea = registry.addIdea(ws.id, "Dispatch", "", "user", false, now);
  const actor = herdrView("coordinator", "claude");
  const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], workstreams: [workstream],
    usage: [{ provider: "claude", plan: null, headroom: 80, updatedAt: now, stale: false, note: null, windows: [] }] };
  const occupants = new Map<string, HerdrAgent>();
  // The inventory used by reconcile can lag behind the terminal that receives the prompt.
  const stale = new Map<string, HerdrAgent>();
  const screens = new Map<string, string>();
  async function refresh() {
    const views = [...occupants.values()].map(agent => herdrAgentToView(stale.get(agent.pane_id) ?? agent));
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
  const panes = Array.from({length: cap}, (_, i) => "p" + (i + 1));
  const startAgent = vi.fn(async (pane: string, name: string, kind: string, args: string[]) => {
    const resume = args.indexOf("--resume");
    const session = resume >= 0 ? args[resume + 1]! : "session-" + ++now;
    occupants.set(pane, { pane_id: pane, workspace_id: "w", tab_id: "workers", agent: kind,
      name, agent_status: "idle", focused: false, agent_session: { value: session } });
    screens.set(pane, cleanScreen);
  });
  const resetPaneToShell = vi.fn(async (pane: string, opts?: ResetPaneOptions) => {
    await opts?.onExitAttempt?.();
    occupants.delete(pane);
  });
  const promptAgent = vi.fn(async (pane: string, _text: string) => { occupants.get(pane)!.agent_status = "working"; });
  const readAgent = vi.fn(async (pane: string) => screens.get(pane) ?? "");
  const herdr = {
    listWorkspaces: async () => [{workspace_id: "w", label: ws.name}],
    listTabs: async () => [{workspace_id: "w", tab_id: "workers", label: "workers"}],
    listPanes: async () => panes.map(p => ({pane_id: p, tab_id: "workers", agent: occupants.get(p)?.agent ?? null})),
    createWorkspace: async () => { throw Error("unexpected workspace"); },
    createTab: async () => { throw Error("unexpected tab"); },
    splitTargetPane: async () => { throw Error("unexpected split beyond fixture capacity"); },
    getAgent: async (pane: string) => occupants.get(pane) ?? null,
    waitForAgentReady: async (pane: string) => occupants.get(pane)!,
    readAgent, readWorkerScreen: readAgent, resetPaneToShell, startAgent, promptAgent,
  };
  const runtime = createDispatchRuntime({ registry, herdr, cap, bindAttempts: 1, bindDelayMs: 0,
    getSnapshot: () => snapshot, refresh, now: () => now, scheduleRefresh: () => {}, alertMain: async () => {} });
  const run = (label: string, options: Partial<DispatchRequest> = {}) => runtime.dispatchFromAction({
    actor, workstream, nodeId: idea.id, request: { idea: idea.id, label, brief: "Brief for " + label, ...options },
  });
  async function finish(pane: string) {
    await refresh(); // Record the real working turn, after the startup-idle sample used for binding.
    occupants.get(pane)!.agent_status = "done";
    await refresh();
  }
  return { run, registry, runtime, refresh, finish, occupants, stale, screens, promptAgent, resetPaneToShell,
    startAgent, readAgent, ws, idea, snapshot };
}

it("reserves all six panes across back-to-back dispatches including two heavy launches", async () => {
  const w = fixture();
  for (const n of [1, 2, 3, 4, 5, 6]) {
    const options = n >= 5 ? { tier: "heavy", tierReason: "Implementation" } : {};
    await expect(w.run("task-" + n, options)).resolves.toMatchObject({decision: "new-slot", pane: "p" + n});
  }
  await expect(w.run("overflow")).resolves.toMatchObject({queued: true});
  expect(w.registry.dispatchedWorkers(w.ws.id)).toHaveLength(6);
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
  expect(w.promptAgent.mock.calls.map(([p]) => p)).toEqual(["p1", "p2", "p3", "p4", "p5", "p6"]);
});

it("restores the stopped label's session while another label works in its old pane", async () => {
  const w = fixture();
  await w.run("fix-74");
  const previous = w.registry.liveByPane("p1")!;
  w.occupants.delete("p1");
  await w.refresh();
  w.registry.closeDispatched(previous.id);
  await w.run("fix-77");
  const other = w.registry.liveByPane("p1")!;
  await w.refresh();
  const result = await w.run("fix-74", {followUp: "fix-74"});
  expect(result).toMatchObject({decision: "new-slot", pane: "p2"});
  expect(w.startAgent.mock.calls.at(-1)?.[3]).toEqual(expect.arrayContaining(["--resume", previous.agent_session]));
  expect(w.registry.liveByPane("p2")?.agent_session).toBe(previous.agent_session);
  expect(w.registry.liveByPane("p1")?.id).toBe(other.id);
  expect(w.registry.agentIdeaLabels().get(other.id)).toBe("fix-77");
  expect(w.promptAgent.mock.calls.at(-1)?.slice(0, 2)).toEqual(["p2", "Brief for fix-74"]);
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
});

it.each([
  ["an unanswered question", "⏺ Which design should I implement?\n──────\n❯\n──────\n? for shortcuts"],
  ["an unsent reply", "⏺ The work is complete.\n──────\n❯ Keep the current behavior\n──────\n? for shortcuts"],
])("preserves a completed worker with %s during a review dispatch", async (_condition, screen) => {
  const w = fixture(2);
  await w.run("implementation");
  await w.finish("p1");
  const original = w.registry.liveByPane("p1")!;
  w.screens.set("p1", screen);
  await expect(w.run("review", {reviewAuthor: "codex"})).resolves.toMatchObject({decision: "new-slot", pane: "p2"});
  expect(w.registry.liveByPane("p1")?.id).toBe(original.id);
  expect(w.registry.agentIdeaLabels().get(original.id)).toBe("implementation");
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
  expect(w.promptAgent.mock.calls.map(([p]) => p)).toEqual(["p1", "p2"]);
});

it("queues at capacity and dispatches after the draft clears", async () => {
  const w = fixture(1);
  await w.run("implementation");
  await w.finish("p1");
  w.screens.set("p1", "⏺ Complete.\n❯ my first line\n  my second line");
  await expect(w.run("next")).resolves.toMatchObject({queued: true});
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
  w.screens.set("p1", cleanScreen);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.runtime.queue.size(w.ws.id)).toBe(0);
  expect(w.resetPaneToShell).toHaveBeenCalledTimes(1);
  expect(w.registry.dispatchedWorkers(w.ws.id).map(r => r.label)).toEqual(["next"]);
});

it("rechecks for a draft that appears between selection and restart", async () => {
  const w = fixture(1);
  await w.run("implementation");
  await w.finish("p1");
  w.readAgent.mockResolvedValueOnce(cleanScreen).mockResolvedValueOnce(cleanScreen);
  w.screens.set("p1", "⏺ Finished.\n❯ pending instruction");
  await expect(w.run("next")).rejects.toMatchObject({code: "worker_input_pending"});
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
  expect(w.promptAgent).toHaveBeenCalledTimes(1);
  w.screens.set("p1", cleanScreen);
  await expect(w.run("next")).resolves.toMatchObject({decision: "fresh-session"});
});

it("holds a draft first observed immediately before the exit command", async () => {
  const w = fixture(1);
  await w.run("implementation");
  await w.finish("p1");
  const original = w.registry.liveByPane("p1")!;
  // Both selection and occupant verification see a completed reply with an empty composer.
  for (let i = 0; i < 4; i++) w.readAgent.mockResolvedValueOnce(cleanScreen);
  w.screens.set("p1", "⏺ Complete.\n❯ newly typed");
  await expect(w.run("next")).rejects.toMatchObject({code: "worker_input_pending"});
  expect(w.resetPaneToShell).toHaveBeenCalledTimes(1);
  expect(w.registry.liveByPane("p1")?.id).toBe(original.id);
  expect(w.occupants.get("p1")?.agent_session?.value).toBe(original.agent_session);
  expect(w.startAgent).toHaveBeenCalledTimes(1);
});

it("keeps an unsent draft out of a follow-up handoff, including a cached turn-end tail", async () => {
  const w = fixture(2);
  await w.run("implementation");
  await w.finish("p1");
  const worker = w.snapshot.agents.find(a => a.ideaLabel === "implementation")!;
  const draft = "my unfinished instruction";
  const screen = "⏺ Complete.\n❯ " + draft;
  w.screens.set("p1", screen);
  await w.runtime.onWorkerTurnEvents(w.snapshot, w.ws.id, [{
    agentId: worker.id, ref: "p1", kind: "finished", status: "done", label: worker.ideaLabel!, idea: w.idea.id,
  }], undefined, new Map([["p1", screen]]));
  const result = await w.run("next", {followUp: "implementation"});
  expect(result).toMatchObject({pane: "p2", decision: "new-slot"});
  expect(w.promptAgent.mock.calls.at(-1)?.[1]).not.toContain(draft);
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
  w.screens.set("p1", cleanScreen);
  await w.run("follow-up", {followUp: "implementation", model: "another-model"});
  const text = w.promptAgent.mock.calls.at(-1)?.[1];
  expect(text).toContain("The work is complete.");
  expect(text).not.toContain(draft);
});

it("returns the fresh session's active dispatch assignment in the same pane", async () => {
  const w = fixture(1);
  await w.run("original");
  await w.finish("p1");
  const previous = w.registry.liveByPane("p1")!;
  // A later inventory read can still show the previous worker. The action should
  // return the ID it assigned, even if the response snapshot is stale.
  const previousView = w.snapshot.agents.find(a => a.id === previous.id)!;
  w.promptAgent.mockImplementationOnce(async pane => {
    w.occupants.get(pane)!.agent_status = "working";
    w.snapshot.agents = [previousView];
  });
  const receipt = await w.run("replacement");
  await w.refresh();
  const active = w.registry.dispatchedWorkers(w.ws.id);
  expect(active).toHaveLength(1);
  expect(active[0]!.agent_id).not.toBe(previous.id);
  expect(receipt).toMatchObject({decision: "fresh-session", pane: "p1", agent: active[0]!.agent_id});
  expect(w.registry.liveByPane("p1")?.id).toBe(active[0]!.agent_id);
  expect(w.registry.agentIdeaLabels().get(active[0]!.agent_id)).toBe("replacement");
});

it("withholds the receipt and brief when only the old identity survives the bind deadline", async () => {
  const w = fixture(1);
  await w.run("original");
  await w.finish("p1");
  w.stale.set("p1", {...w.occupants.get("p1")!});
  await expect(w.run("replacement")).rejects.toMatchObject({code: "dispatch_bind_failed"});
  expect(w.registry.dispatchedWorkers(w.ws.id).map(r => r.label)).toEqual(["original"]);
  expect(w.promptAgent).toHaveBeenCalledTimes(1);
});
