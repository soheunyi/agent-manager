// Workstream threads that the readers could not find, with an honest reason for each.

import type { AgentSource, FollowedUnavailable, SourceHealth } from "../shared/types.ts";
import type { ThreadRow } from "./registry.ts";

// Observations only: the reader did not find the agent. That does not prove it was archived,
// deleted or stopped.
const NOT_FOUND: Record<AgentSource, string> = {
  herdr: "herdr does not list this agent now",
  "claude-app": "the Claude Desktop reader could not find this session",
  "codex-app": "the Codex Desktop reader could not find this thread",
  "agy-app": "the Antigravity reader could not find this conversation",
  "claude-subagent": "the Claude subagent reader could not find this subagent",
};

/**
 * Workstream threads missing from the snapshot. A failing source is named as the reason, since the
 * agent may still exist. presentIds: manager IDs in the snapshot.
 */
export function unavailableFollowed(
  rows: ThreadRow[],
  presentIds: ReadonlySet<string>,
  health: SourceHealth[],
): FollowedUnavailable[] {
  const failed = new Map(health.filter((h) => !h.ok).map((h) => [h.source, h.error ?? "error"]));
  return rows
    .filter((r) => !presentIds.has(r.id))
    .map((r) => {
      const source = (r.source as AgentSource | null) ?? null;
      let reason: string;
      if (!source) reason = "the registry has no agent record for this thread";
      else if (failed.has(source)) reason = `the ${source} reader failed: ${failed.get(source)}`;
      else reason = NOT_FOUND[source] ?? "not found";
      return { id: r.id, source, kind: r.kind, title: r.title, reason };
    });
}
