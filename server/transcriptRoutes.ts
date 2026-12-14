// Authenticated HTTP route handlers for M2a full-message search, on-demand history, and attention triage.

import type http from "node:http";
import type { AgentView, IdeaView, MarkReadRequest, WorkstreamView } from "../shared/types.ts";
import { RegistryError } from "./registry.ts";
import type { TranscriptIndexer } from "./transcriptIndexer.ts";
import type { TranscriptStore } from "./transcriptStore.ts";

export interface TranscriptRouteContext {
  store: TranscriptStore;
  indexer?: TranscriptIndexer;
  getAgents: () => readonly AgentView[];
  getWorkstreams?: () => readonly WorkstreamView[];
  getIdeas?: () => readonly IdeaView[];
  herdrFocusedAtByAgentKey?: ReadonlyMap<string, number>;
  refresh: () => Promise<void>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
  now?: () => number;
}

async function readJsonObj(req: http.IncomingMessage, ctx: TranscriptRouteContext): Promise<Record<string, unknown>> {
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
 * - GET  /api/search?q=...&workstreamId=...&sessionId=...&limit=...&scope=ideas
 * - GET  /api/history?sessionId=...&beforeSeq=...&limit=...
 * - GET  /api/triage
 * - POST /api/triage/mark-read
 * - POST /api/triage/rebuild
 */
export async function handleTranscriptRoute(
  ctx: TranscriptRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  if (
    p !== "/api/search" &&
    p !== "/api/history" &&
    p !== "/api/triage" &&
    p !== "/api/triage/mark-read" &&
    p !== "/api/triage/rebuild"
  ) {
    return false;
  }

  const now = ctx.now ?? (() => Date.now());

  try {
    if (p === "/api/search" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const sessionId = url.searchParams.get("sessionId") ?? undefined;
      const workstreamId = url.searchParams.get("workstreamId") ?? undefined;
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit !== null ? Number(rawLimit) : undefined;
      // Only "ideas" narrows the search; any other value keeps every session.
      const scope = url.searchParams.get("scope") === "ideas" ? ("ideas" as const) : undefined;
      const result = ctx.store.searchMessages(q, ctx.getAgents(), {
        sessionId,
        workstreamId,
        limit,
        scope,
        workstreams: ctx.getWorkstreams?.(),
        ideas: ctx.getIdeas?.(),
      });
      ctx.sendJson(res, 200, result);
      return true;
    }

    if (p === "/api/history" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? "";
      const rawBefore = url.searchParams.get("beforeSeq");
      const rawLimit = url.searchParams.get("limit");
      const beforeSeq = rawBefore !== null ? Number(rawBefore) : undefined;
      const limit = rawLimit !== null ? Number(rawLimit) : undefined;
      const result = ctx.store.getHistory(sessionId, { beforeSeq, limit });
      ctx.sendJson(res, 200, result);
      return true;
    }

    const triageOpts = () => ({
      ...(ctx.herdrFocusedAtByAgentKey ? { herdrFocusedAtByAgentKey: ctx.herdrFocusedAtByAgentKey } : {}),
      now: now(),
    });

    if (p === "/api/triage" && method === "GET") {
      ctx.sendJson(res, 200, ctx.store.triageSnapshot(ctx.getAgents(), triageOpts()));
      return true;
    }

    if (p === "/api/triage/mark-read" && method === "POST") {
      const body = (await readJsonObj(req, ctx)) as Partial<MarkReadRequest>;
      const updated = ctx.store.markRead(body.items ?? [], now());
      await ctx.refresh();
      const triage = ctx.store.triageSnapshot(ctx.getAgents(), triageOpts());
      ctx.sendJson(res, 200, { updated, triage });
      return true;
    }

    if (p === "/api/triage/rebuild" && method === "POST") {
      if (ctx.indexer) {
        // Coordinate reset + full replay safely with any active scan off the request path.
        void ctx.indexer.rebuildAndScan().then(() => ctx.refresh());
      } else {
        ctx.store.rebuildIndex();
        await ctx.refresh();
      }
      ctx.sendJson(res, 200, { rebuilt: true, triage: ctx.store.triageSnapshot(ctx.getAgents(), triageOpts()) });
      return true;
    }

    ctx.sendJson(res, 405, { error: "method not allowed" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else if (/locked|busy/i.test(err instanceof Error ? err.message : String(err))) {
      ctx.sendJson(res, 503, { error: "transcript cache temporarily busy; retry shortly" });
    } else {
      console.error("transcript route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
