import http from "node:http";
import { randomBytes } from "node:crypto";
import { phoneSignInPage } from "./phoneSignIn.ts";
import { extractPhoneTokenFromHeaders, formatPhoneAuthCookie, type PhoneProjectionConfig } from "./phoneServer.ts";
import type { PhoneCredentialStore } from "./phoneCredentials.ts";
import { openHubStore, type HubStore } from "./hubStore.ts";
import { controlPage } from "./hubControlPage.ts";
import { RESEARCH_ROOT, type ResearchEntry } from "./researchEntry.ts";

const root = "/phone/control/";
const loopback = new Set(["127.0.0.1", "::ffff:127.0.0.1", "::1"]);

async function json(req: http.IncomingMessage) {
  if (req.headers["content-type"] !== "application/json") throw new Error("JSON required");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error("Request too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// The private listeners on :8443 and :443 share a host-only /phone cookie.
// Only a credential with a machine grant can sign in directly on :8443.
// `research` has its own grants and does not use the store. Without it, its address does not exist.
export function createHubControl(config: PhoneProjectionConfig, phones: PhoneCredentialStore, store: HubStore, research?: ResearchEntry) {
  if (!config.ready || !config.browserSignIn || !config.requireTailscaleIdentity ||
      !config.trustedTailscaleUsers.length || config.allowedHosts.length !== 1 ||
      !/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(config.allowedHosts[0]!)) throw new Error("Expected trusted phone proxy");
  const host = config.allowedHosts[0] + ":8443";
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    function reply(status: number, data: unknown = {}) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    }
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    const login = req.headers["tailscale-user-login"];
    if (req.headers.host?.toLowerCase() !== host || !loopback.has(req.socket.remoteAddress ?? "") ||
        typeof login !== "string" || !config.trustedTailscaleUsers.includes(login.toLowerCase())) return reply(403);
    if (req.url?.includes("?")) return reply(400);
    try {
      if (req.url === "/device/relay-peer/v1") {
        if (!store.returnedPeer) return reply(404);
        if (req.method !== "POST") return reply(405);
        const token = req.headers.authorization?.match(/^Bearer (amd_[0-9a-f]{64})$/)?.[1];
        if (!token || req.headers.cookie !== undefined || req.headers.origin !== undefined) return reply(401);
        const request = await json(req);
        return reply(200, store.returnedPeer(token, request));
      }
      if (req.url === "/device/dispatch/v1") {
        if (!store.dispatch) return reply(404);
        if (req.method !== "POST") return reply(405);
        const token = req.headers.authorization?.match(/^Bearer (amr_[0-9a-f]{64})$/)?.[1];
        if (!token || req.headers.cookie || req.headers.origin) return reply(401);
        const request = await json(req);
        return reply(200, store.dispatch.exchange(token, request));
      }
      if (req.url === "/device/peer-mail" && req.method === "POST") {
        if (!store.peerRelay) return reply(404);
        const bearer = req.headers.authorization?.match(/^Bearer (amd_[0-9a-f]{64})$/)?.[1];
        if (!bearer) return reply(401);
        const body = await json(req);
        return reply(200, store.peerRelay.poll(body.machine, bearer, body.panes, body.receipts));
      }
      if (req.url === "/device/chats") {
        if (req.method !== "POST") return reply(405);
        const token = req.headers.authorization?.match(/^Bearer (amd_[0-9a-f]{64})$/)?.[1];
        if (!token || req.headers.cookie !== undefined || req.headers.origin !== undefined) return reply(401);
        const body = await json(req);
        return reply(200, store.chats(token, body.machine, body.linked));
      }
      if ((req.url === "/device/poll" || req.url === "/device/actions") && req.method === "POST") {
        const bearer = req.headers.authorization?.match(/^Bearer (amd_[0-9a-f]{64})$/)?.[1];
        if (!bearer) return reply(401);
        const body = await json(req);
        if (typeof body.machine !== "string") return reply(400);
        if (req.url === "/device/actions") {
          if (Object.keys(body).some(key => !["name", "machine", "id"].includes(key))) return reply(400);
          return reply(200, store.requestAction(bearer, body.machine, body.name, body.id));
        }
        const batch = store.poll(bearer, body.agents, body.receipts, id => phones.isActive(id), Date.now(), body.machine);
        if (req.headers["x-am-peer-status"] === "1") {
          // The command claim already committed. A busy mailbox or an older
          // adapter must not prevent the device from receiving that claim.
          let peerPickups: string[] | undefined;
          if (body.peerPickups !== undefined) {
            try { peerPickups = store.peerRelay?.pickups?.(batch.machine, bearer, body.peerPickups); }
            catch { /* The reporter retains unacknowledged IDs. */ }
          }
          // Do not lose a committed phone delivery if the optional reader is busy.
          let idle = false;
          try { idle = store.peerRelay?.idle?.(batch.machine, bearer) === true; }
          catch { /* Unknown. The reporter still polls for mail. */ }
          return reply(200, { ...batch, ...(idle && { peerIdle: true }), peerPickups });
        }
        return reply(200, batch);
      }
      if (research && req.url?.startsWith(RESEARCH_ROOT)) return research(req, res);
      if (!req.url?.startsWith(root)) return reply(404);
      if (req.method === "POST") {
        if ((req.url !== root + "commands" && req.url !== root + "actions" && req.url !== root + "idea-messages") || req.headers.origin !== "https://" + host ||
            req.headers["x-am-control"] !== "1") return reply(403);
        const body = await json(req);
        // Check the credential after reading the body, immediately before enqueue.
        const phone = phones.verify(extractPhoneTokenFromHeaders(req.headers));
        if (!phone) return reply(401);
        if (req.url === root + "idea-messages") return reply(202, { id: store.queueIdea(phone.id, body.idea, body.id, body.text) });
        if (req.url === root + "actions") {
          return reply(200, await store.decideAction(phone.id, body.machine, body.id, body.approve));
        }
        return reply(202, { id: store.queue(phone.id, body.machine, body.command) });
      }
      if (req.method !== "GET") return reply(405);
      const signIn = req.headers["x-am-phone-sign-in"] === "1";
      if (signIn && (req.url !== root ||
          (req.headers.origin !== undefined && req.headers.origin !== "https://" + host) ||
          (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin"))) {
        return reply(403);
      }
      // An existing cookie can open the page but cannot renew itself.
      const token = extractPhoneTokenFromHeaders(signIn ? { authorization: req.headers.authorization } : req.headers);
      const phone = phones.verify(token);
      const browser = req.url === root && !signIn && req.headers.accept?.includes("text/html");
      function showSignIn(status: 401 | 403) {
        const page = phoneSignInPage(status === 403 ? "access-needed" : "control");
        res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-security-policy": page.policy });
        res.end(page.html);
      }
      if (!phone || !token) {
        if (browser) return showSignIn(401);
        return reply(401, { error: "Sign in on the control page." });
      }
      // A valid read-only cookie can outlive a machine grant. Let the user
      // switch credentials without clearing the read-only session.
      let hosts;
      try { hosts = store.view(phone.id); }
      catch (err) {
        if (browser) return showSignIn(403);
        throw err;
      }
      if (signIn) {
        res.writeHead(204, { "set-cookie": formatPhoneAuthCookie(token) });
        res.end();
        return;
      }
      if (req.url === root + "status") return reply(200, hosts);
      if (req.url !== root) return reply(404);
      const nonce = randomBytes(18).toString("base64");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
      });
      res.end(controlPage(nonce));
    } catch {
      if (!res.headersSent) reply(403, { error: "Access denied or state changed. Refresh and check again." });
    }
  });
}

