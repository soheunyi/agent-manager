import { expect, it, vi } from "vitest";
import { createDispatchRuntime, decideDispatch, stoppedRestoreTarget, type DispatchRegistry, type DispatchRequest,
  type DispatchRuntimeHerdr, type DispatchSlot } from "../server/dispatch.ts";
import { roleContextArgs } from "../server/roleDefaults.ts";
import { healthReport, noticeText } from "../server/health.ts";
import type { Registry } from "../server/registry.ts";
import type { AgentView, ProviderUsage, Snapshot } from "../shared/types.ts";

const ws = { id: "ws", name: "Example", mainId: null, threadIds: [] };
const session = "wanted-session";
function stopped(kind = "claude"): AgentView {
  return { id: "old", key: kind + ":" + session, source: "herdr", kind, title: "old worker", status: "stopped",
    role: "unassigned", roleNote: "", projects: [], lastActivityAt: null, parentKey: null, parentSource: null,
    ideaId: ws.id, ideaLabel: "recover", stopped: { paneId: "old-pane", agentSession: session, stoppedAt: 1 } };
}
function live(id: string, pane: string, sid: string, kind = "claude"): AgentView {
  return { ...stopped(kind), id, key: kind + ":" + sid, status: "working", stopped: undefined,
    session: {product: kind, id: sid}, herdr: { paneId: pane, workspaceId: "w", tabId: "workers", name: id, focused: false, agentSession: sid }};
}

function setup(kind = "claude") {
  const original = stopped(kind);
  const snapshot: Snapshot = {generatedAt: 2, agents: [original], health: [], workstreams: [ws]};
  const old = {agent_id: original.id, workstream_id: ws.id, started_at: 0, closed_at: 1, last_task_at: 1, label: "recover", task: null};
  const rows = [old] as (Omit<typeof old, "closed_at"> & {closed_at: number | null})[];
  const dispatchedWorkers = vi.fn((_ws?: string, closed?: boolean) => rows.filter(r => closed || r.closed_at === null));
  const registry = {setAgentIdea: vi.fn(), statusHistory: () => []} as unknown as Registry;
  const dr: DispatchRegistry = {dispatchedWorkers, markDispatched: vi.fn(), closeDispatched: vi.fn()};
  const panes = [{pane_id: "free", tab_id: "workers", agent: null as string | null}];
  const listPanes = vi.fn(async () => panes);
  const startAgent = vi.fn(async (pane: string, _name: string, provider: string, _args: string[]) => {
    panes[0]!.agent = provider;
    snapshot.agents.push(live("new", pane, session, provider));
  });
  const promptAgent = vi.fn();
  const herdr = {listWorkspaces: async () => [{workspace_id:"w",label:ws.name}],
    listTabs: async () => [{workspace_id:"w",tab_id:"workers",label:"workers"}], listPanes,
    startAgent, promptAgent, waitForAgentReady: vi.fn(), getAgent: vi.fn(), readAgent: vi.fn()} as unknown as DispatchRuntimeHerdr;
  const runtime = createDispatchRuntime({ registry, dispatchRegistry: dr, herdr, getSnapshot: () => snapshot,
    refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(), bindAttempts: 1, cap: 1 });
  const request: DispatchRequest = {idea: ws.id, label: "recover", brief: "continue", followUp: original.key};
  const run = () => runtime.dispatchFromAction({actor: original, workstream: ws, nodeId: ws.id, request});
  const drain = () => runtime.drainWorkstream(snapshot, ws.id);
  return {original, snapshot, rows, old, panes, dr, registry, runtime, request, startAgent, promptAgent, listPanes, run, drain};
}

