// Authenticated HTTP route handlers for M5b/M5c peer mailbox, auto-wake breaker, Edge Activity, and human Continue:
// - POST /api/act/peer-send
// - POST /api/peer-exchanges/:exchangeId/continue
// - GET  /api/peer-edges/:edgeKey/activity
// - POST /api/peer-edges/:edgeKey/mark-read
// - GET  /api/workstreams/:id/peer-edges
//
// Security/auth note: while same-user agents share the global bearer token, link & membership
// checks in `peerSendAction` / `peerSendWithWakeAction` act as workflow guards until sender-bound peer tokens are issued.

import type http from "node:http";
import type { PeerEdgeMarkReadRequest, PeerExchangeContinueRequest, PeerSendRequest } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import { continuePeerExchangeAction, peerSendWithWakeAction } from "./peerMailboxActions.ts";
import { continuePaired } from "./pairedContinue.ts";
import { sendPaired, type MountedMailbox } from "./pairedSend.ts";
import { RegistryError } from "./registry.ts";

const UUID = "[0-9a-f-]{36}";

export interface PeerMailboxRouteContext {
  paired?: MountedMailbox;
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

function decodeParam(raw: string, name: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new RegistryError(400, `invalid ${name} encoding`);
  }
}

/**
 * Handles M5b/M5c peer mailbox, auto-wake Continue, and Edge Activity routes. Returns true if the URL matched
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
  const continueMatch = p.match(/^\/api\/peer-exchanges\/([^/]+)\/continue$/);
  const isPeerSend = p === "/api/act/peer-send";

  if (!isPeerSend && !edgeMatch && !wsEdgesMatch && !continueMatch) return false;

  try {
    // --- Peer-send (M5b passive wake:false & M5c auto-wake wake:true with 6-wake breaker) ---
    if (isPeerSend) {
      if (method !== "POST") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const body = (await readJsonBody(req, ctx, true)) as Partial<PeerSendRequest>;
      const act = ctx.actionContext();
      const out = ctx.paired ? sendPaired(ctx.paired, act, body) : await peerSendWithWakeAction(act, body);
      await ctx.refresh();
      ctx.sendJson(res, 202, out);
      return true;
    }

    // --- Authenticated human Continue for a held M5c auto-wake exchange ---
    if (continueMatch) {
      if (method !== "POST") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const exchangeId = decodeParam(continueMatch[1]!, "exchangeId");
      const body = (await readJsonBody(req, ctx, true)) as Partial<PeerExchangeContinueRequest>;
      const act = ctx.actionContext();
      const out = ctx.paired
        ? continuePaired(ctx.paired, act, exchangeId, body)
        : await continuePeerExchangeAction(act, exchangeId, body);
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }

    const mailbox = ctx.paired?.mailbox ?? ctx.actionContext().registry.peerMailbox;
    // --- Workstream peer edge summaries & unread/held counts ---
    if (wsEdgesMatch) {
      if (method !== "GET") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const wsId = wsEdgesMatch[1]!;
      const out = mailbox.listWorkstreamPeerEdges(wsId);
      ctx.sendJson(res, 200, out);
      return true;
    }

    // --- Edge Activity history & dedicated human Mark-read cursor ---
    if (edgeMatch) {
      const edgeKey = decodeParam(edgeMatch[1]!, "edgeKey");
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
        const held = ctx.paired ? url.searchParams.get("held") ?? undefined : undefined;
        const out = mailbox.listEdgeActivity(edgeKey, { workstreamId: wsId, limit, held });
        ctx.sendJson(res, 200, out);
        return true;
      }
      if (op === "mark-read") {
        if (method !== "POST") {
          ctx.sendJson(res, 405, { error: "method not allowed" });
          return true;
        }
        const body = (await readJsonBody(req, ctx, false)) as PeerEdgeMarkReadRequest;
        const out = mailbox.markEdgeRead(edgeKey, {
          upToExchangeId: body.upToExchangeId,
          upToTimestamp: body.upToTimestamp,
          now: ctx.actionContext().now(),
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
