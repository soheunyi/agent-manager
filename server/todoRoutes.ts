// Authenticated HTTP route handlers for M1b sticky-note To-dos and scoped 10-step undo.

import type http from "node:http";
import type {
  TodoCreateRequest,
  TodoDeleteRequest,
  TodoMoveRequest,
  TodoPatchRequest,
  TodoUndoRequest,
} from "../shared/types.ts";
import { RegistryError } from "./registry.ts";
import type { TodoStore } from "./todoStore.ts";

const UUID = "[0-9a-f-]{36}";

export interface TodoRouteContext {
  store: TodoStore;
  refresh: () => Promise<void>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
  now?: () => number;
}

async function readJsonObj(
  req: http.IncomingMessage,
  ctx: TodoRouteContext,
  requireBody: boolean,
): Promise<Record<string, unknown>> {
  const ct = req.headers["content-type"];
  if (ct && !ct.startsWith("application/json")) {
    throw new RegistryError(415, "content-type must be application/json");
  }
  const len = Number(req.headers["content-length"] ?? 0);
  if (!ct) {
    if (requireBody || len > 0) throw new RegistryError(415, "content-type must be application/json");
    return {};
  }
  const parsed = await ctx.readJson(req);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RegistryError(400, "the body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Handles /api/workstreams/:id/todos[/undo] and /api/todos/:id[/move].
 * Returns true if the request matched a to-do route (and a response was written), else false.
 */
export async function handleTodoRoute(
  ctx: TodoRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  const now = ctx.now ?? (() => Date.now());

  const wsTodos = p.match(new RegExp(`^/api/workstreams/(${UUID})/todos$`));
  const wsUndo = p.match(new RegExp(`^/api/workstreams/(${UUID})/todos/undo$`));
  const todoItem = p.match(new RegExp(`^/api/todos/(${UUID})$`));
  const todoMove = p.match(new RegExp(`^/api/todos/(${UUID})/move$`));

  if (!wsTodos && !wsUndo && !todoItem && !todoMove) return false;

  try {
    if (wsTodos && method === "GET") {
      ctx.sendJson(res, 200, ctx.store.listWorkstreamTodos(wsTodos[1]!));
      return true;
    }
    if (wsTodos && method === "POST") {
      const body = (await readJsonObj(req, ctx, true)) as Partial<TodoCreateRequest>;
      const out = ctx.store.createTodo(wsTodos[1]!, body, now());
      await ctx.refresh();
      ctx.sendJson(res, 201, out);
      return true;
    }
    if (wsUndo && method === "POST") {
      const body = (await readJsonObj(req, ctx, true)) as Partial<TodoUndoRequest>;
      const out = ctx.store.undo(wsUndo[1]!, body, now());
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }
    if (todoItem && method === "PATCH") {
      const body = (await readJsonObj(req, ctx, true)) as Partial<TodoPatchRequest>;
      const out = ctx.store.updateTodo(todoItem[1]!, body, now());
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }
    if (todoItem && method === "DELETE") {
      const body = (await readJsonObj(req, ctx, false)) as Partial<TodoDeleteRequest>;
      const expectedRevision =
        body.expectedRevision ??
        url.searchParams.get("expectedRevision") ??
        (typeof req.headers["if-match"] === "string" ? req.headers["if-match"] : undefined);
      const out = ctx.store.deleteTodo(todoItem[1]!, { expectedRevision }, now());
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }
    if (todoMove && method === "POST") {
      const body = (await readJsonObj(req, ctx, true)) as Partial<TodoMoveRequest>;
      const out = ctx.store.moveTodo(todoMove[1]!, body, now());
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }
    ctx.sendJson(res, 405, { error: "method not allowed" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) ctx.sendJson(res, err.status, { error: err.message });
    else {
      console.error("todo route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
