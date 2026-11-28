import type { AgentStatus } from "../../shared/types.ts";

/** App sessions with activity in this window show as "active". */
export const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Status guess for app sessions whose records have no run state.
 * This is a guess from the last activity time, not a real lifecycle state.
 */
export function appStatus(lastActivityAt: number | null, now: number): AgentStatus {
  if (lastActivityAt === null) return "unknown";
  return now - lastActivityAt <= ACTIVE_WINDOW_MS ? "active" : "recent";
}
