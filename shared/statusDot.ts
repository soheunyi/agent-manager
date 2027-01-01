// Unified passive status dot resolution for chats, ideas, and workstreams.
// Precedence: orange (blocked) > green (done, eligible only) > blinking blue (working) > grey (idle) > stopped > unknown.

import type {
  AgentView,
  AttentionTriageSnapshot,
  SessionAttentionView,
  WorkstreamView,
} from "./types.ts";
import { ideaChatAgentIds } from "./triage.ts";

export type DotStatus = "blocked" | "done" | "working" | "idle" | "stopped" | "unknown";

export interface ResolvedDot {
  status: DotStatus;
  at: number | null;
  tooltip: string;
  waitingNames?: string[];
}

const DOT_RANK: Record<DotStatus, number> = {
  blocked: 5,
  done: 4,
  working: 3,
  idle: 2,
  stopped: 1,
  unknown: 0,
};

const STATE_LABEL: Record<DotStatus, string> = {
  blocked: "Needs input",
  done: "Finished",
  working: "Working",
  idle: "Idle",
  stopped: "Stopped",
  unknown: "Unknown",
};

export function formatDotAgo(at: number | null, now: number): string {
  if (!at || at <= 0) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function formatDotTooltip(
  status: DotStatus,
  at: number | null,
  now: number,
  waitingNames?: readonly string[],
): string {
  const parts: string[] = [STATE_LABEL[status]];
  const timeStr = formatDotAgo(at, now);
  if (timeStr) parts.push(timeStr);
  if (status === "blocked" && waitingNames && waitingNames.length > 0) {
    parts.push(`waiting: ${waitingNames.join(", ")}`);
  }
  return parts.join(" · ");
}

/** True when an agent is a metadata-only Antigravity session (never green or blue). */
export function isMetadataOnlyAgy(agent: AgentView): boolean {
  return agent.source === "agy-app";
}

/**
 * Only workspace Main and linked idea chats (ideaChatAgentIds) can ever be green.
 * Coordinators, workers, and metadata-only Antigravity are never green.
 */
export function isGreenEligible(agent: AgentView, workstreams: readonly WorkstreamView[]): boolean {
  if (isMetadataOnlyAgy(agent)) return false;
  if (agent.role === "coordinator" || agent.role === "reviewer") return false;
  if (!agent.id) return false;
  for (const ws of workstreams) {
    if (ws.coordinatorId === agent.id || ws.orchestratorId === agent.id) return false;
  }
  return ideaChatAgentIds(workstreams).has(agent.id);
}

function agentActivityTime(agent: AgentView, att?: SessionAttentionView): number | null {
  const candidates = [
    att?.latestAssistantAt ?? 0,
    att?.latestTurnAt ?? 0,
    att?.freshnessAt ?? 0,
    agent.lastActivityAt ?? 0,
    agent.stopped?.stoppedAt ?? 0,
    agent.firstSeenAt ?? 0,
  ];
  const max = Math.max(...candidates);
  return max > 0 ? max : null;
}

/** Resolves the single passive status dot for an individual agent/chat. */
export function resolveAgentDot(
  agent: AgentView,
  triage: AttentionTriageSnapshot | undefined,
  workstreams: readonly WorkstreamView[],
  now: number,
): ResolvedDot {
  const att = triage?.byAgentKey[agent.key];
  const at = agentActivityTime(agent, att);

  if (agent.stopped) {
    return {
      status: "stopped",
      at,
      tooltip: formatDotTooltip("stopped", at, now),
    };
  }

  // Metadata-only Antigravity: grey or orange when blocked, never green/blue.
  if (isMetadataOnlyAgy(agent)) {
    const status: DotStatus = agent.status === "blocked" ? "blocked" : "idle";
    const waitingNames = status === "blocked" ? [agent.title] : undefined;
    return {
      status,
      at,
      tooltip: formatDotTooltip(status, at, now, waitingNames),
      ...(waitingNames ? { waitingNames } : {}),
    };
  }

  const eligible = isGreenEligible(agent, workstreams);

  if (agent.status === "blocked") {
    const waitingNames = [agent.title];
    return {
      status: "blocked",
      at,
      tooltip: formatDotTooltip("blocked", at, now, waitingNames),
      waitingNames,
    };
  }

  if (agent.source === "herdr") {
    if (agent.status === "done") {
      // Finished herdr chats are green ONLY if eligible and unseen; finished workers are grey.
      const unseen = att ? (att.unseenAssistant ?? true) : true;
      const status: DotStatus = eligible && unseen ? "done" : "idle";
      return { status, at, tooltip: formatDotTooltip(status, at, now) };
    }
    if (agent.status === "working") {
      return { status: "working", at, tooltip: formatDotTooltip("working", at, now) };
    }
    if (agent.status === "unknown") {
      return { status: "unknown", at, tooltip: formatDotTooltip("unknown", at, now) };
    }
    return { status: "idle", at, tooltip: formatDotTooltip("idle", at, now) };
  }

  if (agent.source === "claude-subagent") {
    const status: DotStatus = agent.status === "working" ? "working" : "idle";
    return { status, at, tooltip: formatDotTooltip(status, at, now) };
  }

  // Desktop apps (claude-app, codex-app): infer from transcript turn edges + seen signals (never <10min active/recent).
  if (att?.unseenAssistant && eligible) {
    return { status: "done", at, tooltip: formatDotTooltip("done", at, now) };
  }
  if (att?.turnInProgress) {
    return { status: "working", at, tooltip: formatDotTooltip("working", at, now) };
  }
  return { status: "idle", at, tooltip: formatDotTooltip("idle", at, now) };
}

/** Resolves the passive status dot for a SessionAttentionView (including orphan sessions, which have no agent). */
export function resolveSessionDot(
  session: SessionAttentionView,
  agentByKey: ReadonlyMap<string, AgentView>,
  triage: AttentionTriageSnapshot | undefined,
  workstreams: readonly WorkstreamView[],
  now: number,
): ResolvedDot {
  const agent = session.agentKey ? agentByKey.get(session.agentKey) : undefined;
  if (agent) {
    return resolveAgentDot(agent, triage, workstreams, now);
  }
  const at = session.latestAssistantAt ?? session.latestTurnAt ?? session.freshnessAt ?? null;
  // Unlinked/orphan sessions are never in ideaChatAgentIds, so never green.
  const status: DotStatus = session.turnInProgress ? "working" : "idle";
  return { status, at, tooltip: formatDotTooltip(status, at, now) };
}

function moreUrgentDot(a: ResolvedDot | null, b: ResolvedDot): ResolvedDot {
  if (!a) return b;
  const ra = DOT_RANK[a.status];
  const rb = DOT_RANK[b.status];
  if (rb > ra) return b;
  if (rb < ra) return a;
  if (a.status === "blocked" && b.status === "blocked") {
    const names = [...new Set([...(a.waitingNames ?? []), ...(b.waitingNames ?? [])])];
    const at = Math.max(a.at ?? 0, b.at ?? 0) || null;
    return {
      status: "blocked",
      at,
      waitingNames: names,
      tooltip: formatDotTooltip("blocked", at, nowFallback(a, b), names),
    };
  }
  return (b.at ?? 0) > (a.at ?? 0) ? b : a;
}

function nowFallback(a: ResolvedDot, b: ResolvedDot): number {
  return Math.max(a.at ?? 0, b.at ?? 0, Date.now());
}

export { moreUrgentDot };
