import { cluster, hierarchy, type HierarchyPointNode } from "d3-hierarchy";

export interface RadialNode {
  id: string;
  parentId: string | null;
  width?: number;
  height?: number;
}

export interface RadialPosition {
  /** Center in canvas coordinates. */
  x: number;
  y: number;
  radius: number;
  depth: number;
}

export interface NodeBox {
  width: number;
  height: number;
}

export interface Bounds {
  width: number;
  height: number;
}

export interface MapBounds extends Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface TreeDatum {
  node: RadialNode;
  children: TreeDatum[];
}

interface PlacedNode {
  id: string;
  angle: number;
  width: number;
  height: number;
  radius: number;
  explicitBox: boolean;
}

const TURN = 2 * Math.PI;
const MAX_SUBTREE_SECTOR = Math.PI * 0.9; // Keep every non-root subtree strictly under 180 deg.
const RING_GAP = 42;
const NODE_GAP = 20;

const DEPTH_BOX_SPECS = [
  {
    minWidth: 160,
    maxWidth: 300,
    overheadX: 44,
    paddingY: 12,
    lineHeight: 24,
    minHeight: 52,
    avgChar: 10.8,
    font: '600 18px "Geist", Inter, system-ui, sans-serif',
  },
  {
    minWidth: 120,
    maxWidth: 260,
    overheadX: 48,
    paddingY: 10,
    lineHeight: 20,
    minHeight: 42,
    avgChar: 8.6,
    font: '400 14px "Geist", Inter, system-ui, sans-serif',
  },
  {
    minWidth: 96,
    maxWidth: 220,
    overheadX: 44,
    paddingY: 8,
    lineHeight: 18,
    minHeight: 36,
    avgChar: 7.8,
    font: '400 13px "Geist", Inter, system-ui, sans-serif',
  },
] as const;

export interface BadgeMetricsInput {
  pending?: boolean;
  hasThread?: boolean;
  queued?: number;
}

/** Compute exact CSS padding-right (in px) needed so card text never overlaps top-right badges. */
export function badgeRightPadding({ pending, hasThread, queued }: BadgeMetricsInput, baseRight = 14): number {
  const parts: number[] = [];
  if (pending) parts.push(18);
  if (queued && queued > 0) {
    parts.push(Math.max(18, Math.ceil(String(queued).length * 7.2 + 10)));
  }
  if (hasThread) parts.push(8);
  if (parts.length === 0) return baseRight;
  const badgesWidth = parts.reduce((sum, w) => sum + w, 0) + (parts.length - 1) * 4;
  return 8 + badgesWidth + 8;
}

function defaultRadius(depth: number): number {
  return depth === 0 ? 85 : depth === 1 ? 60 : 46;
}

function isWideGlyph(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3130 && code <= 0x318f) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

function charWidthFactor(ch: string): number {
  if (isWideGlyph(ch)) return 1.75;
  if ("ilI1.,:;|!'` ".includes(ch)) return 0.52;
  if ("MWmw@%".includes(ch)) return 1.48;
  if (ch >= "A" && ch <= "Z") return 1.15;
  return 1;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx;
  if (typeof document === "undefined") {
    measureCtx = null;
    return null;
  }
  const canvas = document.createElement("canvas");
  measureCtx = canvas.getContext("2d");
  return measureCtx;
}

function measureTextWidth(text: string, font: string, avgChar: number): number {
  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = font;
    const measured = ctx.measureText(text).width;
    if (measured > 0) return Math.ceil(measured) + 2;
  }
  let width = 0;
  for (const ch of text) width += charWidthFactor(ch) * avgChar;
  return width;
}

/** Measure a node's rounded-rectangle box for its label and depth (single line up to maxWidth, else wraps to at most 3 lines). */
export function measureNodeBox(name: string, depth: number, extraRight = 0): NodeBox {
  const spec = DEPTH_BOX_SPECS[Math.min(depth, DEPTH_BOX_SPECS.length - 1)]!;
  const text = name.trim() || "Untitled";
  const overheadX = spec.overheadX + extraRight;
  const maxWidth = spec.maxWidth + extraRight;
  const singleLineW = measureTextWidth(text, spec.font, spec.avgChar);

  if (singleLineW + overheadX <= maxWidth) {
    return {
      width: Math.max(spec.minWidth + extraRight, Math.ceil(singleLineW + overheadX)),
      height: Math.max(spec.minHeight, spec.lineHeight + 2 * spec.paddingY),
    };
  }

  const innerMax = Math.max(40, maxWidth - overheadX);
  const spaceW = measureTextWidth(" ", spec.font, spec.avgChar);
  let lines = 1;
  let lineW = 0;
  for (const word of text.split(/\s+/)) {
    let wordW = measureTextWidth(word, spec.font, spec.avgChar);
    if (lineW === 0) {
      while (wordW > innerMax && lines < 3) {
        lines++;
        wordW -= innerMax;
      }
      lineW = Math.min(wordW, innerMax);
      continue;
    }
    if (lineW + spaceW + wordW <= innerMax) {
      lineW += spaceW + wordW;
      continue;
    }
    if (lines === 3) break;
    lines++;
    while (wordW > innerMax && lines < 3) {
      lines++;
      wordW -= innerMax;
    }
    lineW = Math.min(wordW, innerMax);
  }

  const width = maxWidth;
  const height = Math.max(spec.minHeight, lines * spec.lineHeight + 2 * spec.paddingY);
  return { width, height };
}

