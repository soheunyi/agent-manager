import { describe, expect, it, vi } from "vitest";
import { applyReadOnlyCoordinators } from "../server/health.ts";
import { placeAndStartCoordinator, previousCoordinatorOf } from "../server/coordinatorPlacement.ts";
import { findRestoredCoordinator, restoreAndRebindCoordinator } from "../server/coordinatorRestore.ts";
import { HerdrError } from "../server/herdr.ts";
import { herdrView } from "./helpers.ts";

const pane = "w1:p1";
const replacement = "w1:p2";
const name = "coord-demo-r1";
const sid = "bound-thread";
const live = herdrView(pane, "codex", "leaked-thread");
const coordinator = {
  ...live, id: "bound", session: { product: "codex", id: sid }, herdr: { ...live.herdr!, name },
};
const [readOnly] = applyReadOnlyCoordinators([coordinator], new Map([[coordinator.id, { pane, reason: "read-only" }]]));

function placement() {
  let banner = true;
  const startAgent = vi.fn(async (_pane: string, candidate: string) => {
    if (candidate === name) throw new HerdrError("agent_name_taken", `already used; candidates: pane_id=${pane}`);
  });
  const ops = {
    listWorkspaces: async () => [{ workspace_id: "w1" }],
    listTabs: async () => [{ workspace_id: "w1", tab_id: "t1", label: "coordinator" }],
    listPanes: async () => [{ pane_id: pane, tab_id: "t1", agent: "codex" }],
    getAgent: async () => ({ agent: "codex", name, verifiedSessionId: sid }),
    isReadOnlyCodexPane: async () => banner,
    foregroundPrograms: async () => ["codex"],
    splitTargetPane: vi.fn(async () => ({ pane_id: replacement })),
    createWorkspacePane: async () => { throw Error("unexpected workspace"); },
    createTab: async () => { throw Error("unexpected tab"); },
    startAgent,
  };
  const start = () => placeAndStartCoordinator(ops, {
    previous: previousCoordinatorOf(readOnly), workspaceId: "w1", workspaceName: "Demo", cwd: null, env: {}, baseName: "coord-demo",
  });
  return { start, ops, clearBanner: () => { banner = false; } };
}

describe("replacement of a projected read-only Codex coordinator", () => {
  it("starts in a separate coordinator-tab pane while the read-only terminal retains its name", async () => {
    const { start, ops } = placement();
    expect(await start()).toMatchObject({ pane: replacement, name: "coord-demo-r2" });
    expect(ops.splitTargetPane).toHaveBeenCalledWith(pane, null, {});
    expect(ops.startAgent.mock.calls).toEqual([[replacement, name], [replacement, "coord-demo-r2"]]);
  });

  it("refuses a duplicate if the old terminal becomes writable during placement", async () => {
    const { start, ops, clearBanner } = placement();
    ops.splitTargetPane.mockImplementationOnce(async () => {
      clearBanner();
      return { pane_id: replacement };
    });
    await expect(start()).rejects.toThrow(/read-only status is no longer confirmed/);
    expect(ops.startAgent).not.toHaveBeenCalled();
  });

  it("keeps a desktop-owned thread out of rollback and a projected read-only row out of rebinding", async () => {
    const startAgent = vi.fn();
    const probe = vi.fn(async () => true);
    const result = await restoreAndRebindCoordinator({
      getAgent: async () => null, foregroundPrograms: async () => ["zsh"], startAgent,
      waitReady: async () => {}, codexThreadLoaded: probe, getCoordinatorId: () => coordinator.id,
      refresh: async () => [], setCoordinator: vi.fn(),
    }, { previousId: coordinator.id, pane, kind: "codex", name, baseName: name, sid, args: ["resume", sid] });
    expect(probe).toHaveBeenCalledWith(sid);
    expect(result).toMatchObject({ restored: false, note: expect.stringContaining("Codex Desktop") });
    expect(startAgent).not.toHaveBeenCalled();
    expect(findRestoredCoordinator([readOnly!], pane, "codex", name, sid)).toBeUndefined();
  });
});
