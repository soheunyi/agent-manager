// SSE frames that leave out an unchanged triage (server/snapshotWire.ts) and how the page reads them.

import type { Snapshot } from "./types.ts";

/** Frame field naming the triage revision the page already holds when `triage` is left out. */
export const TRIAGE_OMITTED_KEY = "triageOmitted";

/** Optional frame field carrying a fresh `triage.lastIndexedAt` on omission frames without resending session maps. */
export const TRIAGE_LAST_INDEXED_AT_KEY = "triageLastIndexedAt";

/** Query parameter on `GET /api/events` opting an SSE client into `triageOmitted` delta frames. */
export const TRIAGE_DELTA_PARAM = "triageDelta";

export type WireFrame = Snapshot & {
  [TRIAGE_OMITTED_KEY]?: string;
  [TRIAGE_LAST_INDEXED_AT_KEY]?: number | null;
};

/**
 * Turns a parsed frame into a snapshot. A frame with `triageOmitted` takes `triage` from the
 * previous snapshot (updating `lastIndexedAt` if `triageLastIndexedAt` is present). Returns null
 * when the previous snapshot does not hold that revision: the page then reconnects, and a new
 * connection always starts with the complete triage.
 */
export function resolveWireFrame(frame: WireFrame, previous: Snapshot | null): Snapshot | null {
  const {
    [TRIAGE_OMITTED_KEY]: omitted,
    [TRIAGE_LAST_INDEXED_AT_KEY]: lastIndexedAt,
    ...snapshot
  } = frame;
  if (omitted === undefined) return snapshot;
  if (previous?.triage?.revision !== omitted) return null;
  const triage =
    lastIndexedAt !== undefined && lastIndexedAt !== previous.triage.lastIndexedAt
      ? { ...previous.triage, lastIndexedAt }
      : previous.triage;
  return { ...snapshot, triage };
}
