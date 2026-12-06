import dagre from "@dagrejs/dagre";
import type { IdeaView } from "../../shared/types.ts";

export const TREE_COLUMN_GAP = 64;
export const IDEA_MAP_MIN_HEIGHT = 260;
export const SMALL_MAP_MAX_NODES = 12;
export const SMALL_MAP_MAX_HEIGHT = 480;
export const SMALL_MAP_MIN_FIT_ZOOM = 0.75;
export const CONTROLS_CLEARANCE_LEFT = 56;
export const CONTROLS_CLEARANCE_BOTTOM = 104;

/** Return ideas visible on the map: all ideas when showDone is true, else hiding finished branches unless pending or needed to keep a visible descendant connected. */
export function visibleIdeas(ideas: readonly IdeaView[], showDone: boolean): IdeaView[] {
  if (showDone) return [...ideas];
  const byId = new Map(ideas.map((idea) => [idea.id, idea]));
  const keep = new Set<string>();
  for (const idea of ideas) {
    if ((idea.status !== "done" && idea.status !== "dropped") || idea.pending !== null) {
      let cur: IdeaView | undefined = idea;
      while (cur && !keep.has(cur.id)) {
        keep.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
    }
  }
  return ideas.filter((idea) => keep.has(idea.id));
}

export interface TreeNodeBox {
  id: string;
  parentId: string | null;
  width: number;
  height: number;
}

interface Center {
  x: number;
  y: number;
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

const DEPTH_BOX_SPECS = [
  {
    minWidth: 160,
    maxWidth: 320,
    overheadX: 44,
    paddingY: 12,
    lineHeight: 24,
    minHeight: 52,
    avgChar: 11.4,
    font: '600 19px',
  },
  {
    minWidth: 130,
    maxWidth: 270,
    overheadX: 48,
    paddingY: 10,
    lineHeight: 22,
    minHeight: 44,
    avgChar: 9.4,
    font: '400 15.5px',
  },
  {
    minWidth: 104,
    maxWidth: 230,
    overheadX: 44,
    paddingY: 8,
    lineHeight: 20,
    minHeight: 38,
    avgChar: 8.6,
    font: '400 14px',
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

let labelFamily = "system-ui, sans-serif";
let measureCtx: CanvasRenderingContext2D | null | undefined;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx;
  if (typeof document === "undefined") {
    measureCtx = null;
    return null;
  }
  const canvas = document.createElement("canvas");
  labelFamily = getComputedStyle(document.documentElement).fontFamily;
  measureCtx = canvas.getContext("2d");
  return measureCtx;
}

function measureTextWidth(text: string, font: string, avgChar: number): number {
  const ctx = getMeasureContext();
  if (ctx) {
    ctx.font = `${font} ${labelFamily}`;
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

/** Align card entrances within each Dagre rank to leave a clear routing channel between columns. */
export function treeLayout(nodes: readonly TreeNodeBox[]): Map<string, Center> {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: "LR", nodesep: 18, ranksep: TREE_COLUMN_GAP });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of nodes) graph.setNode(node.id, { width: node.width, height: node.height });
  for (const node of nodes) {
    if (node.parentId !== null) graph.setEdge(node.parentId, node.id);
  }
  dagre.layout(graph);
  const columnLeft = new Map<number, number>();
  for (const { id, width } of nodes) {
    const { x } = graph.node(id);
    columnLeft.set(x, Math.min(columnLeft.get(x) ?? Infinity, x - width / 2));
  }
  return new Map(nodes.map(({ id, width }) => {
    const { x, y } = graph.node(id);
    return [id, { x: columnLeft.get(x)! + width / 2, y }];
  }));
}

/** Give each child its own exit on the parent's right edge, ordered as the children appear on screen. */
export function branchOffsets(
  nodes: readonly { id: string; parentId: string | null }[],
  positions: ReadonlyMap<string, Center>,
  boxes: ReadonlyMap<string, NodeBox>,
): Map<string, number> {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of nodes) {
    if (parentId === null) continue;
    const group = children.get(parentId);
    if (group) group.push(id);
    else children.set(parentId, [id]);
  }
  const offsets = new Map<string, number>();
  for (const [parent, ids] of children) {
    ids.sort((a, b) => positions.get(a)!.y - positions.get(b)!.y);
    const spread = Math.min(12 * (ids.length - 1), Math.max(0, boxes.get(parent)!.height - 16));
    ids.forEach((id, index) => offsets.set(id, ids.length === 1 ? 0 : spread * (index / (ids.length - 1) - 0.5)));
  }
  return offsets;
}

/** Compute the axis-aligned bounding box enclosing all laid-out nodes. */
export function computeMapBounds(
  positions: ReadonlyMap<string, Center>,
  boxes: ReadonlyMap<string, NodeBox>,
): MapBounds {
  if (positions.size === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [id, pos] of positions) {
    const box = boxes.get(id)!;
    const hw = box.width / 2;
    const hh = box.height / 2;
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

/** Pan only far enough to keep a selected card visible at the user's current zoom. */
export function revealNode(
  center: Center, box: NodeBox, canvas: Bounds, viewport: Center & { zoom: number },
) {
  const { zoom } = viewport;
  function offset(current: number, coordinate: number, size: number, available: number) {
    const half = size * zoom / 2;
    const lower = 12 + half - coordinate * zoom;
    const upper = available - 12 - half - coordinate * zoom;
    if (lower > upper) return available / 2 - coordinate * zoom;
    return Math.max(lower, Math.min(upper, current));
  }
  return {
    x: offset(viewport.x, center.x, box.width, canvas.width),
    y: offset(viewport.y, center.y, box.height, canvas.height),
    zoom,
  };
}

export interface ViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

/** Return true for compact idea maps that should hold a readable >=0.75 fit/open scale. */
export function isSmallIdeaMap(nodeCount: number, bounds: Bounds): boolean {
  return nodeCount <= SMALL_MAP_MAX_NODES && bounds.height <= SMALL_MAP_MAX_HEIGHT;
}

export function controlsClearance(canvas: Bounds, controlsBox?: ViewportRect | null) {
  const right = controlsBox
    ? Math.max(CONTROLS_CLEARANCE_LEFT, Math.ceil(controlsBox.x + controlsBox.width + 12))
    : CONTROLS_CLEARANCE_LEFT;
  const top = controlsBox
    ? Math.max(20, Math.floor(controlsBox.y - 12))
    : Math.max(20, canvas.height - CONTROLS_CLEARANCE_BOTTOM);
  return { right, top };
}

/** Shift viewport x or y just enough so a node box clears the bottom-left controls when possible. */
export function nudgeClearOfControls(
  viewport: Viewport,
  center: Center,
  box: NodeBox,
  canvasWidth: number,
  edgePad: number,
  clear: { right: number; top: number },
): Viewport {
  const { zoom } = viewport;
  const selLeft = center.x - box.width / 2;
  const selRight = center.x + box.width / 2;
  const selTop = center.y - box.height / 2;
  const selBottom = center.y + box.height / 2;
  const screenLeft = selLeft * zoom + viewport.x;
  const screenBottom = selBottom * zoom + viewport.y;
  if (screenLeft >= clear.right || screenBottom <= clear.top) return viewport;

  const nudgedX = clear.right - selLeft * zoom;
  if (selRight * zoom + nudgedX <= canvasWidth - edgePad) {
    return { ...viewport, x: nudgedX };
  }
  const nudgedY = clear.top - selBottom * zoom;
  if (selTop * zoom + nudgedY >= edgePad) {
    return { ...viewport, y: nudgedY };
  }
  return viewport;
}

/** Compute a readable fit viewport that keeps the root and all nodes clear of the bottom-left controls. */
export function computeFitViewport(
  bounds: MapBounds,
  canvas: Bounds,
  options?: {
    nodeCount?: number;
    minZoom?: number;
    padding?: Partial<CanvasPadding>;
    controlsBox?: ViewportRect | null;
  },
): Viewport {
  const clear = controlsClearance(canvas, options?.controlsBox);
  const left = Math.max(options?.padding?.left ?? 20, clear.right);
  const right = options?.padding?.right ?? 24;
  const top = options?.padding?.top ?? 20;
  const bottom = options?.padding?.bottom ?? 20;
  const availW = Math.max(40, canvas.width - left - right);
  const availH = Math.max(40, canvas.height - top - bottom);
  const rawZoom = Math.min(1, availW / Math.max(1, bounds.width), availH / Math.max(1, bounds.height));
  const small = options?.nodeCount !== undefined && isSmallIdeaMap(options.nodeCount, bounds);
  const floor = small ? SMALL_MAP_MIN_FIT_ZOOM : (options?.minZoom ?? fitMinZoom(bounds, canvas, 0.1));
  const zoom = Math.min(1, Math.max(floor, rawZoom));
  const scaledW = bounds.width * zoom;
  const scaledH = bounds.height * zoom;
  const x = scaledW <= availW
    ? left + (availW - scaledW) / 2 - bounds.minX * zoom
    : left - bounds.minX * zoom;
  const y = scaledH <= availH
    ? top + (availH - scaledH) / 2 - bounds.minY * zoom
    : top - bounds.minY * zoom;
  return { x, y, zoom };
}

/** Compute a viewport that keeps the selected node (and neighbors when possible) readable and clear of controls. */
export function computeSelectionViewport(
  selectedId: string,
  nodes: readonly { id: string; parentId: string | null }[],
  positions: ReadonlyMap<string, Center>,
  boxes: ReadonlyMap<string, NodeBox>,
  bounds: MapBounds,
  canvas: Bounds,
  currentViewport: Viewport,
  options?: { preserveUserZoom?: boolean; controlsBox?: ViewportRect | null },
): Viewport {
  const center = positions.get(selectedId);
  const box = boxes.get(selectedId);
  if (!center || !box) {
    return computeFitViewport(bounds, canvas, { nodeCount: nodes.length, controlsBox: options?.controlsBox });
  }

  const small = isSmallIdeaMap(nodes.length, bounds);
  const fitVp = computeFitViewport(bounds, canvas, { nodeCount: nodes.length, controlsBox: options?.controlsBox });
  const readableTargetZoom = Math.min(1, Math.max(SMALL_MAP_MIN_FIT_ZOOM, fitVp.zoom));
  const zoom = options?.preserveUserZoom
    ? Math.max(small ? SMALL_MAP_MIN_FIT_ZOOM : fitVp.zoom, currentViewport.zoom)
    : (small
      ? fitVp.zoom
      : Math.min(2, Math.max(readableTargetZoom, currentViewport.zoom)));

  const clear = controlsClearance(canvas, options?.controlsBox);
  const edgePad = 16;
  const availFullW = Math.max(40, canvas.width - clear.right - 24);
  const availFullH = Math.max(40, canvas.height - 40);
  if (bounds.width * zoom <= availFullW && bounds.height * zoom <= availFullH) {
    return {
      x: clear.right + (availFullW - bounds.width * zoom) / 2 - bounds.minX * zoom,
      y: 20 + (availFullH - bounds.height * zoom) / 2 - bounds.minY * zoom,
      zoom,
    };
  }

  const selectedNode = nodes.find((n) => n.id === selectedId);
  const neighborIds = new Set<string>([selectedId]);
  if (selectedNode?.parentId) neighborIds.add(selectedNode.parentId);
  const hasChildren = nodes.some((n) => n.parentId === selectedId);
  for (const n of nodes) {
    if (n.parentId === selectedId) neighborIds.add(n.id);
  }
  const neighborPos = new Map<string, Center>();
  for (const id of neighborIds) {
    const p = positions.get(id);
    if (p) neighborPos.set(id, p);
  }
  const nBounds = computeMapBounds(neighborPos, boxes);

  const selLeft = center.x - box.width / 2;
  const selRight = center.x + box.width / 2;
  const selTop = center.y - box.height / 2;
  const selBottom = center.y + box.height / 2;

  let x: number;
  const safeLeft = selectedNode?.parentId === null ? clear.right : edgePad;
  const availW = Math.max(40, canvas.width - safeLeft - edgePad);
  if (nBounds.width * zoom <= availW) {
    x = safeLeft + (availW - nBounds.width * zoom) / 2 - nBounds.minX * zoom;
  } else if (selectedNode?.parentId === null) {
    x = clear.right - selLeft * zoom;
  } else if (!hasChildren) {
    x = Math.min(edgePad - nBounds.minX * zoom, canvas.width - edgePad - selRight * zoom);
    x = Math.max(x, edgePad - selLeft * zoom);
    if (selRight * zoom + x > canvas.width - edgePad) {
      x = canvas.width - edgePad - selRight * zoom;
    }
  } else {
    x = canvas.width / 2 - center.x * zoom;
  }

  let y: number;
  const availH = Math.max(40, canvas.height - 2 * edgePad);
  if (nBounds.height * zoom <= availH) {
    y = edgePad + (availH - nBounds.height * zoom) / 2 - nBounds.minY * zoom;
  } else {
    y = canvas.height / 2 - center.y * zoom;
  }

  // Keep the selected node itself inside the visible canvas and clear of bottom-left controls.
  const minX = edgePad - selLeft * zoom;
  const maxX = canvas.width - edgePad - selRight * zoom;
  if (minX <= maxX) x = Math.max(minX, Math.min(maxX, x));
  else x = canvas.width / 2 - center.x * zoom;

  const minY = edgePad - selTop * zoom;
  const maxY = canvas.height - edgePad - selBottom * zoom;
  if (minY <= maxY) y = Math.max(minY, Math.min(maxY, y));
  else y = canvas.height / 2 - center.y * zoom;

  return nudgeClearOfControls({ x, y, zoom }, center, box, canvas.width, edgePad, clear);
}
