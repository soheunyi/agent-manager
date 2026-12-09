import { expect, it, vi } from "vitest";
import { createDispatchRuntime, decideDispatch, type DispatchRuntimeDeps, type DispatchSlot } from "../server/dispatch.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const pane = "new-pane";
const sid = "recover-session";
const ws = {id: "ws", name: "Example", threadIds: [], mainId: null};
const task = {idea: ws.id, brief: "continue", label: "recover", followUp: "original"};
function setup(kind = "claude") {
  const original: AgentView = {...herdrView("old-pane", kind, sid), id: "original", herdr: undefined, ideaId: ws.id,
    status: "stopped", stopped: {paneId: "old-pane", stoppedAt: 1, agentSession: sid}};
  const snapshot: Snapshot = {agents: [original], workstreams: [ws], health: [], generatedAt: 1};
  const old = {agent_id: original.id, closed_at: 1 as number | null, workstream_id: ws.id, label: task.label, started_at: 0, last_task_at: 0, task: null};
  const rows = [old];
  const restored = {...herdrView(pane, kind, sid), id: "restored", session: {id:sid, product:kind}} as AgentView;
  const startAgent = vi.fn(async () => { snapshot.agents.push(restored); });
  const promptAgent = vi.fn(async () => {});
  const listPanes = vi.fn(async () => [{pane_id: pane, tab_id: "workers", agent: null as string | null}]);
  const dr = {dispatchedWorkers: (_ws: string, all = false) => rows.filter(r => all || r.closed_at === null),
    markDispatched: (id: string) => rows.push({...old, agent_id: id, closed_at: null}), closeDispatched: vi.fn()};
  const runtime = createDispatchRuntime({registry: {setAgentIdea: vi.fn(), statusHistory: () => []}, dispatchRegistry: dr,
    getSnapshot: () => snapshot, refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(), bindAttempts: 1,
    herdr: {startAgent, promptAgent, listPanes, waitForAgentReady: vi.fn(), listWorkspaces: async () => [{workspace_id:"w",label:ws.name}],
      listTabs: async () => [{tab_id:"workers", workspace_id:"w", label:"workers"}],
      getPaneProcessInfo: async () => ({foreground_processes: [{argv:["claude", "--resume", sid]}]})},
  } as unknown as DispatchRuntimeDeps);
  const run = () => runtime.dispatchFromAction({actor: original, workstream: ws, nodeId: ws.id, request: task});
  return {run, runtime, snapshot, restored, startAgent, promptAgent, listPanes, rows};
}

it.each(["claude", "agy"])("refuses a rejected %s session even when Herdr reports the requested raw ID", async kind => {
  const w = setup(kind);
  w.restored.session = null;
  w.restored.sessionUnknown = true;
  await expect(w.run()).rejects.toMatchObject({code:"restore_unverified"});
  expect(w.rows).toHaveLength(1);
  expect(w.promptAgent).not.toHaveBeenCalled();
  w.listPanes.mockRejectedValueOnce(new Error("Herdr unavailable"));
  await w.runtime.buildWorkstreamSlots(w.snapshot, ws.id);
  expect(w.runtime.coordinator.reservations()).toHaveLength(1);
  w.listPanes.mockResolvedValueOnce([]);
  await w.runtime.buildWorkstreamSlots(w.snapshot, ws.id);
  expect(w.runtime.coordinator.reservations()).toHaveLength(0);
});

it.each([{sessionId: sid}, "codex:" + sid])("rejects an explicit session for an open stopped dispatch row", followUp => {
  const slots: DispatchSlot[] = [{pane: "old", sessionId: sid, state: "stopped", kind: "codex", idleSince: null}];
  expect(() => decideDispatch({slots, request: {...task, followUp}, now: 1, usage: []}))
    .toThrow(expect.objectContaining({status: 409, code: "unknown_follow_up"}));
});

it("sees a manual resume visible only through the live pane process arguments", async () => {
  const w = setup();
  w.snapshot.agents.push({...herdrView("manual", "claude"), id:"manual", session:null, sessionUnknown:true});
  await w.runtime.syncLiveLaunchArgs(w.snapshot);
  await expect(w.run()).rejects.toMatchObject({code:"restore_conflict"});
  expect(w.startAgent).not.toHaveBeenCalled();
});

it("counts a failed prompt once and clears it on turn end even with an older stopped occupant", async () => {
  const w = setup();
  w.promptAgent.mockRejectedValueOnce(new Error("timeout"));
  await expect(w.run()).rejects.toThrow("timeout");
  const live: DispatchSlot = {pane, agentId:"restored", state:"working", idleSince:null};
  const old: DispatchSlot = {...live, agentId:"previous", state:"stopped"};
  const coord = w.runtime.coordinator;
  expect(coord.reconcile(ws.id, [live, old]).filter(s => s.state !== "stopped")).toHaveLength(1);
  coord.reconcile(ws.id, [{...live, state:"idle"}, old]);
  expect(coord.reservations()).toHaveLength(0);
});

it.each([false, true])("clears a closed restored pane with an open row (previously observed=%s)", async observed => {
  const w = setup();
  w.promptAgent.mockRejectedValueOnce(new Error("timeout"));
  await expect(w.run()).rejects.toThrow("timeout");
  const coord = w.runtime.coordinator;
  if (observed) coord.reconcile(ws.id, [{pane, agentId:"restored", state:"working", idleSince:null}]);
  w.snapshot.agents = w.snapshot.agents.filter(a => a.id !== "restored");
  w.listPanes.mockResolvedValueOnce([]);
  if (observed) coord.reconcile(ws.id, []);
  else coord.reconcile(ws.id, await w.runtime.buildWorkstreamSlots(w.snapshot, ws.id));
  expect(coord.reservations()).toHaveLength(0);
});
