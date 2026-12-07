import { describe, expect, it } from "vitest";
import {
  CONTROLS_CLEARANCE_LEFT,
  READABLE_MIN_ZOOM,
  computeMapBounds,
  computeReadableOpenViewport,
  computeSelectionViewport,
  type Bounds,
  type NodeBox,
  type Viewport,
} from "../web/src/ideaLayout.ts";

interface Center {
  x: number;
  y: number;
}

interface TestTree {
  nodes: { id: string; parentId: string | null }[];
  positions: Map<string, Center>;
  boxes: Map<string, NodeBox>;
}

const BOX: NodeBox = { width: 160, height: 40 };
const CANVAS: Bounds = { width: 900, height: 600 };

/** A root with `count` children in one column, `gap` px to the right of the root. */
function fan(count: number, gap: number): TestTree {
  const nodes: TestTree["nodes"] = [{ id: "root", parentId: null }];
  const positions = new Map<string, Center>([["root", { x: 0, y: 0 }]]);
  for (let i = 0; i < count; i++) {
    const id = `c${i}`;
    nodes.push({ id, parentId: "root" });
    positions.set(id, { x: gap, y: (i - (count - 1) / 2) * 60 });
  }
  const boxes = new Map(nodes.map((n) => [n.id, BOX]));
  return { nodes, positions, boxes };
}

/** A chain root -> n1 -> n2 ..., each `step` px to the right of its parent: wider than any canvas. */
function chain(length: number, step: number): TestTree {
  const nodes: TestTree["nodes"] = [];
  const positions = new Map<string, Center>();
  for (let i = 0; i < length; i++) {
    const id = i === 0 ? "root" : `n${i}`;
    nodes.push({ id, parentId: i === 0 ? null : i === 1 ? "root" : `n${i - 1}` });
    positions.set(id, { x: i * step, y: 0 });
  }
  const boxes = new Map(nodes.map((n) => [n.id, BOX]));
  return { nodes, positions, boxes };
}

/** The node's on-screen rectangle under a viewport. */
function screenRect(center: Center, box: NodeBox, v: Viewport) {
  return {
    left: (center.x - box.width / 2) * v.zoom + v.x,
    right: (center.x + box.width / 2) * v.zoom + v.x,
    top: (center.y - box.height / 2) * v.zoom + v.y,
    bottom: (center.y + box.height / 2) * v.zoom + v.y,
  };
}

function expectOnCanvas(center: Center, box: NodeBox, v: Viewport, canvas: Bounds = CANVAS) {
  const r = screenRect(center, box, v);
  expect(r.left).toBeGreaterThanOrEqual(0);
  expect(r.right).toBeLessThanOrEqual(canvas.width);
  expect(r.top).toBeGreaterThanOrEqual(0);
  expect(r.bottom).toBeLessThanOrEqual(canvas.height);
}

describe("computeReadableOpenViewport", () => {
  it("fits a small map whole without zooming in past 1", () => {
    const t = fan(3, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    const v = computeReadableOpenViewport(bounds, CANVAS);
    expect(v.zoom).toBe(1);
    for (const n of t.nodes) expectOnCanvas(t.positions.get(n.id)!, BOX, v);
    // The whole map stays right of the zoom controls.
    expect(bounds.minX * v.zoom + v.x).toBeGreaterThanOrEqual(CONTROLS_CLEARANCE_LEFT);
  });

  it("opens a wide map at the readable zoom with the root just right of the controls", () => {
    const t = chain(12, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    const root = { center: t.positions.get("root")!, box: BOX };
    const v = computeReadableOpenViewport(bounds, CANVAS, root);
    expect(v.zoom).toBe(READABLE_MIN_ZOOM);
    const r = screenRect(root.center, BOX, v);
    expect(r.left).toBe(CONTROLS_CLEARANCE_LEFT);
    expect((r.top + r.bottom) / 2).toBeCloseTo(CANVAS.height / 2);
  });
});

describe("computeSelectionViewport", () => {
  it("shows a map that fits at a readable zoom whole, whatever the current zoom", () => {
    const t = fan(3, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    const fitted = computeReadableOpenViewport(bounds, CANVAS);
    for (const zoom of [0.4, 1.5]) {
      const v = computeSelectionViewport("c1", t.nodes, t.positions, t.boxes, bounds, CANVAS, { x: 0, y: 0, zoom });
      expect(v).toEqual(fitted);
    }
  });

  it("keeps a readable zoom the user already has on a wide map", () => {
    const t = chain(12, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    for (const zoom of [READABLE_MIN_ZOOM, 0.9, 1, 1.6, 2]) {
      const v = computeSelectionViewport("n6", t.nodes, t.positions, t.boxes, bounds, CANVAS, { x: 0, y: 0, zoom });
      expect(v.zoom).toBe(zoom);
    }
  });

  it("raises a zoom below the readable minimum and caps one above 2", () => {
    const t = chain(12, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    const low = computeSelectionViewport("n6", t.nodes, t.positions, t.boxes, bounds, CANVAS, { x: 0, y: 0, zoom: 0.3 });
    const high = computeSelectionViewport("n6", t.nodes, t.positions, t.boxes, bounds, CANVAS, { x: 0, y: 0, zoom: 3 });
    expect(low.zoom).toBe(READABLE_MIN_ZOOM);
    expect(high.zoom).toBe(2);
  });

  it("brings the selected node fully on screen, wherever it is on a wide map", () => {
    const t = chain(12, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    const far: Viewport = { x: 5000, y: -3000, zoom: 1 };
    for (const id of ["root", "n1", "n6", "n11"]) {
      const v = computeSelectionViewport(id, t.nodes, t.positions, t.boxes, bounds, CANVAS, far);
      expectOnCanvas(t.positions.get(id)!, BOX, v);
    }
  });

  it("falls back to the open viewport when the selected node is not on the map", () => {
    const t = chain(12, 260);
    const bounds = computeMapBounds(t.positions, t.boxes);
    const root = { center: t.positions.get("root")!, box: BOX };
    const v = computeSelectionViewport("missing", t.nodes, t.positions, t.boxes, bounds, CANVAS, { x: 0, y: 0, zoom: 1.4 });
    expect(v).toEqual(computeReadableOpenViewport(bounds, CANVAS, root));
  });
});
