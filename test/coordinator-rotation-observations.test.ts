import { describe, expect, it, vi } from "vitest";
import { captureCoordinatorSession, freshCoordinatorId, replaceCoordinatorSession } from "../server/coordinatorHandoff.ts";
import type { HerdrAgent, HerdrProcessInfo } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finishRotation } from "../server/rotationHandoff.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";

const pane = "w1:p2";
const name = "coord-demo";
const old: HerdrAgent = {
  pane_id: pane, workspace_id: "w1", tab_id: "t1", focused: false,
  name, agent: "codex", agent_status: "idle", interactive_ready: true,
  terminal_title_stripped: "Previous | repo", agent_session: { value: "previous" },
};
const fresh: HerdrAgent = { ...old, terminal_title_stripped: null, agent_session: { value: "fresh" } };
const names = new Map([["previous", "Previous"]]);

function scan(registry: Registry, listing: HerdrAgent[], now: number) {
  const raw = listing.map(herdrAgentToView);
  const rows = registry.reconcile(raw, now, true, { codexNames: names });
  const finalized = finalizeKeys(raw, rows);
  return applyRegistry(finalized.views, finalized.rows);
}

describe("replacement before the first Codex boot prompt", () => {
  it("binds the reconciled row when the unnamed launch reports a new unindexed ID", async () => {
    const registry = new Registry(":memory:");
    try {
      const ws = registry.createWorkstream("Demo");
      const original = scan(registry, [old], 1)[0]!;
      registry.setCoordinator(ws.id, original.id);
      const previous = captureCoordinatorSession(original, ws.name, names, [original]);
      scan(registry, [], 2);
      const agents = scan(registry, [fresh], 3);
      const candidate = agents[0]!;
      expect(candidate.id).not.toBe(previous.previousId);
      expect(candidate.session?.id).toBe("fresh");
      const boot = vi.fn(async (id: string) => { expect(registry.getWorkstream(ws.id)?.coordinator_id).toBe(id); });
      await finishRotation({
        previousId: previous.previousId, ready: async () => {},
        findReplacement: async () => freshCoordinatorId(previous, name, candidate, fresh, () => names, agents),
        bind: (id) => registry.setCoordinator(ws.id, id),
        boot, pause: async () => {},
      });
      expect(boot).toHaveBeenCalledExactlyOnceWith(candidate.id);
    } finally { registry.close(); }
  });

  it("rejects stale or conflicting thread evidence between reconcile and the live read", () => {
    const registry = new Registry(":memory:");
    try {
      const original = scan(registry, [old], 1)[0]!;
      const previous = captureCoordinatorSession(original, "Demo", names, [original]);
      scan(registry, [], 2);
      const agents = scan(registry, [fresh], 3);
      const candidate = agents[0]!;
      const select = (live: HerdrAgent, index = names) =>
        freshCoordinatorId(previous, name, candidate, live, () => index, agents);
      expect(select(old)).toBeNull();
      expect(select({ ...fresh, agent_session: { value: "different" } })).toBeNull();
      const indexed = new Map([...names, ["fresh", "New title"]]);
      expect(select(fresh, indexed)).toBeNull();
      const titled = { ...fresh, terminal_title_stripped: "New title | repo" };
      expect(select(titled, indexed)).toBe(candidate.id);
      expect(select(titled, new Map([...indexed, ["other", "New title"]]))).toBeNull();
    } finally { registry.close(); }
  });
});