/** Build a rooted hierarchy from flat nodes while preserving input sibling order and guarding against cycles. */
function buildHierarchy(nodes: readonly RadialNode[]): TreeDatum | null {
  const rootNode = nodes.find((node) => node.parentId === null);
  if (!rootNode) return null;

  const childrenByParent = new Map<string, RadialNode[]>();
  for (const node of nodes) {
    if (node.parentId === null) continue;
    const siblings = childrenByParent.get(node.parentId) ?? [];
    siblings.push(node);
    childrenByParent.set(node.parentId, siblings);
  }

  const visited = new Set<string>([rootNode.id]);
  const build = (node: RadialNode): TreeDatum => {
    const children: TreeDatum[] = [];
    for (const child of childrenByParent.get(node.id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      children.push(build(child));
    }
    return { node, children };
  };
  return build(rootNode);
}

function separation(a: HierarchyPointNode<TreeDatum>, b: HierarchyPointNode<TreeDatum>): number {
  const depth = Math.max(1, Math.min(a.depth, b.depth));
  return (a.parent === b.parent ? 1 : 2) / depth;
}

/** Widen the angular sector for crowded subtrees while staying strictly under 180 degrees. */
function subtreeSector(leaves: number, maxSpan: number): number {
  const target = Math.min(
    MAX_SUBTREE_SECTOR,
    Math.PI * 0.35 + Math.max(0, leaves - 2) * (Math.PI * 0.055),
  );
  return Math.min(maxSpan, target);
}

/** Lay out a rooted tree radially using d3-hierarchy, keeping subtrees in outward <180° sectors. */
export function radialLayout(nodes: readonly RadialNode[]): Map<string, RadialPosition> {
  const positions = new Map<string, RadialPosition>();
  const rootDatum = buildHierarchy(nodes);
  if (!rootDatum) return positions;

  const layout = cluster<TreeDatum>().size([TURN, 1]).separation(separation);
  const laidOut = layout(hierarchy(rootDatum, (d) => d.children));

  // Record each subtree's leaf count and d3-cluster leaf x-extent in post-order.
  const leafCount = new Map<HierarchyPointNode<TreeDatum>, number>();
  const leafExtent = new Map<HierarchyPointNode<TreeDatum>, [number, number]>();
  laidOut.eachAfter((entry) => {
    const children = entry.children;
    if (!children || children.length === 0) {
      leafCount.set(entry, 1);
      const x = entry.x ?? 0;
      leafExtent.set(entry, [x, x]);
      return;
    }
    let count = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    for (const child of children) {
      count += leafCount.get(child)!;
      const [cMin, cMax] = leafExtent.get(child)!;
      minX = Math.min(minX, cMin);
      maxX = Math.max(maxX, cMax);
    }
    leafCount.set(entry, count);
    leafExtent.set(entry, [minX, maxX]);
  });

  // Assign angles top-down: root spans 360°, while every non-root subtree stays < 180° centered on its parent.
  const angles = new Map<HierarchyPointNode<TreeDatum>, number>();
  const assignAngles = (entry: HierarchyPointNode<TreeDatum>, angle: number, maxSpan: number): void => {
    angles.set(entry, angle);
    const children = entry.children;
    if (!children || children.length === 0) return;

    if (entry.depth === 0) {
      if (children.length === 1) {
        const only = children[0]!;
        assignAngles(only, 0, subtreeSector(leafCount.get(only)!, MAX_SUBTREE_SECTOR));
        return;
      }
      let start = 0;
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        const next = children[i + 1];
        const end = next ? (leafExtent.get(child)![1] + leafExtent.get(next)![0]) / 2 : TURN;
        const slotSpan = end - start;
        const childAngle = (start + end) / 2 - Math.PI;
        assignAngles(child, childAngle, subtreeSector(leafCount.get(child)!, Math.min(slotSpan, MAX_SUBTREE_SECTOR)));
        start = end;
      }
      return;
    }

    if (children.length === 1) {
      const only = children[0]!;
      assignAngles(only, angle, subtreeSector(leafCount.get(only)!, maxSpan));
      return;
    }

    const fan = subtreeSector(leafCount.get(entry)!, maxSpan);
    const [minX, maxX] = leafExtent.get(entry)!;
    const totalLeaves = leafCount.get(entry)!;
    const avgStep = totalLeaves > 1 && maxX > minX ? (maxX - minX) / (totalLeaves - 1) : 1;
    const lo = minX - avgStep / 2;
    const hi = maxX + avgStep / 2;
    const spanX = Math.max(1e-9, hi - lo);
    const sectorStart = angle - fan / 2;

    let startX = lo;
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const next = children[i + 1];
      const endX = next ? (leafExtent.get(child)![1] + leafExtent.get(next)![0]) / 2 : hi;
      const slotSpan = ((endX - startX) / spanX) * fan;
      const centerRatio = ((startX + endX) / 2 - lo) / spanX;
      assignAngles(child, sectorStart + centerRatio * fan, slotSpan);
      startX = endX;
    }
  };
  assignAngles(laidOut, 0, TURN);

  const rings = new Map<number, PlacedNode[]>();
  let maxDepth = 0;
  laidOut.each((entry) => {
    const { node } = entry.data;
    const depth = entry.depth;
    maxDepth = Math.max(maxDepth, depth);
    const explicitBox = node.width !== undefined && node.height !== undefined;
    const fallback = defaultRadius(depth);
    const width = explicitBox ? node.width! : 2 * fallback;
    const height = explicitBox ? node.height! : 2 * fallback;
    const radius = explicitBox ? Math.hypot(width / 2, height / 2) : fallback;
    const angle = angles.get(entry) ?? 0;
    const list = rings.get(depth) ?? [];
    list.push({ id: node.id, angle, width, height, radius, explicitBox });
    rings.set(depth, list);
  });

  const rootEntry = rings.get(0)?.[0];
  if (!rootEntry) return positions;
  positions.set(rootEntry.id, { x: 0, y: 0, radius: rootEntry.radius, depth: 0 });

  let prevRing = 0;
  let prevMaxExtent = rootEntry.radius;
  for (let depth = 1; depth <= maxDepth; depth++) {
    const level = rings.get(depth) ?? [];
    if (level.length === 0) continue;

    let currMaxExtent = 0;
    for (const item of level) currMaxExtent = Math.max(currMaxExtent, item.radius);

    let ring = prevRing + prevMaxExtent + RING_GAP + currMaxExtent;
    for (let i = 0; i < level.length; i++) {
      const a = level[i]!;
      for (let j = i + 1; j < level.length; j++) {
        const b = level[j]!;
        const cosDiff = Math.abs(Math.cos(a.angle) - Math.cos(b.angle));
        const sinDiff = Math.abs(Math.sin(a.angle) - Math.sin(b.angle));
        if (a.explicitBox || b.explicitBox) {
          const needX = (a.width + b.width) / 2 + NODE_GAP;
          const needY = (a.height + b.height) / 2 + NODE_GAP;
          const rx = cosDiff > 1e-9 ? needX / cosDiff : Infinity;
          const ry = sinDiff > 1e-9 ? needY / sinDiff : Infinity;
          const minR = Math.min(rx, ry);
          if (Number.isFinite(minR)) ring = Math.max(ring, minR);
        } else {
          const chord = Math.hypot(cosDiff, sinDiff);
          if (chord > 1e-9) ring = Math.max(ring, (a.radius + b.radius + NODE_GAP) / chord);
        }
      }
    }

    for (const item of level) {
      positions.set(item.id, {
        x: ring * Math.cos(item.angle),
        y: ring * Math.sin(item.angle),
        radius: item.radius,
        depth,
      });
    }
    prevRing = ring;
    prevMaxExtent = currMaxExtent;
  }

  return positions;
}

