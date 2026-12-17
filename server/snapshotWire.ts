// Wire form of the snapshot, for the serialized /api/snapshot reply and the /api/events stream.
// The in-memory snapshot stays complete: server code (isCodexTurnInProgress, markAgentOpenedSeen)
// reads it directly. Only the bytes sent to clients are reduced.

import type http from "node:http";
import {
  diffSnapshotToPatch,
  SNAPSHOT_DELTA_PARAM,
  SNAPSHOT_REV_KEY,
  TRIAGE_DELTA_PARAM,
  TRIAGE_LAST_INDEXED_AT_KEY,
  TRIAGE_OMITTED_KEY,
} from "../shared/wireFrame.ts";
import type { AttentionTriageSnapshot, SessionAttentionView, Snapshot } from "../shared/types.ts";

/**
 * Returns a copy of `triage` without the `bySessionId` entries that the live page does not need.
 * A `bySessionId` entry stays when its state is not "clear", when it is working (`turnInProgress`,
 * which `resolveSessionDot` shows as a working dot), or when some `byAgentKey` entry names its
 * session. Every `byAgentKey` entry and every aggregate field is kept unchanged. The page lists
 * the dropped sessions for "All sessions" by fetching `GET /api/triage`. Never mutates its input.
 */
export function slimTriageForWire(triage: AttentionTriageSnapshot): AttentionTriageSnapshot {
  const referenced = new Set<string>();
  for (const att of Object.values(triage.byAgentKey)) referenced.add(att.sessionId);
  const bySessionId: Record<string, SessionAttentionView> = {};
  for (const [sid, att] of Object.entries(triage.bySessionId)) {
    if (att.state !== "clear" || att.turnInProgress === true || referenced.has(sid)) bySessionId[sid] = att;
  }
  return { ...triage, bySessionId };
}

/** Returns the snapshot as sent to page clients. The input is not changed. */
export function snapshotForWire(snapshot: Snapshot): Snapshot {
  return snapshot.triage ? { ...snapshot, triage: slimTriageForWire(snapshot.triage) } : snapshot;
}

/** Strips `lastIndexedAt` so idle index scans never look like a session-map change. */
function wireTriageContent(triage: AttentionTriageSnapshot): Omit<AttentionTriageSnapshot, "lastIndexedAt"> {
  const { lastIndexedAt: _lastIndexedAt, ...content } = triage;
  return content;
}

/**
 * Stable change-detection signature for the refresh-to-SSE broadcast gate (excluding frame-level
 * `generatedAt` and idle `triage.lastIndexedAt`). Keeps `usage` (including `usage[].updatedAt` and
 * `stale`) in the gate so freshness and stale transitions always reach connected pages even when
 * usage percentages are unchanged.
 */
export function snapshotBroadcastSignature(snapshot: Snapshot, remoteInventorySig: unknown): string {
  return JSON.stringify({
    agents: snapshot.agents,
    health: snapshot.health,
    followedUnavailable: snapshot.followedUnavailable,
    workstreams: snapshot.workstreams,
    ideas: snapshot.ideas,
    ideaLinks: snapshot.ideaLinks,
    rootFindings: snapshot.rootFindings,
    usage: snapshot.usage ?? null,
    remoteInventory: remoteInventorySig,
    todoCounts: snapshot.todoCounts,
    triage: snapshot.triage ? wireTriageContent(slimTriageForWire(snapshot.triage)) : null,
    hubMailWorkstreams: snapshot.hubMailWorkstreams,
    hubCatalogRevision: snapshot.hubCatalogRevision,
    peerEdgeCounts: snapshot.peerEdgeCounts,
    peerHeldExchanges: snapshot.peerHeldExchanges ?? [],
  });
}

/**
 * Connections that opted into slim wire triage and `triageOmitted` delta frames via
 * `GET /api/events?...&triageDelta=1`. Connections without this opt-in (such as tabs left open
 * across a server upgrade running older JS, or standalone SSE consumers) always receive the
 * complete, unslimmed snapshot with `triage` intact.
 */
const deltaClients = new WeakSet<http.ServerResponse>();

/**
 * Connections that opted into revisioned incremental snapshot patches via
 * `GET /api/events?...&snapshotDelta=1`. Existing `triageDelta=1` clients (without `snapshotDelta=1`)
 * and legacy clients keep their exact existing wire formats.
 */
const patchClients = new WeakSet<http.ServerResponse>();

/**
 * Serialized slim wire `triage` content (excluding `lastIndexedAt`) each `triageDelta=1` SSE
 * connection last received in full. Comparing all session/agent fields ensures `freshnessAt`
 * changes under a fixed revision still send full triage, while `lastIndexedAt`-only advances ride
 * along in `triageLastIndexedAt` on omission frames without resending unchanged session maps.
 */
const sentWireTriage = new WeakMap<http.ServerResponse, string>();

interface PatchClientState {
  rev: number;
  snapshot: Snapshot;
}

/** Last slimmed snapshot and revision sent to each `snapshotDelta=1` connection. */
const sentPatchState = new WeakMap<http.ServerResponse, PatchClientState>();

/** Monotonic revision counter for `snapshotDelta=1` frames. */
let nextPatchRev = 0;

