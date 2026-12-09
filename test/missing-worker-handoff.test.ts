import { expect, it, vi } from "vitest";
import { createDispatchRuntime, type DispatchRequest, type DispatchRuntimeHerdr, type DispatchedWorkerRow } from "../server/dispatch.ts";
import { noticeText } from "../server/health.ts";
import type { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";

const ws = { id: "ws", name: "project", mainId: null, threadIds: [] };
function worker(id: string): AgentView {
  return { id, key: "claude:" + id, source: "herdr", kind: "claude", title: id, status: "working",
    ideaId: ws.id, ideaLabel: id, projects: [], lastActivityAt: null, role: "unassigned", roleNote: "",
    parentSource: null, parentKey: null,
    herdr: { paneId: id + "-pane", workspaceId: "w", tabId: "workers", focused: false, name: id, agentSession: id } };
}
function row(id: string): DispatchedWorkerRow {
  return { agent_id: id, workstream_id: ws.id, task: id, label: id, started_at: 0, last_task_at: 1, closed_at: null };
}
function setup() {
  const original = worker("previous");
  const other = worker("other");
  const rows = [row(original.id), row(other.id)];
  const snapshot: Snapshot = {generatedAt: 2, health: [], workstreams: [ws], agents: [original, other]};
  const runtime = createDispatchRuntime({
    registry: {statusHistory: () => []} as unknown as Registry,
    dispatchRegistry: {dispatchedWorkers: (_, closed) => rows.filter(r => closed || r.closed_at === null),
      markDispatched: vi.fn(), closeDispatched: vi.fn()},
    herdr: {readAgent: async () => "Prior work summary"} as unknown as DispatchRuntimeHerdr,
    getSnapshot: () => snapshot, refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(), readDiffStat: async () => "file.ts",
    cap: 2,
  });
  const executor = runtime.coordinator.executor;
  vi.spyOn(executor, "splitWorkerPane").mockResolvedValue("free");
  const launch = vi.spyOn(executor, "startInPane").mockResolvedValue({paneId:"free"});
  vi.spyOn(executor, "assign").mockResolvedValue(undefined);
  const prompt = vi.spyOn(executor, "prompt").mockResolvedValue(undefined);
  const send = (followUp: DispatchRequest["followUp"]) => runtime.dispatchFromAction({actor:other, workstream:ws, nodeId:ws.id,
    request:{ idea:ws.id, label:original.id, brief:"Continue the task", followUp }});
  return {original, other, rows, snapshot, runtime, send, launch, prompt};
}
it.each(["gone", "unverifiable"] as const)("continues from the %s notice in a free pane", async state => {
  const w = setup();
  w.other.status = "idle";
  const oldPane = w.original.herdr!.paneId;
  if (state === "gone") {
    w.snapshot.agents.shift();
    w.rows[0]!.closed_at = 2;
  } else {
    w.original.herdr = undefined;
    w.original.kind = "codex";
    w.original.stopped = {paneId:oldPane, agentSession:"unverified-shared-id", stoppedAt:2};
    w.original.status = "stopped";
  }
  const notice = noticeText([{kind:"stopped", agentId:w.original.id, label:w.original.id, ref:oldPane, idea:null, status:state === "gone" ? "gone" : "stopped"}]);
  const target: string = JSON.parse(notice.match(/followUp:("[^"]+")/)![1]!);
  await expect(w.send(target)).resolves.toMatchObject({decision:"new-slot",pane:"free",handoff:expect.stringContaining("stopped or missing")});
  expect(w.launch).toHaveBeenCalledWith(expect.objectContaining({replaceExisting:false, paneId:"free", restore:undefined}));
  expect(w.prompt).toHaveBeenCalledWith("free", expect.stringContaining("Continue the task"));
});
it("drains a queued follow-up with its saved handoff after the worker disappears", async () => {
  const w = setup();
  await expect(w.send({target:w.original.key, summary:"Saved progress at enqueue"})).resolves.toMatchObject({queued:true});
  w.snapshot.agents.shift();
  w.rows.shift();
  w.other.status = "idle";
  const result = await w.runtime.drainWorkstream(w.snapshot, ws.id);
  expect(result.failed).toBeNull();
  expect(result.remaining).toBe(0);
  expect(result.dispatched[0]).toMatchObject({decision:{action:"new-slot"}, paneId:"free"});
  expect(w.prompt).toHaveBeenCalledWith("free", expect.stringContaining("Saved progress at enqueue"));
  expect(w.launch).toHaveBeenCalledWith(expect.objectContaining({replaceExisting:false}));
});
