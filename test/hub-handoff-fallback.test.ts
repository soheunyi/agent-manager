import { expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import type { Snapshot } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

it.each([
  ["remote", "local", "/member"],
  ["relative", "local", "/member"],
  ["local", "remote", "/main"],
  ["local", "relative", "/main"],
  ["local", "local", "/main"],
  ["remote", "relative", null],
] as const)("chooses a local cwd with %s Main and %s member for direct and queued work", async (mainKind, memberKind, expected) => {
  const registry = new Registry(":memory:");
  try {
    const project = (id: string, kind: string) => {
      const key = "codex-app:" + id;
      return view({ id, key: kind === "remote" ? machineKey("hub", key) : key,
        projects: [kind === "relative" ? id : "/" + id] });
    };
    const main = project("main", mainKind), member = project("member", memberKind);
    const ws = { id: "ws", name: "Fixture", mainId: main.id, threadIds: [main.id, member.id] };
    const worker = herdrView("w1:p1", "codex", "session");
    worker.id = "worker";
    worker.projects = ["/worker"];
    worker.key = machineKey("hub", worker.key);
    // Put an ineligible path first and Main last to exercise both filtering
    // and Main's priority, independently of the order in the snapshot.
    const skipped = project("skipped", "remote");
    ws.threadIds.push(skipped.id);
    const snapshot: Snapshot = {
      agents: [skipped, member, main, worker], generatedAt: 1, health: [], workstreams: [ws],
    };
    const readDiffStat = vi.fn(async (cwd: string | null) => "diff from " + cwd);
    const runtime = createDispatchRuntime({
      registry, readDiffStat, getSnapshot: () => snapshot,
      refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      herdr: {
        listWorkspaces: vi.fn(), listTabs: vi.fn(), listPanes: async () => [],
        createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
        getAgent: vi.fn(), startAgent: vi.fn(), promptAgent: vi.fn(), readAgent: vi.fn(),
      },
    });
    vi.spyOn(runtime, "buildWorkstreamSlots").mockImplementation(async () => [{
      pane: "w1:p1", agentId: worker.id, state: "done", idleSince: 2, pendingUserInput: false,
    }]);
    const dispatch = vi.spyOn(runtime.coordinator, "dispatch").mockRejectedValue(new Error("fixture boundary"));
    const request = { label: "demo", idea: ws.id, brief: "synthetic", followUp: worker.id };
    await expect(runtime.dispatchFromAction({ actor: main, workstream: ws, nodeId: ws.id, request }))
      .rejects.toThrow("fixture boundary");
    expect(dispatch.mock.calls[0]![0].cwd).toBe(expected);
    expect(readDiffStat).not.toHaveBeenCalled();

    const drain = vi.spyOn(runtime.coordinator, "drain").mockResolvedValue({ dispatched: [], failed: null, remaining: 1 });
    runtime.queue.enqueue(ws.id, request, 3);
    await runtime.drainWorkstream(snapshot, ws.id, 4);
    expect(drain.mock.calls[0]![0].cwd).toBe(expected);
    expect(readDiffStat).not.toHaveBeenCalled();

    // The worker's own checkout is the only valid source of the queued diff.
    worker.key = "codex:session";
    await runtime.drainWorkstream(snapshot, ws.id, 5);
    expect(readDiffStat.mock.calls).toEqual([["/worker"]]);
    expect(drain.mock.calls[1]![0].slots[0]?.lastDiffStat).toBe("diff from /worker");
  } finally { registry.close(); }
});
