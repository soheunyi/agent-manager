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
 * Stable change-detection signature for the refresh-to-SSE broadcast gate (excluding `generatedAt`
 * and `usage`, which refresh independently). Includes the slim wire triage (covering `revision`,
 * `lastIndexedAt`, `indexing`, counts, and per-agent/session `freshnessAt`) so a `lastIndexedAt`-only
 * advance pushes to connected SSE clients instead of lagging behind `GET /api/snapshot`.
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
    boards: snapshot.boards,
    boardSeats: snapshot.boardSeats,
    boardTopics: snapshot.boardTopics,
    remoteInventory: remoteInventorySig,
    todoCounts: snapshot.todoCounts,
    triage: snapshot.triage ? slimTriageForWire(snapshot.triage) : null,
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
 * Serialized slim wire `triage` payload each delta-enabled SSE connection last received in full.
 * Comparing the full wire triage JSON (not `triage.revision` alone) guarantees that fields excluded
 * from the revision hash (such as `lastIndexedAt` and `freshnessAt`) are never masked by omission.
 */
const sentWireTriage = new WeakMap<http.ServerResponse, string>();

function frameOf(body: unknown): string {
  return `data: ${JSON.stringify(body)}\n\n`;
}

/** Writes one SSE frame to one connection: complete snapshot for legacy clients, slim wire for opted-in clients. */
export function writeSnapshotFrame(res: http.ServerResponse, snapshot: Snapshot): void {
  broadcastSnapshot([res], snapshot);
}

/**
 * Sends a snapshot to each connection. A client that opted in (`triageDelta=1`) receives the slim
 * wire triage, or `triageOmitted` when its serialized slim wire triage is unchanged (see
 * shared/wireFrame.ts). Clients that did not opt in always receive the complete unslimmed snapshot.
 * Each frame variant is serialized at most once per broadcast.
 */
export function broadcastSnapshot(clients: Iterable<http.ServerResponse>, snapshot: Snapshot): void {
  let legacyFull: string | undefined;
  let slimWire: Snapshot | undefined;
  let slimFull: string | undefined;
  let slimOmitted: string | undefined;
  let slimTriageKey: string | undefined;
  let slimComputed = false;

  const ensureSlim = () => {
    if (slimComputed) return;
    slimComputed = true;
    slimWire = snapshotForWire(snapshot);
    slimTriageKey = slimWire.triage !== undefined ? JSON.stringify(slimWire.triage) : undefined;
  };

  for (const res of clients) {
    if (!deltaClients.has(res)) {
      legacyFull ??= frameOf(snapshot);
      res.write(legacyFull);
      continue;
    }
    ensureSlim();
    const revision = slimWire!.triage?.revision;
    if (revision !== undefined && slimTriageKey !== undefined && sentWireTriage.get(res) === slimTriageKey) {
      if (slimOmitted === undefined) {
        const { triage: _triage, ...rest } = slimWire!;
        slimOmitted = frameOf({ ...rest, [TRIAGE_OMITTED_KEY]: revision });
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
