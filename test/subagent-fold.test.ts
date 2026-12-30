import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isNativeSubagent } from "../shared/following.ts";
import { placeIndex } from "../shared/places.ts";
import { buildForest } from "../shared/tree.ts";
import type { AgentView } from "../shared/types.ts";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";
import { sessionGroups } from "../web/src/overview/sessions.ts";
import { view } from "./helpers.ts";

function agent(key: string, overrides: Partial<AgentView> = {}): AgentView {
  return view({ key, id: key, title: key, ...overrides });
}

/** The rows of All sessions: the ones listed at once, and the ones behind "Subagents". */
function listed(agents: AgentView[]) {
  const world = { agents, workstreams: [], ideas: [], places: placeIndex(agents, [], []), held: [], now: 1 };
  const rows = sessionGroups({ generatedAt: 1, agents, health: [] }, world, true).flatMap((g) => g.rows);
  const keys = (helper: boolean) => rows.filter((r) => r.helper === helper).map((r) => r.key).sort();
  return { shown: keys(false), subagents: keys(true), stateOf: (key: string) => rows.find((r) => r.key === key)?.state };
}

describe("subagents in All sessions", () => {
  it("identifies only codex-spawn and claude-subagent as native subagents", () => {
    expect(isNativeSubagent(agent("a", { parentSource: "codex-spawn" }))).toBe(true);
    expect(isNativeSubagent(agent("b", { parentSource: "claude-subagent" }))).toBe(true);
    expect(isNativeSubagent(agent("c", { parentSource: "declared" }))).toBe(false);
    expect(isNativeSubagent(agent("d", { parentSource: "agy-parent" }))).toBe(false);
    expect(isNativeSubagent(agent("e", { parentSource: null }))).toBe(false);
  });

  it("keeps native children behind Subagents, with working ones marked, and other children outside, without duplicates", () => {
    const { shown, subagents, stateOf } = listed([
      agent("p", { status: "idle" }),
      agent("c1", { status: "done", parentKey: "p", parentSource: "claude-subagent" }),
      agent("c2", { status: "active", parentKey: "p", parentSource: "codex-spawn" }),
      agent("c3", { source: "herdr", status: "working", parentKey: "p", parentSource: "codex-spawn" }),
      agent("w1", { status: "idle", parentKey: "p", parentSource: "declared" }),
    ]);
    expect(shown).toEqual(["p", "w1"]);
    expect(subagents).toEqual(["c1", "c2", "c3"]);
    expect(stateOf("c3")).toBe("work");
    expect(stateOf("c1")).not.toBe("work");
    expect(stateOf("c2")).not.toBe("work");
  });

  it("lists nested helpers one by one, so a working one is found below a finished parent", () => {
    const { shown, subagents, stateOf } = listed([
      agent("p", { status: "idle" }),
      agent("m1", { status: "done", parentKey: "p", parentSource: "claude-subagent" }),
      agent("g1", { source: "herdr", status: "working", parentKey: "m1", parentSource: "claude-subagent" }),
      agent("g2", { status: "done", parentKey: "m1", parentSource: "claude-subagent" }),
      agent("m2", { status: "done", parentKey: "p", parentSource: "codex-spawn" }),
      agent("g3", { status: "done", parentKey: "m2", parentSource: "codex-spawn" }),
    ]);
    expect(shown).toEqual(["p"]);
    expect(subagents).toEqual(["g1", "g2", "g3", "m1", "m2"]);
    expect(subagents.filter((key) => stateOf(key) === "work")).toEqual(["g1"]);
  });

  it("surfaces native children whose parent is missing or cyclic as roots without hiding them", () => {
    const orphan = agent("o1", { status: "done", parentKey: "missing-parent", parentSource: "claude-subagent" });
    const cycA = agent("ca", { status: "done", parentKey: "cb", parentSource: "codex-spawn" });
    const cycB = agent("cb", { status: "done", parentKey: "ca", parentSource: "codex-spawn" });

    const roots = buildForest([orphan, cycA, cycB]);
    expect(roots.map((r) => r.agent.key).sort()).toEqual(["ca", "cb", "o1"]);
    expect(listed([orphan, cycA, cycB]).subagents).toEqual(["ca", "cb", "o1"]);
  });

  it("says how many subagents there are, and has no row for none", () => {
    const row = (count: number) => {
      const agents = [agent("p"), ...Array.from({ length: count }, (_, i) => agent(`s${i}`, { parentKey: "p", parentSource: "claude-subagent" }))];
      return renderToStaticMarkup(createElement(OverviewShell, {
        snapshot: { generatedAt: 1, agents, health: [] }, places: placeIndex(agents, [], []), now: 1, lost: false, section: "sessions",
        onSection: () => {}, flash: () => {}, renderOpen: () => null, children: null,
      })).match(/<span>Subagents<\/span><span class="ov-row-count">(\d+)<\/span>/)?.[1];
    };
    expect(row(1)).toBe("1");
    expect(row(3)).toBe("3");
    expect(row(0)).toBeUndefined();
  });
});
