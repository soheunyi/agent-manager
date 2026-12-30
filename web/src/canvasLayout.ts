// Geometry for the free-form map: where cards go once the user has placed something, and lines that
// still read well when a card can sit on any side of another.

import type { CanvasPoint } from "../../shared/ideaCanvas.ts";
import { stackLayout, TREE_COLUMN_GAP, type NodeBox, type TreeNodeBox } from "./ideaLayout.ts";

export interface Rect extends CanvasPoint {
  width: number;
  height: number;
}

const CARD_GAP = 18;
/** Below this horizontal gap a parent-child line leaves from the top or bottom instead of the side. */
const SIDE_GAP = 40;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Moves a card straight down until it touches nothing. */
export function freeSpot(card: Rect, taken: readonly Rect[]): CanvasPoint {
  let y = card.y;
  for (;;) {
    const hit = taken.find(
      (t) =>
        card.x < t.x + t.width + CARD_GAP && t.x < card.x + card.width + CARD_GAP &&
        y < t.y + t.height + CARD_GAP && t.y < y + card.height + CARD_GAP,
    );
    if (!hit) return { x: card.x, y };
    y = hit.y + hit.height + CARD_GAP;
  }
}

/** The automatic tree, as top-left corners. */
export function tidyPositions(nodes: readonly TreeNodeBox[], layout = stackLayout): Map<string, CanvasPoint> {
  const centers = layout(nodes);
  return new Map(
    nodes.map(({ id, width, height }) => {
      const { x, y } = centers.get(id)!;
      return [id, { x: x - width / 2, y: y - height / 2 }];
    }),
  );
}

/**
 * Uses the saved place of every idea that has one. An idea without one (just added, or just unhidden)
 * goes beside its parent, under its placed siblings, in the first free spot. Without siblings it goes on
 * the side away from the grandparent, so a branch on the left keeps growing to the left.
 */
export function placeIdeas(
  nodes: readonly TreeNodeBox[],
  saved: Readonly<Record<string, CanvasPoint>>,
  obstacles: readonly Rect[],
  layout = stackLayout,
): Map<string, CanvasPoint> {
  if (!nodes.some((n) => saved[n.id])) return tidyPositions(nodes, layout);
  const placed = new Map<string, CanvasPoint>();
  const taken = [...obstacles];
  const place = (node: TreeNodeBox, at: CanvasPoint) => {
    placed.set(node.id, at);
    taken.push({ ...at, width: node.width, height: node.height });
  };
  for (const node of nodes) if (saved[node.id]) place(node, saved[node.id]!);

  const byId = new Map(nodes.map((n) => [n.id, n]));
  let waiting = nodes.filter((n) => !placed.has(n.id));
  while (waiting.length > 0) {
    // Parents first. A parent that never gets a place would mean a cycle, so then place what is left as is.
    const ready = waiting.filter((n) => n.parentId === null || placed.has(n.parentId));
    for (const node of ready.length > 0 ? ready : waiting) {
      const parent = node.parentId === null ? undefined : byId.get(node.parentId);
      const from = parent && placed.get(parent.id);
      let start: CanvasPoint = { x: 0, y: 0 };
      if (parent && from) {
        const middle = from.x + parent.width / 2;
        const siblings = nodes.filter((n) => n.parentId === parent.id && placed.has(n.id));
        const onLeft = siblings.filter((n) => placed.get(n.id)!.x + n.width <= from.x);
        const onRight = siblings.filter((n) => placed.get(n.id)!.x >= from.x + parent.width);
        const above = parent.parentId === null ? undefined : byId.get(parent.parentId);
        const aboveAt = above && placed.get(above.id);
        const left = onLeft.length !== onRight.length
          ? onLeft.length > onRight.length
          : above !== undefined && aboveAt !== undefined && aboveAt.x + above.width / 2 > middle;
        const last = (left ? onLeft : onRight).reduce<{ near: number; bottom: number } | null>((low, n) => {
          const p = placed.get(n.id)!;
          return !low || p.y + n.height > low.bottom ? { near: left ? p.x + n.width : p.x, bottom: p.y + n.height } : low;
        }, null);
        const near = last?.near ?? (left ? from.x - TREE_COLUMN_GAP : from.x + parent.width + TREE_COLUMN_GAP);
        start = { x: left ? near - node.width : near, y: last ? last.bottom + CARD_GAP : from.y + (parent.height - node.height) / 2 };
      }
      place(node, freeSpot({ ...start, width: node.width, height: node.height }, taken));
    }
    waiting = waiting.filter((n) => !placed.has(n.id));
  }
  return placed;
}

