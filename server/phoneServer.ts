// Dedicated read-only phone projection HTTP/SSE listener (M4c).
//
// Security invariants:
// - Strictly DISABLED BY DEFAULT (`AM_PHONE_PROJECTION_ENABLED=1` + explicit `AM_PHONE_HOST` +
//   explicit `AM_PHONE_PORT` + explicit `AM_PHONE_ALLOWED_HOSTS` required to bind).
// - Never runs `tailscale serve` automatically.
// - Separate listener & credential store from the 127.0.0.1 desktop control server.
// - Never accepts tokens in URL query strings (`?token=...` rejected with 401).
// - Accepts ONLY `Authorization: Bearer <phone-token>` or `Cookie: am_phone_token=<phone-token>`.
// - Strictly GET/HEAD only on 4 allowlisted paths (`/phone`, `/phone/`, `/phone/api/snapshot`,
//   `/phone/api/events`, `/phone/api/handoff`). All other routes & future routes fail closed.
// - Immediately closes active SSE streams when their credential is revoked.
// - Never logs tokens, Authorization headers, Cookie headers, or query strings.

import { phoneSignInPage } from "./phoneSignIn.ts";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  buildPhoneHandoffGuide,
  phoneSnapshotSignature,
  projectSnapshotForPhone,
  type PhoneHandoffGuide,
  type PhoneSnapshot,
} from "../shared/phoneProjection.ts";
import type { Snapshot } from "../shared/types.ts";
import type { PhoneCredentialStore } from "./phoneCredentials.ts";

export const PHONE_COOKIE_NAME = "am_phone_token";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const LOOPBACK_REMOTE_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const ALLOWLISTED_PATHS = new Set([
  "/phone",
  "/phone/",
  "/phone/api/snapshot",
  "/phone/api/events",
  "/phone/api/handoff",
]);

const SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export interface PhoneProjectionConfig {
  browserSignIn?: boolean;
  enabled: boolean;
  ready: boolean;
  host: string | null;
  port: number | null;
  allowedHosts: string[];
  requireTailscaleIdentity: boolean;
  trustedTailscaleUsers: string[];
  allowSensitiveDetails: boolean;
  configError: string | null;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true";
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Loads and validates M4c phone projection listener config.
 * Ships DISABLED BY DEFAULT; fails closed when enabled without explicit host, port, and Host allowlist.
 */
export function loadPhoneProjectionConfig(
  env: NodeJS.ProcessEnv = process.env,
  desktopPort = 7777,
): PhoneProjectionConfig {
  const enabled = parseBoolEnv(env.AM_PHONE_PROJECTION_ENABLED);
  const requireTailscaleIdentity = parseBoolEnv(env.AM_PHONE_REQUIRE_TAILSCALE_IDENTITY);
  const trustedTailscaleUsers = parseCsvList(env.AM_PHONE_TRUSTED_TAILSCALE_USERS);
  const allowSensitiveDetails = parseBoolEnv(env.AM_PHONE_ALLOW_SENSITIVE_DETAILS);

  if (!enabled) {
    return {
      enabled: false,
      ready: false,
      host: null,
      port: null,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: null,
    };
  }

  const host = env.AM_PHONE_HOST?.trim() ?? "";
  if (!host) {
    return {
      enabled: true,
      ready: false,
      host: null,
      port: null,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: "AM_PHONE_HOST is required when AM_PHONE_PROJECTION_ENABLED=1 (use 127.0.0.1 behind Tailscale Serve)",
    };
  }
  if (!LOOPBACK_HOSTS.has(host.toLowerCase())) {
    return {
      enabled: true,
      ready: false,
      host,
      port: null,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: "AM_PHONE_HOST must be a loopback address (127.0.0.1, ::1, or localhost) behind Tailscale Serve",
    };
  }

  const rawPort = env.AM_PHONE_PORT?.trim() ?? "";
  if (!rawPort || !/^\d+$/.test(rawPort)) {
    return {
      enabled: true,
      ready: false,
      host,
      port: null,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: "AM_PHONE_PORT is required when AM_PHONE_PROJECTION_ENABLED=1 (must be 0..65535)",
    };
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return {
      enabled: true,
      ready: false,
      host,
      port: null,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: "AM_PHONE_PORT must be an integer between 0 and 65535",
    };
  }
  if (port !== 0 && port === desktopPort) {
    return {
      enabled: true,
      ready: false,
      host,
      port,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: `AM_PHONE_PORT (${port}) must differ from AM_PORT (${desktopPort})`,
    };
  }

  const allowedHosts = parseCsvList(env.AM_PHONE_ALLOWED_HOSTS);
  if (allowedHosts.length === 0) {
    return {
      enabled: true,
      ready: false,
      host,
      port,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: "AM_PHONE_ALLOWED_HOSTS is required when AM_PHONE_PROJECTION_ENABLED=1 (explicit trusted Host allowlist)",
    };
  }
  if (allowedHosts.some((h) => h.includes("*") || /\s/.test(h))) {
    return {
      enabled: true,
      ready: false,
      host,
      port,
      allowedHosts: [],
      requireTailscaleIdentity,
      trustedTailscaleUsers,
      allowSensitiveDetails,
      configError: "AM_PHONE_ALLOWED_HOSTS must contain explicit hostnames without wildcards",
    };
  }

  return {
    enabled: true,
    ready: true,
    browserSignIn: parseBoolEnv(env.AM_PHONE_BROWSER_SIGN_IN) &&
      requireTailscaleIdentity && trustedTailscaleUsers.length > 0,
    host,
    port,
    allowedHosts,
    requireTailscaleIdentity,
    trustedTailscaleUsers,
    allowSensitiveDetails,
    configError: null,
  };
}

/** Formats an HttpOnly, Secure, SameSite=Strict cookie string for phone auth clients. */
export function formatPhoneAuthCookie(token: string, maxAgeSeconds = 86400): string {
  return `${PHONE_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/phone; Max-Age=${maxAgeSeconds}`;
}

function parseCookieHeader(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const value = part.slice(idx + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/**
 * Extracts a phone token ONLY from `Authorization: Bearer <token>` or the `am_phone_token` cookie.
 * Never reads URL query parameters.
 */
export function extractPhoneTokenFromHeaders(headers: http.IncomingHttpHeaders): string | null {
  const auth = headers.authorization;
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(\S+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  const cookieHeader = Array.isArray(headers.cookie) ? headers.cookie.join("; ") : headers.cookie;
  return parseCookieHeader(cookieHeader, PHONE_COOKIE_NAME);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderPhoneStatusHtml(projected: PhoneSnapshot, handoff: PhoneHandoffGuide): string {
  const wsHtml =
    projected.workstreams.length === 0
      ? `<p class="muted">No projects currently tracked.</p>`
      : projected.workstreams
          .map((ws) => {
            const ideaRows = ws.ideas
              .map((idea) => {
                const pendingBadge = idea.pending
                  ? `<span class="badge urgent">pending ${escapeHtml(idea.pending)}</span>`
                  : "";
                const workers =
                  idea.workerCounts.total > 0
                    ? `<span class="meta">workers: ${idea.workerCounts.working} working, ${idea.workerCounts.blocked} blocked, ${idea.workerCounts.idle} idle</span>`
                    : "";
                return `<li><div class="row"><strong>${escapeHtml(idea.name)}</strong><span class="badge">${escapeHtml(idea.status)}</span>${pendingBadge}</div>${workers}</li>`;
              })
              .join("");
            return `<section class="card">
  <div class="row"><h2>${escapeHtml(ws.name)}</h2><span class="badge">${ws.counts.pendingApprovals} pending</span></div>
  <p class="meta">Working ${ws.counts.working} · Blocked ${ws.counts.blocked} · Idle ${ws.counts.idle} · Queued ${ws.counts.queuedMessages} · Open to-dos ${ws.counts.openTodos}</p>
  ${ideaRows ? `<ul class="list">${ideaRows}</ul>` : `<p class="muted">No persistent agents yet.</p>`}
</section>`;
          })
          .join("");

  const remoteHtml = projected.remoteHosts.configured
    ? projected.remoteHosts.hosts.length === 0
      ? `<p class="muted">Remote hosts configured; none registered yet.</p>`
      : `<ul class="list">${projected.remoteHosts.hosts
          .map(
            (h) =>
              `<li><div class="row"><strong>${escapeHtml(h.label)}</strong><span class="badge">${escapeHtml(h.reachability)}</span></div><span class="meta">${h.remoteAgentCounts.total} remote agents${h.stale ? " · stale" : ""}</span></li>`,
          )
          .join("")}</ul>`
    : `<p class="muted">Remote host monitoring not configured.</p>`;

  const usageHtml =
    projected.usage.length === 0
      ? `<p class="muted">No usage readings.</p>`
      : `<ul class="list">${projected.usage
          .map(
            (u) =>
              `<li><div class="row"><strong>${escapeHtml(u.provider)}</strong><span class="badge">${u.headroom === null ? "unknown" : `${u.headroom}% headroom`}</span></div>${u.hasAuthError ? `<span class="badge urgent">sign-in needed</span>` : ""}</li>`,
          )
          .join("")}</ul>`;

  const handoffHtml = `<ul class="list">${handoff.targets
    .map(
      (t) =>
        `<li><strong>${escapeHtml(t.officialName)}</strong><p class="meta">${escapeHtml(t.forAgents)}${t.commandHint ? ` (${escapeHtml(t.commandHint)})` : ""}</p><p class="meta">${escapeHtml(t.howToSteer[0] ?? "")}</p></li>`,
    )
    .join("")}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Project Atlas · Read-Only Phone Status</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f4ef; color: #1f2421; line-height: 1.45; }
    main { max-width: 680px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    h1 { font-size: 18px; margin: 0; }
    h2 { font-size: 15px; margin: 0; }
    .card { background: #fffdf9; border: 1px solid #d9d5cc; border-radius: 10px; padding: 12px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .badge { font-size: 12px; padding: 2px 7px; border-radius: 999px; background: #e8efe9; color: #244032; font-weight: 600; }
    .badge.urgent { background: #fbe4e2; color: #8c231c; }
    .meta { font-size: 12.5px; color: #545d56; margin: 4px 0 0; display: block; }
    .muted { font-size: 13px; color: #677069; margin: 6px 0 0; }
    .list { list-style: none; padding: 0; margin: 8px 0 0; display: flex; flex-direction: column; gap: 8px; }
    .list li { border-top: 1px solid #ece8df; padding-top: 8px; }
    .list li:first-child { border-top: none; padding-top: 0; }
  </style>
</head>
<body>
  <main>
    <header class="card">
      <div class="row">
        <h1>Project Atlas</h1>
        <span class="badge">read-only phone view</span>
      </div>
      <p class="meta">Projects ${projected.summary.workstreamCount} · Pending approvals ${projected.summary.pendingApprovals} · Blocked ${projected.summary.blockedAgents} · Working ${projected.summary.workingAgents} · Open to-dos ${projected.summary.openTodos}</p>
      <p class="meta">${escapeHtml(handoff.readOnlyNotice)}</p>
    </header>
    ${wsHtml}
    <section class="card"><h2>Remote Hosts</h2>${remoteHtml}</section>
    <section class="card"><h2>Usage Headroom</h2>${usageHtml}</section>
    <section class="card"><h2>Native Steering Handoff</h2>${handoffHtml}</section>
  </main>
</body>
</html>`;
}

interface PhoneSseClient {
  res: http.ServerResponse;
  credentialId: string;
  allowSensitiveDetails: boolean;
  lastSignature: string;
}

export interface PhoneProjectionServerOptions {
  config: PhoneProjectionConfig;
  credentials: PhoneCredentialStore;
  getSnapshot: () => Snapshot;
  now?: () => number;
  pingIntervalMs?: number;
}

export class PhoneProjectionServer {
  readonly config: PhoneProjectionConfig;
  private readonly credentials: PhoneCredentialStore;
  private readonly getSnapshot: () => Snapshot;
  private readonly now: () => number;
  private readonly allowedHosts: ReadonlySet<string>;
  private readonly trustedTailscaleUsers: ReadonlySet<string>;
  private readonly streamsByCred = new Map<string, Set<PhoneSseClient>>();
  private readonly server: http.Server;
  private pingTimer: NodeJS.Timeout | null = null;
  private listening = false;
  private boundHost: string | null = null;
  private boundPort: number | null = null;

  constructor(options: PhoneProjectionServerOptions) {
    if (!options.config.enabled || !options.config.ready || !options.config.host || options.config.port === null) {
      throw new Error(options.config.configError ?? "phone projection server is disabled or misconfigured");
    }
    this.config = options.config;
    this.credentials = options.credentials;
    this.getSnapshot = options.getSnapshot;
    this.now = options.now ?? (() => Date.now());
    this.allowedHosts = new Set(options.config.allowedHosts.map((h) => h.toLowerCase()));
    this.trustedTailscaleUsers = new Set(options.config.trustedTailscaleUsers.map((u) => u.toLowerCase()));
    this.server = http.createServer((req, res) => this.handleRequest(req, res));

    const pingMs = options.pingIntervalMs ?? 25_000;
    if (pingMs > 0) {
      this.pingTimer = setInterval(() => {
        for (const set of this.streamsByCred.values()) {
          for (const client of set) {
            if (!this.credentials.isActive(client.credentialId)) {
              this.closeClient(client, "credential_revoked");
            } else {
              client.res.write(": ping\n\n");
            }
          }
        }
      }, pingMs);
      this.pingTimer.unref?.();
    }
  }

  get isListening(): boolean {
    return this.listening;
  }

  get host(): string | null {
    return this.boundHost ?? this.config.host;
  }

  get port(): number | null {
    return this.boundPort ?? this.config.port;
  }

  activeStreamCount(): number {
    let total = 0;
    for (const set of this.streamsByCred.values()) total += set.size;
    return total;
  }

  listen(): Promise<{ host: string; port: number }> {
    const targetHost = this.config.host!;
    const targetPort = this.config.port!;
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address() as AddressInfo | null;
        this.listening = true;
        this.boundHost = addr?.address ?? targetHost;
        this.boundPort = addr?.port ?? targetPort;
        resolve({ host: this.boundHost, port: this.boundPort });
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(targetPort, targetHost);
    });
  }

  /** Broadcasts an updated snapshot to all active phone SSE clients using their allowed projection. */
  broadcast(snapshot: Snapshot): void {
    for (const [credId, set] of [...this.streamsByCred.entries()]) {
      if (!this.credentials.isActive(credId)) {
        this.disconnectCredential(credId);
        continue;
      }
      for (const client of [...set]) {
        const projected = projectSnapshotForPhone(snapshot, {
          allowSensitiveDetails: client.allowSensitiveDetails,
        });
        const sig = phoneSnapshotSignature(projected);
        if (sig === client.lastSignature) continue;
        client.lastSignature = sig;
        try {
          client.res.write(`data: ${JSON.stringify(projected)}\n\n`);
        } catch {
          this.removeClient(client);
        }
      }
    }
  }

  /** Immediately terminates every active SSE stream authenticated with `credentialId`. */
  disconnectCredential(credentialId: string): number {
    const set = this.streamsByCred.get(credentialId);
    if (!set || set.size === 0) return 0;
    const clients = [...set];
    this.streamsByCred.delete(credentialId);
    for (const client of clients) {
      this.closeClient(client, "credential_revoked", false);
    }
    return clients.length;
  }

  close(): Promise<void> {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const set of [...this.streamsByCred.values()]) {
      for (const client of [...set]) {
        this.closeClient(client, "server_closing", false);
      }
    }
    this.streamsByCred.clear();
    if (!this.listening) return Promise.resolve();
    this.listening = false;
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private removeClient(client: PhoneSseClient): void {
    const set = this.streamsByCred.get(client.credentialId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) this.streamsByCred.delete(client.credentialId);
  }

  private closeClient(client: PhoneSseClient, reason: string, removeFromMap = true): void {
    if (removeFromMap) this.removeClient(client);
    if (!client.res.writableEnded) {
      try {
        client.res.write(`event: revoked\ndata: ${JSON.stringify({ reason })}\n\n`);
      } catch {
        // Ignore broken pipe while closing.
      }
      try {
        client.res.end();
      } catch {
        // Ignore close errors.
      }
    }
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extraHeaders: Record<string, string> = {},
    headOnly = false,
  ): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    });
    if (headOnly) res.end();
    else res.end(payload);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim().toLowerCase() : "";
    if (!rawHost || !this.allowedHosts.has(rawHost)) {
      this.sendJson(res, 421, { error: "untrusted host" });
      return;
    }

    // Validate trusted loopback proxy + Tailscale-User-Login when configured.
    if (this.config.requireTailscaleIdentity || this.trustedTailscaleUsers.size > 0) {
      const remoteAddr = req.socket.remoteAddress ?? "";
      if (!LOOPBACK_REMOTE_ADDRS.has(remoteAddr)) {
        this.sendJson(res, 403, { error: "tailscale identity headers require a trusted loopback proxy" });
        return;
      }
      const rawLogin = req.headers["tailscale-user-login"];
      const login = typeof rawLogin === "string" ? rawLogin.trim().toLowerCase() : "";
      if (!login) {
        this.sendJson(res, 403, { error: "missing Tailscale-User-Login header" });
        return;
      }
      if (this.trustedTailscaleUsers.size > 0 && !this.trustedTailscaleUsers.has(login)) {
        this.sendJson(res, 403, { error: "tailscale user is not in AM_PHONE_TRUSTED_TAILSCALE_USERS" });
        return;
      }
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${rawHost}`);
    } catch {
      this.sendJson(res, 400, { error: "invalid request URL" });
      return;
    }

    // Hard rule: phone tokens MUST NEVER be accepted in URL query strings.
    if (url.searchParams.has("token") || url.searchParams.has("access_token")) {
      this.sendJson(
        res,
        401,
        {
          error:
            "phone credentials are not accepted in URL query strings; use Authorization: Bearer or HttpOnly cookie",
        },
        { "www-authenticate": 'Bearer realm="agent-manager-phone"' },
      );
      return;
    }

    // Strict route allowlist — fail closed for all desktop /api/* routes and unknown future routes.
    if (!ALLOWLISTED_PATHS.has(url.pathname)) {
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        this.sendJson(res, 403, { error: "control API routes are excluded from read-only phone projection" });
      } else {
        this.sendJson(res, 404, { error: "not found" });
      }
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      this.sendJson(
        res,
        405,
        { error: "read-only phone projection allows GET and HEAD only" },
        { allow: "GET, HEAD" },
      );
      return;
    }

    const browserPage = this.config.browserSignIn && method === "GET" &&
      (url.pathname === "/phone" || url.pathname === "/phone/");
    const signIn = browserPage && req.headers["x-am-phone-sign-in"] === "1";
    // Never convert a cookie into a fresh session. Only an explicit same-origin
    // bearer request from the sign-in page can set a phone cookie.
    const presentedToken = signIn
      ? extractPhoneTokenFromHeaders({ authorization: req.headers.authorization })
      : extractPhoneTokenFromHeaders(req.headers);
    const cred = this.credentials.verify(presentedToken, this.now());
    if (!cred) {
      if (browserPage && !signIn && req.headers.accept?.includes("text/html")) {
        const page = phoneSignInPage();
        res.writeHead(401, {
          ...SECURITY_HEADERS,
          "content-security-policy": page.policy,
          "content-type": "text/html; charset=utf-8",
          "www-authenticate": 'Bearer realm="agent-manager-phone"',
        });
        res.end(page.html);
        return;
      }
      this.sendJson(
        res,
        401,
        { error: "unauthorized" },
        { "www-authenticate": 'Bearer realm="agent-manager-phone"' },
        method === "HEAD",
      );
      return;
    }

    if (signIn && presentedToken) {
      res.writeHead(204, { ...SECURITY_HEADERS, "set-cookie": formatPhoneAuthCookie(presentedToken) });
      res.end();
      return;
    }

    const effectiveSensitive = Boolean(this.config.allowSensitiveDetails || cred.allowSensitiveDetails);
    const headOnly = method === "HEAD";

    if (url.pathname === "/phone/api/handoff") {
      this.sendJson(res, 200, buildPhoneHandoffGuide(), {}, headOnly);
      return;
    }

    if (url.pathname === "/phone/api/snapshot") {
      const projected = projectSnapshotForPhone(this.getSnapshot(), {
        allowSensitiveDetails: effectiveSensitive,
      });
      this.sendJson(res, 200, projected, {}, headOnly);
      return;
    }

    if (url.pathname === "/phone" || url.pathname === "/phone/") {
      const projected = projectSnapshotForPhone(this.getSnapshot(), {
        allowSensitiveDetails: effectiveSensitive,
      });
      const handoff = buildPhoneHandoffGuide();
      const accept = typeof req.headers.accept === "string" ? req.headers.accept.toLowerCase() : "";
      if (accept.includes("application/json") && !accept.includes("text/html")) {
        this.sendJson(res, 200, { snapshot: projected, handoff }, {}, headOnly);
        return;
      }
      const html = renderPhoneStatusHtml(projected, handoff);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "text/html; charset=utf-8",
      });
      if (headOnly) res.end();
      else res.end(html);
      return;
    }

    if (url.pathname === "/phone/api/events") {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "text/event-stream; charset=utf-8",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      if (headOnly) {
        res.end();
        return;
      }
      const projected = projectSnapshotForPhone(this.getSnapshot(), {
        allowSensitiveDetails: effectiveSensitive,
      });
      const client: PhoneSseClient = {
        res,
        credentialId: cred.id,
        allowSensitiveDetails: effectiveSensitive,
        lastSignature: phoneSnapshotSignature(projected),
      };
      let set = this.streamsByCred.get(cred.id);
      if (!set) {
        set = new Set();
        this.streamsByCred.set(cred.id, set);
      }
      set.add(client);
      req.on("close", () => this.removeClient(client));
      res.write(`data: ${JSON.stringify(projected)}\n\n`);
      return;
    }

    this.sendJson(res, 404, { error: "not found" });
  }
}

/**
 * Creates a PhoneProjectionServer ONLY when config.enabled && config.ready.
 * Returns null when disabled by default or misconfigured (fail closed).
 */
export function createPhoneProjectionServer(
  options: PhoneProjectionServerOptions,
): PhoneProjectionServer | null {
  if (!options.config.enabled || !options.config.ready) return null;
  return new PhoneProjectionServer(options);
}
