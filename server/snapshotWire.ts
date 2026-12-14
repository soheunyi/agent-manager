// Wire form of the snapshot, for the serialized /api/snapshot reply and the /api/events stream.
// The in-memory snapshot stays complete: server code (isCodexTurnInProgress, markAgentOpenedSeen)
// reads it directly. Only the bytes sent to clients are reduced.

import type http from "node:http";
import { TRIAGE_DELTA_PARAM, TRIAGE_OMITTED_KEY } from "../shared/wireFrame.ts";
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

/**
 * Connections that opted into `triageOmitted` delta frames via `GET /api/events?...&triageDelta=1`.
 * Connections without this opt-in (such as tabs left open across a server upgrade running older JS,
 * or standalone SSE consumers) always receive complete wire frames with `triage` intact.
 */
const deltaClients = new WeakSet<http.ServerResponse>();

/**
 * Serialized wire `triage` payload each delta-enabled SSE connection last received in full.
 * Comparing the full wire triage JSON (not `triage.revision` alone) guarantees that fields excluded
 * from the revision hash (such as `lastIndexedAt` and `freshnessAt`) are never masked by omission.
 */
const sentWireTriage = new WeakMap<http.ServerResponse, string>();

function frameOf(body: unknown): string {
  return `data: ${JSON.stringify(body)}\n\n`;
}

/** Writes one SSE frame to one connection: the complete wire triage unless it already has the same wire triage. */
export function writeSnapshotFrame(res: http.ServerResponse, snapshot: Snapshot): void {
  broadcastSnapshot([res], snapshot);
}

/**
 * Sends a snapshot to each connection. A delta-enabled connection (`triageDelta=1`) that already
 * holds the exact serialized wire `triage` gets the frame without `triage`, with `triageOmitted`
 * set to its revision; the page keeps its last triage (see shared/wireFrame.ts). Connections that
 * did not opt in always receive the complete wire frame. Each frame variant is serialized once.
 */
export function broadcastSnapshot(clients: Iterable<http.ServerResponse>, snapshot: Snapshot): void {
  const wire = snapshotForWire(snapshot);
  const revision = wire.triage?.revision;
  const wireTriageKey = wire.triage !== undefined ? JSON.stringify(wire.triage) : undefined;
  let full: string | undefined;
  let omitted: string | undefined;
  for (const res of clients) {
    if (
      deltaClients.has(res) &&
      revision !== undefined &&
      wireTriageKey !== undefined &&
      sentWireTriage.get(res) === wireTriageKey
    ) {
      if (omitted === undefined) {
        const { triage: _triage, ...rest } = wire;
        omitted = frameOf({ ...rest, [TRIAGE_OMITTED_KEY]: revision });
      }
      res.write(omitted);
      continue;
    }
    full ??= frameOf(wire);
    res.write(full);
    if (deltaClients.has(res)) {
      if (wireTriageKey !== undefined) sentWireTriage.set(res, wireTriageKey);
      else sentWireTriage.delete(res);
    }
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
    // Standalone reads are always complete (wire triage), never an omission frame.
    res
      .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
      .end(JSON.stringify(snapshotForWire(ctx.getSnapshot())));
    return true;
  }
  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    if (url.searchParams.get(TRIAGE_DELTA_PARAM) === "1") deltaClients.add(res);
    else deltaClients.delete(res);
    sentWireTriage.delete(res);
    writeSnapshotFrame(res, ctx.getSnapshot());
    ctx.clients.add(res);
    req.on("close", () => ctx.clients.delete(res));
    return true;
  }
  return false;
}
