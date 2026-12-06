// Authenticated HTTP route handlers for M4b bounded registered experiment logs & metrics.
// Routes:
//   GET    /api/workstreams/:id/experiment-logs
//   POST   /api/workstreams/:id/experiment-logs
//   DELETE /api/experiment-logs/:sourceId
//   GET    /api/experiment-logs/:sourceId/tail?bytes=...
//   GET    /api/experiment-logs/:sourceId/metrics?runId=...

import type http from "node:http";
import type {
  AgentView,
  BoardSeatView,
  IdeaView,
  RegisterExperimentLogRequest,
  RemoteHostsConfig,
  WorkstreamExperimentLogsResponse,
  WorkstreamView,
} from "../shared/types.ts";
import { nearestWorkstream } from "../shared/following.ts";
import { placeIndex, type Place } from "../shared/places.ts";
import { resolveAgentRef } from "./actions.ts";
import { CODEX_THREAD_PREFIX, resolveCodexThread } from "./codexThreads.ts";
import { ExperimentLogReader, validateLocalLogTarget } from "./experimentLogReader.ts";
import {
  findConfiguredRoot,
  isApprovedHostForWorkstream,
  listWorkstreamRootViews,
  validateHostId,
  validateRelativeLogPath,
  validateRootId,
  type ExperimentRootsConfig,
} from "./experimentRootsConfig.ts";
import { RegistryError, type Registry } from "./registry.ts";

const UUID = "[0-9a-f-]{36}";

export interface ExperimentLogRouteContext {
  registry: Registry;
  reader: ExperimentLogReader;
  getRootsConfig: () => ExperimentRootsConfig;
  getRemoteHostsConfig?: () => RemoteHostsConfig | null;
  getActorsContext: () => {
    agents: AgentView[];
    workstreams: WorkstreamView[];
    ideas?: IdeaView[];
    boardSeats?: BoardSeatView[];
  };
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
  now?: () => number;
}

