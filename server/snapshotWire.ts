// Wire form of the snapshot, for the serialized /api/snapshot reply and the /api/events stream.
// The in-memory snapshot stays complete: server code (isCodexTurnInProgress, markAgentOpenedSeen)
// reads it directly. Only the bytes sent to clients are reduced.

import type { AttentionTriageSnapshot, SessionAttentionView, Snapshot } from "../shared/types.ts";

/**
 * Returns a copy of `triage` without the `bySessionId` entries that no client reads.
 * A `bySessionId` entry stays when its state is not "clear", or when some `byAgentKey` entry
 * names its session. Every `byAgentKey` entry and every aggregate field is kept unchanged.
 * Never mutates its input.
 */
export function slimTriageForWire(triage: AttentionTriageSnapshot): AttentionTriageSnapshot {
  const referenced = new Set<string>();
  for (const att of Object.values(triage.byAgentKey)) referenced.add(att.sessionId);
  const bySessionId: Record<string, SessionAttentionView> = {};
  for (const [sid, att] of Object.entries(triage.bySessionId)) {
    if (att.state !== "clear" || referenced.has(sid)) bySessionId[sid] = att;
  }
  return { ...triage, bySessionId };
}

/** Returns the snapshot as sent to page clients. The input is not changed. */
export function snapshotForWire(snapshot: Snapshot): Snapshot {
  return snapshot.triage ? { ...snapshot, triage: slimTriageForWire(snapshot.triage) } : snapshot;
}
