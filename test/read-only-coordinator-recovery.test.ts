import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { sendIdeaToCoordinator } from "./legacyActions.ts";
import { reachOf, sendMessage, whoAmI } from "../server/actions.ts";
import { createDispatchRuntime } from "../server/dispatch.ts";
import { applyReadOnlyCoordinators } from "./legacyProjection.ts";
import { SETTLE_MS, workerChanges } from "../server/health.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys } from "../server/snapshot.ts";
import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import { IdeaInspector, IdeaMap } from "../web/src/IdeaMap.tsx";
import { herdrView, view } from "./helpers.ts";

const now = 1_800_000_000_000;
const workerPane = "w1:p2";
const coordinatorPane = "w1:p1";
const registries: Registry[] = [];
afterEach(() => { for (const registry of registries.splice(0)) registry.close(); });

function world() {
  const registry = new Registry(":memory:");
  registries.push(registry);
  const raw = [
    view({ key: "codex-app:main", source: "codex-app" }),
    herdrView(coordinatorPane, "codex", "coord-session"),
    herdrView(workerPane, "claude", "worker-session"),
  ];
  const rows = registry.reconcile(raw, now, true);
  const finalized = finalizeKeys(raw, rows);
  const agents = applyRegistry(finalized.views, finalized.rows);
  const main = agents.find(a => a.source === "codex-app")!;
  const coordinator = agents.find(a => a.herdr?.paneId === coordinatorPane)!;
  const worker = agents.find(a => a.herdr?.paneId === workerPane)!;
  const { id, name } = registry.createWorkstream("Agent Manager", main.id, now);
  registry.setCoordinator(id, coordinator.id);
  const ws: WorkstreamView = { id, name, mainId: main.id, threadIds: [], coordinatorId: coordinator.id };
  const projected = applyReadOnlyCoordinators(agents, new Map([
    [coordinator.id, { pane: coordinatorPane, reason: "This conversation is open in another app" }],
  ]));
  return { registry, main, ws, worker, agents: projected, coordinator: projected.find(a => a.id === coordinator.id)! };
}

it("hides Start coordinator on the card when a live pane has been projected as stopped", () => {
  const { ws, agents, coordinator } = world();
  expect(coordinator).toMatchObject({ status: "stopped", location: { kind: "herdr", paneId: coordinatorPane } });
  expect(coordinator.stopped).toBeUndefined();
  const props = {
    ws, members: agents, allAgents: agents, workstreams: [ws], ideas: [], rootFinding: null,
    now, flash: () => {}, renderOpen: () => null,
  };
  // The map, and the details of Main.
  const card = renderToStaticMarkup(createElement(IdeaMap, {
    ...props, overview: { cards: new Map(), expanded: false, onExpandedChange: () => {}, column: { title: ws.name, tools: null, fixed: true } },
  })) + renderToStaticMarkup(createElement(IdeaInspector, { ...props, nodeId: ws.id }));
  expect(card).toContain("Agent Manager");
  expect(card).toContain("Main (the root&#x27;s agent)");
  expect(card).not.toMatch(/<button[^>]*>Start coordinator<\/button>/);
  expect(card).not.toContain("is read-only");
  expect(card).not.toContain("Rotate coordinator");
});

it("rejects ordinary messages and idea starts before pane transport and reports no prompt route", async () => {
  const { registry, main, ws, coordinator, agents } = world();
  const prompt = vi.fn(async () => {});
  const ctx = { registry, agents, parentOf: new Map(), workstreams: [ws], now: () => now, prompt };
  const message = await sendMessage(ctx, { from: main.id, to: coordinatorPane, text: "Check the reviews" });
  expect(message).toMatchObject({ outcome: "error", error: expect.stringContaining("read-only") });
  expect(await sendIdeaToCoordinator(ctx, ws.id)).toMatchObject({ outcome: "error" });
  expect(prompt).not.toHaveBeenCalled();
  expect(reachOf(coordinator)).toMatchObject({ via: "none" });
  expect(whoAmI(ctx, main.id)).not.toHaveProperty("coordinator");
});

it("a finishing worker caches its handoff and runs the queued successor while the coordinator is read-only", async () => {
  const { registry, ws, worker, agents, coordinator } = world();
  worker.ideaId = ws.id;
  worker.ideaLabel = "first";
  worker.status = "working";
  registry.markDispatched(worker.id, ws.id, "first", "First brief", now);
  registry.recordStatuses([worker], now);
  const s: Snapshot = { generatedAt: now, agents, health: [], workstreams: [ws] };
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const runtime = createDispatchRuntime({
    registry, getSnapshot: () => s, cap: 1, now: () => s.generatedAt,
    refresh: async () => {}, scheduleRefresh: () => {}, alertMain: async () => {}, readDiffStat: async () => "",
    herdr: {
      listWorkspaces: vi.fn(), createWorkspace: vi.fn(), listTabs: vi.fn(), createTab: vi.fn(),
      listPanes: vi.fn(), splitTargetPane: vi.fn(), startAgent: vi.fn(),
      promptAgent: prompt, readAgent: async () => "Completed the first brief",
      getAgent: async () => ({
        pane_id: workerPane, agent: "claude", agent_session: { value: "worker-session" },
        agent_status: "idle", tab_id: "w1:t1", workspace_id: "w1", focused: false,
      }),
    },
  });
  const queued = await runtime.dispatchFromAction({
    actor: coordinator, workstream: ws, nodeId: ws.id,
    request: { idea: ws.id, label: "second", followUp: "first", brief: "Continue the work", kind: "claude" },
  });
  expect(queued).toMatchObject({ queued: true });

  const working = workerChanges(new Map(), agents, [ws], [], now);
  worker.status = "idle";
  registry.recordStatuses([worker], now + 1);
  const idle = workerChanges(working.memo, agents, [ws], [], now + 1);
  s.generatedAt = now + 1 + SETTLE_MS;
  const finished = workerChanges(idle.memo, agents, [ws], [], s.generatedAt);
  for (const [wsId, events] of finished.events) {
    await runtime.onWorkerTurnEvents(s, wsId, events, s.generatedAt);
  }

  expect(runtime.queue.size(ws.id)).toBe(0);
  expect(prompt.mock.calls).toEqual([[workerPane, expect.stringContaining("Continue the work"), undefined]]);
  expect(await runtime.buildWorkstreamSlots(s, ws.id)).toMatchObject([
    { agentId: worker.id, lastSummary: "Completed the first brief" },
  ]);
});
