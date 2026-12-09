import { expect, it, vi } from "vitest";
import { createDispatchRuntime, decideDispatch, DispatchCoordinator, stoppedRestoreTarget,
  type DispatchRuntimeDeps, type DispatchSlot } from "../server/dispatch.ts";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const ws = "ws";
const sid = "saved-session";
const restore = {agentId: "old", kind: "claude" as const, sessionId: sid};
const request = {idea: ws, label: "work", brief: "Continue"};
const input = {workstreamId: ws, usage: [], now: 2, cap: 1, slots: [] as DispatchSlot[]};
const stopped = {pane: "reused", kind: "claude", state: "stopped", agentId: "old", sessionId: sid, idleSince: null};

it.each([false, true])("protects the resurrected same row from the pre-launch snapshot (prompt failure=%s)", async fail => {
  const executor = {splitWorkerPane: vi.fn(async () => "reused"), startInPane: vi.fn(async () => ({paneId:"reused", agentId:"old", sessionId:sid})),
    assign: vi.fn(), prompt: vi.fn()};
  if (fail) executor.prompt.mockRejectedValueOnce(new Error("prompt uncertain"));
  const coordinator = new DispatchCoordinator(executor);
  coordinator.queue.enqueue(ws, {...request, restore}, 1);
  coordinator.queue.enqueue(ws, {...request, label:"next"}, 1);
  const result = await coordinator.drain({...input, slots:[stopped]});
  expect(result.remaining).toBe(1);
  expect(executor.startInPane).toHaveBeenCalledOnce();
  expect(coordinator.reservations(ws)).toHaveLength(1);
  expect(coordinator.reconcile(ws, [stopped])[0]?.state).toBe(fail ? "unknown" : "working");
});

it.each(["agy:", "agy-cli:"])("matches %s session IDs in live and collision-renamed stopped rows", prefix => {
  const followUp = prefix + sid;
  const slot = {...stopped, kind:"agy", state:"idle", idleSince:1};
  expect(decideDispatch({...input, slots:[slot], request:{...request, followUp}})).toMatchObject({action:"reuse-chat"});
  const original = {...herdrView("reused", "agy", sid), herdr:undefined, id:"old", key:"herdr-stopped:old",
    stopped:{paneId:"reused", agentSession:sid, stoppedAt:1}, ideaId:ws};
  const history = [{agent_id:"old", workstream_id:ws, task:null, label:"work", last_task_at:0, started_at:0, closed_at:1}];
  expect(stoppedRestoreTarget({...request, followUp}, [original], history, [], ws)).toMatchObject({agentId:"old", sessionId:sid});
});

it("uses the handoff captured at enqueue when an open dispatch row has stopped", () => {
  const saved = "Captured work and diff before the pane crashed";
  expect(decideDispatch({...input, slots:[stopped], queuedHandoff:saved, request:{...request, followUp:"old"}}))
    .toMatchObject({action:"new-slot", handoff:saved});
});

function setupRefresh() {
  const snapshot: Snapshot = {agents:[], health:[], workstreams:[{id:ws,name:"Project",threadIds:[],mainId:null}], generatedAt:1};
  const listPanes = vi.fn(async () => [] as {pane_id:string;agent:string}[]);
  const runtime = createDispatchRuntime({getSnapshot:() => snapshot, scheduleRefresh:vi.fn(), cap:1,
    dispatchRegistry:{dispatchedWorkers:() => []}, herdr:{listPanes}, alertMain:vi.fn(),
  } as unknown as DispatchRuntimeDeps);
  const exec = runtime.coordinator.executor;
  vi.spyOn(exec, "verifyRestore").mockImplementation(() => {});
  vi.spyOn(exec, "splitWorkerPane").mockResolvedValue("reused");
  const start = vi.spyOn(exec, "startInPane").mockResolvedValue({paneId:"reused",agentId:"old",sessionId:sid});
  vi.spyOn(exec, "assign").mockResolvedValue(undefined);
  vi.spyOn(exec, "prompt").mockResolvedValue(undefined);
  return {snapshot, runtime, listPanes, start};
}

it("drains queued work on refresh after an unassigned launch exits", async () => {
  const w = setupRefresh();
  w.start.mockRejectedValueOnce(new Error("launch failed to bind"));
  await expect(w.runtime.coordinator.dispatch({...input, request:{...request, restore}})).rejects.toThrow("failed to bind");
  w.runtime.queue.enqueue(ws, request, 3);
  w.listPanes.mockResolvedValueOnce([{pane_id:"reused",agent:"claude"}]);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.runtime.queue.size(ws)).toBe(1);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.runtime.queue.size(ws)).toBe(0);
  expect(w.start).toHaveBeenCalledTimes(2);
});

it("refresh resumes an auth-deferred restore exactly once after sign-in", async () => {
  const w = setupRefresh();
  w.runtime.queue.enqueue(ws, {...request,restore}, 1);
  w.snapshot.usage = [{provider:"claude",authError:"expired"} as ProviderUsage];
  await w.runtime.drainWorkstream(w.snapshot, ws);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.start).not.toHaveBeenCalled();
  w.snapshot.usage = [{provider:"claude",authError:null} as ProviderUsage];
  await Promise.all([w.runtime.onRecoveryRefresh(w.snapshot), w.runtime.onRecoveryRefresh(w.snapshot)]);
  expect(w.start).toHaveBeenCalledOnce();
  expect(w.runtime.queue.size(ws)).toBe(0);
});
