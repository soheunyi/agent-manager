// Read-only HTTP routes for M4a remote herdr inventory and host reachability.
// Intentionally read-only: rejects mutations with 405 Method Not Allowed.

import type http from "node:http";
import { filterRemoteInventoryByWorkstream, type RemoteInventorySnapshot } from "../shared/remoteHosts.ts";

export interface RemoteInventoryRouteContext {
  getInventory: () => RemoteInventorySnapshot;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
}

/**
 * Handles `/api/remote-inventory` (GET only, optional `?workstreamId=<id>` filter).
 * Returns true if the route was handled, false otherwise.
 */
export function handleRemoteInventoryRoute(
  ctx: RemoteInventoryRouteContext,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): boolean {
  if (url.pathname !== "/api/remote-inventory") return false;
  if (method !== "GET") {
    ctx.sendJson(res, 405, { error: "remote inventory is read-only" });
    return true;
  }
  const inventory = ctx.getInventory();
  const wsId = url.searchParams.get("workstreamId")?.trim();
  ctx.sendJson(res, 200, wsId ? filterRemoteInventoryByWorkstream(inventory, wsId) : inventory);
  return true;
}
