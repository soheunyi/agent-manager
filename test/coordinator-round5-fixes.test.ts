import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureCoordinatorSession, replaceCoordinatorSession, stillOwnsPreviousSession } from "../server/coordinatorHandoff.ts";
import { coordinatorPane, coordinatorPaneOccupant, placeAndStartCoordinator, previousCoordinatorOf, type CoordinatorPaneOps } from "../server/coordinatorPlacement.ts";
import { restoreAndRebindCoordinator, type RestoreAfterFailedRotationOps } from "../server/coordinatorRestore.ts";
import { foregroundProgramNames, HerdrError, type HerdrAgent, type HerdrPane, type HerdrProcessInfo } from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import { compactEnv } from "../server/roleDefaults.ts";
import { herdrAgentToView } from "../server/snapshot.ts";
import { Following } from "../web/src/Following.tsx";
import { view } from "./helpers.ts";

const paneId = "w1:p2";
const name = "coord-demo";
const sid = "thread-a";
const names = new Map([[sid, "Thread A"], ["thread-b", "Thread B"]]);
const agent: HerdrAgent = {
  pane_id: paneId, workspace_id: "w1", tab_id: "coordinator-tab", focused: false,
  agent: "codex", agent_status: "idle", name, terminal_title_stripped: "Thread A | repo", agent_session: null,
};
const raw = herdrAgentToView(agent);
const current = { ...raw, id: "old-row", session: { product: "codex", id: sid } };
const previous = captureCoordinatorSession(current, "Demo", names, [current]);

function rotation(identity = previous) {
  let occupant: HerdrAgent | null = { ...agent, name: identity.name };
  let binding = current.id;
  const pane = (): HerdrPane => ({
    ...agent, terminal_id: "terminal", agent: occupant?.agent ?? null,
    terminal_title_stripped: occupant?.terminal_title_stripped ?? null,
  });
  const getPane = vi.fn(async () => pane());
  const sendText = vi.fn(async () => {});
  const sendKeys = vi.fn(async () => { occupant = null; });
  const startAgent = vi.fn(async (_pane: string, resumedName: string) => { occupant = { ...agent, name: resumedName }; });
  const restoreOps: RestoreAfterFailedRotationOps = {
    getAgent: async () => occupant,
    foregroundPrograms: async () => [occupant?.agent ?? "-zsh"],
    startAgent,
    waitReady: async () => {},
    getCoordinatorId: () => binding,
    refresh: async () => occupant ? [{ ...herdrAgentToView(occupant), id: "resumed-row", session: current.session }] : [],
    setCoordinator: (id) => { binding = id; },
  };
  const recover = vi.fn(async (identity: typeof previous) => (await restoreAndRebindCoordinator(restoreOps, identity)).note);
  const replace = vi.fn(async () => {});
  const run = () => replaceCoordinatorSession(identity, {
    listAgents: async () => occupant ? [occupant] : [],
    codexNames: () => names, ownsPrevious: () => binding === current.id, replace, recover,
    resetOptions: {
      getPane, sendPaneText: sendText, sendPaneKeys: sendKeys,
      getPaneProcessInfo: async () => ({
        pane_id: paneId, foreground_processes: [{ pid: occupant ? 20 : 10, name: occupant?.agent ?? "zsh" }],
      }),
    },
  });
  return { run, pane, getPane, sendText, sendKeys, startAgent, recover, replace, restoreOps,
    setOccupant: (value: HerdrAgent | null) => { occupant = value; }, binding: () => binding };
}