const cli = { pid: 42, name: "codex" };
const shell = { pid: 7, name: "zsh" };
function resetFixture() {
  const original = { ...herdrAgentToView(old), id: "old-row" };
  const previous = captureCoordinatorSession(original, "Demo", names, [original]);
  let time = 0;
  let atShell = false;
  const now = () => time;
  const listAgents = vi.fn(async () => atShell ? [] : [old]);
  const getPaneProcessInfo = vi.fn(async (): Promise<HerdrProcessInfo | null> =>
    ({ pane_id: pane, foreground_processes: [atShell ? shell : cli] }));
  const sendPaneText = vi.fn(async () => {});
  const sendPaneKeys = vi.fn(async (_pane: string, _keys: string[]) => {});
  const replace = vi.fn(async () => {});
  const recover = vi.fn(async () => "recovery attempted");
  const run = () => replaceCoordinatorSession(previous, {
    listAgents, codexNames: () => names, ownsPrevious: () => true, replace, recover,
    resetOptions: {
      now, sleep: async (ms) => { time += ms; }, pollMs: 100, timeoutMs: 900,
      getPane: async () => ({ ...old, terminal_id: "terminal", agent: atShell ? null : old.agent }),
      getPaneProcessInfo, sendPaneText, sendPaneKeys,
    },
  });
  return { run, now, listAgents, getPaneProcessInfo, sendPaneText, sendPaneKeys, replace, recover,
    exit: () => { atShell = true; } };
}

describe("verified pane reset with incomplete observations", () => {
  it("holds Enter during a failed agent.list read and submits it once after re-verification", async () => {
    const r = resetFixture();
    r.sendPaneText.mockImplementationOnce(async () => { r.listAgents.mockRejectedValueOnce(Error("RPC timeout")); });
    r.sendPaneKeys.mockImplementation(async (_pane, keys) => {
      expect(keys).toEqual(["enter"]);
      expect(r.listAgents).toHaveBeenCalledTimes(3);
      r.exit();
    });
    await r.run();
    expect(r.sendPaneKeys).toHaveBeenCalledTimes(1);
    expect(r.replace).toHaveBeenCalledOnce();
    expect(r.recover).not.toHaveBeenCalled();
  });

  it("can submit a pending Enter when the same session and foreground PID reappear", async () => {
    const r = resetFixture();
    r.sendPaneText.mockImplementationOnce(async () => { r.listAgents.mockResolvedValueOnce([]); });
    r.sendPaneKeys.mockImplementation(async (_pane, keys) => {
      expect(keys).toEqual(["enter"]);
      expect(r.now()).toBe(100);
      r.exit();
    });
    await r.run();
    expect(r.sendPaneKeys).toHaveBeenCalledOnce();
    expect(r.replace).toHaveBeenCalledOnce();
  });

  it("resumes escalation after the original occupant is verified again", async () => {
    const r = resetFixture();
    const keysSent: [number, string[]][] = [];
    r.sendPaneKeys.mockImplementation(async (_pane, keys) => {
      keysSent.push([r.now(), keys]);
      if (keys.includes("enter")) {
        r.listAgents.mockImplementation(async () => {
          if (r.now() === 300) throw Error("RPC timeout");
          return [old];
        });
      }
      if (keys.includes("ctrl+d")) { r.exit(); r.listAgents.mockResolvedValue([]); }
    });
    await r.run();
    expect(keysSent).toEqual([[0, ["enter"]], [400, ["ctrl+c", "ctrl+c"]], [600, ["ctrl+d"]]]);
  });

  it("withholds Enter when the next successful read reveals a replacement process", async () => {
    const r = resetFixture();
    r.sendPaneText.mockImplementationOnce(async () => {
      r.listAgents.mockRejectedValueOnce(Error("RPC timeout"));
      r.getPaneProcessInfo.mockResolvedValue({ pane_id: pane, foreground_processes: [{ ...cli, pid: 51 }] });
    });
    await expect(r.run()).rejects.toThrow(/occupant_changed/);
    expect(r.sendPaneKeys).not.toHaveBeenCalled();
    expect(r.replace).not.toHaveBeenCalled();
  });

  it.each([null, { pane_id: pane }, { pane_id: pane, foreground_processes: [] }])(
    "refuses input without initial foreground PID evidence (%j)", async (info) => {
      const r = resetFixture();
      r.getPaneProcessInfo.mockResolvedValueOnce(info);
      await expect(r.run()).rejects.toThrow(/no coordinator process in the foreground/);
      expect(r.sendPaneText).not.toHaveBeenCalled();
      expect(r.sendPaneKeys).not.toHaveBeenCalled();
      expect(r.recover).not.toHaveBeenCalled();
    },
  );
});
