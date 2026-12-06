// Authenticated read-only HTTP routes for M3 push notification status and durable delivery log.
// Intentionally read-only: rejects mutations with 405 Method Not Allowed and never leaks secrets.

import type http from "node:http";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_DELIVERY_STATUSES,
  type NotificationChannel,
  type NotificationDeliveriesResponse,
  type NotificationDeliveryStatus,
  type NotificationStatusView,
} from "../shared/types.ts";
import type { ListDeliveriesOptions } from "./notificationStore.ts";

export interface NotificationRouteContext {
  getStatus: () => NotificationStatusView;
  listDeliveries: (opts?: ListDeliveriesOptions) => NotificationDeliveriesResponse;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
}

/**
 * Handles `GET /api/notifications/status` and `GET /api/notifications/deliveries`.
 * Returns true if the request matched a notification route (and a response was written), else false.
 */
export function handleNotificationRoute(
  ctx: NotificationRouteContext,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): boolean {
  const p = url.pathname;
  if (p !== "/api/notifications/status" && p !== "/api/notifications/deliveries") return false;

  if (method !== "GET") {
    ctx.sendJson(res, 405, { error: "notification endpoints are read-only" });
    return true;
  }

  if (p === "/api/notifications/status") {
    ctx.sendJson(res, 200, ctx.getStatus());
    return true;
  }

  const opts: ListDeliveriesOptions = {};
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const n = Number(rawLimit);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      ctx.sendJson(res, 400, { error: "limit must be an integer between 1 and 200" });
      return true;
    }
    opts.limit = n;
  }

  const rawChannel = url.searchParams.get("channel")?.trim();
  if (rawChannel) {
    if (!(NOTIFICATION_CHANNELS as readonly string[]).includes(rawChannel)) {
      ctx.sendJson(res, 400, { error: "channel must be telegram, webhook, or macos" });
      return true;
    }
    opts.channel = rawChannel as NotificationChannel;
  }

  const rawStatus = url.searchParams.get("status")?.trim();
  if (rawStatus) {
    if (!(NOTIFICATION_DELIVERY_STATUSES as readonly string[]).includes(rawStatus)) {
      ctx.sendJson(res, 400, { error: "status must be pending, delivered, failed, suppressed, or recovered" });
      return true;
    }
    opts.status = rawStatus as NotificationDeliveryStatus;
  }

  ctx.sendJson(res, 200, ctx.listDeliveries(opts));
  return true;
}