describe("rotation keeps the verified thread through exit and recovery", () => {
  it.each(["before /exit", "before Enter"])("refuses changed title with unchanged launch name and null daemon ID %s", async (when) => {
    const r = rotation();
    const switchThread = () => r.setOccupant({ ...agent, terminal_title_stripped: "Thread B | repo" });
    if (when === "before /exit") switchThread();
    else r.sendText.mockImplementationOnce(async () => { switchThread(); });
    await expect(r.run()).rejects.toThrow(/session changed/);
    expect(r.sendText).toHaveBeenCalledTimes(when === "before /exit" ? 0 : 1);
    expect(r.sendKeys).not.toHaveBeenCalled();
    expect(r.replace).not.toHaveBeenCalled();
    expect(r.startAgent).not.toHaveBeenCalled();
  });

  it("rejects a change visible only in pane.get", async () => {
    const r = rotation();
    r.getPane.mockResolvedValueOnce({ ...r.pane(), terminal_title_stripped: "Thread B | repo" });
    await expect(r.run()).rejects.toThrow(/title changed/);
    expect(r.sendText).not.toHaveBeenCalled();
  });

  it.each(["exit write", "Enter acknowledgement", "post-Enter pane read", "fresh launch"])("restores and rebinds after a failed %s", async (failure) => {
    const r = rotation();
    const failAfterExit = async () => {
      r.setOccupant(null);
      throw new HerdrError("timeout", failure);
    };
    if (failure === "exit write") r.sendText.mockImplementationOnce(failAfterExit);
    if (failure === "Enter acknowledgement") r.sendKeys.mockImplementationOnce(failAfterExit);
    if (failure === "post-Enter pane read") {
      r.sendKeys.mockImplementationOnce(async () => {
        r.setOccupant(null);
        r.getPane.mockRejectedValueOnce(new HerdrError("timeout", failure));
      });
    }
    if (failure === "fresh launch") r.replace.mockImplementationOnce(failAfterExit);
    await expect(r.run()).rejects.toThrow(/resumed the previous codex session thread-a/);
    expect(r.recover).toHaveBeenCalledExactlyOnceWith(previous);
    expect(r.startAgent).toHaveBeenCalledExactlyOnceWith(paneId, name, "codex", ["resume", sid]);
    expect(r.binding()).toBe("resumed-row");
  });

  it.each([name, null])("allows an exiting coordinator named %s to disappear after a lost acknowledgement", async (observedName) => {
    const r = rotation({ ...previous, name: observedName });
    r.sendKeys.mockRejectedValueOnce(new HerdrError("timeout", "Enter acknowledgement"));
    r.restoreOps.pause = async () => r.setOccupant(null);
    await expect(r.run()).rejects.toThrow(/resumed the previous codex session thread-a/);
    expect(r.startAgent).toHaveBeenCalledTimes(1);
  });

  it("checks the bound row's pane, name and session again before resuming", () => {
    const reg = new Registry(":memory:");
    try {
      const row = reg.reconcile([raw], 100, true, { codexNames: names }).get(raw.key)!;
      const identity = { ...previous, previousId: row.id };
      expect(stillOwnsPreviousSession(identity, row)).toBe(true);
      for (const change of [{ pane_id: "other" }, { title: "wrk-another" }, { agent_session: "thread-b" }]) {
        expect(stillOwnsPreviousSession(identity, { ...row, ...change })).toBe(false);
      }
    } finally { reg.close(); }
  });

  it.each([
    { pane_id: paneId, foreground_processes: [{ pid: 15, name: "vim" }] },
    { pane_id: paneId },
    { pane_id: paneId, foreground_processes: [] },
  ] satisfies HerdrProcessInfo[])("requires positive evidence of an idle shell for recovery: %j", async (info) => {
    const r = rotation();
    r.setOccupant(null);
    r.restoreOps.foregroundPrograms = async () => foregroundProgramNames(info);
    const result = await restoreAndRebindCoordinator(r.restoreOps, previous);
    expect(result.restored).toBe(false);
    expect(r.startAgent).not.toHaveBeenCalled();
  });
});

const legacyPane = { pane_id: "w1:p1", tab_id: "legacy-tab", agent: null, cwd: "/repo" };
const coordPane = { ...legacyPane, pane_id: paneId, tab_id: agent.tab_id };
const placement = { workspaceId: "w1", workspaceName: "Demo", cwd: "/repo", baseName: name, env: {} };
function paneOps(): CoordinatorPaneOps {
  return {
    listWorkspaces: async () => [{ workspace_id: "w1" }],
    listTabs: async () => [{ tab_id: agent.tab_id, workspace_id: "w1", label: "coordinator" }],
    listPanes: async () => [legacyPane, coordPane],
    getAgent: async () => null, foregroundPrograms: async () => ["-zsh"],
    createTab: async () => { throw Error("unexpected tab"); },
    createWorkspacePane: async () => { throw Error("unexpected workspace"); },
    splitTargetPane: async () => ({ pane_id: "new-shell" }),
  };
}
function stopped(pane: string, title: string) {
  return view({ key: "stopped", id: current.id, source: "herdr", kind: "codex", title, status: "stopped",
    stopped: { paneId: pane, agentSession: sid, stoppedAt: 10 } });
}

