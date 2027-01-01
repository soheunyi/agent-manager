// Pure collab-link overlay helpers for IdeaMap (M5a).
// Kept strictly outside `stackLayout`, so the parent tree is never altered.

import type { IdeaLinkView, IdeaView } from "../../shared/types.ts";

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
