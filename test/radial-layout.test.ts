import { describe, expect, it } from "vitest";
import { badgeRightPadding, computeMapBounds, fitMinZoom, fitZoomForBounds, measureNodeBox, radialLayout, type NodeBox, type RadialNode } from "../web/src/radialLayout.ts";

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

describe("radial box layout and fit zoom", () => {
  it("sizes root larger than level 1 and level 1 larger than level 2+ while capping at 3 lines", () => {
    const r = measureNodeBox("Workstream planning", 0);
    const l1 = measureNodeBox("Workstream planning", 1);
    const l2 = measureNodeBox("Workstream planning", 2);
    expect(r.width).toBeGreaterThan(l1.width);
    expect(r.height).toBeGreaterThan(l1.height);
    expect(l1.width).toBeGreaterThan(l2.width);
    expect(l1.height).toBeGreaterThan(l2.height);

    const long3 = measureNodeBox("word ".repeat(30), 2);
    const long6 = measureNodeBox("word ".repeat(60), 2);
    expect(long3).toEqual(long6);
  });

  it("keeps rectangular boxes disjoint and fits a 30-leaf branch on a 900x760 canvas", () => {
    const crowdedNodes: RadialNode[] = [
      { id: "ws", parentId: null, ...measureNodeBox("Workstream", 0) },
      { id: "idea-0", parentId: "ws", ...measureNodeBox("Crowded branch with long name", 1) },
    ];
    const boxes = new Map<string, NodeBox>([
      ["ws", { width: crowdedNodes[0]!.width!, height: crowdedNodes[0]!.height! }],
      ["idea-0", { width: crowdedNodes[1]!.width!, height: crowdedNodes[1]!.height! }],
    ]);
    for (let i = 0; i < 30; i++) {
      const id = `leaf-${i}`;
      const box = measureNodeBox(`Leaf idea number ${i} with descriptive title`, 2);
      crowdedNodes.push({ id, parentId: "idea-0", ...box });
      boxes.set(id, box);
    }

    const positions = radialLayout(crowdedNodes);
    const placed = crowdedNodes.map((n) => ({
      pos: positions.get(n.id)!,
      box: boxes.get(n.id)!,
    }));
    for (let i = 0; i < placed.length; i++) {
      const a = placed[i]!;
      for (let j = i + 1; j < placed.length; j++) {
        const b = placed[j]!;
        const sepX = Math.abs(a.pos.x - b.pos.x) >= (a.box.width + b.box.width) / 2;
        const sepY = Math.abs(a.pos.y - b.pos.y) >= (a.box.height + b.box.height) / 2;
        expect(sepX || sepY).toBe(true);
      }
    }

    const bounds = computeMapBounds(positions, boxes);
    const canvas = { width: 900, height: 760 };
    const zoom = fitZoomForBounds(bounds, canvas, 0.1);
    const floor = fitMinZoom(bounds, canvas, 0.1);
    expect(floor).toBeLessThan(0.3);
    expect(floor).toBeLessThanOrEqual(zoom);
    expect(bounds.width * zoom).toBeLessThanOrEqual(canvas.width * 0.8 + 1e-6);
    expect(bounds.height * zoom).toBeLessThanOrEqual(canvas.height * 0.8 + 1e-6);
  });

  it("never zooms in past 1 on small maps", () => {
    const small = radialLayout([{ id: "ws", parentId: null, width: 160, height: 64 }]);
    const bounds = computeMapBounds(small, new Map([["ws", { width: 160, height: 64 }]]));
    expect(fitZoomForBounds(bounds, { width: 900, height: 760 }, 0.1)).toBe(1);
    expect(fitMinZoom(bounds, { width: 900, height: 760 }, 0.1)).toBe(0.3);
  });

  it("keeps a single idea's 30 leaves within 90 degrees of their parent and farther from the root", () => {
    const nodes: RadialNode[] = [
      { id: "ws", parentId: null, ...measureNodeBox("Workstream", 0) },
      { id: "idea-0", parentId: "ws", ...measureNodeBox("Solo branch", 1) },
    ];
    for (let i = 0; i < 30; i++) {
      nodes.push({ id: `leaf-${i}`, parentId: "idea-0", ...measureNodeBox(`Leaf ${i}`, 2) });
    }
    const positions = radialLayout(nodes);
    const parent = positions.get("idea-0")!;
    const parentDist = Math.hypot(parent.x, parent.y);
    for (let i = 0; i < 30; i++) {
      const leaf = positions.get(`leaf-${i}`)!;
      const leafDist = Math.hypot(leaf.x, leaf.y);
      expect(leafDist).toBeGreaterThan(parentDist);
      const cosAngle = (parent.x * leaf.x + parent.y * leaf.y) / (parentDist * leafDist);
      const angleDiff = Math.acos(Math.min(1, Math.max(-1, cosAngle)));
      expect(angleDiff).toBeLessThan(Math.PI / 2);
    }
  });

  it("fits 1,000 leaves on a 900x760 canvas without hitting a fixed zoom floor", () => {
    const nodes: RadialNode[] = [{ id: "ws", parentId: null, ...measureNodeBox("WS", 0) }];
    const boxes = new Map<string, NodeBox>([["ws", { width: nodes[0]!.width!, height: nodes[0]!.height! }]]);
    for (let i = 0; i < 1000; i++) {
      const id = `leaf-${i}`;
      const box = measureNodeBox(`L${i}`, 1);
      nodes.push({ id, parentId: "ws", ...box });
      boxes.set(id, box);
    }
    const positions = radialLayout(nodes);
    const bounds = computeMapBounds(positions, boxes);
    const canvas = { width: 900, height: 760 };
    const zoom = fitZoomForBounds(bounds, canvas, 0.1);
    const floor = fitMinZoom(bounds, canvas, 0.1);
    expect(floor).toBeLessThan(0.02);
    expect(floor).toBeLessThanOrEqual(zoom);
    expect(zoom).toBeLessThanOrEqual(1);
    expect(bounds.width * zoom).toBeLessThanOrEqual(canvas.width * 0.8 + 1e-6);
    expect(bounds.height * zoom).toBeLessThanOrEqual(canvas.height * 0.8 + 1e-6);
  });

  it("reserves dynamic right padding for multi-badge cards like pending + thread + 123 queued", () => {
    const baseRight = 12;
    const unbadged = badgeRightPadding({}, baseRight);
    const dotOnly = badgeRightPadding({ hasThread: true }, baseRight);
    const full = badgeRightPadding({ pending: true, hasThread: true, queued: 123 }, baseRight);
    expect(unbadged).toBe(baseRight);
    expect(dotOnly).toBeGreaterThan(unbadged);
    // ?, 123 pill, dot, gaps, and clearance must exceed the old 42 px cap.
    expect(full).toBeGreaterThan(60);

    const plainBox = measureNodeBox("mmmmmm", 2);
    const badgedBox = measureNodeBox("mmmmmm", 2, full - baseRight);
    expect(badgedBox.height).toBe(plainBox.height);
    expect(badgedBox.width).toBeGreaterThanOrEqual(plainBox.width + (full - baseRight));
  });

  it("keeps short Korean names on one line below max width on level-1 cards", () => {
    const shortBox = measureNodeBox("A", 1);
    const koreanBox = measureNodeBox("논문 연구 계획", 1);
    expect(koreanBox.height).toBe(shortBox.height);
    // 6 Hangul syllables at 14px + 2 spaces need at least ~92px of text width plus ~48px card padding/dot.
    expect(koreanBox.width).toBeGreaterThanOrEqual(140);
    expect(koreanBox.width).toBeLessThan(260);
  });
});
