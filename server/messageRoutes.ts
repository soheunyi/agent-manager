// Read-only HTTP route for one message, opened from the link in an "Inbox message #N is waiting" notice.
// It never marks a queued message as picked up: the recipient still gets it through its inbox.

import type http from "node:http";
import type { AgentView, MessageDetailView, MessageView } from "../shared/types.ts";
import type { MessageRow } from "./registry.ts";

export interface MessageRouteContext {
  getMessage: (id: number) => MessageRow | undefined;
  agents: () => readonly Pick<AgentView, "id" | "title">[];
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
}

export function toMessageView(m: MessageRow): MessageView {
  return {
    id: m.id,
    fromAgentId: m.from_agent_id,
    text: m.text,
    sentAt: m.sent_at,
    via: m.via,
    outcome: m.outcome,
    error: m.error,
    readAt: m.read_at ?? null,
  };
}

/** One message with display names: an agent's title (or the start of its ID), "the user" or "the Agent Manager". */
export function toMessageDetail(m: MessageRow, agents: readonly Pick<AgentView, "id" | "title">[]): MessageDetailView {
  const title = (id: string) => agents.find((a) => a.id === id)?.title ?? id.slice(0, 8);
  const from = m.from_agent_id ? title(m.from_agent_id) : m.via === "web" ? "the user" : "the Agent Manager";
  return { message: toMessageView(m), toAgentId: m.to_agent_id, from, to: title(m.to_agent_id) };
}

/**
 * Handles `GET /api/messages/:id`. Returns true if the request matched (and a response was written).
 * The caller checks the token first, as for every /api route.
 */
export function handleMessageRoute(
  ctx: MessageRouteContext,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): boolean {
  const match = url.pathname.match(/^\/api\/messages\/(\d{1,12})$/);
  if (!match) return false;
  if (method !== "GET") {
    ctx.sendJson(res, 405, { error: "messages are read only here" });
    return true;
  }
  const row = ctx.getMessage(Number(match[1]));
  if (!row) ctx.sendJson(res, 404, { error: "no message has that number" });
  else ctx.sendJson(res, 200, toMessageDetail(row, ctx.agents()));
  return true;
}
