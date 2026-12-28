// In-memory wake offer broker and HTTP routes for the opt-in Antigravity Desktop sidecar.
// Offers are never persisted or retried automatically. Each offer is handed out at most once,
// only while a sidecar long poll is open and fresh DB/inbox checks pass.

import crypto from "node:crypto";
import type http from "node:http";
import { tokenFromRequest, tokenMatches } from "./auth.ts";
import type { Registry } from "./registry.ts";
import { checkAgyConversationIdle, type AgyWakeEligibility } from "./sources/agyApp.ts";

export type AgyNoticeStatus = "sent" | "unconfirmed" | "unavailable";

export interface AgyWakeOffer {
  id: string;
  conversation: string;
  message: number;
}

export const AGY_POLL_TIMEOUT_MS = 25_000;
export const AGY_RESULT_TIMEOUT_MS = 15_000;

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isValidAgyConversationId(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isValidMessageId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

interface Waiter {
  deliver: (offer: AgyWakeOffer | null) => boolean;
  cancel: () => void;
}

interface PendingOffer {
  resolve: (status: AgyNoticeStatus) => void;
  timer: NodeJS.Timeout;
}

export interface AgyWakeBrokerOptions {
  resultTimeoutMs?: number;
  pollTimeoutMs?: number;
}

export class AgyWakeBroker {
  private readonly waiters = new Set<Waiter>();
  private readonly pending = new Map<string, PendingOffer>();
  private readonly resultTimeoutMs: number;
  private readonly defaultPollTimeoutMs: number;
  private closed = false;

  constructor(opts: AgyWakeBrokerOptions = {}) {
    this.resultTimeoutMs = opts.resultTimeoutMs ?? AGY_RESULT_TIMEOUT_MS;
    this.defaultPollTimeoutMs = opts.pollTimeoutMs ?? AGY_POLL_TIMEOUT_MS;
  }

  /** True when at least one sidecar long poll is open right now. */
  hasWaiter(): boolean {
    return !this.closed && this.waiters.size > 0;
  }

  /** Registers one long-poll waiter. Resolves with one offer or null on timeout, abort, or close. */
  poll(signal?: AbortSignal, timeoutMs = this.defaultPollTimeoutMs): Promise<AgyWakeOffer | null> {
    if (this.closed || signal?.aborted) return Promise.resolve(null);
    return new Promise<AgyWakeOffer | null>((resolve) => {
      let settled = false;
      const finish = (offer: AgyWakeOffer | null): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
        resolve(offer);
        return true;
      };
      const onAbort = () => {
        finish(null);
      };
      const timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);
      timer.unref?.();
      const waiter: Waiter = {
        deliver: (offer) => finish(offer),
        cancel: () => {
          finish(null);
        },
      };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Hands one offer to a currently open poll waiter. Never queues for later and never retries.
   * Returns "unavailable" immediately when no waiter is open; "unconfirmed" on failure or lost result.
   */
  offer(conversation: string, message: number): Promise<AgyNoticeStatus> {
    if (this.closed || !isValidAgyConversationId(conversation) || !isValidMessageId(message)) {
      return Promise.resolve("unavailable");
    }
    const id = crypto.randomUUID();
    const payload: AgyWakeOffer = { id, conversation, message };
    // Try open waiters until one accepts delivery; never save the offer if none accept.
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      if (waiter.deliver(payload)) {
        return new Promise<AgyNoticeStatus>((resolve) => {
          const timer = setTimeout(() => {
            const entry = this.pending.get(id);
            if (!entry) return;
            this.pending.delete(id);
            entry.resolve("unconfirmed");
          }, this.resultTimeoutMs);
          timer.unref?.();
          this.pending.set(id, { resolve, timer });
        });
      }
    }
    return Promise.resolve("unavailable");
  }

  /** Settles one outstanding offer. Late or unknown IDs are ignored and never retried. */
  reportResult(id: string, ok: boolean): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(ok ? "sent" : "unconfirmed");
    return true;
  }

  /** Cancels all open polls (returning null) and settles outstanding offers as unconfirmed. */
  close(): void {
    this.closed = true;
    for (const waiter of [...this.waiters]) waiter.cancel();
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve("unconfirmed");
    }
  }
}

