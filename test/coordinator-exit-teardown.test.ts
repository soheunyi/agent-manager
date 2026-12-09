import { describe, expect, it, vi } from "vitest";
import { captureCoordinatorSession, replaceCoordinatorSession } from "../server/coordinatorHandoff.ts";
import { restoreAndRebindCoordinator } from "../server/coordinatorRestore.ts";
import { foregroundProgramNames, type HerdrAgent, type HerdrForegroundProcess } from "../server/herdr.ts";
import { herdrAgentToView } from "../server/snapshot.ts";

const pane = "w1:p2";
const sid = "saved-session";
const name = "coord-demo";
const agent: HerdrAgent = {
  pane_id: pane, workspace_id: "w1", tab_id: "t1", focused: false, name,
  agent: "claude", agent_status: "idle", agent_session: { value: sid },
};
const original = { ...herdrAgentToView(agent), id: "old-row" };
const previous = captureCoordinatorSession(original, "Demo", new Map(), [original]);
const cli = { pid: 41, name: "claude", argv: ["/opt/bin/claude"] };
const shell = { pid: 5, name: "-zsh" };
type Sample = HerdrForegroundProcess[] | null;

// The agent list, pane metadata and foreground process group can change on different polls.
function handoff(samples: Sample[], options: { exitOnText?: boolean; lostEnter?: boolean; paneLags?: boolean } = {}) {
  let enteredExit = false;
  let poll = 0;
  let binding = original.id;
  let listing: HerdrAgent | null = agent;
  const sample = () => enteredExit ? samples[Math.min(poll, samples.length - 1)]! : [cli, shell];
  const pause = vi.fn(async () => { poll++; });
  const getPaneProcessInfo = async () => {
    const procs = sample();
    return procs ? { pane_id: pane, foreground_processes: procs } : null;
  };
  const beginExit = () => { enteredExit = true; listing = null; };
  const keys = vi.fn(async (_pane: string, keys: string[]) => {
    if (keys.includes("enter")) {
      beginExit();
      if (options.lostEnter) throw Error("Enter acknowledgement lost");
    }
  });
  const replace = vi.fn(async () => { expect(sample()).toEqual([shell]); });
  const startAgent = vi.fn(async () => {
    expect(sample()).toEqual([shell]);
    listing = agent;
  });
  const recover = vi.fn(async () => {
    const result = await restoreAndRebindCoordinator({
      getAgent: async () => listing,
      foregroundPrograms: async () => foregroundProgramNames(await getPaneProcessInfo()),
      startAgent, waitReady: async () => {},
      getCoordinatorId: () => binding, setCoordinator: (id) => { binding = id; },
      refresh: async () => listing ? [{ ...herdrAgentToView(listing), id: "restored-row" }] : [],
      pause, maxRefreshAttempts: 5,
    }, previous);
    return result.note;
  });
  const run = () => replaceCoordinatorSession(previous, {
    listAgents: async () => listing ? [listing] : [],
    codexNames: () => new Map(), ownsPrevious: () => binding === original.id, replace, recover,
    resetOptions: {
      socketPath: "test-socket",
      getPane: async () => ({ ...agent, terminal_id: "t", agent: listing?.agent ?? (options.paneLags ? agent.agent : null) }),
      getPaneProcessInfo, now: () => poll * 1000, sleep: pause, pollMs: 1000, timeoutMs: 5000,
      sendPaneText: async () => { if (options.exitOnText) beginExit(); }, sendPaneKeys: keys,
    },
  });
  return { run, keys, replace, startAgent, recover, pause, binding: () => binding };
}

describe("coordinator process teardown after Herdr removes the agent", () => {
  it.each([{}, { paneLags: true }, { exitOnText: true }])("waits through both escalation thresholds without typing into the unlisted pane (%j)", async (options) => {
    const r = handoff([[cli], [cli, shell], null, [], [shell, cli], [shell]], options);
    await r.run();
    expect(r.keys.mock.calls).toEqual(options.exitOnText ? [] : [[pane, ["enter"], "test-socket"]]);
    expect(r.replace).toHaveBeenCalledTimes(1);
    expect(r.recover).not.toHaveBeenCalled();
  });

  it.each([shell, cli])("rejects a replacement CLI even when PID $pid overlaps", async (overlap) => {
    const r = handoff([[overlap, { ...cli, pid: 99 }]], { exitOnText: true });
    await expect(r.run()).rejects.toThrow(/occupant_changed/);
    expect(r.keys).not.toHaveBeenCalled();
    expect(r.replace).not.toHaveBeenCalled();
    expect(r.startAgent).not.toHaveBeenCalled();
  });

  it("times out without sending more keys when neither a registered agent nor an idle shell can be confirmed", async () => {
    const r = handoff([null]);
    await expect(r.run()).rejects.toThrow(/timeout:.*could not reset to shell/);
    expect(r.keys.mock.calls).toEqual([[pane, ["enter"], "test-socket"]]);
    expect(r.replace).not.toHaveBeenCalled();
    expect(r.startAgent).not.toHaveBeenCalled();
  });

  it("restores the original session once the terminal is idle after a lost Enter acknowledgement", async () => {
    const r = handoff([[cli, shell], [cli], null, [], [shell]], { lostEnter: true });
    await expect(r.run()).rejects.toThrow(/Enter acknowledgement lost; resumed the previous claude session/);
    expect(r.pause).toHaveBeenCalledTimes(4);
    expect(r.startAgent).toHaveBeenCalledExactlyOnceWith(pane, name, "claude", ["--resume", sid]);
    expect(r.binding()).toBe("restored-row");
  });

  it("shares one polling budget across agent-list and process teardown", async () => {
    let tick = 0;
    const startAgent = vi.fn();
    const result = await restoreAndRebindCoordinator({
      getAgent: async () => tick === 0 ? agent : null,
      foregroundPrograms: async () => tick < 3 ? ["claude"] : ["-zsh"],
      startAgent, waitReady: async () => {}, refresh: async () => [], setCoordinator: vi.fn(),
      getCoordinatorId: () => original.id, pause: async () => { tick++; }, maxRefreshAttempts: 3,
    }, previous);
    expect(result.restored).toBe(false);
    expect(tick).toBe(2);
    expect(startAgent).not.toHaveBeenCalled();
  });

  it.each([
    { processes: null, waits: 4 },
    { processes: [], waits: 4 },
    { processes: [cli], waits: 4 },
    { processes: [cli, { pid: 8, name: "vim" }], waits: 0 },
    { processes: [{ pid: 9, name: "codex" }], waits: 0 },
  ])("leaves an unverified or busy pane alone: %j", async ({ processes, waits }) => {
    const r = handoff([processes], { lostEnter: true });
    await expect(r.run()).rejects.toThrow(/cannot confirm an idle shell/);
    expect(r.pause).toHaveBeenCalledTimes(waits);
    expect(r.startAgent).not.toHaveBeenCalled();
    expect(r.binding()).toBe(original.id);
  });
});
