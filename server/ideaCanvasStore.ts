// Stores one free-form canvas per workstream in the additive registry.db table `idea_canvas`.
// It reads idea IDs but never writes to `ideas`, `idea_links` or `workstreams`.

import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_CANVAS, readCanvas, type IdeaCanvasView } from "../shared/ideaCanvas.ts";
import { RegistryError } from "./registryError.ts";

/** Room for a full canvas of long notes in a script that needs three bytes a character. */
export const MAX_CANVAS_BYTES = 2_000_000;

export function migrateIdeaCanvasTable(db: DatabaseSync): void {
  db.exec(`
    create table if not exists idea_canvas (
      workstream_id text primary key,
      revision      integer not null,
      canvas        text not null,
      updated_at    integer not null
    );
  `);
}

/** Called inside Registry.deleteWorkstream's transaction. */
export function deleteWorkstreamCanvas(db: DatabaseSync, workstreamId: string): void {
  db.prepare("delete from idea_canvas where workstream_id = ?").run(workstreamId);
}

export class IdeaCanvasStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private cardIds(workstreamId: string): Set<string> {
    if (!this.db.prepare("select 1 from workstreams where id = ?").get(workstreamId)) {
      throw new RegistryError(404, "unknown workstream");
    }
    const ideas = this.db.prepare("select id from ideas where workstream_id = ?").all(workstreamId) as { id: string }[];
    return new Set([workstreamId, ...ideas.map((i) => i.id)]);
  }

  get(workstreamId: string): IdeaCanvasView {
    const ids = this.cardIds(workstreamId);
    const row = this.db.prepare("select revision, canvas from idea_canvas where workstream_id = ?").get(workstreamId) as
      | { revision: number; canvas: string }
      | undefined;
    if (!row) return { revision: 0, canvas: EMPTY_CANVAS };
    return { revision: row.revision, canvas: readCanvas(JSON.parse(row.canvas), ids) };
  }

  save(workstreamId: string, expectedRevision: unknown, value: unknown, now = Date.now()): IdeaCanvasView {
    if (!Number.isSafeInteger(expectedRevision)) throw new RegistryError(400, "expectedRevision must be a whole number");
    const ids = this.cardIds(workstreamId);
    let canvas;
    try {
      canvas = readCanvas(value, ids);
    } catch (err) {
      throw new RegistryError(400, err instanceof Error ? err.message : "invalid canvas");
    }
    // The revision check and the write are one statement, so two windows can never both win.
    const written = this.db
      .prepare(
        `insert into idea_canvas (workstream_id, revision, canvas, updated_at)
         select ?1, 1, ?2, ?3 where ?4 = 0 or exists (select 1 from idea_canvas where workstream_id = ?1)
         on conflict (workstream_id) do update
           set revision = revision + 1, canvas = excluded.canvas, updated_at = excluded.updated_at
           where revision = ?4`,
      )
      .run(workstreamId, JSON.stringify(canvas), now, expectedRevision as number);
    if (Number(written.changes) === 0) throw new RegistryError(409, "the map changed in another window");
    return { revision: (expectedRevision as number) + 1, canvas };
  }
}

export interface IdeaCanvasRouteContext {
  store: IdeaCanvasStore;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage, maxBytes?: number) => Promise<unknown>;
}

/** Handles GET and PUT /api/workstreams/:id/canvas. Returns false when the path is not a canvas. */
export async function handleIdeaCanvasRoute(
  ctx: IdeaCanvasRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const id = url.pathname.match(/^\/api\/workstreams\/([0-9a-f-]{36})\/canvas$/)?.[1];
  if (!id) return false;
  try {
    if (method === "GET") {
      ctx.sendJson(res, 200, ctx.store.get(id));
    } else if (method === "PUT") {
      if (!req.headers["content-type"]?.startsWith("application/json")) {
        throw new RegistryError(415, "content-type must be application/json");
      }
      const body = await ctx.readJson(req, MAX_CANVAS_BYTES);
      if (typeof body !== "object" || body === null) throw new RegistryError(400, "the body must be a JSON object");
      const { expectedRevision, canvas } = body as Record<string, unknown>;
      ctx.sendJson(res, 200, ctx.store.save(id, expectedRevision, canvas));
    } else {
      ctx.sendJson(res, 405, { error: "method not allowed" });
    }
  } catch (err) {
    if (err instanceof RegistryError) ctx.sendJson(res, err.status, { error: err.message });
    else {
      console.error("canvas route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
  }
  return true;
}
