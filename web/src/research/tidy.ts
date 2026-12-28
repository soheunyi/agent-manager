// Tidies an arrangement made by hand instead of replacing it, as Research Manager does (its tidy.js).
//
// It starts from where the notes are and moves one note, or one group, at a time to the nearby place that helps the
// map most, until no move helps enough. Every move has a price, so a note that is not part of a problem stays. Nothing
// is random: the same map always gives the same result, and tidying that result changes nothing, except on a map so
// large that the first run stopped early.
//
// Research Manager looks at each line alone. Here a line also has its place among the others on a side, so a move
// counts for every line of the note and of the notes it is connected to.

import type { AtlasEdge } from "../../../shared/projectAtlas.ts";
import { arrange, courseOf, facing, joinCards, pointAt, type Card, type Join } from "./lines.ts";

export interface Placed extends Card {
  group: string | null;
}
type Box = Omit<Card, "id">;
type Spot = [number, number];
interface Trace {
  xs: number[];
  ys: number[];
  length: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
}
interface Line extends Join {
  trace: Trace;
  heading: Spot;
}
interface Unit {
  /** Where the frame and the cards were at first. Places are worked out from here, so a try that is taken back leaves no trace. */
  first: readonly Spot[];
  moved: Spot;
  members: Card[];
  movable: boolean;
  /** Research Manager draws a frame around a group. */
  pad: number;
  box: Box;
  /** Its own lines. */
  links: Line[];
  /** The cards whose lines can get other places when it moves, and all lines there. */
  near: Card[];
  lines: Line[];
}

/** Free space wanted around a note. */
const GAP = 24;
const FRAME = 18;
/** The distance to a neighbour when a note is put beside it, with room for an arrow. */
const BESIDE = 72;
/** A line up to this length is short enough. */
const SHORT = 140;
/** A line this close to another note reads as touching it. */
const CLEAR = 8;
/** What a move must be worth, so that no note shifts for a trifle. */
const WORTH_IT = 40;
const SEGMENTS = 14;
const STEP = 24;
const RINGS = [1, 2, 3, 4, 6, 8, 11, 15, 20];
const DIRECTIONS = 16;
/** A note is lined up with the notes it is connected to and this many of the nearest others. */
const NEAREST = 10;
/** So that a very large map cannot freeze the page. */
const MAX_WORK = 8e7;

/** What each flaw costs, in pixels of line. */
const COST = {
  overlap: 1500,
  overlapDepth: 10,
  behind: 500,
  behindLength: 1,
  crossing: 200,
  length: 1,
  cramped: 4,
  move: 0.5,
  /** A line that led down should not lead up afterwards. A turn of up to about 45 degrees is free. */
  turned: 350,
  /** Decides between places that are equally good otherwise. */
  aligned: -18,
};

