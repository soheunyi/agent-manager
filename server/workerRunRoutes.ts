// Read-only HTTP route for the worker_runs log (dispatched_at, end_kind, ended_at).

import type http from "node:http";
import type { WorkerRunRow } from "./registry.ts";

export interface WorkerRunRouteContext {
  listWorkerRuns: (filters: {
    workstreamId?: string;
    agentId?: string;
    label?: string;
    pr?: number;
    beforeId?: number;
    limit?: number;
  }) => WorkerRunRow[];
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
}

export function toWorkerRunView(row: WorkerRunRow) {
  return {
    id: row.id,
    agentId: row.agent_id,
    workstreamId: row.workstream_id,
    ideaId: row.idea_id,
    label: row.label,
    task: row.task,
    dispatchedAt: row.dispatched_at,
    deliveryStatus: row.delivery_status,
    endKind: row.end_kind,
    endedAt: row.ended_at,
    durationMs: row.ended_at !== null ? row.ended_at - row.dispatched_at : null,
  };
}

/** Handles `GET /api/worker-runs`. Returns true when matched. */
export function handleWorkerRunRoute(
  ctx: WorkerRunRouteContext,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): boolean {
  if (url.pathname !== "/api/worker-runs") return false;
  if (method !== "GET") {
    ctx.sendJson(res, 405, { error: "worker runs are read only" });
    return true;
  }
  const workstreamId = (url.searchParams.get("workstreamId") ?? url.searchParams.get("workstream") ?? "").trim() || undefined;
  const agentId = (url.searchParams.get("agentId") ?? url.searchParams.get("agent") ?? "").trim() || undefined;
  const label = (url.searchParams.get("label") ?? "").trim() || undefined;
  const prRaw = url.searchParams.get("pr");
  let pr: number | undefined;
  if (prRaw !== null && prRaw.trim() !== "") {
    const parsed = Number(prRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      ctx.sendJson(res, 400, { error: "pr must be a positive integer" });
      return true;
    }
    pr = parsed;
  }
  const beforeRaw = url.searchParams.get("beforeId");
  let beforeId: number | undefined;
  if (beforeRaw !== null && beforeRaw.trim() !== "") {
    const parsed = Number(beforeRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      ctx.sendJson(res, 400, { error: "beforeId must be a positive integer" });
      return true;
    }
    beforeId = parsed;
  }
  const limitRaw = url.searchParams.get("limit");
  let limit: number | undefined;
  if (limitRaw !== null && limitRaw.trim() !== "") {
    const parsed = Number(limitRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      ctx.sendJson(res, 400, { error: "limit must be a positive integer" });
      return true;
    }
    limit = Math.min(parsed, 2000);
  }
  const rows = ctx.listWorkerRuns({ workstreamId, agentId, label, pr, beforeId, limit });
  const effectiveLimit = limit ?? 200;
  const nextBeforeId = rows.length === effectiveLimit ? rows[rows.length - 1]!.id : null;
  ctx.sendJson(res, 200, { runs: rows.map(toWorkerRunView), nextBeforeId });
  return true;
}
