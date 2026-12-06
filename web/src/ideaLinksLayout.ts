// Pure collab-link overlay helpers for IdeaMap (M5a).
// Kept strictly outside `treeLayout` so Dagre's authoritative parent tree is never altered.

import type { IdeaLinkView, IdeaView } from "../../shared/types.ts";
import type { NodeBox } from "./ideaLayout.ts";

export interface Point {
  x: number;
  y: number;
}

export interface CollabArcGeometry {
  path: string;
  labelX: number;
  labelY: number;
}

/**
 * Filters collab links to those rendered as visual overlays on a workstream's IdeaMap:
 * same workstream, active (`approved` or `proposed`), both endpoints currently visible,
 * and deduplicated by canonical undirected pair.
 */
export function visibleCollabLinks(
  links: readonly IdeaLinkView[],
  wsId: string,
  visibleNodeIds: ReadonlySet<string>,
): IdeaLinkView[] {
  const seen = new Set<string>();
  const out: IdeaLinkView[] = [];
  for (const link of links) {
    if (link.workstreamId !== wsId) continue;
    if (link.status !== "approved" && link.status !== "proposed") continue;
    if (!visibleNodeIds.has(link.ideaAId) || !visibleNodeIds.has(link.ideaBId)) continue;
    const [a, b] = link.ideaAId < link.ideaBId ? [link.ideaAId, link.ideaBId] : [link.ideaBId, link.ideaAId];
    const key = `${a}\0${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

/**
 * Computes an arched SVG path between two already-laid-out idea cards without modifying
 * their Dagre coordinates. Distinct from horizontal `TreeEdge` curves so collab overlays
 * never read as parent-child hierarchy.
 */
export function collabArcPath(
  posA: Point,
  boxA: NodeBox,
  posB: Point,
  boxB: NodeBox,
  staggerIndex = 0,
): CollabArcGeometry {
  const sameColumn = Math.abs(posA.x - posB.x) < 40;
  let x1: number;
  let y1: number;
  let x2: number;
  let y2: number;
  let cx: number;
  let cy: number;

  if (sameColumn) {
    const [top, topBox, bot, botBox] = posA.y <= posB.y ? [posA, boxA, posB, boxB] : [posB, boxB, posA, boxA];
    x1 = top.x + topBox.width / 2;
    y1 = top.y + Math.min(8, topBox.height / 4);
    x2 = bot.x + botBox.width / 2;
    y2 = bot.y - Math.min(8, botBox.height / 4);
    const bow = 38 + staggerIndex * 18;
    cx = Math.max(x1, x2) + bow;
    cy = (y1 + y2) / 2;
  } else {
    const [left, leftBox, right, rightBox] = posA.x <= posB.x ? [posA, boxA, posB, boxB] : [posB, boxB, posA, boxA];
    const sameRow = Math.abs(left.y - right.y) < 30;
    if (sameRow) {
      x1 = left.x;
      y1 = left.y - leftBox.height / 2;
      x2 = right.x;
      y2 = right.y - rightBox.height / 2;
      cx = (x1 + x2) / 2;
      cy = Math.min(y1, y2) - (34 + staggerIndex * 16);
    } else if (left.y < right.y) {
      x1 = left.x;
      y1 = left.y + leftBox.height / 2;
      x2 = right.x;
      y2 = right.y - rightBox.height / 2;
      cx = (x1 + x2) / 2 - (24 + staggerIndex * 14);
      cy = (y1 + y2) / 2 + (14 + staggerIndex * 8);
    } else {
      x1 = left.x;
      y1 = left.y - leftBox.height / 2;
      x2 = right.x;
      y2 = right.y + rightBox.height / 2;
      cx = (x1 + x2) / 2 - (24 + staggerIndex * 14);
      cy = (y1 + y2) / 2 - (14 + staggerIndex * 8);
    }
  }

  const labelX = 0.25 * x1 + 0.5 * cx + 0.25 * x2;
  const labelY = 0.25 * y1 + 0.5 * cy + 0.25 * y2;
  return {
    path: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`,
    labelX,
    labelY,
  };
}

/**
 * Returns same-workstream ideas eligible for a new collab link from `idea`:
 * excludes self, pending-new ideas, canonical parent, direct children, and already-approved peers.
 */
export function eligibleCollabTargets(
  idea: IdeaView,
  wsIdeas: readonly IdeaView[],
  wsLinks: readonly IdeaLinkView[],
): IdeaView[] {
  if (idea.pending === "new") return [];
  const approvedPeers = new Set<string>();
  for (const link of wsLinks) {
    if (link.workstreamId !== idea.workstreamId || link.status !== "approved") continue;
    if (link.ideaAId === idea.id) approvedPeers.add(link.ideaBId);
    else if (link.ideaBId === idea.id) approvedPeers.add(link.ideaAId);
  }
  return wsIdeas.filter((candidate) => {
    if (candidate.workstreamId !== idea.workstreamId) return false;
    if (candidate.id === idea.id) return false;
    if (candidate.pending === "new") return false;
    if (candidate.id === idea.parentId) return false;
    if (candidate.parentId === idea.id) return false;
    if (approvedPeers.has(candidate.id)) return false;
    return true;
  });
}
