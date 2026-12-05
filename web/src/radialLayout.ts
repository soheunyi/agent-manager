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
const RING_GAP = 42;
const NODE_GAP = 20;

const DEPTH_BOX_SPECS = [
  { minWidth: 160, maxWidth: 280, paddingX: 24, paddingY: 16, lineHeight: 24, minHeight: 64, avgChar: 10.5 },
  { minWidth: 120, maxWidth: 230, paddingX: 18, paddingY: 12, lineHeight: 18, minHeight: 48, avgChar: 8.2 },
  { minWidth: 96, maxWidth: 190, paddingX: 14, paddingY: 9, lineHeight: 16, minHeight: 36, avgChar: 7.1 },
] as const;

function defaultRadius(depth: number): number {
  return depth === 0 ? 85 : depth === 1 ? 60 : 46;
}

function charWidthFactor(ch: string): number {
  if ("ilI1.,:;|!'` ".includes(ch)) return 0.52;
  if ("MWmw@%".includes(ch)) return 1.32;
  if (ch >= "A" && ch <= "Z") return 1.12;
  return 1;
}

function estimateTextWidth(text: string, avgChar: number): number {
  let width = 0;
  for (const ch of text) width += charWidthFactor(ch) * avgChar;
  return width;
}

/** Measure a node's rounded-rectangle box for its label and depth (wraps to at most 3 lines). */
export function measureNodeBox(name: string, depth: number): NodeBox {
  const spec = DEPTH_BOX_SPECS[Math.min(depth, DEPTH_BOX_SPECS.length - 1)]!;
  const text = name.trim() || "Untitled";
  const innerMax = spec.maxWidth - 2 * spec.paddingX;
  const spaceW = 0.52 * spec.avgChar;

  let lines = 1;
  let lineW = 0;
  for (const word of text.split(/\s+/)) {
    let wordW = estimateTextWidth(word, spec.avgChar);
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

  const width =
    lines === 1
      ? Math.min(spec.maxWidth, Math.max(spec.minWidth, Math.ceil(lineW + 2 * spec.paddingX)))
      : spec.maxWidth;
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

/** Lay out a rooted tree radially using d3-hierarchy, expanding rings to prevent box or circle overlaps. */
export function radialLayout(nodes: readonly RadialNode[]): Map<string, RadialPosition> {
  const positions = new Map<string, RadialPosition>();
  const rootDatum = buildHierarchy(nodes);
  if (!rootDatum) return positions;

  const layout = cluster<TreeDatum>().size([TURN, 1]).separation(separation);
  const laidOut = layout(hierarchy(rootDatum, (d) => d.children));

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
    // Shift by -pi so a lone branch extends cleanly to the right (+x).
    const angle = (entry.x ?? 0) - Math.PI;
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
  return Math.max(0.02, Math.min(defaultFloor, fit * 0.95));
}