/**
 * A chat can take a wake once its turn ended. Work it left in the background may run for hours. A message that
 * arrives then starts a turn, and the work goes on.
 */
export const canWakeAgy = (e: AgyWakeEligibility): boolean => e.eligible || e.turnEnded === true;

export interface AgyWakeSenderDeps {
  broker: AgyWakeBroker;
  registry: Pick<Registry, "message">;
  checkIdle?: (conversationId: string) => AgyWakeEligibility;
}

/** Creates the `sendAgyNotice` callback used by `ActionContext` and delivery paths. */
export function createAgyWakeSender(deps: AgyWakeSenderDeps): (conversationId: string, messageId: number) => Promise<AgyNoticeStatus> {
  const checkIdle = deps.checkIdle ?? ((id: string) => checkAgyConversationIdle(id));
  return async (conversationId: string, messageId: number): Promise<AgyNoticeStatus> => {
    if (!deps.broker.hasWaiter()) return "unavailable";
    if (!isValidAgyConversationId(conversationId) || !isValidMessageId(messageId)) return "unavailable";
    const row = deps.registry.message(messageId);
    if (!row || row.outcome !== "queued" || row.read_at != null) return "unavailable";
    if (!canWakeAgy(checkIdle(conversationId))) return "unavailable";
    return deps.broker.offer(conversationId, messageId);
  };
}

export interface AgyWakeRouteContext {
  broker: AgyWakeBroker;
  token: string;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
}

/**
 * Handles:
 * - GET /api/agy-wake/poll     (returns 200 {id, conversation, message} or 204 when idle)
 * - POST /api/agy-wake/result  (body {id, ok}; returns 200 {accepted: true} or 404)
 *
 * Requires `Authorization: Bearer <token>` on both endpoints (no query-string token).
 */
export async function handleAgyWakeRoute(
  ctx: AgyWakeRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  if (url.pathname !== "/api/agy-wake/poll" && url.pathname !== "/api/agy-wake/result") {
    return false;
  }
  const given = tokenFromRequest(req.headers.authorization, new URL("http://x/"));
  if (!tokenMatches(ctx.token, given)) {
    ctx.sendJson(res, 401, { error: "unauthorized" });
    return true;
  }
  if (url.pathname === "/api/agy-wake/poll") {
    if (method !== "GET") {
      ctx.sendJson(res, 405, { error: "method not allowed" });
      return true;
    }
    // A client that already left would hold a waiter that swallows the next offer.
    if (res.destroyed || res.writableEnded) return true;
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once("close", onClose);
    try {
      const offer = await ctx.broker.poll(controller.signal);
      if (res.destroyed || res.writableEnded) return true;
      if (!offer) {
        res.writeHead(204, { "cache-control": "no-store" }).end();
        return true;
      }
      ctx.sendJson(res, 200, offer);
    } finally {
      res.removeListener("close", onClose);
    }
    return true;
  }
  if (method !== "POST") {
    ctx.sendJson(res, 405, { error: "method not allowed" });
    return true;
  }
  if (!req.headers["content-type"]?.startsWith("application/json")) {
    ctx.sendJson(res, 415, { error: "content-type must be application/json" });
    return true;
  }
  let parsed: unknown;
  try {
    parsed = await ctx.readJson(req);
  } catch (err) {
    const status = typeof err === "object" && err !== null && "status" in err && typeof err.status === "number" ? err.status : 400;
    ctx.sendJson(res, status, { error: err instanceof Error ? err.message : "bad body" });
    return true;
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>).id !== "string" ||
    !(parsed as Record<string, unknown>).id ||
    typeof (parsed as Record<string, unknown>).ok !== "boolean"
  ) {
    ctx.sendJson(res, 400, { error: "body must be {id: string, ok: boolean}" });
    return true;
  }
  const { id, ok } = parsed as { id: string; ok: boolean };
  const accepted = ctx.broker.reportResult(id, ok);
  if (!accepted) {
    ctx.sendJson(res, 404, { error: "unknown or expired wake offer" });
    return true;
  }
  ctx.sendJson(res, 200, { accepted: true });
  return true;
}
