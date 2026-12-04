import { describe, expect, it } from "vitest";
import { buildForest } from "../shared/tree.ts";
import type { AgentView } from "../shared/types.ts";
import { isNativeSubagent, partitionSubagents, subagentFoldLabel } from "../web/src/subagentFold.ts";
import { view } from "./helpers.ts";

function agent(key: string, overrides: Partial<AgentView> = {}): AgentView {
  return view({ key, id: key, title: key, ...overrides });
}

describe("subagent folding for Workstreams page", () => {
  it("identifies only codex-spawn and claude-subagent as native subagents", () => {
    expect(isNativeSubagent(agent("a", { parentSource: "codex-spawn" }))).toBe(true);
    expect(isNativeSubagent(agent("b", { parentSource: "claude-subagent" }))).toBe(true);
    expect(isNativeSubagent(agent("c", { parentSource: "declared" }))).toBe(false);
    expect(isNativeSubagent(agent("d", { parentSource: "agy-parent" }))).toBe(false);
    expect(isNativeSubagent(agent("e", { parentSource: null }))).toBe(false);
  });

  it("folds non-working native children while keeping working subagents and non-native children outside without duplicates", () => {
    const parent = agent("p", { status: "idle" });
    const doneClaude = agent("c1", { status: "done", parentKey: "p", parentSource: "claude-subagent" });
    const activeCodex = agent("c2", { status: "active", parentKey: "p", parentSource: "codex-spawn" });
    const workingCodex = agent("c3", { status: "working", parentKey: "p", parentSource: "codex-spawn" });
    const declaredWorker = agent("w1", { status: "idle", parentKey: "p", parentSource: "declared" });

    const [root] = buildForest([parent, doneClaude, activeCodex, workingCodex, declaredWorker]);
    expect(root).toBeDefined();
    const { visible, folded } = partitionSubagents(root!);

    expect(visible.map((n) => n.agent.key)).toEqual(["c3", "w1"]);
    expect(folded.map((n) => n.agent.key)).toEqual(["c2", "c1"]);
    expect(new Set([...visible, ...folded].map((n) => n.agent.key)).size).toBe(4);
  });

  it("keeps an intermediate native parent visible when a nested descendant is working, and folds non-working nested subtrees", () => {
    const parent = agent("p", { status: "idle" });
    const midWithWorking = agent("m1", { status: "done", parentKey: "p", parentSource: "claude-subagent" });
    const deepWorking = agent("g1", { status: "working", parentKey: "m1", parentSource: "claude-subagent" });
    const deepDone = agent("g2", { status: "done", parentKey: "m1", parentSource: "claude-subagent" });
    const midIdle = agent("m2", { status: "done", parentKey: "p", parentSource: "codex-spawn" });
    const midIdleChild = agent("g3", { status: "done", parentKey: "m2", parentSource: "codex-spawn" });

    const [root] = buildForest([parent, midWithWorking, deepWorking, deepDone, midIdle, midIdleChild]);
    const pPart = partitionSubagents(root!);
    expect(pPart.visible.map((n) => n.agent.key)).toEqual(["m1"]);
    expect(pPart.folded.map((n) => n.agent.key)).toEqual(["m2"]);

    const m1Part = partitionSubagents(pPart.visible[0]!);
    expect(m1Part.visible.map((n) => n.agent.key)).toEqual(["g1"]);
    expect(m1Part.folded.map((n) => n.agent.key)).toEqual(["g2"]);

    const m2Part = partitionSubagents(pPart.folded[0]!);
    expect(m2Part.visible).toEqual([]);
    expect(m2Part.folded.map((n) => n.agent.key)).toEqual(["g3"]);
  });

  it("surfaces native children whose parent is missing or cyclic as roots without hiding them", () => {
    const orphan = agent("o1", { status: "done", parentKey: "missing-parent", parentSource: "claude-subagent" });
    const cycA = agent("ca", { status: "done", parentKey: "cb", parentSource: "codex-spawn" });
    const cycB = agent("cb", { status: "done", parentKey: "ca", parentSource: "codex-spawn" });

    const roots = buildForest([orphan, cycA, cycB]);
    expect(roots.map((r) => r.agent.key).sort()).toEqual(["ca", "cb", "o1"]);
  });

  it("formats singular and plural fold labels", () => {
    expect(subagentFoldLabel(1, false)).toBe("▸ 1 subagent");
    expect(subagentFoldLabel(3, false)).toBe("▸ 3 subagents");
    expect(subagentFoldLabel(2, true)).toBe("▾ 2 subagents");
  });
});
