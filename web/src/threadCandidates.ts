import type { AgentView, WorkstreamView } from "../../shared/types.ts";
import { canBeServerMain, isHiddenHelper } from "../../shared/following.ts";

export const APP_SOURCES = new Set(["claude-app", "codex-app", "agy-app"]);
export const THREAD_HERDR_KINDS = new Set(["claude", "codex", "agy"]);

/**
 * Threads eligible for "Set idea agent" (`nodeIdeaId !== null`) or "Change Main" (`nodeIdeaId === null`):
 * desktop-app threads plus live herdr Claude, Codex and agy agents (excluding current, Main, coordinator,
 * executors, and — for Main — agents already linked to an idea).
 */
export function eligibleThreadCandidates(
  nodeIdeaId: string | null,
  currentAgentId: string | null,
  ws: WorkstreamView,
  agents: readonly AgentView[],
  workstreams: readonly WorkstreamView[] = [ws],
): AgentView[] {
  const coordinatorIds = new Set(workstreams.map((w) => w.coordinatorId).filter((x): x is string => Boolean(x)));
  const managedMain = nodeIdeaId === null && ws.workerRouting?.mode === "server";
  const elsewhere = new Set(
    workstreams.filter(w => w.id !== ws.id).flatMap(w => [w.mainId, ...w.threadIds]).filter((id): id is string => Boolean(id)),
  );
  const candidates = agents
    .filter((a) => {
      if (!a.id) return false;
      if (nodeIdeaId === null && elsewhere.has(a.id)) return false;
      if (managedMain && !canBeServerMain(a)) return false;
      if (isHiddenHelper(a)) return false;
      const isApp = APP_SOURCES.has(a.source);
      const isEligibleHerdr =
        a.source === "herdr" && !!a.herdr && !a.stopped && THREAD_HERDR_KINDS.has(a.kind);
      if (!isApp && !isEligibleHerdr) return false;
      if (a.id === currentAgentId || a.id === ws.mainId || a.id === ws.coordinatorId || coordinatorIds.has(a.id)) return false;
      if (a.role === "executor" || a.role === "coordinator") return false;
      if (nodeIdeaId === null && a.ideaId) return false;
      return true;
    })
    .sort((x, y) => recency(y) - recency(x));
  // Desktop history is capped, but every eligible live pane must remain selectable.
  const desktopIds = new Set(candidates.filter((a) => APP_SOURCES.has(a.source)).slice(0, 60).map((a) => a.id));
  return candidates.filter((a) => a.source === "herdr" || desktopIds.has(a.id));
}

/** Newest first: last activity when the source reports it, else when the Agent Manager first saw the agent. */
function recency(a: AgentView): number {
  return a.lastActivityAt ?? a.firstSeenAt ?? 0;
}

/** Formats an option label in "Set idea agent" and "Change Main", showing pane ID for herdr agents. */
export function formatThreadOption(t: Pick<AgentView, "title" | "kind" | "herdr">): string {
  return `${t.title.slice(0, 60)} · ${t.kind}${t.herdr?.paneId ? ` · ${t.herdr.paneId}` : ""}`;
}