it.each(["claude", "agy"])("resumes and assigns the verified %s session through the runtime", async kind => {
  const w = setup(kind);
  await expect(w.run()).resolves.toMatchObject({pane:"free", decision:"new-slot"});
  expect(w.dr.dispatchedWorkers).toHaveBeenCalledWith(ws.id, true);
  expect(w.startAgent.mock.calls[0]?.[3]).toEqual(kind === "agy"
    ? ["--conversation", session, "--mode", "accept-edits"] : ["--resume", session, ...roleContextArgs("claude", "worker")]);
  expect(w.dr.markDispatched).toHaveBeenCalledWith("new", ws.id, "recover", "continue", expect.any(Number));
  expect(w.promptAgent).toHaveBeenCalledTimes(1);
});
it("refuses a Codex stopped ID whose session cannot be corroborated", async () => {
  const w = setup("codex");
  await expect(w.run()).rejects.toMatchObject({code:"unknown_session"});
  expect(w.listPanes).not.toHaveBeenCalled();
});
it("fails before allocation when an unassigned pane already owns the session", async () => {
  const w = setup();
  w.snapshot.agents.push(live("manual", "elsewhere", session));
  await expect(w.run()).rejects.toMatchObject({code:"restore_conflict"});
  expect(w.listPanes).not.toHaveBeenCalled();
  expect(w.runtime.coordinator.reservations()).toHaveLength(0);
});
it.each(["unassigned", "already live", "dispatched live"])("retires a queued restore that becomes %s", async change => {
  const w = setup();
  const busy = live("busy", "busy-pane", "unrelated");
  w.snapshot.agents.push(busy);
  w.rows.push({...w.old, agent_id:busy.id, closed_at:null});
  await expect(w.run()).resolves.toMatchObject({queued:true});
  w.rows.pop();
  if (change === "unassigned") delete w.original.ideaId;
  else {
    const elsewhere = live("manual", "elsewhere", session);
    w.snapshot.agents.push(elsewhere);
    if (change === "dispatched live") w.rows.push({...w.old, agent_id:elsewhere.id, closed_at:null});
  }
  const result = await w.drain();
  expect(result.remaining).toBe(0);
  expect(result.failed?.error).toBeTruthy();
  expect(w.listPanes).not.toHaveBeenCalled();
  expect(w.runtime.coordinator.reservations()).toHaveLength(0);
});
it("releases a free shell if the session reappears during allocation", async () => {
  const w = setup();
  w.listPanes.mockImplementationOnce(async () => {
    w.snapshot.agents.push(live("manual", "elsewhere", session));
    return w.panes;
  });
  await expect(w.run()).rejects.toMatchObject({code:"restore_conflict"});
  expect(w.startAgent).not.toHaveBeenCalled();
  expect(w.runtime.coordinator.reservations()).toHaveLength(0);
  w.snapshot.agents.pop();
  await expect(w.run()).resolves.toMatchObject({pane:"free"});
});
it("never replays a queued launch with an unverified session and recovers capacity after exit", async () => {
  const w = setup();
  const busy = live("busy", "busy-pane", "unrelated");
  w.snapshot.agents.push(busy);
  w.rows.push({...w.old, agent_id:busy.id, closed_at:null});
  await w.run();
  w.rows.pop();
  w.startAgent.mockImplementationOnce(async () => { w.panes[0]!.agent = "claude"; });
  const result = await w.drain();
  expect(result.failed?.error).toContain("could not verify");
  expect(result.remaining).toBe(0);
  expect(w.promptAgent).not.toHaveBeenCalled();
  await w.runtime.buildWorkstreamSlots(w.snapshot, ws.id);
  expect(w.runtime.coordinator.reservations()).toHaveLength(1);
  w.panes[0]!.agent = null;
  await w.runtime.buildWorkstreamSlots(w.snapshot, ws.id);
  expect(w.runtime.coordinator.reservations()).toHaveLength(0);
  expect(w.startAgent).toHaveBeenCalledTimes(1);
});
it("resolves stopped aliases and gives a live session or reused pane priority", () => {
  const w = setup("agy");
  const match = (target: string, slots: DispatchSlot[] = []) =>
    stoppedRestoreTarget({...w.request, followUp:target}, w.snapshot.agents, w.rows, slots, ws.id);
  for (const alias of ["old", "old-pane", "recover", session]) expect(match(alias)?.agentId).toBe("old");
  const liveSlot = {pane:"old-pane", state:"idle", idleSince:1, sessionId:session, kind:"agy"};
  for (const alias of ["old-pane", session, "agy-cli:" + session]) expect(match(alias, [liveSlot])).toBeUndefined();
  w.snapshot.agents.push({...w.original, id:"other"});
  w.rows.push({...w.old, agent_id:"other"});
  expect(() => match("recover")).toThrow(/specific stopped worker/);
});
it("ignores a contaminated stopped Codex session when the requested session is live", () => {
  const w = setup("codex");
  const slot = {pane:"live", state:"idle", idleSince:1, sessionId:session, kind:"codex"};
  expect(stoppedRestoreTarget({...w.request, followUp:session}, [w.original], w.rows, [slot], ws.id)).toBeUndefined();
});
it("honors restore tier defaults and refuses a provider with a sign-in error", () => {
  const w = setup();
  const input = {slots:[], request:{...w.request, restore:{agentId:"old", sessionId:session, kind:"claude" as const}, tier:"heavy"},
    now:1, usage:[] as ProviderUsage[], defaults:{heavy:{claude:{model:"opus"}}}};
  expect(decideDispatch(input)).toMatchObject({model:"opus",tier:"heavy"});
  input.usage = [{provider:"claude",authError:"sign in"} as ProviderUsage];
  expect(() => decideDispatch(input)).toThrow(/sign in/);
});
it("uses the stable agent ID in both stopped-worker notices", () => {
  const w = setup();
  const push = noticeText([{ref:"old-pane", agentId:"old", label:"recover", idea:null, kind:"stopped", status:"gone"}]);
  const health = healthReport({ws, agents:[w.original],workstreams:[ws],ideas:[],now:2,oldestQueued:new Map(),errors:[]});
  expect(push).toContain('followUp:"old"');
  expect(health.problems.find(p => p.kind === "worker-stopped")?.detail).toContain('followUp:"old"');
});
