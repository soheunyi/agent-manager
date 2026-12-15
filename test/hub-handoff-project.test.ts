import { expect, it, vi } from "vitest";
import { createDispatchRuntime } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import type { Snapshot } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

it.each(["local", "missing", "relative", "other machine"])(
  "attributes a finished worker's Git summary only to its own local project (%s)", async kind => {
    const registry = new Registry(":memory:");
    try {
      const main = view({ id: "main", key: "codex-app:main", projects: ["/main-checkout"] });
      const worker = herdrView("w1:p1", "codex", "session");
      worker.id = "worker";
      worker.dispatch = { by: "server", at: 1 };
      worker.projects = kind === "missing" ? [] : [kind === "relative" ? "task" : "/task"];
      if (kind === "other machine") worker.key = machineKey("hub", worker.key);
      const snapshot: Snapshot = {
        agents: [main, worker], generatedAt: 1, health: [],
        workstreams: [{ id: "ws", name: "Example", mainId: main.id, threadIds: [main.id] }],
      };
      const readDiffStat = vi.fn(async () => "one changed file");
      const runtime = createDispatchRuntime({
        registry, readDiffStat, getSnapshot: () => snapshot,
        refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(),
        herdr: {
          listWorkspaces: vi.fn(), listTabs: vi.fn(), listPanes: async () => [],
          createWorkspace: vi.fn(), createTab: vi.fn(), splitTargetPane: vi.fn(),
          getAgent: vi.fn(), startAgent: vi.fn(), promptAgent: vi.fn(), readAgent: vi.fn(),
        },
      });
      await runtime.onWorkerTurnEvents(snapshot, "ws", [
        { ref: "w1:p1", kind: "finished", label: null, idea: null, status: "done" },
      ], 2, new Map([["w1:p1", "Synthetic summary"]]));
      expect(readDiffStat.mock.calls).toEqual(kind === "local" ? [["/task"]] : []);

      // A later follow-up may need to reconstruct a missing diff. Exercise
      // the request path up to the point where the fake coordinator takes over.
      readDiffStat.mockClear();
      const ws = snapshot.workstreams![0]!;
      if (kind === "other machine") main.key = machineKey("hub", main.key);
      vi.spyOn(runtime, "buildWorkstreamSlots").mockResolvedValue([{
        pane: "w1:p1", agentId: worker.id, state: "done", idleSince: 2, pendingUserInput: false,
      }]);
      const dispatch = vi.spyOn(runtime.coordinator, "dispatch").mockRejectedValue(new Error("test boundary"));
      await expect(runtime.dispatchFromAction({
        actor: main, workstream: ws, nodeId: ws.id,
        request: { label: "demo", idea: ws.id, brief: "synthetic", followUp: worker.id },
      })).rejects.toThrow("test boundary");
      expect(readDiffStat.mock.calls).toEqual(kind === "local" ? [["/task"]] : []);
      expect(dispatch.mock.calls[0]?.[0].cwd).toBe(kind === "other machine" ? null : "/main-checkout");
    } finally { registry.close(); }
  },
);