async function readJsonObj(
  req: http.IncomingMessage,
  ctx: ExperimentLogRouteContext,
  requireBody: boolean,
): Promise<Record<string, unknown>> {
  const ct = req.headers["content-type"];
  if (ct && !ct.startsWith("application/json")) {
    throw new RegistryError(415, "content-type must be application/json");
  }
  const len = Number(req.headers["content-length"] ?? 0);
  if (!ct) {
    if (requireBody || len > 0) {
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

function parseOptionalPositiveInt(raw: string | null, name: string): number | null {
  if (raw === null || raw === "") return null;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new RegistryError(400, `${name} must be a positive integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RegistryError(400, `${name} must be a positive integer`);
  }
  return n;
}

/**
 * Verifies that an optional acting agent ref belongs to `workstreamId` (main, idea thread,
 * orchestrator, or worker of that exact workstream). Rejects unlinked, advisor, subagent,
 * and cross-workstream actors with 403.
 */
export function verifyActorWorkstreamMembership(
  ctx: ExperimentLogRouteContext,
  actorRef: string,
  workstreamId: string,
): { agentId: string; place: "main" | "idea" | "orchestrator" | "worker" } {
  const clean = actorRef.trim();
  if (!clean) throw new RegistryError(400, "actor must be a non-empty string");

  const snap = ctx.getActorsContext();
  const agent = resolveAgentRef(clean, snap.agents);
  if (!agent || !agent.id) {
    if (clean.startsWith(CODEX_THREAD_PREFIX)) {
      const m = resolveCodexThread(clean.slice(CODEX_THREAD_PREFIX.length), snap.agents);
      if ("error" in m) throw new RegistryError(404, `actor: ${m.error}`);
    }
    throw new RegistryError(404, `actor is not in the current snapshot: ${clean}`);
  }

  const ideas: IdeaView[] =
    snap.ideas ??
    ctx.registry.listIdeas().map(
      (i) => ({ id: i.id, workstreamId: i.workstream_id, name: i.name }) as IdeaView,
    );
  const seats = snap.boardSeats ?? ctx.registry.boards.listAllSeatViews(snap.agents);
  let place: Place = placeIndex(snap.agents, snap.workstreams, ideas, seats).of(agent);
  if (place.kind === "unlinked" && agent.role === "orchestrator") {
    const ws = nearestWorkstream(agent, snap.agents, snap.workstreams);
    if (ws && !ws.orchestratorId) place = { kind: "orchestrator", ws };
  }

  if (place.kind === "unlinked") {
    throw new RegistryError(403, "actor is not in any workstream");
  }
  if (place.kind === "advisor") {
    throw new RegistryError(403, "advisory board seats cannot register or read experiment logs");
  }
  if (place.kind === "subagent") {
    throw new RegistryError(403, "subagents cannot register or read experiment logs directly");
  }
  if (place.ws.id !== workstreamId) {
    throw new RegistryError(403, "actor does not belong to this workstream");
  }
  return { agentId: agent.id, place: place.kind };
}

/**
 * Handles all M4b experiment log HTTP routes. Returns true when the request matched and
 * a response was written; returns false to pass through to subsequent routers.
 */
export async function handleExperimentLogRoute(
  ctx: ExperimentLogRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  const now = ctx.now ?? (() => Date.now());

  const wsLogs = p.match(new RegExp(`^/api/workstreams/(${UUID})/experiment-logs$`));
  const sourceItem = p.match(new RegExp(`^/api/experiment-logs/(${UUID})$`));
  const sourceTail = p.match(new RegExp(`^/api/experiment-logs/(${UUID})/tail$`));
  const sourceMetrics = p.match(new RegExp(`^/api/experiment-logs/(${UUID})/metrics$`));

  if (!wsLogs && !sourceItem && !sourceTail && !sourceMetrics) return false;

  try {
    // --- GET / POST /api/workstreams/:id/experiment-logs ---
    if (wsLogs) {
      const workstreamId = wsLogs[1]!;
      if (method === "GET") {
        if (!ctx.registry.getWorkstream(workstreamId)) {
          throw new RegistryError(404, "unknown workstream");
        }
        const actor = url.searchParams.get("actor");
        if (actor !== null) {
          verifyActorWorkstreamMembership(ctx, actor, workstreamId);
        }
        const payload: WorkstreamExperimentLogsResponse = {
          workstreamId,
          remoteLogsEnabled: ctx.reader.remoteEnabled,
          roots: listWorkstreamRootViews(ctx.getRootsConfig(), workstreamId),
          sources: ctx.registry.experimentLogs.listForWorkstream(workstreamId),
        };
        ctx.sendJson(res, 200, payload);
        return true;
      }

      if (method === "POST") {
        if (!ctx.registry.getWorkstream(workstreamId)) {
          throw new RegistryError(404, "unknown workstream");
        }
        const body = (await readJsonObj(req, ctx, true)) as Partial<RegisterExperimentLogRequest>;

        let createdBy = "user";
        let rejectPendingIdea = false;
        if (body.actor !== undefined && body.actor !== null) {
          if (typeof body.actor !== "string") {
            throw new RegistryError(400, "actor must be a string");
          }
          const verified = verifyActorWorkstreamMembership(ctx, body.actor, workstreamId);
          createdBy = verified.agentId;
          rejectPendingIdea = true;
        }

        if (typeof body.hostId !== "string" || !body.hostId.trim()) {
          throw new RegistryError(400, "hostId is required");
        }
        const hostCheck = validateHostId(body.hostId);
        if (!hostCheck.ok) throw new RegistryError(400, hostCheck.reason);

        const approvedHost = isApprovedHostForWorkstream(
          hostCheck.value,
          workstreamId,
          ctx.getRemoteHostsConfig?.() ?? null,
        );
        if (!approvedHost.ok) {
          throw new RegistryError(403, approvedHost.reason);
        }

        if (typeof body.rootId !== "string" || !body.rootId.trim()) {
          throw new RegistryError(400, "rootId is required");
        }
        const rootIdCheck = validateRootId(body.rootId);
        if (!rootIdCheck.ok) throw new RegistryError(400, rootIdCheck.reason);

        const rootConfigCheck = findConfiguredRoot(
          ctx.getRootsConfig(),
          workstreamId,
          rootIdCheck.value,
          hostCheck.value,
        );
        if (!rootConfigCheck.ok) {
          throw new RegistryError(403, rootConfigCheck.reason);
        }

        const relCheck = validateRelativeLogPath(body.relPath);
        if (!relCheck.ok) {
          throw new RegistryError(400, relCheck.reason);
        }

        // For local host sources, immediately enforce root containment, non-symlink segments,
        // and regular-file descriptor verification (rejecting symlinks, FIFOs, devices, dirs).
        if (hostCheck.value === "local") {
          validateLocalLogTarget(rootConfigCheck.root.path, relCheck.value, true);
        }

        const source = ctx.registry.experimentLogs.registerSource(
          {
            workstreamId,
            ideaId: body.ideaId ?? null,
            hostId: hostCheck.value,
            rootId: rootIdCheck.value,
            relPath: relCheck.value,
            kind: body.kind as RegisterExperimentLogRequest["kind"],
            label: body.label ?? null,
            createdBy,
            rejectPendingIdea,
          },
          now(),
        );
        ctx.sendJson(res, 201, { source });
        return true;
      }

      ctx.sendJson(res, 405, { error: "method not allowed" });
      return true;
    }

    // --- DELETE /api/experiment-logs/:sourceId ---
    if (sourceItem) {
      if (method !== "DELETE") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const sourceId = sourceItem[1]!;
      const existing = ctx.registry.experimentLogs.getSource(sourceId);
      if (!existing) throw new RegistryError(404, "unknown experiment log source");

      const body = await readJsonObj(req, ctx, false);
      const actorRaw =
        typeof body.actor === "string"
          ? body.actor
          : url.searchParams.get("actor");
      if (actorRaw !== null) {
        verifyActorWorkstreamMembership(ctx, actorRaw, existing.workstreamId);
      }
      ctx.registry.experimentLogs.deleteSource(sourceId);
      ctx.sendJson(res, 200, { sourceId, deleted: true });
      return true;
    }

    // --- GET /api/experiment-logs/:sourceId/tail?bytes=... ---
    if (sourceTail) {
      if (method !== "GET") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const sourceId = sourceTail[1]!;
      const source = ctx.registry.experimentLogs.getSource(sourceId);
      if (!source) throw new RegistryError(404, "unknown experiment log source");

      const actor = url.searchParams.get("actor");
      if (actor !== null) {
        verifyActorWorkstreamMembership(ctx, actor, source.workstreamId);
      }
      const bytes = parseOptionalPositiveInt(url.searchParams.get("bytes"), "bytes");
      const out = await ctx.reader.readTail(source, { bytes });
      ctx.sendJson(res, 200, out);
      return true;
    }

    // --- GET /api/experiment-logs/:sourceId/metrics?runId=... ---
    if (sourceMetrics) {
      if (method !== "GET") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const sourceId = sourceMetrics[1]!;
      const source = ctx.registry.experimentLogs.getSource(sourceId);
      if (!source) throw new RegistryError(404, "unknown experiment log source");

      const actor = url.searchParams.get("actor");
      if (actor !== null) {
        verifyActorWorkstreamMembership(ctx, actor, source.workstreamId);
      }
      const bytes = parseOptionalPositiveInt(url.searchParams.get("bytes"), "bytes");
      const runId = url.searchParams.get("runId");
      const out = await ctx.reader.readMetrics(source, { runId, bytes });
      ctx.sendJson(res, 200, out);
      return true;
    }

    return false;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else {
      console.error("experiment log route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
