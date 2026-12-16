import { afterEach, expect, it, vi } from "vitest";
import { LocalCodexWorkers } from "../server/codexWorkerAccounts/routing.ts";
import { DispatchCoordinator, createDispatchRuntime, type DispatchExecutor, type DispatchRuntimeHerdr,
  type DispatchSlot, type DispatchRunInput } from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, ProviderUsage, Snapshot } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const now = Date.now();
const usage: ProviderUsage = { provider: "codex", plan: null, updatedAt: now, stale: false,
  windows: [], headroom: 75, note: null };
const unavailable = { ...usage, authError: "signed out" };
const slots: DispatchSlot[] = [{ pane: "old", agentId: "original", sessionId: "first", accountKey: "primary",
  kind: "codex", state: "idle", idleSince: now - 1000 }];
const input: DispatchRunInput = { workstreamId: "ws", slots, usage: [usage], cap: 1, now,
  request: { idea: "ws", label: "worker", brief: "run", kind: "codex" } };
const snapshot: Snapshot = { agents: [], generatedAt: now, health: [], usage: [usage] };

function fixture() {
  const workers = new LocalCodexWorkers("/fixture", async () => null);
  vi.spyOn(workers, "account").mockImplementation(id => id === "second" ? "second" : id === "first" ? "primary" : undefined);
  workers.refresh(unavailable, usage, [], now);
  const executor: DispatchExecutor = {
    codexWorkers: workers, splitWorkerPane: vi.fn(async () => "fresh"), assign: vi.fn(), prompt: vi.fn(),
    startInPane: vi.fn(async start => ({ paneId: start.paneId, agentId: "replacement", sessionId: "second",
      accountKey: start.accountKey })),
  };
  return { workers, executor, coordinator: new DispatchCoordinator(executor) };
}
afterEach(() => vi.restoreAllMocks());

it.each(["bound", "failed"])("keeps a %s relocated reservation through stale snapshots", async state => {
  const { executor, coordinator } = fixture();
  executor.startInPane = async start => {
    expect(start.replaceExisting).toBe(true);
    start.relocate!.allocated("new");
    if (state === "failed") throw Error("uncertain start");
    return { paneId: "new", agentId: "replacement", sessionId: "second", accountKey: "second" };
  };
  const result = coordinator.dispatch(input);
  if (state === "failed") await expect(result).rejects.toThrow("uncertain start");
  else await expect(result).resolves.toMatchObject({ paneId: "new" });
  expect(coordinator.reservations()).toMatchObject([{ pane: "new", baseline: null,
    observedInSnapshot: false, status: state === "failed" ? "failed_occupied" : "busy", accountKey: "second" }]);
  for (const stale of [[], slots, [...slots, { pane: "new", agentId: "previous", state: "stopped", idleSince: null }]]) {
    const available = coordinator.reconcile("ws", stale);
    expect(available.map(s => s.pane)).toEqual(["new"]);
    expect(available[0]?.accountKey).toBe("second");
  }
  await expect(coordinator.dispatch(input)).resolves.toMatchObject({ status: "queued" });
  expect(executor.splitWorkerPane).not.toHaveBeenCalled();
});

it("queues an immediate follow-up against the verified reservation before the new pane appears", async () => {
  const { coordinator } = fixture();
  const fresh = { ...input, slots: [] };
  await coordinator.dispatch(fresh);
  await expect(coordinator.dispatch({ ...fresh, request: { ...input.request, followUp: "replacement" } }))
    .resolves.toMatchObject({ status: "queued", queued: { codexOrigin: {
      agentId: "replacement", sessionId: "second", accountKey: "second" } } });
});

it.each(["claude", "agy"])("permits an explicit %s handoff despite an unverified Codex account", async kind => {
  const { executor, coordinator } = fixture();
  const unverified = [{ ...slots[0]!, accountKey: undefined }];
  await coordinator.dispatch({ ...input, slots: unverified, request: { ...input.request, kind, followUp: "old" },
    usage: [unavailable, { ...usage, provider: kind as "claude" | "agy" }] });
  expect(executor.startInPane).toHaveBeenCalledWith(expect.objectContaining({ kind }));
  expect(vi.mocked(executor.startInPane).mock.calls[0]![0].accountKey).toBeUndefined();
});