function frameOf(body: unknown): string {
  return `data: ${JSON.stringify(body)}\n\n`;
}

/** Writes one SSE frame to one connection using its opted-in wire mode. */
export function writeSnapshotFrame(res: http.ServerResponse, snapshot: Snapshot): void {
  broadcastSnapshot([res], snapshot);
}

/**
 * Sends a snapshot to each connection according to its opt-in mode:
 * - `snapshotDelta=1`: sends a full slimmed snapshot with `snapshotRev` first, then revisioned
 *   `SnapshotDeltaPatch` frames containing only changed agents, triage entries, usage, and fields.
 * - `triageDelta=1` (only): sends slim wire triage, or `triageOmitted` when unchanged.
 * - default: sends the complete unslimmed snapshot.
 * Each frame variant is serialized at most once per broadcast.
 */
export function broadcastSnapshot(clients: Iterable<http.ServerResponse>, snapshot: Snapshot): void {
  let legacyFull: string | undefined;
  let slimWire: Snapshot | undefined;
  let slimFull: string | undefined;
  let slimOmitted: string | undefined;
  let slimTriageKey: string | undefined;
  let slimComputed = false;

  let patchBroadcastRev: number | undefined;
  let slimFullWithRev: string | undefined;
  const patchFrameByPrev = new Map<Snapshot, Map<number, string>>();

  const ensureSlim = () => {
    if (slimComputed) return;
    slimComputed = true;
    slimWire = snapshotForWire(snapshot);
    slimTriageKey = slimWire.triage !== undefined ? JSON.stringify(wireTriageContent(slimWire.triage)) : undefined;
  };

  const ensurePatchRev = (): number => {
    if (patchBroadcastRev === undefined) patchBroadcastRev = ++nextPatchRev;
    return patchBroadcastRev;
  };

  const ensureSlimFullWithRev = (): string => {
    if (slimFullWithRev === undefined) {
      ensureSlim();
      slimFullWithRev = frameOf({ ...slimWire!, [SNAPSHOT_REV_KEY]: ensurePatchRev() });
    }
    return slimFullWithRev;
  };

  for (const res of clients) {
    if (patchClients.has(res)) {
      ensureSlim();
      const rev = ensurePatchRev();
      const prev = sentPatchState.get(res);
      if (!prev) {
        res.write(ensureSlimFullWithRev());
        sentPatchState.set(res, { rev, snapshot: slimWire! });
        continue;
      }
      let byBaseRev = patchFrameByPrev.get(prev.snapshot);
      if (!byBaseRev) {
        byBaseRev = new Map();
        patchFrameByPrev.set(prev.snapshot, byBaseRev);
      }
      let patchFrame = byBaseRev.get(prev.rev);
      if (patchFrame === undefined) {
        const patch = diffSnapshotToPatch(prev.snapshot, slimWire!, prev.rev, rev);
        patchFrame = frameOf(patch);
        byBaseRev.set(prev.rev, patchFrame);
      }
      res.write(patchFrame);
      sentPatchState.set(res, { rev, snapshot: slimWire! });
      continue;
    }

    if (!deltaClients.has(res)) {
      legacyFull ??= frameOf(snapshot);
      res.write(legacyFull);
      continue;
    }
    ensureSlim();
    const revision = slimWire!.triage?.revision;
    if (revision !== undefined && slimTriageKey !== undefined && sentWireTriage.get(res) === slimTriageKey) {
      if (slimOmitted === undefined) {
        const { triage, ...rest } = slimWire!;
        slimOmitted = frameOf({
          ...rest,
          [TRIAGE_OMITTED_KEY]: revision,
          [TRIAGE_LAST_INDEXED_AT_KEY]: triage!.lastIndexedAt,
        });
      }
      res.write(slimOmitted);
      continue;
    }
    slimFull ??= frameOf(slimWire!);
    res.write(slimFull);
    if (slimTriageKey !== undefined) sentWireTriage.set(res, slimTriageKey);
    else sentWireTriage.delete(res);
  }
}

export interface SnapshotRouteContext {
  getSnapshot: () => Snapshot;
  clients: Set<http.ServerResponse>;
}

/** Handles GET /api/snapshot and GET /api/events. Returns true when it handled the request. */
export function handleSnapshotRoute(
  ctx: SnapshotRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): boolean {
  if (method !== "GET") return false;
  if (url.pathname === "/api/snapshot") {
    // Standalone snapshot reads preserve the full unslimmed snapshot for existing consumers.
    res
      .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify(ctx.getSnapshot()));
    return true;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    if (url.searchParams.get(SNAPSHOT_DELTA_PARAM) === "1") {
      patchClients.add(res);
      deltaClients.delete(res);
    } else if (url.searchParams.get(TRIAGE_DELTA_PARAM) === "1") {
      patchClients.delete(res);
      deltaClients.add(res);
    } else {
      patchClients.delete(res);
      deltaClients.delete(res);
    }
    sentWireTriage.delete(res);
    sentPatchState.delete(res);
    writeSnapshotFrame(res, ctx.getSnapshot());
    ctx.clients.add(res);
    req.on("close", () => ctx.clients.delete(res));
    return true;
  }
  return false;
}
