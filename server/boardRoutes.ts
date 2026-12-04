// Authenticated HTTP route handlers for the advisory board (page APIs and seat actions).

import type http from "node:http";
import type {
  BoardEnsureRequest,
  BoardReplyRequest,
  BoardSaveFindingRequest,
  BoardSeatInput,
  BoardSeatPatch,
  BoardSummaryRequest,
  BoardTopicCreateRequest,
  BoardTopicPatch,
  BoardUserMessageRequest,
} from "../shared/types.ts";
import {
  boardContext,
  boardReply,
  boardSummary,
  saveBoardMessageAsFinding,
  sendBoardMessageToMain,
  type BoardActionContext,
} from "./boardActions.ts";
import type { BoardFlowContext, BoardFlowStartResult } from "./boardStore.ts";
import { RegistryError } from "./registry.ts";

const UUID = "[0-9a-f-]{36}";

export interface BoardFlowHandlers {
  onUserBoardMessage: (
    ctx: BoardFlowContext,
    topicId: string,
    message: ReturnType<BoardFlowContext["store"]["postUserMessage"]>["message"],
    options?: { mode?: "open" | "around" },
  ) => Promise<void>;
  onSeatBoardReply: (
    ctx: BoardFlowContext,
    topicId: string,
    message: ReturnType<BoardFlowContext["store"]["submitSeatReply"]>["message"],
    request: ReturnType<BoardFlowContext["store"]["submitSeatReply"]>["request"],
  ) => Promise<void>;
  synthesizeTopic: (ctx: BoardFlowContext, topicId: string) => Promise<unknown>;
  startBoardSeat: (ctx: BoardFlowContext, seatId: string) => Promise<BoardFlowStartResult>;
  reviveBoardSeat: (ctx: BoardFlowContext, seatId: string) => Promise<BoardFlowStartResult>;
  interruptTopic: (ctx: BoardFlowContext, topicId: string) => Promise<unknown>;
}

export interface BoardRouteContext {
  actionContext: () => BoardActionContext;
  flowContext: () => BoardFlowContext;
  flow: BoardFlowHandlers;
  refresh: () => Promise<void>;
  scheduleRefresh: () => void;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
}

