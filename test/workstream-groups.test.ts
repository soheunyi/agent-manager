import { describe, expect, it } from "vitest";
import { workstreamGroups } from "../shared/tree.ts";
import { herdrView, view } from "./helpers.ts";

const names = (gs: ReturnType<typeof workstreamGroups>) => gs.map((g) => [g.lead?.key ?? null, g.roots.map((r) => r.agent.key)]);

describe("workstreamGroups", () => {
  it("groups by user-interface agent, not by folder, and puts unlinked roots last", () => {
    const groups = workstreamGroups([
      view({ key: "agy", role: "user-interface", projects: ["/a", "/b"], lastActivityAt: 10 }),
      view({ key: "w", parentKey: "agy", projects: ["/c"] }),
      view({ key: "loose", projects: ["/a"] }),
    ]);
    expect(names(groups)).toEqual([
      ["agy", ["agy"]],
      [null, ["loose"]],
    ]);
    expect(groups[0]!.roots[0]!.children.map((c) => c.agent.key)).toEqual(["w"]);
  });

  it("puts a workstream with a herdr agent first, then the most recent", () => {
    const groups = workstreamGroups([
      view({ key: "old", role: "user-interface", lastActivityAt: 1 }),
      view({ key: "new", role: "user-interface", lastActivityAt: 5 }),
      view({ key: "herdrLead", role: "user-interface", lastActivityAt: 0 }),
      { ...herdrView("w1:p1", "codex"), parentKey: "herdrLead" },
    ]);
    expect(groups.map((g) => g.lead?.key)).toEqual(["herdrLead", "new", "old"]);
  });

  it("gives no unlinked group when every root leads a workstream, and none at all when nothing is kept", () => {
    expect(workstreamGroups([view({ key: "u", role: "user-interface" })]).map((g) => g.lead?.key)).toEqual(["u"]);
    expect(workstreamGroups([view({ key: "x" })], () => false)).toEqual([]);
  });
});
