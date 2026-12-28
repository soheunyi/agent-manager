// Where the lines of the map run. The map draws them from here and Tidy judges them from here, so both mean the same lines.

import type { AtlasEdge } from "../../../shared/projectAtlas.ts";

export interface Card {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export type Side = "left" | "right" | "top" | "bottom";
type Point = readonly [number, number];

/** One line between two cards, and its place on the side of each. */
export interface Join {
  /** The same for a map that is loaded again. */
  key: string;
  from: Card;
  to: Card;
  /** The side of `from` it leaves. It arrives on the opposite side of `to`. */
  side: Side;
  /** Between 0 and 1, from the top or the left of the side. */
  start: number;
  end: number;
}
/** Which line has which place on a side, by card and side. */
export type Order = ReadonlyMap<string, readonly string[]>;

export interface Course {
  /** The line, as a cubic curve that ends at the back of the arrowhead. */
  curve: readonly [Point, Point, Point, Point];
  head: readonly [Point, Point, Point];
}

const OPPOSITE: Record<Side, Side> = { left: "right", right: "left", top: "bottom", bottom: "top" };
const OUT: Record<Side, Point> = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1] };
const HEAD = 11;
/** Half the width of the arrowhead for each pixel of its length. */
const SLIM = 0.42;
/** Leaves the edge of the card visible in front of the arrowhead. */
const NEAR = 1.5;

/** The side of `a` that a line to `b` leaves: the one with room for the calmer curve. */
export function facing(a: Card, b: Card): Side {
  const [dx, dy] = [b.x + b.w / 2 - a.x - a.w / 2, b.y + b.h / 2 - a.y - a.h / 2];
  const [gapX, gapY] = [Math.abs(dx) - (a.w + b.w) / 2, Math.abs(dy) - (a.h + b.h) / 2];
  // With room both ways, the way with less to shift sideways for each step ahead.
  const across = gapX > 0 && gapY > 0 ? Math.abs(dy) * gapY <= Math.abs(dx) * gapX : gapX >= gapY;
  return across ? (dx < 0 ? "left" : "right") : dy < 0 ? "top" : "bottom";
}

/** The lines of a map, and those at each card. One to a note that is not there, or to itself, has nowhere to go. */
export function joinCards(cards: readonly Card[], edges: readonly AtlasEdge[]): { joins: (Join | null)[]; at: Map<Card, Join[]> } {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const at = new Map<Card, Join[]>(cards.map((c) => [c, []]));
  const joins = edges.map((e, i): Join | null => {
    const [from, to] = [byId.get(e.from), byId.get(e.to)];
    if (!from || !to || from === to) return null;
    const join: Join = { key: `${e.from}\n${e.to}\n${i}`, from, to, side: facing(from, to), start: 0.5, end: 0.5 };
    at.get(from)!.push(join);
    at.get(to)!.push(join);
    return join;
  });
  return { joins, at };
}

const sideAt = (j: Join, card: Card): Side => (j.from === card ? j.side : OPPOSITE[j.side]);
const text = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Gives every line at a card its place. The n lines on a side, arriving or leaving, stand at 1/(n+1) to n/(n+1), in
 * the order of the cards they lead to. `kept` holds an earlier order for a side that still has the same lines.
 */
export function arrange(card: Card, joins: readonly Join[], kept?: Order): Map<string, string[]> {
  const order = new Map<string, string[]>();
  for (const side of ["left", "right", "top", "bottom"] as const) {
    const here = joins.filter((j) => sideAt(j, card) === side);
    if (here.length === 0) continue;
    const upright = side === "left" || side === "right";
    const other = (j: Join) => (j.from === card ? j.to : j.from);
    const middle = (c: Card) => (upright ? c.y + c.h / 2 : c.x + c.w / 2);
    const name = `${card.id}\n${side}`;
    const before = kept?.get(name);
    if (before?.length === here.length && here.every((j) => before.includes(j.key))) here.sort((p, q) => before.indexOf(p.key) - before.indexOf(q.key));
    // Two lines between the same two cards have the same order at both, so they do not cross.
    else here.sort((p, q) => middle(other(p)) - middle(other(q)) || text(other(p).id, other(q).id) || text(p.key, q.key));
    here.forEach((j, i) => {
      j[j.from === card ? "start" : "end"] = (i + 1) / (here.length + 1);
    });
    order.set(name, here.map((j) => j.key));
  }
  return order;
}

function spot(card: Card, side: Side, share: number): Point {
  if (side === "left" || side === "right") return [side === "left" ? card.x : card.x + card.w, card.y + card.h * share];
  return [card.x + card.w * share, side === "top" ? card.y : card.y + card.h];
}

/** Leaves and arrives at a right angle. It never turns back on itself, however close the cards are. */
export function courseOf(j: Join): Course {
  const [nx, ny] = OUT[j.side];
  const p = spot(j.from, j.side, j.start);
  const q = spot(j.to, OPPOSITE[j.side], j.end);
  const gap = (q[0] - p[0]) * nx + (q[1] - p[1]) * ny;
  const near = gap > 2 * NEAR ? NEAR : 0;
  // Between cards that nearly touch the head is smaller, so some of the line is left.
  const long = gap > 0 ? Math.min(HEAD, (gap - near) * 0.6) : HEAD;
  const tip: Point = [q[0] - nx * near, q[1] - ny * near];
  const back: Point = [tip[0] - nx * long, tip[1] - ny * long];
  const ahead = gap - near - long;
  // Cards that cover each other leave no room for a curve.
  const bend = ahead > 0 ? Math.min(ahead, Math.max(ahead / 2, 0.4 * Math.hypot(back[0] - p[0], back[1] - p[1]))) : 0;
  const half = long * SLIM;
  return {
    curve: [p, [p[0] + nx * bend, p[1] + ny * bend], [back[0] - nx * bend, back[1] - ny * bend], back],
    head: [tip, [back[0] - ny * half, back[1] + nx * half], [back[0] + ny * half, back[1] - nx * half]],
  };
}

export function pointAt([p, q, r, s]: Course["curve"], t: number): Point {
  const u = 1 - t;
  const at = (i: 0 | 1) => u * u * u * p[i] + 3 * u * u * t * q[i] + 3 * u * t * t * r[i] + t * t * t * s[i];
  return [at(0), at(1)];
}

export interface Drawn {
  line: string;
  head: string;
  middle: Point;
}

/** Everything the map draws, in the order of its edges. */
export function drawLines(cards: readonly Card[], edges: readonly AtlasEdge[], kept?: Order): { lines: (Drawn | null)[]; order: Order } {
  const { joins, at } = joinCards(cards, edges);
  const order = new Map<string, string[]>();
  for (const [card, here] of at) for (const [name, keys] of arrange(card, here, kept)) order.set(name, keys);
  const put = (p: Point) => `${+p[0].toFixed(2)} ${+p[1].toFixed(2)}`;
  const lines = joins.map((j) => {
    if (!j) return null;
    const { curve, head } = courseOf(j);
    return { line: `M${put(curve[0])}C${curve.slice(1).map(put).join(" ")}`, head: `M${head.map(put).join("L")}Z`, middle: pointAt(curve, 0.5) };
  });
  return { lines, order };
}
