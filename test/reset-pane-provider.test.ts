import { describe, expect, it, vi } from "vitest";
import { resetPaneToShell, type HerdrAgent, type HerdrForegroundProcess } from "../server/herdr.ts";

const pane = "w1:p2";
const shell = { pid: 3, name: "zsh" };
const codex = { pid: 20, name: "codex" };
const claude = { pid: 21, name: "claude" };

function verifiedReset(kind: string, ...samples: HerdrForegroundProcess[][]) {
  // Herdr still lists the original agent while the foreground group changes.
  const original: HerdrAgent = {
    pane_id: pane, workspace_id: "w1", tab_id: "t1", focused: false,
    agent: kind, agent_status: "idle", name: "coord-demo",
  };
  const sendPaneText = vi.fn(async () => {});
  const sendPaneKeys = vi.fn(async () => {});
  const run = () => resetPaneToShell(pane, {
    expectedKind: kind, expectedName: original.name,
    getPane: async () => ({ ...original, terminal_id: "t" }),
    getAgent: async () => original,
    getPaneProcessInfo: async () => ({ pane_id: pane, foreground_processes: samples.shift() ?? [shell] }),
    verifyOccupant: async (_pane, agent) => { expect(agent).toBe(original); },
    sendPaneText, sendPaneKeys,
  });
  return { run, sendPaneText, sendPaneKeys };
}

describe("verified reset checks the provider of each foreground agent", () => {
  it.each([
    { label: "a different provider", procs: [claude] },
    { label: "the expected and a foreign provider", procs: [codex, shell, claude] },
  ])("rejects $label before sending /exit", async ({ procs }) => {
    const r = verifiedReset("codex", procs);
    await expect(r.run()).rejects.toMatchObject({ code: "occupant_changed" });
    expect(r.sendPaneText).not.toHaveBeenCalled();
    expect(r.sendPaneKeys).not.toHaveBeenCalled();
  });

  it("withholds Enter if a locked PID changes provider after /exit", async () => {
    const r = verifiedReset("codex", [codex], [{ ...claude, pid: codex.pid }]);
    await expect(r.run()).rejects.toMatchObject({ code: "occupant_changed" });
    expect(r.sendPaneText).toHaveBeenCalledOnce();
    expect(r.sendPaneKeys).not.toHaveBeenCalled();
  });

  it.each(["/opt/bin/agy-cli", "/opt/bin/antigravity"])("accepts the agy executable alias %s", async (program) => {
    const procs = [{ pid: 20, name: "launcher", argv: [program] }, shell];
    const r = verifiedReset("agy", procs, procs);
    await expect(r.run()).resolves.toBeUndefined();
    expect(r.sendPaneText).toHaveBeenCalledOnce();
    expect(r.sendPaneKeys).toHaveBeenCalledOnce();
  });
});
