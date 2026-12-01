import { describe, expect, it } from "vitest";
import { filterForest, matchingAncestors, matchesQuery, suggestions, workerSummary } from "../shared/following.ts";
import { buildForest } from "../shared/tree.ts";
import { herdrView, view } from "./helpers.ts";

const PROJECT = "/Users/me/research";

describe("workerSummary", () => {
  it("counts reliable working, needs input, and desktop activity as last seen (not working)", () => {
    const agents = [
      view({ key: "ui", role: "user-interface" }),
      { ...herdrView("w1:p1", "codex"), parentKey: "ui", status: "working" as const },
      { ...herdrView("w1:p2", "claude"), parentKey: "ui", status: "blocked" as const },
      view({ key: "codex-app:c", source: "codex-app", parentKey: "ui", status: "active" }),
      view({ key: "agy-app:a", source: "agy-app", parentKey: "ui", status: "working" }),
    ];
    const [root] = buildForest(agents);
    expect(workerSummary(root!)).toEqual({ working: 2, needsInput: 1, seenRecently: 1, total: 4 });
  });
});

describe("suggestions", () => {
  it("lists user-interface agents with a registry ID, newest first", () => {
    const agents = [
      view({ key: "x", id: "1", role: "user-interface", lastActivityAt: 1 }),
      view({ key: "y", id: "2", role: "user-interface", lastActivityAt: 5 }),
      view({ key: "z", role: "user-interface" }),
      view({ key: "w", id: "4", role: "executor" }),
    ];
    expect(suggestions(agents).map((a) => a.key)).toEqual(["y", "x"]);
  });
});

describe("search", () => {
  it("matches every word against title, note, kind and project", () => {
    const a = view({ key: "k", title: "Lineage inference", kind: "codex", projects: [PROJECT], roleNote: "theory" });
    expect(matchesQuery(a, "lineage research")).toBe(true);
    expect(matchesQuery(a, "THEORY codex")).toBe(true);
    expect(matchesQuery(a, "velocity")).toBe(false);
    expect(matchesQuery(a, "  ")).toBe(true);
  });

  it("keeps matching nodes with their children, and the ancestors of matches", () => {
    const agents = [view({ key: "root" }), view({ key: "mid", parentKey: "root" }), view({ key: "hit", parentKey: "mid" }), view({ key: "kid", parentKey: "hit" })];
    const [root] = filterForest(buildForest(agents), (a) => a.key === "hit");
    expect(root!.agent.key).toBe("root");
    expect(root!.children[0]!.children[0]!.agent.key).toBe("hit");
    expect(root!.children[0]!.children[0]!.children.map((c) => c.agent.key)).toEqual(["kid"]);
    expect(matchingAncestors([root!], (a) => a.key === "hit")).toEqual(new Set(["root", "mid"]));
  });
});