/** Compute the axis-aligned bounding box enclosing all laid-out nodes. */
export function computeMapBounds(
  positions: ReadonlyMap<string, RadialPosition>,
  boxes?: ReadonlyMap<string, NodeBox>,
): MapBounds {
  if (positions.size === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [id, pos] of positions) {
    const box = boxes?.get(id);
    const hw = box ? box.width / 2 : pos.radius;
    const hh = box ? box.height / 2 : pos.radius;
    minX = Math.min(minX, pos.x - hw);
    maxX = Math.max(maxX, pos.x + hw);
    minY = Math.min(minY, pos.y - hh);
    maxY = Math.max(maxY, pos.y + hh);
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/** Derive the zoom level that fits map bounds inside a canvas, never zooming in past 1. */
export function fitZoomForBounds(bounds: Bounds, canvas: Bounds, padding = 0.1): number {
  const bw = Math.max(1, bounds.width);
  const bh = Math.max(1, bounds.height);
  const cw = Math.max(1, canvas.width);
  const ch = Math.max(1, canvas.height);
  const usable = Math.max(0.1, 1 - 2 * padding);
  return Math.min(1, (cw * usable) / bw, (ch * usable) / bh);
}

/** Derive the React Flow minZoom floor so crowded maps are never clipped at a fixed zoom floor. */
export function fitMinZoom(bounds: Bounds, canvas: Bounds, padding = 0.1, defaultFloor = 0.3): number {
  const fit = fitZoomForBounds(bounds, canvas, padding);
  return Math.min(1, defaultFloor, fit * 0.95);
}