it("drains an explicit queued handoff after the original account signs out", async () => {
  const { coordinator, workers, executor } = fixture();
  workers.refresh(usage, usage, [], now);
  const waiting = { ...input, slots: [{ ...slots[0]!, state: "working" }],
    usage: [usage, { ...usage, provider: "claude" as const }],
    request: { ...input.request, kind: "claude", followUp: "original" } };
  expect(await coordinator.dispatch(waiting)).toMatchObject({ status: "queued" });
  expect(coordinator.queue.peek("ws")?.codexOrigin).toBeUndefined();
  workers.refresh(unavailable, usage, [], now);
  expect((await coordinator.drain({ ...waiting, slots: [] })).remaining).toBe(0);
  expect(executor.startInPane).toHaveBeenCalledWith(expect.objectContaining({ kind: "claude" }));
});

it("wakes a queued restore only for sign-in on its original account", async () => {
  const { workers } = fixture();
  const registry = new Registry(":memory:");
  try {
    const runtime = createDispatchRuntime({ registry, codexWorkers: workers, getSnapshot: () => snapshot,
      herdr: {} as DispatchRuntimeHerdr, refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn() });
    const coordinator = runtime.coordinator;
    coordinator.executor.verifyRestore = vi.fn();
    const restore = { ...input.request, followUp: "second",
      restore: { kind: "codex" as const, agentId: "stopped", sessionId: "second" } };
    await coordinator.dispatch({ ...input, request: restore });
    workers.refresh(usage, unavailable, [], now);
    await coordinator.drain({ ...input, slots: [] });
    expect(runtime.queuedDispatches("ws")[0]?.reason).toBe("waiting for codex sign-in");
    const drain = vi.spyOn(runtime, "drainWorkstream").mockResolvedValue({ remaining: 1, dispatched: [], failed: null });
    await runtime.onRecoveryRefresh(snapshot);
    expect(drain).not.toHaveBeenCalled();
    workers.refresh(unavailable, usage, [], now);
    await runtime.onRecoveryRefresh({ ...snapshot, usage: [unavailable] });
    expect(drain).toHaveBeenCalledOnce();
  } finally { registry.close(); }
});

it("moves a non-Codex replacement out of a secondary shell, then reuses only the neutral terminal", async () => {
  const { workers } = fixture();
  const registry = new Registry(":memory:");
  const panes = [{ pane_id: "anchor", terminal_id: "T0", agent: "agy", tab_id: "workers" }];
  const split = vi.fn(async () => {
    const pane = { pane_id: "p" + panes.length, terminal_id: "T" + panes.length, agent: "", tab_id: "workers" };
    panes.push(pane);
    return pane;
  });
  const herdr = {
    listWorkspaces: async () => [{ workspace_id: "w" }], listTabs: async () => [{ workspace_id: "w", tab_id: "workers", label: "workers" }],
    listPanes: async () => panes, splitTargetPane: split, getPane: async (id: string) => panes.find(p => p.pane_id === id),
    startAgent: vi.fn(), waitForAgentReady: vi.fn(), resetPaneToShell: vi.fn(),
  } as unknown as DispatchRuntimeHerdr;
  const s: Snapshot = { ...snapshot, agents: [] };
  const live: AgentView = { ...herdrView("p2", "claude", "s"), id: "current" };
  const runtime = createDispatchRuntime({ registry, codexWorkers: workers, herdr, getSnapshot: () => s, bindAttempts: 1,
    refresh: async () => { s.agents = [live]; }, scheduleRefresh: vi.fn(), alertMain: vi.fn() });
  try {
    const executor = runtime.coordinator.executor;
    const allocation = { workstreamId: "ws", workspaceId: "w", tabLabel: "workers" };
    const shell = await executor.splitWorkerPane({ ...allocation, accountKey: "second" });
    expect(shell).toMatchObject({ paneId: "p1" });
    const allocated = vi.fn();
    const binding = await executor.startInPane({ ...allocation, accountKey: undefined, replaceExisting: true, name: "worker",
      kind: "claude", paneId: "p1", args: [], model: null, ideaId: "ws", label: "worker", provenance: "dispatch",
      relocate: { workspaceId: "w", allocated } });
    expect(allocated).toHaveBeenCalledWith("p2");
    expect(binding?.paneId).toBe("p2");
    expect(split).toHaveBeenCalledTimes(2);
    expect(herdr.startAgent).toHaveBeenCalledWith("p2", expect.any(String), "claude", expect.any(Array), undefined);
    // The old secondary terminal remains free while the neutral terminal is still claimed.
    expect(await executor.splitWorkerPane(allocation)).toMatchObject({ paneId: "p3" });
  } finally { registry.close(); }
});