function traceOf(join: Join): Trace {
  const { curve } = courseOf(join);
  const trace: Trace = { xs: [], ys: [], length: 0, left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (let i = 0; i <= SEGMENTS; i++) {
    const [x, y] = pointAt(curve, i / SEGMENTS);
    if (i > 0) trace.length += Math.hypot(x - trace.xs[i - 1]!, y - trace.ys[i - 1]!);
    trace.xs.push(x);
    trace.ys.push(y);
    trace.left = Math.min(trace.left, x);
    trace.right = Math.max(trace.right, x);
    trace.top = Math.min(trace.top, y);
    trace.bottom = Math.max(trace.bottom, y);
  }
  return trace;
}

// The next two run many thousand times for one map, so they are written for speed.

/** The length of a line that runs behind a card. */
function hidden(line: Trace, box: Box): number {
  const left = box.x - CLEAR;
  const top = box.y - CLEAR;
  const right = box.x + box.w + CLEAR;
  const bottom = box.y + box.h + CLEAR;
  if (line.right <= left || line.left >= right || line.bottom <= top || line.top >= bottom) return 0;
  const { xs, ys } = line;
  let total = 0;
  for (let i = 1; i < xs.length; i++) {
    const x = xs[i - 1]!;
    const y = ys[i - 1]!;
    const dx = xs[i]! - x;
    const dy = ys[i]! - y;
    // The part of the piece inside the box, one direction at a time.
    let from = 0;
    let to = 1;
    if (dx) {
      const [p, q] = dx > 0 ? [left, right] : [right, left];
      from = Math.max(from, (p - x) / dx);
      to = Math.min(to, (q - x) / dx);
    } else if (x <= left || x >= right) continue;
    if (dy) {
      const [p, q] = dy > 0 ? [top, bottom] : [bottom, top];
      from = Math.max(from, (p - y) / dy);
      to = Math.min(to, (q - y) / dy);
    } else if (y <= top || y >= bottom) continue;
    if (to > from) total += (to - from) * Math.hypot(dx, dy);
  }
  return total;
}

function cross(a: Trace, b: Trace): boolean {
  if (a.right < b.left || b.right < a.left || a.bottom < b.top || b.bottom < a.top) return false;
  const { xs, ys } = b;
  for (let i = 1; i < a.xs.length; i++) {
    const px = a.xs[i - 1]!;
    const py = a.ys[i - 1]!;
    const qx = a.xs[i]!;
    const qy = a.ys[i]!;
    if ((px < b.left && qx < b.left) || (px > b.right && qx > b.right) || (py < b.top && qy < b.top) || (py > b.bottom && qy > b.bottom)) continue;
    // On which side of this piece the other line lies. Only where that changes can the two meet.
    let last = (qx - px) * (ys[0]! - py) - (qy - py) * (xs[0]! - px);
    for (let j = 1; j < xs.length; j++) {
      const next = (qx - px) * (ys[j]! - py) - (qy - py) * (xs[j]! - px);
      if (last * next < 0) {
        const rx = xs[j - 1]!;
        const ry = ys[j - 1]!;
        const sx = xs[j]! - rx;
        const sy = ys[j]! - ry;
        if ((sx * (py - ry) - sy * (px - rx)) * (sx * (qy - ry) - sy * (qx - rx)) < 0) return true;
      }
      last = next;
    }
  }
  return false;
}

function around(boxes: readonly Box[], pad: number): Box {
  const [x, y] = [Math.min(...boxes.map((b) => b.x)) - pad, Math.min(...boxes.map((b) => b.y)) - pad];
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) + pad - x, h: Math.max(...boxes.map((b) => b.y + b.h)) + pad - y };
}

/** Free space between two boxes along the axis that separates them. Negative when they overlap. */
const space = (a: Box, b: Box): number => Math.max(b.x - a.x - a.w, a.x - b.x - b.w, b.y - a.y - a.h, a.y - b.y - b.h);

function heading(a: Box, b: Box): Spot {
  const [dx, dy] = [b.x + b.w / 2 - a.x - a.w / 2, b.y + b.h / 2 - a.y - a.h / 2];
  const length = Math.hypot(dx, dy) || 1;
  return [dx / length, dy / length];
}