/** The given ideas with everything below them. */
export function withDescendants(ids: Iterable<string>, nodes: readonly { id: string; parentId: string | null }[]): Set<string> {
  const out = new Set(ids);
  for (let size = -1; size !== out.size; ) {
    size = out.size;
    for (const node of nodes) if (node.parentId !== null && out.has(node.parentId)) out.add(node.id);
  }
  return out;
}

/**
 * Turns a dragged branch around when it crosses to the other side of its parent, so its sub-ideas point
 * away from the parent and the parent's line does not run through them. A branch that already points away,
 * or that stays on its side, keeps the arrangement the user made.
 */
export function turnBranch(moved: ReadonlyMap<string, Rect>, id: string, startX: number, parent: Rect): Map<string, CanvasPoint> {
  const out = new Map<string, CanvasPoint>([...moved].map(([key, { x, y }]) => [key, { x, y }]));
  const card = moved.get(id)!;
  const below = [...moved].filter(([key]) => key !== id);
  if (below.length === 0) return out;
  const middle = card.x + card.width / 2;
  const parentMiddle = parent.x + parent.width / 2;
  const crossed = startX + card.width / 2 > parentMiddle !== middle > parentMiddle;
  const lean = below.reduce((sum, [, r]) => sum + r.x + r.width / 2 - middle, 0);
  if (!crossed || lean > 0 !== parentMiddle > middle) return out;
  for (const [key, r] of below) out.set(key, { x: 2 * middle - r.x - r.width, y: r.y });
  return out;
}

export interface Line {
  path: string;
  /** Where a label or button sits. */
  x: number;
  y: number;
}

/** The edge of `a` that faces `b`, as the direction pointing out of it. */
function facing(a: Rect, b: Rect) {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2);
  const dy = b.y + b.height / 2 - (a.y + a.height / 2);
  // Leave through the wider gap, so the curve has room to turn and never loops back.
  const gapX = Math.abs(dx) - (a.width + b.width) / 2;
  const gapY = Math.abs(dy) - (a.height + b.height) / 2;
  const sideways = gapX >= gapY;
  return { dx, gapX, gapY, nx: sideways ? Math.sign(dx) || 1 : 0, ny: sideways ? 0 : Math.sign(dy) || 1 };
}

/**
 * A curve between the sides of two cards that face each other. `gap` is left free at the far end, and
 * `offset` moves the start along its edge.
 */
export function facingLine(a: Rect, b: Rect, gap = 0, offset = 0): Line & { arrow: string } {
  const { gapX, gapY, nx, ny } = facing(a, b);
  const x1 = a.x + a.width / 2 + (nx * a.width) / 2 + Math.abs(ny) * offset;
  const y1 = a.y + a.height / 2 + (ny * a.height) / 2 + Math.abs(nx) * offset;
  const tipX = b.x + b.width / 2 - nx * (b.width / 2 + Math.min(gap, 3));
  const tipY = b.y + b.height / 2 - ny * (b.height / 2 + Math.min(gap, 3));
  const x2 = tipX - nx * gap;
  const y2 = tipY - ny * gap;
  const bend = clamp(Math.hypot(x2 - x1, y2 - y1) * 0.4, 12, clamp(Math.max(gapX, gapY), 24, 140));
  const [c1x, c1y, c2x, c2y] = [x1 + nx * bend, y1 + ny * bend, tipX - nx * bend, tipY - ny * bend];
  return {
    path: `M ${x1} ${y1} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${x2} ${y2}`,
    arrow: `M ${tipX} ${tipY} L ${x2 - ny * 4.5} ${y2 - nx * 4.5} L ${x2 + ny * 4.5} ${y2 + nx * 4.5} Z`,
    x: (x1 + 3 * c1x + 3 * c2x + x2) / 8,
    y: (y1 + 3 * c1y + 3 * c2y + y2) / 8,
  };
}

