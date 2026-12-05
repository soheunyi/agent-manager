export interface RadialNode {
  id: string;
  parentId: string | null;
}

export interface RadialPosition {
  /** Center in canvas coordinates. */
  x: number;
  y: number;
  radius: number;
  depth: number;
}

interface Sector {
  id: string;
  angle: number;
  span: number;
}

const TURN = 2 * Math.PI;
const RING_GAP = 42;
const NODE_GAP = 20;

/** Lay out a rooted tree in input sibling order. Each leaf gets an equal share of its parent's fan. */
export function radialLayout(nodes: readonly RadialNode[]): Map<string, RadialPosition> {
  const positions = new Map<string, RadialPosition>();
  const root = nodes.find((node) => node.parentId === null);
  if (!root) return positions;

  const children = new Map<string, string[]>();
  for (const { id, parentId } of nodes) {
    if (parentId === null) continue;
    const siblings = children.get(parentId) ?? [];
    siblings.push(id);
    children.set(parentId, siblings);
  }

  // Count leaves from the tips inward, independent of the order parents occur in the input.
  const order = [root.id];
  for (const id of order) {
    for (const child of children.get(id) ?? []) order.push(child);
  }
  const leaves = new Map<string, number>();
  for (const id of order.reverse()) {
    const count = children.get(id)?.reduce((sum, child) => sum + leaves.get(child)!, 0);
    leaves.set(id, count ?? 1);
  }

  let ring = 0;
  let radius = 85;
  let level: Sector[] = [{ id: root.id, angle: 0, span: TURN }];
  for (let depth = 0; level.length; depth++) {
    const next: Sector[] = [];
    for (const { id, angle, span } of level) {
      positions.set(id, { x: ring * Math.cos(angle), y: ring * Math.sin(angle), radius, depth });
      // Keep the children of a lone or very broad branch fanning away from the root.
      const fan = depth === 0 ? span : Math.min(span, Math.PI / 2);
      let start = angle - fan / 2;
      for (const child of children.get(id) ?? []) {
        const share = fan * leaves.get(child)! / leaves.get(id)!;
        next.push({ id: child, angle: start + share / 2, span: share });
        start += share;
      }
    }

    const nextRadius = depth === 0 ? 60 : 46;
    ring += radius + RING_GAP + nextRadius;
    if (next.length > 1) {
      // Neighbors in angular order have the shortest chord, including across the seam.
      let gap = next[0]!.angle + TURN - next[next.length - 1]!.angle;
      for (let i = 1; i < next.length; i++) {
        gap = Math.min(gap, next[i]!.angle - next[i - 1]!.angle);
      }
      ring = Math.max(ring, (2 * nextRadius + NODE_GAP) / (2 * Math.sin(gap / 2)));
    }
    level = next;
    radius = nextRadius;
  }
  return positions;
}
