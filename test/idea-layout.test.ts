import { describe, expect, it } from "vitest";
import { branchOffsets, badgeRightPadding, computeMapBounds, fitMinZoom, fitZoomForBounds, focusViewportForNode, measureNodeBox, treeLayout, type NodeBox, type TreeNodeBox } from "../web/src/ideaLayout.ts";

describe("compact idea tree", () => {
  it("places each generation to the right and stacks siblings without overlapping", () => {
    const nodes = [
      { id: "root", parentId: null, width: 210, height: 50 },
      { id: "a", parentId: "root", width: 180, height: 70 },
      { id: "b", parentId: "root", width: 235, height: 52 },
      { id: "c", parentId: "a", width: 140, height: 46 },
    ];
    const positions = treeLayout(nodes);
    for (const child of nodes.slice(1)) {
      const parent = nodes.find(n => n.id === child.parentId)!;
      const childLeft = positions.get(child.id)!.x - child.width / 2;
      const parentRight = positions.get(parent.id)!.x + parent.width / 2;
      expect(childLeft - parentRight).toBeGreaterThanOrEqual(64);
    }
    expect(positions.get("a")!.x - 180 / 2).toEqual(positions.get("b")!.x - 235 / 2);
    expect(Math.abs(positions.get("a")!.y - positions.get("b")!.y)).toBeGreaterThan((70 + 52) / 2);
    expect(treeLayout(nodes)).toEqual(positions);
  });

  it("fans out in visual order even when sibling insertion order differs", () => {
    const nodes = [
      { id: "root", parentId: null, width: 200, height: 50 },
      ...["a", "b", "c"].map(id => ({ id, parentId: "root", width: 150, height: 40 })),
      { id: "leaf", parentId: "b", width: 100, height: 40 },
    ];
    const positions = treeLayout(nodes);
    const offsets = branchOffsets(nodes, positions, new Map(nodes.map(n => [n.id, n])));
    const ordered = nodes.filter(n => n.parentId === "root").sort((a,b) => positions.get(a.id)!.y - positions.get(b.id)!.y);
    expect(ordered.map(n => offsets.get(n.id))).toEqual([-12, 0, 12]);
    expect(offsets.get("leaf")).toBe(0);
  });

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
    const crowdedNodes: TreeNodeBox[] = [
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

    const positions = treeLayout(crowdedNodes);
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
    expect(floor).toBeLessThanOrEqual(0.3);
    expect(floor).toBeLessThanOrEqual(zoom);
    expect(bounds.width * zoom).toBeLessThanOrEqual(canvas.width * 0.8 + 1e-6);
    expect(bounds.height * zoom).toBeLessThanOrEqual(canvas.height * 0.8 + 1e-6);
  });

  it("never zooms in past 1 on small maps", () => {
    const small = treeLayout([{ id: "ws", parentId: null, width: 160, height: 64 }]);
    const bounds = computeMapBounds(small, new Map([["ws", { width: 160, height: 64 }]]));
    expect(fitZoomForBounds(bounds, { width: 900, height: 760 }, 0.1)).toBe(1);
    expect(fitMinZoom(bounds, { width: 900, height: 760 }, 0.1)).toBe(0.3);
  });

  it("fits 1,000 leaves on a 900x760 canvas without hitting a fixed zoom floor", () => {
    const nodes: TreeNodeBox[] = [{ id: "ws", parentId: null, ...measureNodeBox("WS", 0) }];
    const boxes = new Map<string, NodeBox>([["ws", { width: nodes[0]!.width!, height: nodes[0]!.height! }]]);
    for (let i = 0; i < 1000; i++) {
      const id = `leaf-${i}`;
      const box = measureNodeBox(`L${i}`, 1);
      nodes.push({ id, parentId: "ws", ...box });
      boxes.set(id, box);
    }
    const positions = treeLayout(nodes);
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

  it("focuses a selected card at readable zoom when the panel narrows the canvas", () => {
    const box = measureNodeBox("Search for attractive ideas for writing paper", 1, 12);
    const target = focusViewportForNode({ x: 320, y: 0 }, box, { x: 0, y: 0 }, { width: 530, height: 560 });
    expect(target.zoom).toBe(1);
    expect(target.x).toBeLessThan(320);
    expect(target.x).toBeGreaterThan(200);

    const narrow = focusViewportForNode({ x: 320, y: 0 }, box, { x: 0, y: 0 }, { width: 280, height: 320 });
    expect(narrow.zoom).toBeLessThan(1);
    expect(narrow.zoom).toBeGreaterThan(0.7);
  });
});
