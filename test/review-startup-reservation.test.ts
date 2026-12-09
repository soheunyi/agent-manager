// A worker can be bound and observed idle before the prompt is submitted.
// Back-to-back reviews must not interpret that snapshot as a completed review.
import { expect, it, vi } from "vitest";
import { createDispatchRuntime, type DispatchRuntimeHerdr } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

it("holds startup-idle reservations across back-to-back review dispatches and releases a finished turn", async () => {
  const registry = new Registry(":memory:");
  try {
    let now = 100;
    const ws = registry.createWorkstream("Project", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const snapshot: Snapshot = { generatedAt: now, agents: [], health: [], workstreams: [workstream],
      usage: [{ provider: "claude", plan: null, headroom: 70, updatedAt: now, stale: false, note: null, windows: [] }] };
    const panes = ["p1", "p2"];
    const live = new Map<string, AgentView>();
    const refresh = async () => {
      const views = [...live.values()];
      const rows = registry.reconcile(views, now, true);
      snapshot.agents = views.map(v => ({ ...v, id: rows.get(v.key)!.id }));
      snapshot.generatedAt = now;
      registry.recordStatuses(snapshot.agents, now);
    };
    const promptAgent = vi.fn(async () => {});
    const resetPaneToShell = vi.fn(async () => {});
    const runtime = createDispatchRuntime({
      registry, cap: 2, bindAttempts: 1, now: () => now, getSnapshot: () => snapshot,
      refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w1", label: ws.name }],
        listTabs: async () => [{ workspace_id: "w1", tab_id: "workers", label: "workers" }],
        listPanes: async () => panes.map(p => ({ pane_id: p, tab_id: "workers", agent: live.get(p)?.kind ?? null })),
        startAgent: async (pane: string) => { now += 10; live.set(pane, herdrView(pane, "claude", "session-" + now)); },
        waitForAgentReady: async () => { now += 10; },
        getAgent: async (p: string) => ({ agent: "claude", agent_status: "idle", agent_session: { value: live.get(p)?.herdr?.agentSession } }),
        resetPaneToShell, promptAgent,
      } as unknown as DispatchRuntimeHerdr,
    });
    const run = (n: number) => runtime.dispatchFromAction({ actor: herdrView("coordinator", "codex"), workstream, nodeId: ws.id,
      request: { idea: ws.id, label: "review-pr-" + n, brief: "Review this PR", reviewAuthor: "codex" } });
    await expect(run(1)).resolves.toMatchObject({ decision: "new-slot", pane: "p1" });
    await expect(run(2)).resolves.toMatchObject({ decision: "new-slot", pane: "p2" });
    await expect(run(3)).rejects.toMatchObject({ code: "review_deferred" });
    expect(resetPaneToShell).not.toHaveBeenCalled();

    // The first real turn ends between dispatches; its pane can now serve a fresh session.
    for (const status of ["working", "idle"] as const) {
      now += 10;
      live.get("p1")!.status = status;
      await refresh();
    }
    await expect(run(3)).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    await expect(run(4)).rejects.toMatchObject({ code: "review_deferred" });
    expect(resetPaneToShell).toHaveBeenCalledTimes(1);
    expect(promptAgent).toHaveBeenCalledTimes(3);
  } finally {
    registry.close();
  }
});
