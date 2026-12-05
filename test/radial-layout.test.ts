import { describe, expect, it } from "vitest";
import { radialLayout, type RadialNode } from "../web/src/radialLayout.ts";

const root = { id: "workstream", parentId: null };
const tree: RadialNode[] = [root];
for (let i = 0; i < 6; i++) {
  const id = `idea-${i}`;
  tree.push({ id, parentId: root.id });
  for (let j = 0; j < 3 + i % 3; j++) tree.push({ id: `${id}-${j}`, parentId: id });
}

describe("radial idea layout", () => {
  it("places an empty workstream at the origin", () => {
    expect([...radialLayout([root])]).toEqual([[root.id, { x: 0, y: 0, radius: 85, depth: 0 }]]);
  });

  it("places each child farther from the origin than its parent", () => {
    const nodes = [...tree, { id: "tip", parentId: "idea-1-0" }];
    const positions = radialLayout(nodes);
    for (const { id, parentId } of nodes) {
      if (parentId === null) continue;
      const child = positions.get(id)!;
      const parent = positions.get(parentId)!;
      expect(Math.hypot(child.x, child.y)).toBeGreaterThan(Math.hypot(parent.x, parent.y));
    }
  });

  it("keeps every pair of circles disjoint on crowded rings", () => {
    const positions = [...radialLayout(tree).values()];
    expect(positions).toHaveLength(tree.length);
    for (const [i, a] of positions.entries()) {
      for (const b of positions.slice(i + 1)) {
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.radius + b.radius);
      }
    }
  });

  it("gives the same positions on repeated layouts", () => {
    expect(radialLayout(tree)).toEqual(radialLayout(tree.map((node) => ({ ...node }))));
  });
});
