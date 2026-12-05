import { describe, expect, it } from "vitest";
import type { IdeaPending, IdeaStatus, IdeaView } from "../shared/types.ts";
import { visibleIdeas } from "../web/src/ideaLayout.ts";

function makeIdea(
  id: string,
  status: IdeaStatus,
  { parentId = null, pending = null }: { parentId?: string | null; pending?: IdeaPending | null } = {},
): IdeaView {
  return {
    id,
    workstreamId: "ws-1",
    parentId,
    name: id,
    description: "",
    status,
    pending,
    latestFinding: null,
    rationale: null,
    pendingReason: null,
    proposedBy: null,
    proposedAt: null,
    hasPlan: false,
  };
}

describe("visibleIdeas", () => {
  it("hides a done leaf", () => {
    const open = makeIdea("open", "open");
    const doneLeaf = makeIdea("done-leaf", "done");
    expect(visibleIdeas([open, doneLeaf], false).map((i) => i.id)).toEqual(["open"]);
  });

  it("hides a dropped idea", () => {
    const active = makeIdea("active", "active");
    const dropped = makeIdea("dropped", "dropped");
    expect(visibleIdeas([active, dropped], false).map((i) => i.id)).toEqual(["active"]);
  });

  it("keeps a done idea with an open child so the tree stays connected", () => {
    const doneParent = makeIdea("done-parent", "done");
    const openChild = makeIdea("open-child", "open", { parentId: "done-parent" });
    expect(visibleIdeas([doneParent, openChild], false).map((i) => i.id)).toEqual(["done-parent", "open-child"]);
  });

  it("keeps a done or dropped idea with a pending change", () => {
    const donePending = makeIdea("done-pending", "done", { pending: "done" });
    const droppedPending = makeIdea("dropped-pending", "dropped", { pending: "dropped" });
    expect(visibleIdeas([donePending, droppedPending], false).map((i) => i.id)).toEqual([
      "done-pending",
      "dropped-pending",
    ]);
  });

  it("returns all ideas when showDone is true", () => {
    const ideas = [
      makeIdea("open", "open"),
      makeIdea("done", "done"),
      makeIdea("dropped", "dropped", { parentId: "done" }),
    ];
    expect(visibleIdeas(ideas, true)).toEqual(ideas);
  });

  it("hides nested done and dropped chains fully when no descendant is visible", () => {
    const ideas = [
      makeIdea("root-done", "done"),
      makeIdea("mid-dropped", "dropped", { parentId: "root-done" }),
      makeIdea("leaf-done", "done", { parentId: "mid-dropped" }),
      makeIdea("open", "open"),
    ];
    expect(visibleIdeas(ideas, false).map((i) => i.id)).toEqual(["open"]);
  });

  it("keeps a multi-level done ancestor chain when a deep descendant is active or pending", () => {
    const ideas = [
      makeIdea("top-done", "done"),
      makeIdea("mid-done", "done", { parentId: "top-done" }),
      makeIdea("sibling-done", "done", { parentId: "top-done" }),
      makeIdea("leaf-active", "active", { parentId: "mid-done" }),
    ];
    expect(visibleIdeas(ideas, false).map((i) => i.id)).toEqual(["top-done", "mid-done", "leaf-active"]);
  });
});
