import { expect, it, vi } from "vitest";
import { createDispatchRuntime, type DispatchRuntimeHerdr } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

vi.mock("../server/codexThreads.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../server/codexThreads.ts")>(),
  codexThreadNames: () => new Map([["saved-session", "Worker title"]]),
}));

function setup(registry: Registry, kind: "claude" | "codex", canonical: string | null) {
  const sid = "saved-session";
  const view = { ...herdrView("pane", kind, sid), title: "Worker title" };
  const ws = registry.createWorkstream("Project", null, 1);
  const id = registry.reconcile([view], 1, true, {codexNames: new Map([[sid, view.title]])}).get(view.key)!.id;
  const original: AgentView = {...view, id, herdr: undefined, ideaId: ws.id, ideaLabel: "recover",
    status: "stopped", stopped: {paneId:"pane", agentSession:sid, stoppedAt:2}};
  registry.markDispatched(id, ws.id, "recover", "test", 1);
  registry.closeDispatched(id, 2);
  registry.recordStatuses([original], 2);
  const workstream = {id:ws.id, name:ws.name, mainId:null, threadIds:[]};
  const snapshot: Snapshot = {agents:[original], health:[], workstreams:[workstream], generatedAt:2};
  let time = 5;
  const worker: AgentView = {...view, id, ideaId:ws.id, status:"idle", session: canonical ? {product:kind, id:canonical} : undefined};
  const promptAgent = vi.fn(async () => {});
  const runtime = createDispatchRuntime({
    registry, getSnapshot: () => snapshot, now: () => time, scheduleRefresh: vi.fn(), alertMain: vi.fn(), bindAttempts:1, cap:1,
    refresh: async () => {
      time = 15;
      snapshot.agents = [worker];
      registry.recordStatuses(snapshot.agents, time);
    },
    herdr: {
      listWorkspaces: async () => [{workspace_id:"w",label:ws.name}],
      listTabs: async () => [{tab_id:"workers",workspace_id:"w",label:"workers"}],
      listPanes: async () => [{pane_id:"pane",tab_id:"workers",agent:null}],
      startAgent: vi.fn(), waitForAgentReady: vi.fn(), promptAgent,
    } as unknown as DispatchRuntimeHerdr,
  });
  const run = () => runtime.dispatchFromAction({actor:original, workstream, nodeId:ws.id,
    request:{idea:ws.id,label:"recover",brief:"continue",followUp:id}});
  const slots = async () => runtime.coordinator.reconcile(ws.id, await runtime.buildWorkstreamSlots(snapshot, ws.id));
  return {run, slots, promptAgent, worker};
}

it.each([false, true])("ignores the registry's pre-prompt idle event (prompt timeout=%s)", async timeout => {
  const registry = new Registry(":memory:");
  try {
    const w = setup(registry, "claude", "saved-session");
    if (timeout) w.promptAgent.mockRejectedValueOnce(new Error("ambiguous delivery"));
    if (timeout) await expect(w.run()).rejects.toThrow("ambiguous delivery");
    else await expect(w.run()).resolves.toMatchObject({pane:"pane"});
    expect(registry.statusHistory(w.worker.id, 0).at(-1)).toMatchObject({status:"idle", at:15});
    expect(await w.slots()).toMatchObject([{state:timeout ? "unknown" : "working"}]);
    registry.recordStatuses([{id:w.worker.id,status:"working"}], 16);
    registry.recordStatuses([w.worker], 18);
    expect(await w.slots()).toMatchObject([{state:"idle",idleSince:18}]);
    expect(w.promptAgent).toHaveBeenCalledOnce();
  } finally {
    registry.close();
  }
});

it.each(["saved-session", "different-session", null])("checks canonical Codex identity before sending (resolved=%s)", async canonical => {
  const registry = new Registry(":memory:");
  try {
    const w = setup(registry, "codex", canonical);
    if (canonical === "saved-session") {
      await expect(w.run()).resolves.toMatchObject({pane:"pane"});
      expect(w.promptAgent).toHaveBeenCalledOnce();
    } else {
      await expect(w.run()).rejects.toMatchObject({code:"restore_unverified"});
      expect(w.promptAgent).not.toHaveBeenCalled();
    }
  } finally {
    registry.close();
  }
});

it.each(["source", "destination", "legacy"] as const)("moves worker links with the surviving dispatch profile (%s)", mode => {
  const registry = new Registry(":memory:");
  try {
    const a = herdrView("p1", "claude", "session-a");
    const b = herdrView("p2", "claude", "session-b");
    const rows = registry.reconcile([a,b], 1, true);
    const from = rows.get(a.key)!.id, to = rows.get(b.key)!.id;
    const ws = registry.createWorkstream("Project", null, 1);
    for (const id of [from,to]) registry.markDispatched(id, ws.id, "label", "task", 1);
    registry.closeDispatched(mode === "destination" ? from : to, 2);
    if (mode === "legacy") registry.getDatabase().exec("drop table dispatch_profiles");
    else {
      registry.saveWorkerProfile(from, ["--model","original"]);
      registry.saveWorkerProfile(to, ["--model","replacement"]);
    }
    registry.moveAgentLinks(from,to);
    expect(registry.dispatchedWorkers(ws.id).map(r => r.agent_id)).toEqual([to]);
    if (mode !== "legacy") {
      expect(registry.workerProfile(from)).toBeUndefined();
      expect(registry.workerProfile(to)).toEqual(["--model", mode === "source" ? "original" : "replacement"]);
    }
  } finally {
    registry.close();
  }
});
