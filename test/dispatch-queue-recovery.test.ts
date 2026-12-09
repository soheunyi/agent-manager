import { expect, it, vi } from "vitest";
import { createDispatchRuntime, DispatchCoordinator, DispatchError, type DispatchRequest, type DispatchRuntimeDeps, type DispatchSlot } from "../server/dispatch.ts";
import type { AgentView, ProviderUsage } from "../shared/types.ts";

const ordinary: DispatchRequest = { idea: "ws", label: "build", brief: "Build" };
const recover = { ...ordinary, label: "continue", followUp: "gone-worker" };
const restore = { ...recover, restore: { agentId: "old", kind: "claude" as const, sessionId: "original-session" } };
const idle: DispatchSlot = { pane: "occupied", kind: "claude", sessionId: "other", state: "idle", idleSince: 1 };
const input = { workstreamId: "ws", now: 4, slots: [idle], cap: 1, usage: [] as ProviderUsage[] };
function fixture() {
  const executor = {
    splitWorkerPane: vi.fn(async () => "free"), startInPane: vi.fn(async () => ({paneId:"free"})),
    assign: vi.fn(), prompt: vi.fn(),
  };
  return { executor, coordinator: new DispatchCoordinator(executor) };
}

it.each([recover, restore])("keeps ordinary work moving around a free-pane waiter at cap", async request => {
  const {coordinator, executor} = fixture();
  await expect(coordinator.dispatch({...input, request})).resolves.toMatchObject({status:"queued"});
  expect(executor.startInPane).not.toHaveBeenCalled();
  await expect(coordinator.dispatch({...input, request:ordinary})).resolves.toMatchObject({status:"dispatched",paneId:"occupied"});
  expect(coordinator.queue.list("ws").map(job => job.request.label)).toEqual(["continue"]);
  // After that worker exits there is actual capacity to allocate a different pane.
  const result = await coordinator.drain({...input, slots:[], now:5});
  expect(result.dispatched.map(job => job.paneId)).toEqual(["free"]);
  expect(result.remaining).toBe(0);
});
it("drains later queued work in order even when a restore at the head still needs space", async () => {
  const { coordinator, executor } = fixture();
  const busy = {...input, slots:[{...idle,state:"working"}]};
  for (const request of [restore, ordinary, {...ordinary,label:"next"}]) await coordinator.dispatch({...busy,request});
  const result = await coordinator.drain(input);
  expect(result.dispatched.map(d => d.item.request.label)).toEqual(["build"]);
  expect(coordinator.queue.list("ws").map(job => job.request.label)).toEqual(["continue","next"]);
  expect(executor.splitWorkerPane).not.toHaveBeenCalled();
});
it("keeps a queued task across a transient provider failure and dispatches it once on retry", async () => {
  const { coordinator } = fixture();
  await coordinator.dispatch({...input, slots:[{...idle,state:"working"}], request:ordinary});
  const usage = ["claude","codex","agy"].map(provider => ({provider,authError:"sign in"} as ProviderUsage));
  const blocked = await coordinator.drain({...input, usage});
  expect(blocked.failed).toBeTruthy();
  expect(blocked.remaining).toBe(1);
  const retry = await coordinator.drain(input);
  expect(retry.dispatched).toHaveLength(1);
  expect(retry.remaining).toBe(0);
});

it.each([true,false])("reports every dropped restore, with Main fallback if coordinator delivery fails (delivered=%s)", async delivered => {
  const coord = {id:"coord", source:"herdr", herdr:{paneId:"coord-pane"}} as AgentView;
  const ws = {id:"ws", coordinatorId:"coord", name:"Project", threadIds:[], mainId:"main"};
  const sendQueueNotice = vi.fn(async () => delivered);
  const alertMain = vi.fn();
  const runtime = createDispatchRuntime({getSnapshot:() => ({agents:[coord], workstreams:[ws]}),
    sendQueueNotice, alertMain} as unknown as DispatchRuntimeDeps);
  const queue = runtime.coordinator.queue;
  const exec = runtime.coordinator.executor;
  vi.spyOn(exec,"verifyRestore").mockImplementation(() => { throw new DispatchError(409,"restore_conflict","session is already live"); });
  for (const label of ["one","two"]) queue.enqueue("ws",{...restore,label},1);
  // This is the implicit drain before a new request, whose caller does not see DrainResult.failed.
  await runtime.coordinator.dispatch({...input, slots:[{...idle,state:"working"}], request:ordinary});
  expect(sendQueueNotice.mock.calls).toHaveLength(2);
  expect(sendQueueNotice).toHaveBeenCalledWith(coord,expect.stringContaining('"one") was removed: session is already live'));
  expect(sendQueueNotice).toHaveBeenCalledWith(coord,expect.stringContaining('"two") was removed: session is already live'));
  expect(alertMain).toHaveBeenCalledTimes(delivered ? 0 : 2);
  expect(queue.list("ws").map(j => j.request.label)).toEqual(["build"]);
});
