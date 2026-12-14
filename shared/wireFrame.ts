// SSE frames that leave out an unchanged triage (server/snapshotWire.ts) and how the page reads them.

import type { Snapshot } from "./types.ts";

/** Frame field naming the triage revision the page already holds when `triage` is left out. */
export const TRIAGE_OMITTED_KEY = "triageOmitted";

/** Query parameter on `GET /api/events` opting an SSE client into `triageOmitted` delta frames. */
export const TRIAGE_DELTA_PARAM = "triageDelta";

export type WireFrame = Snapshot & { [TRIAGE_OMITTED_KEY]?: string };

/**
 * Turns a parsed frame into a snapshot. A frame with `triageOmitted` takes `triage` from the
 * previous snapshot. Returns null when the previous snapshot does not hold that revision: the page
 * then reconnects, and a new connection always starts with the complete triage.
 */
export function resolveWireFrame(frame: WireFrame, previous: Snapshot | null): Snapshot | null {
  const { [TRIAGE_OMITTED_KEY]: omitted, ...snapshot } = frame;
  if (omitted === undefined) return snapshot;
  if (previous?.triage?.revision !== omitted) return null;
  return { ...snapshot, triage: previous.triage };
}
