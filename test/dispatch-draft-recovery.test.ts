import { afterEach, expect, it, vi } from "vitest";
import { createDispatchRuntime, type DispatchRequest } from "../server/dispatch.ts";
import { workerPaneNeedsInput } from "../server/health.ts";
import type { HerdrAgent, ResetPaneOptions } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import type { Snapshot } from "../shared/types.ts";

const reply = "⏺ Finished the implementation.";
const emptyScreen = "──────\n❯\n──────\n? for shortcuts";
const draft = "keep this unsent";
const draftScreen = emptyScreen.replace("❯", "❯ " + draft);
const registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); });

function fixture(cap = 1) {
  const registry = new Registry(":memory:");
  registries.push(registry);
  let now = 100;
  const ws = registry.createWorkstream("Project", null, now);
  const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
  const idea = registry.addIdea(ws.id, "Dispatch", "", "user", false, now);
  const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], workstreams: [workstream],
    usage: [{ provider: "claude", plan: null, headroom: 80, updatedAt: now, stale: false, note: null, windows: [] }] };
  const original: HerdrAgent = { pane_id: "p1", workspace_id: "w", tab_id: "workers", focused: false,
    agent: "claude", agent_status: "working", name: "original", agent_session: { value: "original-session" } };
  const occupants = new Map([["p1", original]]);
  function refresh() {
    const views = [...occupants.values()].map(herdrAgentToView);
    const rows = registry.reconcile(views, ++now, true, { codexNames: new Map() });
    const finalized = finalizeKeys(views, rows);
    snapshot.agents = applyRegistry(finalized.views, finalized.rows, registry);
    registry.recordStatuses(snapshot.agents, now);
    snapshot.generatedAt = now;
  }
  refresh();
  const originalId = registry.liveByPane("p1")!.id;
  registry.setAgentIdea(originalId, idea.id, "coordinator", now, "original");
  registry.markDispatched(originalId, ws.id, "original", "Original task", now);
  const readWorkerScreen = vi.fn(async () => emptyScreen);
  const readAgent = vi.fn(async () => reply);
  const getAgent = vi.fn(async (pane: string) => occupants.get(pane) ?? null);
  const resetPaneToShell = vi.fn(async (pane: string, opts?: ResetPaneOptions) => {
    await opts?.onExitAttempt?.();
    occupants.delete(pane);
  });
  const startAgent = vi.fn(async (pane: string, name: string, kind: string) => {
    occupants.set(pane, { ...original, pane_id: pane, name, agent: kind, agent_status: "idle", agent_session: null });
  });
  const promptAgent = vi.fn(async (pane: string, _text: string) => { occupants.get(pane)!.agent_status = "working"; });
  const runtime = createDispatchRuntime({ registry, cap, bindAttempts: 1, bindDelayMs: 0,
    herdr: {
      listWorkspaces: async () => [{ workspace_id: "w", label: ws.name }],
      listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
      listPanes: async () => ["p1", "p2"].map(pane_id => ({ pane_id, tab_id: "workers", agent: occupants.get(pane_id)?.agent ?? null })),
      createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
      getAgent, readWorkerScreen, readAgent, resetPaneToShell, startAgent, promptAgent,
      waitForAgentReady: async pane => occupants.get(pane)!,
    },
    getSnapshot: () => snapshot, refresh: async () => refresh(), now: () => now,
    readDiffStat: async () => "", scheduleRefresh: vi.fn(), alertMain: vi.fn(),
  });
  const run = (options: Partial<DispatchRequest> = {}) => runtime.dispatchFromAction({
    actor: snapshot.agents[0]!, workstream, nodeId: idea.id,
    request: { idea: idea.id, label: "next", brief: "Next task", ...options },
  });
  function finish() {
    original.agent_status = "done";
    refresh();
  }
  return { registry, ws, idea, original, originalId, occupants, snapshot, refresh, finish, runtime, run,
    getAgent, readAgent, readWorkerScreen, resetPaneToShell, startAgent, promptAgent };
}

it.each([
  ["Claude", "❯", "? for shortcuts"],
  ["Codex", "› Ask Codex to do anything", "gpt-5.3-codex high · ~/project"],
  ["Antigravity", ">", "accept-edits · Gemini"],
])("uses the %s viewport for draft detection and history for the latest reply", (_provider, prompt, footer) => {
  const viewport = [prompt, footer].join("\n");
  const history = "❯ Earlier submitted question?\n" + reply;
  expect(workerPaneNeedsInput(viewport, history)).toBe(false);
  expect(workerPaneNeedsInput(viewport, "⏺ Which branch should I use?")).toBe(true);
  expect(workerPaneNeedsInput(viewport.replace(prompt, prompt[0] + " " + draft), history)).toBe(true);
});

