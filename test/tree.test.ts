import { describe, expect, it } from "vitest";
import { buildForest, mostUrgentDescendant, projectTrees } from "../shared/tree.ts";
import { desiredTokens, mirrorPlan } from "../server/mirror.ts";
import { herdrView, view } from "./helpers.ts";

describe("buildForest", () => {
  it("nests children and sorts siblings by urgency", () => {
    const roots = buildForest([
      view({ key: "p" }),
      view({ key: "c1", parentKey: "p", status: "done" }),
      view({ key: "c2", parentKey: "p", status: "blocked" }),
    ]);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.children.map((n) => n.agent.key)).toEqual(["c2", "c1"]);
    expect(mostUrgentDescendant(roots[0]!)).toBe("blocked");
  });

  it("turns missing parents and cycles into roots", () => {
    const roots = buildForest([
      view({ key: "orphan", parentKey: "gone" }),
      view({ key: "x", parentKey: "y" }),
      view({ key: "y", parentKey: "x" }),
    ]);
    expect(roots.map((n) => n.agent.key).sort()).toEqual(["orphan", "x", "y"]);
  });
});

describe("projectTrees", () => {
  it("keeps a child under its parent even in another project", () => {
    const trees = projectTrees([
      view({ key: "p", projects: ["/a"] }),
      view({ key: "c", projects: ["/b"], parentKey: "p" }),
    ]);
    expect(trees.map((t) => t.project)).toEqual(["/a"]);
    expect(trees[0]!.roots[0]!.children[0]!.agent.key).toBe("c");
  });

  it("filters roots with keep()", () => {
    const trees = projectTrees([view({ key: "p", projects: ["/a"], status: "recent" })], (r) => r.agent.status !== "recent");
    expect(trees).toEqual([]);
  });
});

describe("herdr mirror", () => {
  it("writes nothing for untouched panes", () => {
    const a = { ...herdrView("w1:p1", "codex"), id: "id1" };
    expect(desiredTokens(a, new Map())).toBeNull();
    expect(mirrorPlan([a], new Map()).size).toBe(0);
  });

  it("writes role and parent pane, skips unchanged, and clears when reset", () => {
    const parent = { ...herdrView("w1:p1", "claude"), id: "id1" };
    const child = { ...herdrView("w1:p2", "codex"), id: "id2", role: "executor" as const, parentKey: parent.key, parentSource: "declared" as const };
    const written = new Map<string, string>();
    const plan = mirrorPlan([parent, child], written);
    expect(plan.get("w1:p2")).toEqual({ am_id: "id2", am_role: "executor", am_parent: "w1:p1" });
    written.set("w1:p2", JSON.stringify(plan.get("w1:p2")));
    expect(mirrorPlan([parent, child], written).size).toBe(0);
    const reset = { ...child, role: "unassigned" as const, parentKey: null, parentSource: null };
    expect(mirrorPlan([parent, reset], written).get("w1:p2")).toEqual({ am_id: null, am_role: null, am_parent: null });
  });
});
