// Seat-facing advisory board actions (board reply, board summary, board context)
// and board hand-off actions (Send to Main, Save as finding).

import type {
  BoardContextResponse,
  BoardMessageView,
  BoardReplyRequest,
  BoardReplyResponse,
  BoardSummaryRequest,
  BoardTopicView,
  MessageView,
} from "../shared/types.ts";
import { managerMessage, resolveAgentRef, type ActionContext } from "./actions.ts";
import type { BoardSeatRow, BoardStore } from "./boardStore.ts";
import { MAX_FINDING, RegistryError } from "./registry.ts";

export interface BoardActionContext extends ActionContext {
  boardStore?: BoardStore;
}

function getStore(ctx: BoardActionContext): BoardStore {
  return ctx.boardStore ?? ctx.registry.boards;
}

/**
 * Resolves an agent ref (actor) to its active advisory board seat and verifies that an optional
 * explicit `seat` parameter does not spoof a different seat.
 */
export function resolveSeatActor(
  ctx: BoardActionContext,
  actor: unknown,
  explicitSeat?: unknown,
): BoardSeatRow {
  if (typeof actor !== "string" || !actor.trim()) {
    throw new RegistryError(400, "actor is required");
  }
  const ref = actor.trim();
  const store = getStore(ctx);

  let seat: BoardSeatRow | undefined;
  if (ctx.agents.length > 0) {
    const agent = resolveAgentRef(ref, ctx.agents);
    if (!agent || !agent.id) {
      throw new RegistryError(404, `actor is not in the current snapshot: ${ref}`);
    }
    seat = store.findSeatByAgentId(agent.id);
    if (!seat && agent.herdr?.paneId) {
      const byPane = store.findSeatByPaneId(agent.herdr.paneId);
      // Never let a different agent in a reused pane act for a seat bound to another agent_id.
      if (byPane && (!byPane.agent_id || byPane.agent_id === agent.id)) seat = byPane;
    }
  } else {
    seat = store.findSeatByAgentId(ref) ?? store.findSeatByPaneId(ref);
  }

  if (!seat || seat.active === 0) {
    throw new RegistryError(403, `actor "${ref}" is not an active advisory board seat`);
  }

  if (typeof explicitSeat === "string" && explicitSeat.trim()) {
    const s = explicitSeat.trim();
    const target = store.getSeat(s) ?? store.getSeatByName(seat.board_id, s);
    if (!target || target.id !== seat.id) {
      throw new RegistryError(403, "actor does not match the specified seat");
    }
  }

  return seat;
}

/** Seat action: POST /api/act/board/reply */
export function boardReply(ctx: BoardActionContext, body: Partial<BoardReplyRequest>): BoardReplyResponse {
  const seat = resolveSeatActor(ctx, body.actor, body.seat);
  const store = getStore(ctx);
  if (body.topicId !== undefined && typeof body.topicId !== "string") {
    throw new RegistryError(400, "topicId must be a string");
  }
  if (body.requestId !== undefined && typeof body.requestId !== "string") {
    throw new RegistryError(400, "requestId must be a string");
  }
  if (body.replyToMessageId !== undefined && body.replyToMessageId !== null && typeof body.replyToMessageId !== "string") {
    throw new RegistryError(400, "replyToMessageId must be a string or null");
  }
  return store.submitSeatReply(
    {
      seatId: seat.id,
      topicId: body.topicId ?? null,
      requestId: body.requestId ?? null,
      text: body.text,
      stance: body.stance,
      replyToMessageId: body.replyToMessageId ?? null,
    },
    ctx.now(),
  );
}

/** Seat action: POST /api/act/board/summary */
export function boardSummary(
  ctx: BoardActionContext,
  body: Partial<BoardSummaryRequest>,
): { message: BoardMessageView; topic: BoardTopicView } {
  const seat = resolveSeatActor(ctx, body.actor, body.seat);
  if (typeof body.topicId !== "string" || !body.topicId.trim()) {
    throw new RegistryError(400, "topicId is required");
  }
  if (body.replyToMessageId !== undefined && body.replyToMessageId !== null && typeof body.replyToMessageId !== "string") {
    throw new RegistryError(400, "replyToMessageId must be a string or null");
  }
  return getStore(ctx).submitSeatSummary(
    {
      seatId: seat.id,
      topicId: body.topicId.trim(),
      text: body.text,
      replyToMessageId: body.replyToMessageId ?? null,
    },
    ctx.now(),
  );
}

