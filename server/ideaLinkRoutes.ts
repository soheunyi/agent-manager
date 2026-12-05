// Authenticated HTTP route handlers for M5a canonical undirected collab links
// and bounded read-only GET /api/act/idea-context.

import type http from "node:http";
import type { IdeaLinkStatus, ProposeIdeaLinkRequest } from "../shared/types.ts";
import type { ActionContext } from "./actions.ts";
import { proposeIdeaLinkAction, readIdeaContext } from "./ideaLinkActions.ts";
import { RegistryError } from "./registry.ts";

const UUID = "[0-9a-f-]{36}";

export interface IdeaLinkRouteContext {
  actionContext: () => ActionContext;
  refresh: () => Promise<void>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
}

async function readJsonBody(
  req: http.IncomingMessage,
  ctx: IdeaLinkRouteContext,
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

function parseExpectedRevision(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new RegistryError(400, "expectedRevision must be a positive integer");
  }
  return raw;
}

function parseQueryExpectedRevision(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new RegistryError(400, "expectedRevision must be a positive integer");
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RegistryError(400, "expectedRevision must be a positive integer");
  }
  return n;
}

/**
 * Handles M5a idea-link and idea-context routes. Returns true if the URL matched
 * (and a response was sent), or false to pass through to existing routes.
 */
export async function handleIdeaLinkRoute(
  ctx: IdeaLinkRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  const isIdeaLinkPath =
    p === "/api/act/idea-context" ||
    p === "/api/act/idea-links" ||
    p === "/api/idea-links" ||
    p.startsWith("/api/idea-links/");
  if (!isIdeaLinkPath) return false;

  try {
    const act = ctx.actionContext();

    // --- Bounded, 0-wake, strictly read-only linked idea context ---
    if (p === "/api/act/idea-context") {
      if (method !== "GET") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const out = readIdeaContext(act, {
        actor: url.searchParams.get("actor") ?? url.searchParams.get("agent"),
        idea: url.searchParams.get("idea") ?? url.searchParams.get("target"),
        findingsLimit: url.searchParams.get("findingsLimit") ?? url.searchParams.get("limit"),
        maxFindingChars: url.searchParams.get("maxFindingChars"),
        maxPlanChars: url.searchParams.get("maxPlanChars") ?? url.searchParams.get("planChars"),
        maxDescriptionChars: url.searchParams.get("maxDescriptionChars"),
        maxRationaleChars: url.searchParams.get("maxRationaleChars"),
      });
      ctx.sendJson(res, 200, out);
      return true;
    }

    // --- Agent-initiated collab link proposal (requires user approval) ---
    if (p === "/api/act/idea-links") {
      if (method !== "POST") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const body = (await readJsonBody(req, ctx, true)) as Partial<ProposeIdeaLinkRequest>;
      const out = proposeIdeaLinkAction(act, body);
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }

    // --- User-facing collab link list & creation ---
    if (p === "/api/idea-links") {
      if (method === "GET") {
        const workstreamId = url.searchParams.get("workstreamId") ?? undefined;
        const status = (url.searchParams.get("status") ?? undefined) as IdeaLinkStatus | undefined;
        const ideaId = url.searchParams.get("ideaId") ?? undefined;
        ctx.sendJson(res, 200, act.registry.ideaLinks.listLinks({ workstreamId, status, ideaId }));
        return true;
      }
      if (method === "POST") {
        const body = await readJsonBody(req, ctx, true);
        const out = act.registry.ideaLinks.createApprovedLink(
          body.ideaA ?? body.fromIdea,
          body.ideaB ?? body.toIdea,
          { rationale: body.rationale ?? body.why, by: "user", now: act.now() },
        );
        await ctx.refresh();
        ctx.sendJson(res, 200, out);
        return true;
      }
      ctx.sendJson(res, 405, { error: "method not allowed" });
      return true;
    }

    // --- User approval / revocation / deletion by link ID ---
    const byId = p.match(new RegExp(`^/api/idea-links/(${UUID})(?:/(approve|revoke))?$`));
    if (byId) {
      const linkId = byId[1]!;
      const op = byId[2];
      if (!op && method === "DELETE") {
        const body = await readJsonBody(req, ctx, false);
        if (body.expectedRevision === null) {
          throw new RegistryError(400, "expectedRevision must be a positive integer");
        }
        const bodyRev = parseExpectedRevision(body.expectedRevision);
        const queryRev = parseQueryExpectedRevision(url.searchParams.get("expectedRevision"));
        if (bodyRev !== undefined && queryRev !== undefined && bodyRev !== queryRev) {
          throw new RegistryError(400, "conflicting expectedRevision values");
        }
        const expectedRevision = bodyRev ?? queryRev;
        if (expectedRevision === undefined) {
          throw new RegistryError(400, "expectedRevision is required");
        }
        const out = act.registry.ideaLinks.deleteLink(linkId, { expectedRevision });
        await ctx.refresh();
        ctx.sendJson(res, 200, out);
        return true;
      }
      if (op === "approve" && method === "POST") {
        const body = await readJsonBody(req, ctx, false);
        const expectedRevision = parseExpectedRevision(body.expectedRevision);
        const link = act.registry.ideaLinks.approveLink(linkId, { by: "user", expectedRevision, now: act.now() });
        await ctx.refresh();
        ctx.sendJson(res, 200, link);
        return true;
      }
      if (op === "revoke" && method === "POST") {
        const body = await readJsonBody(req, ctx, false);
        const expectedRevision = parseExpectedRevision(body.expectedRevision);
        const link = act.registry.ideaLinks.revokeLink(linkId, { by: "user", expectedRevision, now: act.now() });
        await ctx.refresh();
        ctx.sendJson(res, 200, link);
        return true;
      }
      ctx.sendJson(res, 405, { error: "method not allowed" });
      return true;
    }

    ctx.sendJson(res, 404, { error: "not found" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else {
      console.error("idea-link route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
