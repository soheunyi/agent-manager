// The research project of a workstream: /api/atlas/:workstreamId (see shared/projectAtlas.ts for the routes).
//
// Personal notes leave the map file only here, as the answer to a request that carries the token. They are not
// part of the snapshot, the phone view, a handoff or any message, and nothing here writes to a chat.

import type http from "node:http";
import path from "node:path";
import type { AtlasView } from "../shared/projectAtlas.ts";
import type { AtlasStore } from "./atlasStore.ts";
import { openFile, type OpenFileDeps } from "./openFile.ts";
import { RegistryError } from "./registry.ts";
import { loadMap, loadRecords, mapPath, MAX_MAP_BYTES, projectChoices, projectRoot, readSource, saveMap, sourcePath } from "./researchMap.ts";

export interface AtlasRouteContext {
  store: AtlasStore;
  /** The folders on this computer that the chats of a workstream use. */
  folders: (workstreamId: string) => Iterable<string>;
  home: string;
  open: OpenFileDeps["open"];
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage, maxBytes?: number) => Promise<unknown>;
  platform?: string;
}

async function view(ctx: AtlasRouteContext, ws: string): Promise<AtlasView> {
  const root = ctx.store.project(ws);
  if (root === null) return { state: "off" };
  try {
    // A folder that was replaced by a link to another place is not the one that the user chose.
    if ((await projectRoot(root, ctx.home)) !== root) throw new RegistryError(409, "the folder is now a link to another place");
    const [{ revision, map }, { records, skipped }] = await Promise.all([loadMap(mapPath(root, ctx.home)), loadRecords(root)]);
    const links = ctx.store.links(ws, root, new Set(map.notes.map((n) => n.id)));
    return { state: "ready", root, project: path.basename(root), revision, map, records, skipped, links };
  } catch (err) {
    return { state: "unavailable", root, reason: err instanceof Error ? err.message : "the project cannot be read" };
  }
}

async function answer(ctx: AtlasRouteContext, req: http.IncomingMessage, url: URL, ws: string, call: string): Promise<unknown> {
  const body = async (maxBytes?: number): Promise<Record<string, unknown>> => {
    if (!req.headers["content-type"]?.startsWith("application/json")) throw new RegistryError(415, "content-type must be application/json");
    const value = await ctx.readJson(req, maxBytes);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RegistryError(400, "the body must be a JSON object");
    return value as Record<string, unknown>;
  };
  /** The chosen folder, if it is still the one that the page shows. Without this, a first save could land in another project. */
  const chosen = async (shown: unknown): Promise<string> => {
    const root = ctx.store.project(ws);
    if (root === null) throw new RegistryError(409, "no project is chosen for this workstream");
    if (typeof shown !== "string") throw new RegistryError(400, "root must be the project folder that the page shows");
    if (shown !== root) throw new RegistryError(409, "another project was chosen for this workstream. Nothing was changed");
    if ((await projectRoot(root, ctx.home)) !== root) throw new RegistryError(409, "the project folder is now a link to another place");
    return root;
  };
  switch (call) {
    case "GET ":
      return view(ctx, ws);
    case "GET /choices":
      ctx.store.project(ws);
      return { choices: await projectChoices(ctx.folders(ws), ctx.home) };
    case "PUT /project":
      ctx.store.choose(ws, await projectRoot((await body()).root, ctx.home));
      return view(ctx, ws);
    case "DELETE /project":
      ctx.store.forget(ws);
      return view(ctx, ws);
    case "PUT /map": {
      // Escapes can make the JSON larger than the file it becomes.
      const { root, revision, map } = await body(MAX_MAP_BYTES * 2);
      return saveMap(mapPath(await chosen(root), ctx.home), revision, map);
    }
    case "PUT /links": {
      const { root: shown, noteId, place, on } = await body();
      if (typeof noteId !== "string" || typeof place !== "string" || typeof on !== "boolean") {
        throw new RegistryError(400, "noteId and place must be strings, and on must be true or false");
      }
      const root = await chosen(shown);
      const { map } = await loadMap(mapPath(root, ctx.home));
      const ids = new Set(map.notes.map((n) => n.id));
      if (on && !ids.has(noteId)) throw new RegistryError(404, "that note is not on the saved map");
      ctx.store.setLink(ws, root, noteId, place, on);
      return { links: ctx.store.links(ws, root, ids) };
    }
    case "GET /source": {
      const root = await chosen(url.searchParams.get("root") ?? undefined);
      return readSource(root, await sourcePath(root, url.searchParams.get("path"), url.searchParams.get("from")));
    }
    case "POST /source/open": {
      const { root, path: written, from } = await body();
      if ((ctx.platform ?? process.platform) !== "darwin") throw new RegistryError(501, "files can be opened only when the Agent Manager runs on a Mac");
      return openFile(await sourcePath(await chosen(root), written, from), [], { home: ctx.home, open: ctx.open });
    }
    default:
      throw new RegistryError(405, "method not allowed");
  }
}

/** Returns false when the path is not one of these. The caller checks the token first. */
export async function handleAtlasRoute(ctx: AtlasRouteContext, req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string): Promise<boolean> {
  const match = /^\/api\/atlas\/([0-9a-f-]{36})(\/choices|\/project|\/map|\/links|\/source|\/source\/open)?$/.exec(url.pathname);
  if (!match) return false;
  try {
    ctx.sendJson(res, 200, await answer(ctx, req, url, match[1]!, `${method} ${match[2] ?? ""}`));
  } catch (err) {
    if (err instanceof RegistryError) ctx.sendJson(res, err.status, { error: err.message });
    else {
      // The message can name a private file, so it goes to the log only as a code.
      console.error("atlas route failed:", (err as NodeJS.ErrnoException).code ?? (err as Error).name);
      ctx.sendJson(res, 500, { error: "the project could not be read or saved" });
    }
  }
  return true;
}
