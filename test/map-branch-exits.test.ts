// Where parent-child lines leave a card on the free-form map. Synthetic cards only.
import { describe, expect, it } from "vitest";
import { branchExits, branchLine, facingLine, type Rect } from "../web/src/canvasLayout.ts";
import { branchOffsets } from "../web/src/ideaLayout.ts";

const PARENT: Rect = { x: 0, y: 0, width: 200, height: 50 };
const card = (centerX: number, y: number, width = 160, height = 40): Rect => ({ x: centerX - width / 2, y, width, height });

function exits(children: Record<string, Rect>, parent = PARENT) {
  const nodes = [{ id: "p", parentId: null }, ...Object.keys(children).map((id) => ({ id, parentId: "p" }))];
  return branchExits(nodes, new Map([["p", parent], ...Object.entries(children)]));
}
const numbers = (path: string) => path.match(/-?\d+(\.\d+)?(e-?\d+)?/g)!.map(Number);
const start = (path: string) => numbers(path).slice(0, 2);
/** Points along a line that is one curve, `M x y C x y, x y, x y`. */
function curve(path: string): [number, number][] {
  const p = numbers(path);
  expect(p).toHaveLength(8);
  const at = (t: number, k: 0 | 1) =>
    (1 - t) ** 3 * p[k]! + 3 * (1 - t) ** 2 * t * p[2 + k]! + 3 * (1 - t) * t ** 2 * p[4 + k]! + t ** 3 * p[6 + k]!;
  return Array.from({ length: 61 }, (_, i) => [at(i / 60, 0), at(i / 60, 1)]);
}
function crosses(a: [number, number][], b: [number, number][]) {
  const turn = (p: number[], q: number[], r: number[]) =>
    Math.sign((q[0]! - p[0]!) * (r[1]! - p[1]!) - (q[1]! - p[1]!) * (r[0]! - p[0]!));
  return a.slice(1).some((a2, i) => b.slice(1).some((b2, j) =>
    turn(a[i]!, a2, b[j]!) * turn(a[i]!, a2, b2) < 0 && turn(b[j]!, b2, a[i]!) * turn(b[j]!, b2, a2) < 0));
}

describe("line starts on the map", () => {
  it("starts two lines below a card at different points, left to right", () => {
    const children = { right: card(130, 150), left: card(-50, 150) };
    const out = exits(children);
    expect(out.get("left")).toBe(-12);
    expect(out.get("right")).toBe(12);
    expect(start(branchLine(PARENT, children.left, out.get("left")).path)).toEqual([88, 50]);
    expect(start(branchLine(PARENT, children.right, out.get("right")).path)).toEqual([112, 50]);
  });

  it("fans the top and the bottom alone and centers a line that is alone on its edge", () => {
    const out = exits({ up: card(110, -120), a: card(-60, 150), b: card(100, 150), c: card(260, 150) });
    expect(out.get("up")).toBe(0);
    expect(["a", "b", "c"].map((id) => out.get(id))).toEqual([-24, 0, 24]);
    const above = exits({ b: card(200, -120), a: card(0, -120), low: card(0, 150) });
    expect(["a", "b", "low"].map((id) => above.get(id))).toEqual([-12, 12, 0]);
  });

  it("does not mix the edges of two parents", () => {
    const rects = new Map([["p", PARENT], ["q", card(100, 200, 200, 50)], ["r", card(100, 400)]]);
    const out = branchExits([{ id: "p", parentId: null }, { id: "q", parentId: "p" }, { id: "r", parentId: "q" }], rects);
    expect([...out.values()]).toEqual([0, 0]);
  });

  it("keeps every start on the card, clear of its corners, when the edge is crowded", () => {
    for (const parent of [PARENT, { ...PARENT, width: 90 }, { ...PARENT, width: 20 }]) {
      const children = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`c${i}`, card(parent.width / 2, 150 + i * 60, 60)]));
      const out = exits(children, parent);
      expect(out.size).toBe(30);
      const xs = Object.entries(children).map(([id, child]) => start(branchLine(parent, child, out.get(id)).path)[0]!);
      const margin = Math.min(16, parent.width / 2);
      expect(Math.min(...xs)).toBeGreaterThanOrEqual(margin - 1e-9);
      expect(Math.max(...xs)).toBeLessThanOrEqual(parent.width - margin + 1e-9);
      if (parent.width > 32) expect(new Set(xs).size).toBe(30);
    }
  });

  it("does not cross lines to a near and a farther card on the same side", () => {
    for (const sign of [1, -1]) for (const up of [false, true]) {
      const place = (dx: number, gap: number) => card(100 + sign * dx, up ? -gap - 40 : 50 + gap);
      const children = { near: place(120, 60), far: place(170, 260) };
      const out = exits(children);
      expect(Math.sign(out.get("near")! - out.get("far")!)).toBe(sign);
      const [near, far] = (["near", "far"] as const).map((id) => curve(branchLine(PARENT, children[id], out.get(id)).path));
      expect(crosses(near!, far!)).toBe(false);
      // The plain left-to-right order would cross here.
      const swapped = (["near", "far"] as const).map((id) => curve(branchLine(PARENT, children[id], -out.get(id)!).path));
      expect(crosses(swapped[0]!, swapped[1]!)).toBe(true);
    }
  });

  it("keeps the automatic tree's starts on the left and right", () => {
    for (const x of [400, -300]) {
      const children: Record<string, Rect> = { c: card(x, 160), a: card(x, -80), b: card(x, 20) };
      const all = { p: PARENT, ...children };
      const nodes = Object.keys(all).map((id) => ({ id, parentId: id === "p" ? null : "p" }));
      const centers = new Map(Object.entries(all).map(([id, r]) => [id, { x: r.x + r.width / 2, y: r.y + r.height / 2 }]));
      const tree = branchOffsets(nodes, centers, new Map(Object.entries(all)));
      const out = exits({ ...children, below: card(100, 150) });
      expect(["a", "b", "c"].map((id) => out.get(id))).toEqual([-12, 0, 12]);
      for (const [id, offset] of tree) expect(out.get(id)).toBe(offset);
      expect(out.get("below")).toBe(0);
    }
  });

  it("counts a card just beside its parent as part of that side", () => {
    const children = { close: card(300, 0), far: card(400, 90) };
    const out = exits(children);
    expect([out.get("close"), out.get("far")]).toEqual([-6, 6]);
    expect(start(branchLine(PARENT, children.close, out.get("close")).path)).toEqual([200, 19]);
    expect(start(branchLine(PARENT, children.far, out.get("far")).path)).toEqual([200, 31]);
  });

  it("puts the label on the moved line and leaves manual connections centered", () => {
    const child = card(-50, 150);
    const line = branchLine(PARENT, child, -40);
    const [x, y] = curve(line.path)[30]!;
    expect(line.x).toBeCloseTo(x, 9);
    expect(line.y).toBeCloseTo(y, 9);
    expect(line.x).not.toBeCloseTo(branchLine(PARENT, child).x, 1);
    expect(start(facingLine(PARENT, child, 8).path)).toEqual([100, 50]);
  });
});