async function readJsonBody(
  req: http.IncomingMessage,
  ctx: BoardRouteContext,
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

/**
 * Handles advisory-board HTTP routes. Returns true when the URL matched a board route
 * (and a response was written), or false to pass through to existing routes.
 */
export async function handleBoardRoute(
  ctx: BoardRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  const isBoardPath =
    p.startsWith("/api/boards") ||
    p.startsWith("/api/board/") ||
    p.startsWith("/api/act/board/") ||
    /^\/api\/workstreams\/[^/]+\/board(?:\/|$)/.test(p);
  if (!isBoardPath) return false;

  try {
    const act = ctx.actionContext();
    const store = act.boardStore ?? act.registry.boards;

    // --- Workstream board read / ensure / seat / topic ---
    const wsBoard = p.match(new RegExp(`^/api/workstreams/(${UUID})/board$`));
    if (wsBoard) {
      const wsId = wsBoard[1]!;
      if (method === "GET") {
        const topicId = url.searchParams.get("topicId");
        ctx.sendJson(res, 200, store.getWorkstreamBoardReadView(wsId, topicId, act.agents));
        return true;
      }
      if (method === "POST") {
        const body = (await readJsonBody(req, ctx, false)) as BoardEnsureRequest;
        const { board, created } = store.ensureBoard(wsId, {
          seedPresets: body.seedPresets,
          seats: Array.isArray(body.seats) ? body.seats : undefined,
          now: act.now(),
        });
        if (created) await ctx.refresh();
        ctx.sendJson(res, 200, store.getBoardReadView(board.id, null, act.agents));
        return true;
      }
    }

    const wsSeats = p.match(new RegExp(`^/api/workstreams/(${UUID})/board/seats$`));
    if (wsSeats && method === "POST") {
      const body = (await readJsonBody(req, ctx, true)) as unknown as BoardSeatInput;
      const { board } = store.ensureBoard(wsSeats[1]!, { seedPresets: false, now: act.now() });
      const row = store.addSeat(board.id, body, act.now());
      await ctx.refresh();
      ctx.sendJson(res, 200, store.listSeatViews(board.id, act.agents).find((s) => s.id === row.id)!);
      return true;
    }

    const wsTopics = p.match(new RegExp(`^/api/workstreams/(${UUID})/board/topics$`));
    if (wsTopics && method === "POST") {
      const body = (await readJsonBody(req, ctx, true)) as unknown as BoardTopicCreateRequest;
      const { board } = store.ensureBoard(wsTopics[1]!, { seedPresets: false, now: act.now() });
      const topic = store.createTopic(board.id, body, act.now());
      await ctx.refresh();
      ctx.sendJson(res, 200, topic);
      return true;
    }

    // --- Board by ID ---
    const boardGet = p.match(new RegExp(`^/api/boards/(${UUID})$`));
    if (boardGet && method === "GET") {
      const topicId = url.searchParams.get("topicId");
      ctx.sendJson(res, 200, store.getBoardReadView(boardGet[1]!, topicId, act.agents));
      return true;
    }

    const boardSeats = p.match(new RegExp(`^/api/boards/(${UUID})/seats$`));
    if (boardSeats && method === "POST") {
      const body = (await readJsonBody(req, ctx, true)) as unknown as BoardSeatInput;
      const row = store.addSeat(boardSeats[1]!, body, act.now());
      await ctx.refresh();
      ctx.sendJson(res, 200, store.listSeatViews(boardSeats[1]!, act.agents).find((s) => s.id === row.id)!);
      return true;
    }

    const boardTopics = p.match(new RegExp(`^/api/boards/(${UUID})/topics$`));
    if (boardTopics) {
      if (method === "GET") {
        if (!store.getBoard(boardTopics[1]!)) throw new RegistryError(404, "unknown board");
        const includeArchived = url.searchParams.get("includeArchived") === "1";
        ctx.sendJson(res, 200, store.listTopics(boardTopics[1]!, { includeArchived }));
        return true;
      }
      if (method === "POST") {
        const body = (await readJsonBody(req, ctx, true)) as unknown as BoardTopicCreateRequest;
        const topic = store.createTopic(boardTopics[1]!, body, act.now());
        await ctx.refresh();
        ctx.sendJson(res, 200, topic);
        return true;
      }
    }

    // --- Seat CRUD & lifecycle ---
    const seatSub = p.match(new RegExp(`^/api/board/seats/(${UUID})(?:/(start|revive))?$`));
    if (seatSub) {
      const seatId = seatSub[1]!;
      const op = seatSub[2];
      if (!op && method === "PATCH") {
        const body = (await readJsonBody(req, ctx, true)) as unknown as BoardSeatPatch;
        const row = store.updateSeat(seatId, body, act.now());
        await ctx.refresh();
        ctx.sendJson(res, 200, store.listSeatViews(row.board_id, act.agents, { includeInactive: true }).find((s) => s.id === row.id)!);
        return true;
      }
      if (!op && method === "DELETE") {
        const out = store.removeSeat(seatId, act.now());
        await ctx.refresh();
        ctx.sendJson(res, 200, out);
        return true;
      }
      if (op === "start" && method === "POST") {
        await readJsonBody(req, ctx, false);
        const result = await ctx.flow.startBoardSeat(ctx.flowContext(), seatId);
        await ctx.refresh();
        ctx.sendJson(res, 200, result);
        return true;
      }
      if (op === "revive" && method === "POST") {
        await readJsonBody(req, ctx, false);
        const result = await ctx.flow.reviveBoardSeat(ctx.flowContext(), seatId);
        await ctx.refresh();
        ctx.sendJson(res, 200, result);
        return true;
      }
    }

    // --- Topic read / patch / messages / flow actions ---
    const topicSub = p.match(new RegExp(`^/api/board/topics/(${UUID})(?:/(messages|synthesize|interrupt))?$`));
    if (topicSub) {
      const topicId = topicSub[1]!;
      const op = topicSub[2];
      if (!op && method === "GET") {
        ctx.sendJson(res, 200, store.getTopicDetail(topicId, act.agents));
        return true;
      }
      if (!op && method === "PATCH") {
        const body = (await readJsonBody(req, ctx, true)) as unknown as BoardTopicPatch;
        const topic = store.updateTopic(topicId, body, act.now());
        await ctx.refresh();
        ctx.sendJson(res, 200, topic);
        return true;
      }
      if (op === "messages" && method === "GET") {
        if (!store.getTopic(topicId)) throw new RegistryError(404, "unknown topic");
        const afterMessageId = url.searchParams.get("afterMessageId");
        const limitRaw = Number(url.searchParams.get("limit") ?? 0);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : undefined;
        ctx.sendJson(res, 200, store.listMessages(topicId, { afterMessageId, limit }));
        return true;
      }
      if (op === "messages" && method === "POST") {
        const body = (await readJsonBody(req, ctx, true)) as unknown as BoardUserMessageRequest;
        const out = store.postUserMessage(topicId, body, act.now());
        ctx.scheduleRefresh();
        ctx.sendJson(res, 200, out);
        void ctx.flow
          .onUserBoardMessage(ctx.flowContext(), topicId, out.message, { mode: body.mode })
          .catch((err) => console.error("board onUserBoardMessage failed:", err));
        return true;
      }
      if (op === "synthesize" && method === "POST") {
        await readJsonBody(req, ctx, false);
        const msg = await ctx.flow.synthesizeTopic(ctx.flowContext(), topicId);
        await ctx.refresh();
        ctx.sendJson(res, 200, msg);
        return true;
      }
      if (op === "interrupt" && method === "POST") {
        await readJsonBody(req, ctx, false);
        const topic = await ctx.flow.interruptTopic(ctx.flowContext(), topicId);
        await ctx.refresh();
        ctx.sendJson(res, 200, topic);
        return true;
      }
    }

    // --- Hand-off buttons (Q16) ---
    const msgHandoff = p.match(new RegExp(`^/api/board/messages/(${UUID})/(send-to-main|save-finding)$`));
    if (msgHandoff && method === "POST") {
      const messageId = msgHandoff[1]!;
      const op = msgHandoff[2]!;
      if (op === "send-to-main") {
        const body = await readJsonBody(req, ctx, false);
        const sent = await sendBoardMessageToMain(act, messageId, body.text);
        const status = sent.outcome === "submitted" ? 200 : sent.outcome === "queued" ? 202 : 502;
        ctx.sendJson(res, status, sent);
        return true;
      }
      if (op === "save-finding") {
        const body = (await readJsonBody(req, ctx, true)) as unknown as BoardSaveFindingRequest;
        const saved = saveBoardMessageAsFinding(act, messageId, body.ideaId, body.text);
        await ctx.refresh();
        ctx.sendJson(res, 200, saved);
        return true;
      }
    }

    // --- Agent-facing seat actions ---
    if (method === "GET" && p === "/api/act/board/context") {
      const actor = url.searchParams.get("actor") ?? url.searchParams.get("agent");
      const seat = url.searchParams.get("seat");
      ctx.sendJson(res, 200, boardContext(act, actor, seat));
      return true;
    }
    if (method === "POST" && p === "/api/act/board/reply") {
      const body = (await readJsonBody(req, ctx, true)) as Partial<BoardReplyRequest>;
      const out = boardReply(act, body);
      ctx.scheduleRefresh();
      ctx.sendJson(res, 200, out);
      void ctx.flow
        .onSeatBoardReply(ctx.flowContext(), out.topic.id, out.message, out.request)
        .catch((err) => console.error("board onSeatBoardReply failed:", err));
      return true;
    }
    if (method === "POST" && p === "/api/act/board/summary") {
      const body = (await readJsonBody(req, ctx, true)) as Partial<BoardSummaryRequest>;
      const out = boardSummary(act, body);
      await ctx.refresh();
      ctx.sendJson(res, 200, out);
      return true;
    }

    ctx.sendJson(res, 404, { error: "not found" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else {
      console.error("board route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