export function startHubControl(config: PhoneProjectionConfig, phones: PhoneCredentialStore, research?: ResearchEntry) {
  if (process.env.AM_HUB_MODE !== "1" || process.env.AM_HUB_CONTROL !== "1") return;
  if (!config.ready || !config.browserSignIn) {
    console.error("Hub control requires the trusted phone listener and browser sign-in");
    return;
  }
  let instance: HubStore | undefined;
  let server: http.Server;
  try {
    const image = process.env.AM_HUB_DIRECTORY_IMAGE;
    const sha256 = process.env.AM_HUB_DIRECTORY_SHA256;
    if ((image !== undefined || sha256 !== undefined) && (!image?.startsWith("/") || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)))
      throw new Error("Expected both machine directory settings");
    instance = openHubStore();
    server = createHubControl(config, phones, instance, research);
    instance.configureDirectory(image && sha256 ? { image, sha256 } : undefined);
  } catch {
    instance?.close();
    console.error("Hub control disabled. Check the private hub database and proxy configuration.");
    return;
  }
  const store = instance;
  server.on("error", () => console.error("Hub control listener unavailable"));
  server.listen(7779, "127.0.0.1");
  return {
    store,
    stop() {
      server.close();
      server.closeAllConnections();
      store.close();
    },
  };
}