describe("ordinary Start after coordinator replacement", () => {
  it("moves, stops and starts again while both terminals still hold their launch names", async () => {
    const holders = new Map([[legacyPane.pane_id, name]]);
    const ops = { ...paneOps(),
      startAgent: async (pane: string, candidate: string) => {
        for (const [holder, held] of holders) if (held === candidate) {
          throw new HerdrError("agent_name_taken", `already used; candidates: pane_id=${holder}`);
        }
        holders.set(pane, candidate);
      },
    };
    const start = (old: ReturnType<typeof stopped>) =>
      placeAndStartCoordinator(ops, { ...placement, previous: previousCoordinatorOf(old), kind: "codex" });
    const moved = await start(stopped(legacyPane.pane_id, name));
    expect(moved).toMatchObject({ pane: paneId, name: "coord-demo-r1" });
    const restarted = await start(stopped(moved.pane, moved.name));
    expect(restarted).toMatchObject({ pane: paneId, name: "coord-demo-r2" });
    expect(holders.get(legacyPane.pane_id)).toBe(name);
  });

  it("uses the worker's pane-verified Codex identity when the daemon leaks the coordinator ID", async () => {
    const ops = paneOps();
    const worker = { ...agent, pane_id: legacyPane.pane_id, name: "wrk-analysis",
      terminal_title_stripped: "Thread B | repo", agent_session: { value: sid } };
    ops.getAgent = async (pane) => coordinatorPaneOccupant(pane, [worker], names);
    const input = { ...placement, previous: previousCoordinatorOf(stopped(legacyPane.pane_id, name)) };
    expect(await coordinatorPane(ops, input)).toMatchObject({ pane: paneId });
    worker.terminal_title_stripped = "Thread A | repo";
    await expect(coordinatorPane(ops, input)).rejects.toThrow(/previous coordinator still runs/);
  });

  it("allocates a fresh agy shell when compactAt is removed and the old override is present or unknown", async () => {
    const ops = paneOps();
    const input = { ...placement, kind: "agy", previous: { pane: paneId, kind: "agy", name, session: sid } };
    for (const actual of [compactEnv("agy", 180000), null, {}]) {
      ops.paneEnv = async () => actual;
      const pick = await coordinatorPane(ops, { ...input, env: compactEnv("agy", undefined) });
      expect(pick.pane).toBe(actual && !Object.keys(actual).length ? paneId : "new-shell");
    }
  });
});

afterEach(() => vi.unstubAllGlobals());
it("renders Codex as the replacement provider in Following after another agent takes the stopped coordinator's pane", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "am-following-open" ? '["ws:demo"]' : null });
  const worker = { ...raw, id: "worker", key: "wrk", kind: "claude" };
  const main = view({ key: "main", id: "main" });
  const ws = { id: "demo", name: "Demo", mainId: main.id, threadIds: [main.id], coordinatorId: current.id, orchestratorId: current.id };
  const html = renderToStaticMarkup(createElement(Following, {
    agents: [main, stopped(paneId, name), worker], workstreams: [ws],
    query: "", missing: 0, unavailable: [], now: 50, ideas: [], rootFindings: {},
    renderWorker: () => null, renderOpen: () => null, renderTimeline: () => null, flash: vi.fn(),
    actions: { create: vi.fn(), rename: vi.fn(), setMain: vi.fn(), addThread: vi.fn(), removeThread: vi.fn(), remove: vi.fn() },
  }));
  expect(html).toMatch(/aria-label="Coordinator kind"[^>]*>[\s\S]*?<option value="codex" selected="">codex<\/option>/);
});
