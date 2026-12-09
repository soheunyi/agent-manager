import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createDispatchRuntime, decideDispatch, DispatchCoordinator, stoppedRestoreTarget,
  type DispatchRequest, type DispatchRuntimeDeps, type DispatchSlot } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const request = {idea: "ws", label: "original", brief: "Continue"};
const input = {workstreamId: "ws", usage: [] as ProviderUsage[], slots: [] as DispatchSlot[], now: 10, cap: 1};

it("lets Codex work pass a queued Claude restore while Claude is signed out", async () => {
  const executor = {splitWorkerPane: vi.fn(async () => "fresh"), startInPane: vi.fn(), assign: vi.fn(), prompt: vi.fn()};
  const coordinator = new DispatchCoordinator(executor);
  const restore = {...request, restore: {kind: "claude" as const, sessionId: "session", agentId: "old"}};
  const slot = {pane: "codex-pane", kind: "codex", state: "working", idleSince: null};
  await coordinator.dispatch({...input, slots: [slot], request: restore});
  const usage = [{provider: "claude", authError: "login required"}, {provider: "codex", headroom: 90}] as ProviderUsage[];
  const run = await coordinator.dispatch({...input, slots: [{...slot, state: "idle", idleSince: 1}], usage,
    request: {...request, kind: "codex", label: "build"}});
  expect(run).toMatchObject({status: "dispatched", paneId: "codex-pane"});
  expect(coordinator.queue.list("ws").map(job => job.request)).toEqual([restore]);
  await coordinator.drain({...input, usage});
  expect(executor.startInPane).toHaveBeenCalledTimes(1);
  expect(await coordinator.drain(input)).toMatchObject({remaining: 0, dispatched: [{paneId: "fresh"}]});
});

it("rejects an unknown explicit session and ambiguous stopped labels with distinct 409 codes", () => {
  expect(() => decideDispatch({...input, request: {...request, followUp: "claude:missing"}}))
    .toThrow(expect.objectContaining({status: 409, code: "unknown_follow_up"}));
  const stopped = ["one", "two"].map(id => ({...herdrView(id, "claude"), id, ideaId: "ws", ideaLabel: request.label,
    stopped: {paneId: id, agentSession: id, stoppedAt: 1}}));
  const rows = stopped.map(a => ({agent_id: a.id, workstream_id: "ws", task: null, label: request.label,
    started_at: 0, last_task_at: 0, closed_at: 1}));
  expect(() => stoppedRestoreTarget({...request, followUp: request.label}, stopped, rows, [], "ws"))
    .toThrow(expect.objectContaining({status: 409, code: "ambiguous_restore"}));
});

it("restores the assigned model and effort after the registry is reopened", async () => {
  const directory = mkdtempSync(join(tmpdir(), "am-restore-profile-"));
  const path = join(directory, "registry.db");
  let registry = new Registry(path);
  try {
    const original = herdrView("original-pane", "claude", "session");
    const ws = registry.createWorkstream("Project", null);
    original.id = registry.reconcile([original], 1, true).get(original.key)!.id;
    const workstream = {id: ws.id, name: ws.name, mainId: null, threadIds: []};
    const snapshot: Snapshot = {agents: [original], workstreams: [workstream], health: [], generatedAt: 1};
    const task: DispatchRequest = {...request, idea: ws.id, kind: "claude", tier: "heavy"};
    const wire = () => {
      const runtime = createDispatchRuntime({
        registry, getSnapshot: () => snapshot, scheduleRefresh: vi.fn(), herdr: {},
        executorDefaults: {heavy: {claude: {model: "opus", effort: "high"}}, light: {claude: {model: "sonnet", effort: "low"}}},
      } as unknown as DispatchRuntimeDeps);
      const executor = runtime.coordinator.executor;
      vi.spyOn(executor, "splitWorkerPane").mockResolvedValue("new");
      const start = vi.spyOn(executor, "startInPane").mockResolvedValue({paneId: "new", agentId: original.id, sessionId: "session"});
      vi.spyOn(executor, "prompt").mockResolvedValue(undefined);
      const run = (request: DispatchRequest) => runtime.dispatchFromAction({actor: original, workstream, nodeId: ws.id, request});
      return {run, start};
    };
    const before = wire();
    await before.run(task);
    expect(before.start.mock.calls[0]![0].args).toEqual(["--model", "opus", "--effort", "high"]);
    registry.closeDispatched(original.id);
    registry.close();
    registry = new Registry(path);
    snapshot.agents = [{...original, ideaId: ws.id, ideaLabel: task.label, herdr: undefined,
      status: "stopped", stopped: {paneId: "original-pane", agentSession: "session", stoppedAt: 2}}];
    const after = wire();
    await after.run({...task, tier: undefined, followUp: original.id});
    expect(after.start.mock.calls[0]![0].args).toEqual(["--resume", "session", "--model", "opus", "--effort", "high"]);
    expect(registry.workerProfile(original.id)).toEqual(["--model", "opus", "--effort", "high"]);
  } finally {
    registry.close();
    rmSync(directory, {recursive: true, force: true});
  }
});
