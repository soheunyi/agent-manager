// Places (PLAN 4.15): what an agent is in a workstream, from the idea map and the workstream's stored
// orchestrator. Replaces roles and "reports to" for display and membership; there is no agent tree.
// Pure, so it is unit-tested.

import type { AgentView, BoardSeatView, IdeaView, ParentSource, WorkstreamView } from "./types.ts";

export type Place =
  | { kind: "main"; ws: WorkstreamView }
  | { kind: "idea"; ws: WorkstreamView; idea: string | null }
  | { kind: "orchestrator"; ws: WorkstreamView }
  | { kind: "advisor"; ws: WorkstreamView; seatId: string; seatName: string; seatLabel: string }
  | { kind: "worker"; ws: WorkstreamView; idea: string | null; label: string | null }
  | { kind: "subagent"; ws: WorkstreamView | null; parent: AgentView }
  | { kind: "unlinked" };

/** Parent links that the apps report themselves (never set by the user or an agent). */
const NATIVE: ReadonlySet<ParentSource> = new Set(["claude-subagent", "codex-spawn", "agy-parent"]);

export interface PlaceIndex {
  of: (a: AgentView) => Place;
  /** Agents of a workstream: Main, idea threads, orchestrator, advisors, assigned workers, their native subagents. */
  members: (wsId: string) => AgentView[];
}

export function placeIndex(
  agents: AgentView[],
  workstreams: WorkstreamView[],
  ideas: IdeaView[],
  boardSeats: BoardSeatView[] = [],
): PlaceIndex {
  const byKey = new Map(agents.map((a) => [a.key, a]));
  const ideaById = new Map(ideas.map((i) => [i.id, i]));
  const wsById = new Map(workstreams.map((w) => [w.id, w]));
  const seatByAgent = new Map(boardSeats.filter((s) => s.active && s.agentId).map((s) => [s.agentId!, s]));
  const seatByPane = new Map(boardSeats.filter((s) => s.active && !s.agentId && s.paneId).map((s) => [s.paneId!, s]));
  const cache = new Map<string, Place>();

  const direct = (a: AgentView): Place | null => {
    if (!a.id) return null;
    for (const ws of workstreams) {
      if (ws.mainId === a.id) return { kind: "main", ws };
      if (ws.orchestratorId === a.id) return { kind: "orchestrator", ws };
    }
    for (const ws of workstreams) {
      if (ws.threadIds.includes(a.id)) return { kind: "idea", ws, idea: a.ideaId ? (ideaById.get(a.ideaId)?.name ?? null) : null };
    }
    const seat = seatByAgent.get(a.id) ?? (a.herdr?.paneId ? seatByPane.get(a.herdr.paneId) : undefined);
    if (seat) {
      const ws = wsById.get(seat.workstreamId);
      if (ws) return { kind: "advisor", ws, seatId: seat.id, seatName: seat.name, seatLabel: seat.label };
    }
    if (a.ideaId) {
      const idea = ideaById.get(a.ideaId);
      const ws = idea ? wsById.get(idea.workstreamId) : wsById.get(a.ideaId);
      if (ws) return { kind: "worker", ws, idea: idea?.name ?? null, label: a.ideaLabel ?? null };
    }
    return null;
  };

  const of = (a: AgentView): Place => {
    const hit = cache.get(a.key);
    if (hit) return hit;
    let place = direct(a);
    if (!place) {
      // A native subagent goes with the nearest placed agent above it (its own app thread, usually).
      const seen = new Set<string>([a.key]);
      let p = a.parentSource && NATIVE.has(a.parentSource) && a.parentKey ? byKey.get(a.parentKey) : undefined;
      while (p && !seen.has(p.key)) {
        seen.add(p.key);
        const up = direct(p);
        if (up) {
          place = { kind: "subagent", ws: "ws" in up ? up.ws : null, parent: p };
          break;
        }
        p = p.parentSource && NATIVE.has(p.parentSource) && p.parentKey ? byKey.get(p.parentKey) : undefined;
      }
    }
    const out = place ?? { kind: "unlinked" as const };
    cache.set(a.key, out);
    return out;
  };

  return {
    of,
    members: (wsId) =>
      agents.filter((a) => {
        const p = of(a);
        return p.kind !== "unlinked" && p.ws?.id === wsId;
      }),
  };
}

/** Sort key inside a workstream: Main, idea threads (map order), orchestrator, workers, subagents. */
export function placeRank(p: Place, ideaOrder: Map<string, number>, a: AgentView): number {
  switch (p.kind) {
    case "main":
      return 0;
    case "idea":
      return 1 + (a.ideaId ? (ideaOrder.get(a.ideaId) ?? 500) : 500) / 1000;
    case "orchestrator":
      return 2;
    case "advisor":
      return 2.5;
    case "worker":
      return 3 + (a.ideaId ? (ideaOrder.get(a.ideaId) ?? 500) : 0) / 1000;
    case "subagent":
      return 4;
    default:
      return 5;
  }
}