/** Read-only context for an advisor seat (GET /api/act/board/context). Keeps blind around-rounds blind. */
export function boardContext(ctx: BoardActionContext, actor: unknown, explicitSeat?: unknown): BoardContextResponse {
  const seatRow = resolveSeatActor(ctx, actor, explicitSeat);
  const store = getStore(ctx);
  const board = store.getBoard(seatRow.board_id);
  if (!board) throw new RegistryError(404, "unknown board");
  const seat = store.listSeatViews(board.id, ctx.agents).find((s) => s.id === seatRow.id)!;
  const openRequest = store.getOpenRequestForSeat(seatRow.id) ?? null;
  const topics = store.listTopics(board.id);
  const targetTopicId = openRequest?.topicId ?? topics[0]?.id ?? null;
  let recentMessages = targetTopicId ? store.listMessages(targetTopicId, { limit: 30 }) : [];
  if (openRequest && openRequest.mode === "around") {
    // Blind around-the-table: hide peer answers posted in the active round.
    recentMessages = recentMessages.filter(
      (m) => !(m.roundId === openRequest.roundId && m.speakerType === "seat" && m.seatId !== seatRow.id),
    );
  }
  return { seat, board, openRequest, topics, recentMessages };
}

/** Hand-off (Q16): sends a board message or synthesis to the workstream's Main thread. */
export async function sendBoardMessageToMain(
  ctx: BoardActionContext,
  messageId: string,
  overrideText?: unknown,
): Promise<MessageView> {
  const store = getStore(ctx);
  const msg = store.getMessage(messageId);
  if (!msg) throw new RegistryError(404, "unknown board message");
  const board = store.getBoard(msg.boardId);
  const topic = store.getTopicView(msg.topicId);
  if (!board || !topic) throw new RegistryError(404, "unknown board or topic");
  const ws = (ctx.workstreams ?? []).find((w) => w.id === board.workstreamId);
  const main = ws?.mainId ? ctx.agents.find((a) => a.id === ws.mainId) : undefined;
  if (!ws || !main) {
    throw new RegistryError(409, "this workstream has no active Main thread");
  }
  const body = typeof overrideText === "string" && overrideText.trim() ? overrideText.trim() : msg.text;
  const who = msg.speakerType === "seat" ? (msg.seatLabel ?? msg.seatName ?? "Advisor") : msg.speakerType === "system" ? "Board Synthesis" : "User";
  const text = `[Advisory Board · ${ws.name} · topic "${topic.title}" · ${who}]\n${body}`;
  const sent = await managerMessage(ctx, main, text);
  return {
    id: sent.id,
    fromAgentId: sent.from_agent_id,
    text: sent.text,
    sentAt: sent.sent_at,
    via: sent.via,
    outcome: sent.outcome,
    error: sent.error,
    readAt: sent.read_at ?? null,
  };
}

/** Hand-off (Q16): saves a board message or synthesis as a finding on a user-chosen idea in the same workstream. */
export function saveBoardMessageAsFinding(
  ctx: BoardActionContext,
  messageId: string,
  ideaId: unknown,
  overrideText?: unknown,
): { idea: string; at: number; text: string } {
  if (typeof ideaId !== "string" || !ideaId.trim()) {
    throw new RegistryError(400, "ideaId is required");
  }
  const store = getStore(ctx);
  const msg = store.getMessage(messageId);
  if (!msg) throw new RegistryError(404, "unknown board message");
  const board = store.getBoard(msg.boardId);
  if (!board) throw new RegistryError(404, "unknown board");
  const nodeWs = ctx.registry.nodeWorkstream(ideaId.trim());
  if (nodeWs !== board.workstreamId) {
    throw new RegistryError(403, "that idea belongs to another workstream");
  }
  const raw = typeof overrideText === "string" && overrideText.trim() ? overrideText.trim() : msg.text;
  const truncated = raw.length > MAX_FINDING ? `${raw.slice(0, MAX_FINDING - 1)}…` : raw;
  const finding = ctx.registry.addFinding(ideaId.trim(), truncated, "user", ctx.now());
  return { idea: finding.idea_id, at: finding.at, text: finding.text };
}