it.each(["working", "blocked"] as const)("withholds drafts in a %s worker's follow-up handoff", async status => {
  const w = fixture(2);
  w.original.agent_status = status;
  w.refresh();
  w.readWorkerScreen.mockResolvedValue(draftScreen);
  // A cropped history can contain draft text without its leading prompt marker.
  w.readAgent.mockResolvedValue(status === "blocked" ? draft : reply + "\n❯ " + draft);
  const result = await w.run({ followUp: "original" });
  expect(result).toMatchObject({ decision: "new-slot", pane: "p2", handoff: expect.stringContaining("original") });
  expect(w.promptAgent).toHaveBeenCalledWith("p2", expect.not.stringContaining(draft), undefined);
  expect(result).toMatchObject({ handoff: expect.not.stringContaining(draft) });
  expect(w.registry.liveByPane("p1")?.id).toBe(w.originalId);
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
});

it("takes the busy worker's completed reply from history when only the composer is visible", async () => {
  const w = fixture(2);
  w.readAgent.mockResolvedValue("❯ Previously submitted task\n" + reply);
  const result = await w.run({ followUp: "original" });
  expect(result).toMatchObject({ decision: "new-slot", pane: "p2", handoff: expect.stringContaining(reply) });
  expect(w.promptAgent.mock.calls[0]?.[1]).not.toContain("Previously submitted task");
  expect(w.readWorkerScreen).toHaveBeenCalled();
});

it("discards a captured turn-end draft even when the live screen has since cleared", async () => {
  const w = fixture();
  w.finish();
  // This continuation resembles an assistant message when read separately from its composer.
  const captured = reply + "\n❯ write to the coordinator\n⏺ " + draft;
  await w.runtime.onWorkerTurnEvents(w.snapshot, w.ws.id, [{
    agentId: w.originalId, ref: "p1", kind: "finished", status: "done", label: "original", idea: w.idea.id,
  }], undefined, new Map([["p1", captured]]));
  const result = await w.run({ followUp: "original", model: "different-model" });
  expect(result).toMatchObject({ decision: "fresh-session", handoff: expect.stringContaining(reply) });
  expect(w.promptAgent.mock.calls[0]?.[1]).not.toContain(draft);
});

it("rejects a draft typed during warm reuse without changing the assignment or reserving the pane", async () => {
  const w = fixture();
  w.finish();
  w.getAgent.mockImplementationOnce(async () => {
    w.readWorkerScreen.mockResolvedValue(draftScreen);
    return w.original;
  });
  await expect(w.run({ followUp: "original" })).rejects.toMatchObject({ code: "worker_input_pending" });
  expect(w.runtime.coordinator.reservations(w.ws.id)).toHaveLength(0);
  expect(w.registry.agentIdeaLabels().get(w.originalId)).toBe("original");
  expect(w.promptAgent).not.toHaveBeenCalled();
  w.readWorkerScreen.mockResolvedValue(emptyScreen);
  await expect(w.run({ followUp: "original" })).resolves.toMatchObject({ decision: "reuse-chat", agent: w.originalId });
  expect(w.promptAgent).toHaveBeenCalledTimes(1);
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
});

it.each(["occupant check", "exit command"])("retries a queued job on refresh after a draft at the %s clears", async at => {
  const w = fixture();
  await expect(w.run()).resolves.toMatchObject({ queued: true });
  w.finish();
  if (at === "occupant check") {
    w.getAgent.mockImplementationOnce(async () => {
      w.readWorkerScreen.mockResolvedValue(draftScreen);
      return w.original;
    });
  } else {
    w.resetPaneToShell.mockImplementationOnce(async (_pane, opts) => {
      w.readWorkerScreen.mockResolvedValue(draftScreen);
      await opts!.onExitAttempt!();
      throw Error("exit guard missed the draft");
    });
  }
  const result = await w.runtime.onWorkerTurnEvents(w.snapshot, w.ws.id, [{
    agentId: w.originalId, ref: "p1", kind: "finished", status: "done", label: "original", idea: w.idea.id,
  }]);
  expect(result).toMatchObject({ remaining: 1, dispatched: [], failed: { error: expect.stringContaining("user input") } });
  expect(w.registry.liveByPane("p1")?.id).toBe(w.originalId);
  expect(w.startAgent).not.toHaveBeenCalled();
  expect(w.promptAgent).not.toHaveBeenCalled();
  w.readWorkerScreen.mockResolvedValue(emptyScreen);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.runtime.queue.size(w.ws.id)).toBe(0);
  expect(w.startAgent).toHaveBeenCalledTimes(1);
  expect(w.promptAgent.mock.calls).toEqual([["p1", "Next task", undefined]]);
});

it("binds the replacement to its own row while Herdr still reports a null session", async () => {
  const w = fixture();
  w.finish();
  const result = await w.run();
  const live = w.registry.liveByPane("p1")!;
  expect(live.id).not.toBe(w.originalId);
  expect(live.agent_session).toBeNull();
  expect(w.registry.get(w.originalId)?.ended_at).toEqual(expect.any(Number));
  expect(result).toMatchObject({ decision: "fresh-session", pane: "p1", agent: live.id });
  expect(w.registry.dispatchedWorkers(w.ws.id)).toMatchObject([{ agent_id: live.id, label: "next" }]);
  expect(w.promptAgent).toHaveBeenCalledTimes(1);
  w.occupants.get("p1")!.agent_session = { value: "replacement-session" };
  w.refresh();
  expect(w.registry.liveByPane("p1")).toMatchObject({ id: live.id, agent_session: "replacement-session" });
});
