import { expect, it, vi } from "vitest";
import { handleIdeaRequest } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, DispatchCoordinator, type DispatchRuntimeDeps, type DispatchSlot } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import type { Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const request = {
  idea: "ws", label: "recover", brief: "continue",
  followUp: "original", restore: { agentId: "old", kind: "claude" as const, sessionId: "original" },
};
const input = { workstreamId: "ws", slots: [], cap: 1, usage: [], now: 5 };

async function failPrompt() {
  const executor = {
    splitWorkerPane: vi.fn(async () => "free"),
    startInPane: vi.fn(async () => ({ paneId: "free", agentId: "restored", sessionId: "original" })),
    assign: vi.fn(), prompt: vi.fn().mockRejectedValue(new Error("prompt timeout")),
  };
  const coordinator = new DispatchCoordinator(executor);
  const occupied: DispatchSlot = { pane: "other", state: "idle", idleSince: 1 };
  const queued = await coordinator.dispatch({ ...input, slots: [occupied], request });
  expect(queued.decision).toMatchObject({action: "queue", reason: expect.stringMatching(/free pane.*wait for a worker to exit/)});
  const result = await coordinator.drain(input);
  expect(result.failed?.error).toBe("prompt timeout");
  expect(result.remaining).toBe(0);
  expect(executor.assign).toHaveBeenCalledOnce();
  return { coordinator, executor };
}

it("holds an ambiguous prompt until a fresh turn ends and never retries the brief", async () => {
  const { coordinator, executor } = await failPrompt();
  const slot: DispatchSlot = { pane: "free", state: "idle", idleSince: 1, agentId: "restored", sessionId: "original" };
  expect(coordinator.reconcile("ws", [{...slot, agentId:"previous", state:"stopped"}])[0]?.state).toBe("unknown");
  expect(coordinator.reconcile("ws", [slot])[0]?.state).toBe("unknown");
  expect(coordinator.reconcile("ws", [{...slot, idleSince: 6}])[0]?.state).toBe("idle");
  expect(coordinator.reservations()).toEqual([]);
  await coordinator.drain(input);
  expect(executor.prompt).toHaveBeenCalledOnce();
});

it("clears a verified restore after unassign even before the first slot refresh", async () => {
  const noRows = {dispatchedWorkers: () => [], closeDispatched: vi.fn(), markDispatched: vi.fn()};
  const runtime = createDispatchRuntime({dispatchRegistry: noRows, herdr: {}} as unknown as DispatchRuntimeDeps);
  const executor = runtime.coordinator.executor;
  vi.spyOn(executor, "verifyRestore").mockImplementation(() => {});
  vi.spyOn(executor, "splitWorkerPane").mockResolvedValue("free");
  vi.spyOn(executor, "startInPane").mockResolvedValue({paneId:"free", agentId:"restored", sessionId:"original"});
  vi.spyOn(executor, "assign").mockResolvedValue(undefined);
  vi.spyOn(executor, "prompt").mockRejectedValue(new Error("prompt timeout"));
  await expect(runtime.coordinator.dispatch({...input, request})).rejects.toThrow("prompt timeout");
  expect(runtime.coordinator.reconcile("ws", [])).toHaveLength(1);
  await runtime.buildWorkstreamSlots({agents: []} as unknown as Snapshot, "ws");
  expect(runtime.coordinator.reservations()).toEqual([]);
});

it("drains the recovery after the unassign route closes the dispatch row and refreshes", async () => {
  const registry = new Registry(":memory:");
  try {
    const agents = [herdrView("coord", "claude"), herdrView("occupied", "codex")];
    const rows = registry.reconcile(agents, 1, true);
    for (const agent of agents) agent.id = rows.get(agent.key)!.id;
    const [coord, worker] = agents;
    const ws = registry.createWorkstream("Project", null, 1);
    registry.setCoordinator(ws.id, coord!.id);
    registry.setAgentIdea(worker!.id, ws.id, coord!.id, 2);
    registry.markDispatched(worker!.id, ws.id, "other", "Other task", 2);
    worker!.ideaId = ws.id;
    const ctx: ActionContext = {registry, agents, parentOf: new Map(), now: () => 4, prompt: vi.fn(),
      workstreams: [{id: ws.id, name: ws.name, mainId: null, threadIds: [], coordinatorId: coord!.id}]};
    const refreshed = vi.fn(async () => { expect(registry.dispatchedWorkers(ws.id)).toHaveLength(0); });
    const executor = {splitWorkerPane: vi.fn(async () => "free"), startInPane: vi.fn(), assign: vi.fn(), prompt: vi.fn()};
    const coordinator = new DispatchCoordinator(executor);
    const run = {...input, workstreamId: ws.id};
    const queued = await coordinator.dispatch({...run, slots: [{pane:"occupied", state:"idle", idleSince:1}],
      request: {...request, restore:undefined, idea:ws.id, followUp:"missing"}});
    expect(queued.decision).toMatchObject({action:"queue", reason:expect.stringContaining("wait for a worker to exit")});
    let drain;
    const resumeQueue = vi.fn((id: string) => {
      expect(refreshed).toHaveBeenCalledOnce();
      expect(id).toBe(ws.id);
      drain = coordinator.drain({...run, workstreamId:id});
    });
    await expect(handleIdeaRequest(ctx, {op:"unassign", actor:worker!.id, agent:coord!.id}, refreshed, resumeQueue))
      .rejects.toThrow(/coordinator/);
    expect(resumeQueue).not.toHaveBeenCalled();
    await handleIdeaRequest(ctx, {op:"unassign", actor:coord!.id, agent:worker!.id}, refreshed, resumeQueue);
    await drain;
    expect(executor.startInPane).toHaveBeenCalledWith(expect.objectContaining({paneId:"free", replaceExisting:false}));
    expect(coordinator.queue.size(ws.id)).toBe(0);
  } finally {
    registry.close();
  }
});
