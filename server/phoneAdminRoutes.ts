// Desktop-only management routes for M4c read-only phone projection (127.0.0.1 control server ONLY).
// Protected by AM's desktop bearer token in server/main.ts; phone tokens are never accepted here.

import type http from "node:http";
import { buildPhoneHandoffGuide, buildPhoneSetupInstructions } from "../shared/phoneProjection.ts";
import type {
  PhoneCredentialCreateResponse,
  PhoneCredentialRevokeResponse,
  PhoneStatusView,
} from "../shared/types.ts";
import type { PhoneCredentialStore } from "./phoneCredentials.ts";
import type { PhoneProjectionConfig } from "./phoneServer.ts";
import { RegistryError } from "./registry.ts";

const UUID = "[0-9a-f-]{36}";

export interface PhoneAdminRouteContext {
  credentials: PhoneCredentialStore;
  config: PhoneProjectionConfig;
  isListening: () => boolean;
  getBoundHost: () => string | null;
  getBoundPort: () => number | null;
  activeStreamCount: () => number;
  onRevoke: (credentialId: string) => number;
  sendJson: (res: http.ServerResponse, status: number, body: unknown) => void;
  readJson: (req: http.IncomingMessage) => Promise<unknown>;
  now?: () => number;
}

async function readJsonObj(req: http.IncomingMessage, ctx: PhoneAdminRouteContext): Promise<Record<string, unknown>> {
  const ct = req.headers["content-type"];
  if (!ct || !ct.startsWith("application/json")) {
    throw new RegistryError(415, "content-type must be application/json");
  }
  const parsed = await ctx.readJson(req);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RegistryError(400, "the body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Handles desktop-only `/api/phone/status`, `/api/phone/credentials`, and `/api/phone/credentials/:id`.
 * Returns true if the request matched a phone admin route, else false.
 */
export async function handlePhoneAdminRoute(
  ctx: PhoneAdminRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  method: string,
): Promise<boolean> {
  const p = url.pathname;
  const isStatus = p === "/api/phone/status";
  const isCreds = p === "/api/phone/credentials";
  const credMatch = p.match(new RegExp(`^/api/phone/credentials/(${UUID})$`));

  if (!isStatus && !isCreds && !credMatch) return false;

  const now = ctx.now ?? (() => Date.now());

  try {
    if (isStatus) {
      if (method !== "GET") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const boundPort = ctx.getBoundPort();
      const body: PhoneStatusView = {
        enabled: ctx.config.enabled,
        listening: ctx.isListening(),
        host: ctx.getBoundHost() ?? ctx.config.host,
        port: boundPort ?? ctx.config.port,
        allowedHosts: [...ctx.config.allowedHosts],
        requireTailscaleIdentity: ctx.config.requireTailscaleIdentity,
        trustedTailscaleUsers: [...ctx.config.trustedTailscaleUsers],
        allowSensitiveDetailsDefault: ctx.config.allowSensitiveDetails,
        configError: ctx.config.configError,
        activeStreamCount: ctx.activeStreamCount(),
        credentials: ctx.credentials.list(),
        setupInstructions: buildPhoneSetupInstructions(boundPort && boundPort > 0 ? boundPort : 7778),
        handoff: buildPhoneHandoffGuide(),
      };
      ctx.sendJson(res, 200, body);
      return true;
    }

    if (isCreds) {
      if (method !== "POST") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const body = await readJsonObj(req, ctx);
      const issued = ctx.credentials.issue(
        { label: body.label, allowSensitiveDetails: body.allowSensitiveDetails },
        now(),
      );
      const reply: PhoneCredentialCreateResponse = {
        credential: issued.credential,
        token: issued.token,
        warning:
          "Save this phone token now. Agent Manager stores only its SHA-256 hash and will never show it again. Send it only via Authorization: Bearer or an HttpOnly; Secure; SameSite=Strict cookie (never in a URL query string).",
      };
      ctx.sendJson(res, 201, reply);
      return true;
    }

    if (credMatch) {
      if (method !== "DELETE") {
        ctx.sendJson(res, 405, { error: "method not allowed" });
        return true;
      }
      const id = credMatch[1]!;
      const revoked = ctx.credentials.revoke(id, now());
      const disconnectedStreams = ctx.onRevoke(id);
      const reply: PhoneCredentialRevokeResponse = {
        credential: revoked.credential,
        alreadyRevoked: revoked.alreadyRevoked,
        disconnectedStreams,
      };
      ctx.sendJson(res, 200, reply);
      return true;
    }

    ctx.sendJson(res, 404, { error: "not found" });
    return true;
  } catch (err) {
    if (err instanceof RegistryError) {
      ctx.sendJson(res, err.status, { error: err.message });
    } else {
      console.error("phone admin route failed:", err);
      ctx.sendJson(res, 500, { error: "internal error" });
    }
    return true;
  }
}
