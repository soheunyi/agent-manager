// Authenticated HTTP route handlers for M2b Activity & Router (Find -> Send -> Gated Auto).

import type http from "node:http";
import type { RouterFindRequest, RouterSendRequest } from "../shared/types.ts";
import { RegistryError } from "./registry.ts";
import { findRouterTargets, getRouterSendStatus, sendRouterMessage, type RouterActionContext } from "./routerActions.ts";

export interface RouterRouteContext {
  actionContext: () => RouterActionContext;
  refresh: () => Promise<void>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
}

async function readJsonObj(req: http.IncomingMessage, ctx: RouterRouteContext): Promise<Record<string, unknown>> {
  const ct = req.headers["content-type"];
  if (!ct || !ct.startsWith("application/json")) {
    throw new RegistryError(415, "content-type must be application/json");
  }
  const parsed = await ctx.readJson(req);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RegistryError(400, "the body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Handles:
 * - POST /api/router/find
 * - POST /api/router/send
 * - GET  /api/router/status?draftId=...
 */
export async function handleRouterRoute(
  ctx: RouterRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/api/router/find" && p !== "/api/router/send" && p !== "/api/router/status") {
    return false;
  }

  try {
    if (p === "/api/router/find" && method === "POST") {
      const body = (await readJsonObj(req, ctx)) as Partial<RouterFindRequest>;
      const result = findRouterTargets(ctx.actionContext(), body);
      ctx.sendJson(res, 200, result);
      return true;
    }

    if (p === "/api/router/send" && method === "POST") {
      const body = (await readJsonObj(req, ctx)) as Partial<RouterSendRequest>;
      const result = await sendRouterMessage(ctx.actionContext(), body);
      await ctx.refresh();
      ctx.sendJson(res, 200, result);
      return true;
    }

    if (p === "/api/router/status" && method === "GET") {
      const draftId = url.searchParams.get("draftId") ?? "";
      const result = getRouterSendStatus(ctx.actionContext().registry.getDatabase(), draftId);
      ctx.sendJson(res, 200, result);
      return true;
    }

    ctx.sendJson(res, 405, { error: "method not allowed" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else {
      console.error("router route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