/** New places for the notes that move, by ID. With `only`, the other notes stay and are kept clear of. */
export function tidy(notes: readonly Placed[], edges: readonly AtlasEdge[], only: ReadonlySet<string> | null = null): Map<string, { x: number; y: number }> {
  const cards = notes.map(({ id, x, y, w, h }): Card => ({ id, x, y, w, h }));
  const { joins, at } = joinCards(cards, edges);
  for (const [card, here] of at) arrange(card, here);
  const lines = joins.flatMap((j) => (j ? [Object.assign(j, { trace: traceOf(j), heading: heading(j.from, j.to) }) as Line] : []));
  const linesAt = at as Map<Card, Line[]>;

  // A group keeps its inner arrangement and moves as one, unless only a part of it, or nothing else, is to move.
  const chosen = notes.filter((n) => !only || only.has(n.id));
  const inside = only !== null && !!chosen[0]?.group && chosen.every((n) => n.group === chosen[0]!.group);
  const members = new Map<string, Card[]>();
  notes.forEach((n, i) => {
    const mates = notes.filter((m) => m.group === n.group);
    const taken = only ? mates.filter((m) => only.has(m.id)).length : mates.length;
    // A group that stays keeps its frame too, so nothing is put inside it.
    const whole = n.group !== null && (taken === 0 || (taken === mates.length && !inside));
    const name = whole ? `group ${n.group}` : `note ${n.id}`;
    members.set(name, [...(members.get(name) ?? []), cards[i]!]);
  });
  const units = [...members.values()].map((own): Unit => {
    const pad = own.length > 1 ? FRAME : 0;
    const links = [...new Set(own.flatMap((c) => linesAt.get(c)!))];
    const near = [...new Set([...own, ...links.flatMap((l) => [l.from, l.to])])];
    const box = around(own, pad);
    return { first: [box, ...own].map(({ x, y }): Spot => [x, y]), moved: [0, 0], members: own, movable: !only || only.has(own[0]!.id), pad, box, links, near, lines: [...new Set(near.flatMap((c) => linesAt.get(c)!))] };
  });
  const unitOf = new Map(units.flatMap((u) => u.members.map((c) => [c, u] as const)));

  let work = 0;
  let home = new Map(units.map((u) => [u, { x: u.box.x, y: u.box.y }]));

  const put = (unit: Unit, by: Spot) => {
    unit.moved = by;
    [unit.box, ...unit.members].forEach((box, i) => {
      box.x = unit.first[i]![0] + by[0];
      box.y = unit.first[i]![1] + by[1];
    });
  };
  const redraw = (moved: readonly Unit[]) => {
    for (const u of moved) for (const l of u.links) l.side = facing(l.from, l.to);
    for (const u of moved) for (const c of u.near) arrange(c, linesAt.get(c)!);
    for (const u of moved) for (const l of u.lines) l.trace = traceOf(l);
  };

  /** Everything that a move of these units can change about the flaws of the map. Stops above the limit. */
  const cost = (moved: readonly Unit[], limit = Infinity): number => {
    let total = 0;
    work += moved.length * units.length;
    for (const u of moved) {
      const { box } = u;
      const from = home.get(u)!;
      total += COST.move * Math.hypot(box.x - from.x, box.y - from.y);
      let [column, row] = [false, false];
      for (const other of units) {
        if (other === u || (moved.includes(other) && moved.indexOf(other) < moved.indexOf(u))) continue;
        const free = space(box, other.box);
        if (free < GAP) total += COST.overlap * (free < 0 ? 1 : 0.3) + COST.overlapDepth * (GAP - free);
        if (free < 400) {
          column ||= box.x === other.box.x || box.x + box.w / 2 === other.box.x + other.box.w / 2;
          row ||= box.y === other.box.y || box.y + box.h / 2 === other.box.y + other.box.h / 2;
        }
      }
      total += COST.aligned * (Number(column) + Number(row));
    }
    if (total > limit) return total;
    redraw(moved);
    const own = new Set(moved.flatMap((u) => u.lines));
    work += (own.size + moved.length) * (cards.length + lines.length);
    const done = new Set<Line>();
    for (const l of own) {
      const { from, to, trace } = l;
      total += COST.length * Math.max(0, trace.length - SHORT);
      total += COST.cramped * Math.max(0, 2 * GAP - space(from, to));
      const [hx, hy] = heading(from, to);
      total += COST.turned * Math.max(0, 0.7 - (hx * l.heading[0] + hy * l.heading[1]));
      for (const c of cards) {
        const behind = c === from || c === to ? 0 : hidden(trace, c);
        if (behind) total += COST.behind + COST.behindLength * behind;
      }
      done.add(l);
      for (const other of lines) if (!done.has(other) && cross(trace, other.trace)) total += COST.crossing;
      if (total > limit) return total;
    }
    for (const l of lines) {
      if (own.has(l)) continue;
      for (const u of moved) {
        for (const c of u.members) {
          const behind = hidden(l.trace, c);
          if (behind) total += COST.behind + COST.behindLength * behind;
        }
      }
      if (total > limit) return total;
    }
    return total;
  };

  /** Places worth a try: rings around the note, and spots beside or in line with other notes. */
  const places = (u: Unit): Spot[] => {
    const { box, pad } = u;
    const { x, y } = home.get(u)!;
    const spots: Spot[] = [[x, y]];
    for (const ring of RINGS) {
      for (let k = 0; k < DIRECTIONS; k++) {
        const angle = (2 * Math.PI * k) / DIRECTIONS;
        spots.push([box.x + Math.round(ring * Math.cos(angle)) * STEP, box.y + Math.round(ring * Math.sin(angle)) * STEP]);
      }
    }
    const linked = new Set(u.links.flatMap((l) => [unitOf.get(l.from)!, unitOf.get(l.to)!]));
    linked.delete(u);
    const others = units.filter((v) => v !== u && !linked.has(v)).sort((v, w) => space(box, v.box) - space(box, w.box));
    for (const { box: other } of [...linked, ...others.slice(0, NEAREST)]) {
      const xs = [other.x, other.x + (other.w - box.w) / 2, other.x + other.w - box.w];
      const ys = [other.y, other.y + (other.h - box.h) / 2, other.y + other.h - box.h];
      for (const gap of [GAP + pad, BESIDE]) {
        for (const at of xs) spots.push([at, other.y - box.h - gap], [at, other.y + other.h + gap]);
        for (const at of ys) spots.push([other.x - box.w - gap, at], [other.x + other.w + gap, at]);
      }
      spots.push([xs[0]!, box.y], [xs[1]!, box.y], [box.x, ys[0]!], [box.x, ys[1]!]);
    }
    return spots.map(([at, down]) => [Math.round(at), Math.round(down)]);
  };
  const move = (u: Unit, [x, y]: Spot) => put(u, [x - u.first[0]![0], y - u.first[0]![1]]);

  /** The best place for a unit and what the map gains, or null when it should stay. */
  const bestMove = (u: Unit): { u: Unit; target: Spot; gain: number } | null => {
    if (work > MAX_WORK) return null;
    const start = u.moved;
    const now = cost([u]);
    let best = now - WORTH_IT;
    let target: Spot | null = null;
    for (const spot of places(u)) {
      move(u, spot);
      const value = cost([u], best);
      if (value < best) [best, target] = [value, spot];
    }
    put(u, start);
    redraw([u]);
    return target && { u, target, gain: now - best };
  };

  const tryMove = ({ u, target }: { u: Unit; target: Spot }): boolean => {
    const start = u.moved;
    const limit = cost([u]) - WORTH_IT;
    move(u, target);
    if (cost([u], limit) < limit) return true;
    put(u, start);
    redraw([u]);
    return false;
  };

  /** Tries two units in each other's place. */
  const exchange = (u: Unit, v: Unit): boolean => {
    const limit = cost([u, v]) - WORTH_IT;
    const [a, b] = [u.box, v.box];
    const [dx, dy] = [Math.round(b.x + b.w / 2 - a.x - a.w / 2), Math.round(b.y + b.h / 2 - a.y - a.h / 2)];
    const [mine, theirs] = [u.moved, v.moved];
    put(u, [mine[0] + dx, mine[1] + dy]);
    put(v, [theirs[0] - dx, theirs[1] - dy]);
    if (cost([u, v], limit) < limit) return true;
    put(u, mine);
    put(v, theirs);
    redraw([u, v]);
    return false;
  };
  const tangled = (u: Unit): boolean =>
    u.links.some((l) => cards.some((c) => c !== l.from && c !== l.to && hidden(l.trace, c) > 0) || lines.some((other) => other !== l && cross(l.trace, other.trace)));

  const movable = units.filter((u) => u.movable);
  /** The most useful move first, until there is none. Says whether anything moved. */
  const settle = (): boolean => {
    let moved = false;
    for (;;) {
      const waiting = movable.flatMap((u) => bestMove(u) ?? []);
      if (waiting.length === 0) return moved;
      while (waiting.length > 0) {
        waiting.sort((a, b) => b.gain - a.gain);
        if (work > MAX_WORK) {
          // No time to look around again, but what was found can still help.
          moved = tryMove(waiting.shift()!) || moved;
          continue;
        }
        // Earlier moves may have changed what this one is worth.
        const next = bestMove(waiting.shift()!.u);
        if (!next) continue;
        if (waiting[0] && next.gain < waiting[0].gain) {
          waiting.push(next);
          continue;
        }
        move(next.u, next.target);
        redraw([next.u]);
        moved = true;
      }
    }
  };
  const exchangeAny = (): boolean => {
    for (const u of movable) {
      if (work > MAX_WORK) return false;
      if (tangled(u) && movable.some((v) => v !== u && exchange(u, v))) return true;
    }
    return false;
  };

  // Later rounds start from the new places, so that another run on the result finds nothing.
  for (let changed = true; changed && work < MAX_WORK;) {
    home = new Map(units.map((u) => [u, { x: u.box.x, y: u.box.y }]));
    for (const l of lines) l.heading = heading(l.from, l.to);
    changed = settle();
    while (work < MAX_WORK && exchangeAny()) {
      changed = true;
      settle();
    }
  }

  return new Map(notes.flatMap((n, i) => {
    const { x, y } = cards[i]!;
    return x !== n.x || y !== n.y ? [[n.id, { x, y }] as const] : [];
  }));
}
