// Turns recorded status changes into time segments for the timeline view. Pure, so it is unit-tested.

import type { AgentStatus } from "./types.ts";

/** One recorded status change. */
export interface StatusPoint {
  status: AgentStatus;
  at: number;
}

/** A period in one status, clipped to the visible window. */
export interface Segment {
  status: AgentStatus;
  from: number;
  to: number;
}

/** Body of GET /api/timeline. events: agent id -> status changes, oldest first. */
export interface TimelineResponse {
  since: number;
  until: number;
  events: Record<string, StatusPoint[]>;
}

/** Statuses drawn as a solid bar ("busy"). Others are drawn faint or not at all. */
export const BUSY: ReadonlySet<AgentStatus> = new Set(["working", "blocked", "active"]);

/** Statuses that mean the agent was not running; they are not drawn. */
const HIDDEN: ReadonlySet<AgentStatus> = new Set(["recent", "unknown", "stopped"]);

/**
 * Builds segments in [start, end] from status points sorted by time. A point before start sets the
 * status at start. Each status lasts until the next point, the last one until end.
 * Neighbouring segments with the same status are merged; hidden statuses are dropped.
 */
export function segments(points: StatusPoint[], start: number, end: number): Segment[] {
  const out: Segment[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const from = Math.max(p.at, start);
    const to = Math.min(points[i + 1]?.at ?? end, end);
    if (to <= from || HIDDEN.has(p.status)) continue;
    const last = out[out.length - 1];
    if (last && last.status === p.status && last.to === from) last.to = to;
    else out.push({ status: p.status, from, to });
  }
  return out;
}

/** Total busy time in the segments, in ms. */
export function busyMs(segs: Segment[]): number {
  return segs.reduce((sum, s) => sum + (BUSY.has(s.status) ? s.to - s.from : 0), 0);
}
