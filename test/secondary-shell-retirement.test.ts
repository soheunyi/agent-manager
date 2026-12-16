import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./idleWorkerFixture.ts";
import { DispatchRuntime } from "../server/dispatch/runtime.ts";
import type { WorkerLaunch } from "../server/codexWorkerAccounts/fresh.ts";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const w = fixture(1);
  const panes = new Map([["original", "user-shell"]]);
  const ws = w.ws.id;
  let count = 0;
  let program = "zsh";
  let afterInspection = () => {};
  const close = vi.fn(async (pane: string) => { panes.delete(pane); });
  const getPane = async (pane: string) => panes.has(pane) ? {
    pane_id: pane, terminal_id: panes.get(pane), agent: w.occupants.get(pane)?.agent ?? null, focused: false,
  } : null;
  Object.assign(w.herdr, {
    closeRetiredShell: close, getPane,
    listPanes: async () => Array.from(panes.keys(), pane_id => ({
      pane_id, tab_id: "workers", agent: w.occupants.get(pane_id)?.agent ?? null,
    })),
    splitTargetPane: async () => {
      const pane_id = "p" + ++count;
      panes.set(pane_id, "terminal-" + count);
      return { pane_id, terminal_id: panes.get(pane_id) };
    },
    getPaneProcessInfo: async (pane_id: string) => {
      afterInspection();
      return { pane_id, foreground_processes: [{ pid: 100, name: program }] };
    },
  });
  const start = w.startAgent.getMockImplementation()!;
  w.startAgent.mockImplementation(async (pane, name, kind) => {
    await start(pane, name, kind);
    w.occupants.get(pane)!.agent_session = { value: "session-" + count, source: "herdr:codex" };
    w.screens.set(pane, "› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
  });
  w.snapshot.usage![0]!.provider = "codex";
  async function job() {
    const launch: WorkerLaunch = { key: "second", session: "session-" + (count + 1), home: "/fake/second" };
    const result = await w.runtime.coordinator.dispatchLocal(ws, async () => ({
      workstreamId: ws, workspaceName: w.ws.name, slots: [], now: w.snapshot.generatedAt,
      usage: w.snapshot.usage!, cap: 1,
      request: { idea: w.idea.id, label: launch.session, brief: "test", kind: "codex" },
      local: {
        attemptId: "job-" + launch.session, check() {}, decision() {}, excluded: new Set(),
        quota: { launch: async () => launch, usage: w.snapshot.usage!, release() {} },
        prompt: async (_agent, _session, _pane, _kind, text, assign, send) => { await assign(); await send(text); },
      },
    }));
    if (result?.status !== "dispatched" || !result.agentId) throw Error("fixture failed to dispatch");
    w.occupants.get(result.paneId)!.agent_status = "done";
    const agent = result.agentId;
    return (runtime = w.runtime) => runtime.retireSecond(result.paneId, agent, launch.session, () => true);
  }
  async function reservations() {
    await w.refresh();
    await w.runtime.buildWorkstreamSlots(w.snapshot, ws);
    return w.runtime.coordinator.reservations(ws);
  }
  return { w, panes, close, job, reservations, busy: () => { program = "vim"; },
    replace: () => { afterInspection = () => { panes.set("p1", "replacement"); }; } };
}

it("closes only the two fresh secondary shells after two consecutive jobs", async () => {
  const h = setup();
  for (const id of ["p1", "p2"]) {
    const retire = await h.job();
    expect([...h.panes.keys()]).toEqual(["original", id]);
    await retire();
    expect(await h.reservations()).toHaveLength(0);
    expect([...h.panes.keys()]).toEqual(["original"]);
  }
  expect(h.close.mock.calls.map(([id]) => id)).toEqual(["p1", "p2"]);
});

it("retains the pane and reservation on uncertain exit even when the CLI label vanishes", async () => {
  const h = setup();
  const retire = await h.job();
  h.w.resetPaneToShell.mockImplementationOnce(async pane => {
    h.w.occupants.delete(pane);
    throw Error("exit timeout");
  });
  await expect(retire()).rejects.toThrow("exit timeout");
  expect(await h.reservations()).toMatchObject([{ pane: "p1", accountKey: "second" }]);
  expect(h.panes.has("p1")).toBe(true);
  expect(h.close).not.toHaveBeenCalled();
});

it.each(["busy", "replacement", "restart"])("leaves an unverified shell alone after %s", async reason => {
  const h = setup();
  const retire = await h.job();
  if (reason === "busy") h.busy();
  if (reason === "replacement") h.replace();
  const w = h.w;
  await retire(reason === "restart" ? new DispatchRuntime({
    registry: w.registry, herdr: w.herdr, getSnapshot: () => w.snapshot, refresh: w.refresh,
    scheduleRefresh: vi.fn(), alertMain: async () => {},
  }) : w.runtime);
  expect(h.panes.has("p1")).toBe(true);
  expect(h.close).not.toHaveBeenCalled();
});

it("forgets only a confirmed missing secondary pane and permits an unrelated recycled ID", async () => {
  const h = setup();
  const { w, panes, close } = h;
  const retire = await h.job();
  const worker = w.registry.liveByPane("p1")!;
  h.busy(); // The CLI exits, but another foreground process prevents closing the pane.
  await retire();
  await w.refresh();
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.registry.secondaryWorkerPanes()).toEqual(["p1"]);
  panes.delete("p1");
  vi.spyOn(w.herdr, "listPanes").mockRejectedValueOnce(Error("inventory unavailable"));
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.registry.secondaryWorkerPanes()).toEqual(["p1"]);
  await w.runtime.onRecoveryRefresh(w.snapshot);
  expect(w.registry.secondaryWorkerPanes()).toEqual([]);
  expect(w.runtime.coordinator.reservations(w.ws.id)).toHaveLength(0);
  expect(w.registry.codexWorkerAccount(worker.id, "session-1")).toBe("second");

  panes.clear();
  panes.set("p1", "unrelated");
  const restarted = new DispatchRuntime({
    registry: w.registry, herdr: w.herdr, getSnapshot: () => w.snapshot, refresh: w.refresh,
    scheduleRefresh: vi.fn(), alertMain: async () => {},
  });
  for (const runtime of [w.runtime, restarted]) {
    const shell = await runtime.coordinator.executor.splitWorkerPane({
      workstreamId: w.ws.id, workspaceName: w.ws.name, tabLabel: "workers",
    });
    expect(shell).toMatchObject({ paneId: "p1" });
    if (typeof shell !== "string") shell.onUnusedShell?.();
  }
  expect(close).not.toHaveBeenCalled();
});
