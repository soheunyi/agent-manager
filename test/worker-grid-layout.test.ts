import { test } from "vitest";
import assert from "node:assert/strict";
import type { HerdrPaneLayout, HerdrRect } from "../server/herdr.ts";
import { planWorkerGridSplit, splitWorkerPaneInTab, type HerdrTabOps } from "../server/dispatch.ts";

const AREA: HerdrRect = { x: 0, y: 0, width: 213, height: 58 };

function layout(panes: [string, number, number, number, number][], splits: HerdrPaneLayout["splits"] = []): HerdrPaneLayout {
  return {
    area: AREA,
    panes: panes.map(([pane_id, x, y, width, height]) => ({ pane_id, rect: { x, y, width, height } })),
    splits,
  };
}

// Geometries below were read from a real herdr tab while growing it 1 -> 6 panes.
test("the grid grows 1x1 -> 1x2 -> 2x2 -> 2x3", () => {
  assert.deepEqual(planWorkerGridSplit(layout([["p1", 0, 0, 213, 58]])), {
    paneId: "p1",
    direction: "right",
    leftColumnToThird: false,
  });
  assert.deepEqual(planWorkerGridSplit(layout([["p1", 0, 0, 107, 58], ["p2", 107, 0, 106, 58]])), {
    paneId: "p1",
    direction: "down",
    leftColumnToThird: false,
  });
  assert.deepEqual(
    planWorkerGridSplit(layout([["p1", 0, 0, 107, 29], ["p3", 0, 29, 107, 29], ["p2", 107, 0, 106, 58]])),
    { paneId: "p2", direction: "down", leftColumnToThird: false },
  );
  assert.deepEqual(
    planWorkerGridSplit(
      layout([["p1", 0, 0, 107, 29], ["p3", 0, 29, 107, 29], ["p2", 107, 0, 106, 29], ["p4", 107, 29, 106, 29]]),
    ),
    { paneId: "p2", direction: "right", leftColumnToThird: true },
  );
  assert.deepEqual(
    planWorkerGridSplit(
      layout([
        ["p1", 0, 0, 71, 29],
        ["p3", 0, 29, 71, 29],
        ["p2", 71, 0, 71, 29],
        ["p5", 142, 0, 71, 29],
        ["p4", 71, 29, 142, 29],
      ]),
    ),
    { paneId: "p4", direction: "right", leftColumnToThird: false },
  );
});

test("the fourth split narrows the left column to one third", async () => {
  const calls: string[] = [];
  const before = layout([["p1", 0, 0, 107, 29], ["p3", 0, 29, 107, 29], ["p2", 107, 0, 106, 29], ["p4", 107, 29, 106, 29]]);
  const after = layout(
    [
      ["p1", 0, 0, 107, 29],
      ["p3", 0, 29, 107, 29],
      ["p2", 107, 0, 53, 29],
      ["p5", 160, 0, 53, 29],
      ["p4", 107, 29, 106, 29],
    ],
    [{ id: "split_0_root", direction: "right", ratio: 0.5, rect: AREA }],
  );
  const herdr: HerdrTabOps = {
    listWorkspaces: async () => [{ workspace_id: "w1", label: "ws" }],
    createWorkspace: async () => {
      throw new Error("unexpected");
    },
    listTabs: async () => [{ tab_id: "t1", workspace_id: "w1", label: "workers" }],
    createTab: async () => {
      throw new Error("unexpected");
    },
    listPanes: async () => ["p1", "p3", "p2", "p4"].map((pane_id) => ({ pane_id, tab_id: "t1", agent: "codex" })),
    splitTargetPane: async (paneId, _cwd, direction) => {
      calls.push(`split ${paneId} ${direction}`);
      return { pane_id: "p5" };
    },
    paneLayout: async (paneId) => (paneId === "p5" ? after : before),
    resizePane: async (paneId, direction, amount) => {
      calls.push(`resize ${paneId} ${direction} ${amount.toFixed(3)}`);
    },
  };
  const res = await splitWorkerPaneInTab(herdr, { workspaceId: "w1" });
  assert.equal(res.paneId, "p5");
  assert.deepEqual(calls, ["split p2 right", "resize p1 left 0.167"]);
});

test("without layout ops the tab still grows by splitting the last pane right", async () => {
  const calls: string[] = [];
  const herdr: HerdrTabOps = {
    listWorkspaces: async () => [{ workspace_id: "w1", label: "ws" }],
    createWorkspace: async () => {
      throw new Error("unexpected");
    },
    listTabs: async () => [{ tab_id: "t1", workspace_id: "w1", label: "workers" }],
    createTab: async () => {
      throw new Error("unexpected");
    },
    listPanes: async () => ["p1", "p2"].map((pane_id) => ({ pane_id, tab_id: "t1", agent: "codex" })),
    splitTargetPane: async (paneId, _cwd, direction) => {
      calls.push(`split ${paneId} ${direction}`);
      return { pane_id: "p3" };
    },
  };
  await splitWorkerPaneInTab(herdr, { workspaceId: "w1" });
  assert.deepEqual(calls, ["split p2 right"]);
});