/** The parent's edge a child's line leaves from: right (1), left (-1), or top or bottom (0). */
export function branchSide(parent: Rect, child: Rect): -1 | 0 | 1 {
  const toRight = child.x - (parent.x + parent.width);
  const toLeft = parent.x - (child.x + child.width);
  if (Math.max(toRight, toLeft) < SIDE_GAP) return 0;
  return toRight >= toLeft ? 1 : -1;
}

/** Room between two lines leaving the top or bottom of a card, and the part of that edge kept free at each end. */
const EXIT_STEP = 24;
const EXIT_MARGIN = 16;

/**
 * How far each line starts from the middle of the parent's edge. Every edge fans out alone: the sides from
 * top to bottom as in the automatic tree, the top and bottom from left to right.
 */
export function branchExits(
  nodes: readonly { id: string; parentId: string | null }[],
  rects: ReadonlyMap<string, Rect>,
): Map<string, number> {
  const edges = new Map<string, { id: string; parent: Rect; along: number; upright: boolean }[]>();
  for (const { id, parentId } of nodes) {
    if (parentId === null) continue;
    const [parent, child] = [rects.get(parentId)!, rects.get(id)!];
    const side = branchSide(parent, child);
    const { dx, gapY, nx, ny } = side === 0 ? facing(parent, child) : { dx: 0, gapY: 0, nx: side, ny: 0 };
    const key = `${parentId}:${nx}:${ny}`;
    // Sorted by direction, not by x: a near card must start outside a farther one that lies beyond it, or their lines cross.
    const along = ny === 0 ? child.y + child.height / 2 : dx / Math.max(1, gapY);
    edges.set(key, [...(edges.get(key) ?? []), { id, parent, along, upright: ny !== 0 }]);
  }
  const exits = new Map<string, number>();
  for (const lines of edges.values()) {
    const { parent, upright } = lines[0]!;
    const [step, room] = upright ? [EXIT_STEP, parent.width - 2 * EXIT_MARGIN] : [12, parent.height - 16];
    const gaps = lines.length - 1;
    const spread = Math.min(step * gaps, Math.max(0, room));
    lines.sort((a, b) => a.along - b.along);
    lines.forEach(({ id }, index) => exits.set(id, gaps === 0 ? 0 : spread * (index / gaps - 0.5)));
  }
  return exits;
}

/**
 * A parent-child line on a free-form map. Beside the parent it has the automatic tree's shape, so the first
 * drag changes no other line. Above or below the parent it runs between the facing edges. `offset` moves the
 * start along the parent's edge.
 */
export function branchLine(parent: Rect, child: Rect, offset = 0): Line {
  const dir = branchSide(parent, child);
  if (dir === 0) return facingLine(parent, child, 0, offset);
  const x1 = dir === 1 ? parent.x + parent.width : parent.x;
  const x2 = dir === 1 ? child.x : child.x + child.width;
  const y1 = parent.y + parent.height / 2 + offset;
  const y2 = child.y + child.height / 2;
  const start = dir * Math.max(dir * x1, dir * x2 - TREE_COLUMN_GAP) + dir * 6;
  const end = x2 - dir * 18;
  const mid = (start + end) / 2;
  return {
    path: `M ${x1} ${y1} H ${start} C ${mid} ${y1}, ${mid} ${y2}, ${end} ${y2} H ${x2}`,
    x: mid,
    y: (y1 + y2) / 2,
  };
}

export const rectOf = (at: CanvasPoint, box: NodeBox): Rect => ({ x: at.x, y: at.y, width: box.width, height: box.height });
