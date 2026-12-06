// Authenticated HTTP route handlers for M5b passive peer mailbox & Edge Activity:
// - POST /api/act/peer-send
// - GET  /api/peer-edges/:edgeKey/activity
// - POST /api/peer-edges/:edgeKey/mark-read
// - GET  /api/workstreams/:id/peer-edges
//
// Security/auth note: while same-user agents share the global bearer token, link & membership
// checks in `peerSendAction` act as workflow guards until sender-bound peer tokens are issued.

import type http from "node:http";
import type { PeerEdgeMarkReadRequest, PeerSendRequest } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import { peerSendAction } from "./peerMailboxActions.ts";
import { RegistryError } from "./registry.ts";

const UUID = "[0-9a-f-]{36}";

export interface PeerMailboxRouteContext {
  actionContext: () => ActionContext;
  refresh: () => Promise<void>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
}

async function readJsonBody(
  req: http.IncomingMessage,
  ctx: PeerMailboxRouteContext,
  requireContentType: boolean,
): Promise<Record<string, unknown>> {
  const ct = req.headers["content-type"];
  if (ct && !ct.startsWith("application/json")) {
    throw new RegistryError(415, "content-type must be application/json");
  }
  if (!ct) {
    const len = Number(req.headers["content-length"] ?? 0);
    if (requireContentType || len > 0) {
      throw new RegistryError(415, "content-type must be application/json");
    }
    return {};
  }
  const parsed = await ctx.readJson(req);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RegistryError(400, "the body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function decodeEdgeKeyParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new RegistryError(400, "invalid edgeKey encoding");
  }
}

/**
 * Handles M5b peer mailbox and Edge Activity routes. Returns true if the URL matched
 * (and a response was sent), or false to pass through to existing routes.
 */
export async function handlePeerMailboxRoute(
  ctx: PeerMailboxRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  const edgeMatch = p.match(/^\/api\/peer-edges\/([^/]+)\/(activity|mark-read)$/);
  const wsEdgesMatch = p.match(new RegExp(`^/api/workstreams/(${UUID})/peer-edges$`));
  const isPeerSend = p === "/api/act/peer-send";

  if (!isPeerSend && !edgeMatch && !wsEdgesMatch) return false;

  try {
    const act = ctx.actionContext();

    // --- Passive peer-send (strictly wake: false in M5b) ---
    if (isPeerSend) {
      if (method !== "POST") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const body = (await readJsonBody(req, ctx, true)) as Partial<PeerSendRequest>;
      const out = peerSendAction(act, body);
      await ctx.refresh();
      ctx.sendJson(res, 202, out);
      return true;
    }

    // --- Workstream peer edge summaries & unread counts ---
    if (wsEdgesMatch) {
      if (method !== "GET") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const wsId = wsEdgesMatch[1]!;
      const out = act.registry.peerMailbox.listWorkstreamPeerEdges(wsId);
      ctx.sendJson(res, 200, out);
      return true;
    }

    // --- Edge Activity history & dedicated human Mark-read cursor ---
    if (edgeMatch) {
      const edgeKey = decodeEdgeKeyParam(edgeMatch[1]!);
      const op = edgeMatch[2]!;
      if (op === "activity") {
        if (method !== "GET") {
          ctx.sendJson(res, 405, { error: "method not allowed" });
          return true;
        }
        const wsId = url.searchParams.get("workstreamId") ?? undefined;
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit !== null ? Number(rawLimit) : undefined;
        if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
          throw new RegistryError(400, "limit must be a positive integer");
        }
        const out = act.registry.peerMailbox.listEdgeActivity(edgeKey, { workstreamId: wsId, limit });
        ctx.sendJson(res, 200, out);
        return true;
      }
      if (op === "mark-read") {
        if (method !== "POST") {
          ctx.sendJson(res, 405, { error: "method not allowed" });
          return true;
        }
        const body = (await readJsonBody(req, ctx, false)) as PeerEdgeMarkReadRequest;
        const out = act.registry.peerMailbox.markEdgeRead(edgeKey, {
          upToExchangeId: body.upToExchangeId,
          upToTimestamp: body.upToTimestamp,
          now: act.now(),
        });
        await ctx.refresh();
        ctx.sendJson(res, 200, out);
        return true;
      }
    }

    ctx.sendJson(res, 404, { error: "not found" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else {
      console.error("peer-mailbox route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
