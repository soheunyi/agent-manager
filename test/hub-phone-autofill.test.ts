import { once } from "node:events";
import http from "node:http";
import { expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { phoneSignInPage } from "../server/phoneSignIn.ts";
import { Registry } from "../server/registry.ts";

it.each(["status", "control"] as const)(
  "provides stable AutoFill fields without URL or browser storage for %s",
  (mode) => {
    const { html, policy } = phoneSignInPage(mode);
    expect(html).toContain('autocomplete="username" value="Agent Manager"');
    const password = html.match(/<input [^>]*type="password"[^>]*>/)?.[0];
    expect(password).toContain('autocomplete="current-password"');
    expect(password).not.toMatch(/\s(?:value|name)=/);
    expect(html).not.toMatch(/localStorage|sessionStorage|document\.cookie|location\.(?:search|hash)/);
    expect(html).toContain('const path = "' + (mode === "control" ? "/phone/control/" : "/phone/") + '"');
    expect(policy).toContain("form-action 'none'");
    expect(policy).toContain("connect-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
  },
);

it("signs in on the bookmarked control URL only for a trusted, explicitly presented, granted phone", async () => {
  const registry = new Registry(":memory:");
  const store = new HubStore(":memory:");
  const user = "test@example.invalid";
  const dns = "test.fixture.ts.net";
  const env = hubEnvironment({ BackendState: "Running", Self: { DNSName: dns, Online: true } }, user, true);
  const server = createHubControl(loadPhoneProjectionConfig(env), registry.phoneCredentials, store);
  const root = "/phone/control/";
  const html = { accept: "text/html" };
  const host = dns + ":8443";
  const phone = registry.phoneCredentials.issue({ label: "fixture" });
  const bearer = { authorization: "Bearer " + phone.token };
  const signIn = { ...bearer, "x-am-phone-sign-in": "1", "sec-fetch-site": "same-origin" };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const get = (path: string, headers: Record<string, string>) =>
      new Promise<{ code: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        http
          .get(
            { hostname: "127.0.0.1", port, path, headers: { host, "tailscale-user-login": user, ...headers } },
            (res) => {
              let body = "";
              res.setEncoding("utf8").on("data", (chunk) => (body += chunk));
              res.on("end", () => resolve({ code: res.statusCode!, headers: res.headers, body }));
            },
          )
          .on("error", reject);
      });
    const first = await get(root, html);
    expect(first.code).toBe(401);
    expect(first.headers["content-type"]).toContain("text/html");
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.headers["referrer-policy"]).toBe("no-referrer");
    const nonce = first.body.match(/<script nonce="([^"]+)"/)?.[1];
    expect(nonce).toBeTruthy();
    expect(first.headers["content-security-policy"]).toContain("script-src 'nonce-" + nonce + "'");
    expect((await get(root, html)).body).not.toContain(nonce);
    expect(first.body).not.toContain(phone.token);
    expect(first.body).toContain("Laptop Control");
    expect((await get(root + "status", html)).headers["content-type"]).toBe("application/json");
    const token = store.enroll("laptop");
    const denied = await get(root, signIn);
    expect(denied.code).toBe(403);
    expect(denied.headers["set-cookie"]).toBeUndefined();
    store.grant(phone.credential.id, "laptop");
    for (const [path, headers] of [
      [root, { ...signIn, host: dns }],
      [root, { ...signIn, "tailscale-user-login": "other@example.invalid" }],
      [root, { ...signIn, origin: "https://other.invalid" }],
      [root, { ...signIn, "sec-fetch-site": "cross-site" }],
      [root, { ...signIn, authorization: "Bearer " + token }],
      [root + "?token=ignored", signIn],
      [root + "status", signIn],
      [root + "commands", signIn],
    ] as const) {
      const response = await get(path, headers);
      expect(response.code).toBeGreaterThanOrEqual(400);
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect((await get(root, bearer)).headers["set-cookie"]).toBeUndefined();
    const signed = await get(root, signIn);
    expect(signed.code).toBe(204);
    expect(signed.body).toBe("");
    const value = signed.headers["set-cookie"]![0]!;
    expect(value).toContain("HttpOnly; Secure; SameSite=Strict; Path=/phone; Max-Age=86400");
    expect(value).not.toContain("Domain=");
    const cookie = { cookie: value.split(";")[0]! };
    const page = await get(root, { ...html, ...cookie });
    expect(page.code).toBe(200);
    expect(page.body).toContain("Sign in again");
    expect(page.body).not.toContain(phone.token);
    expect(page.headers["set-cookie"]).toBeUndefined();
    expect(JSON.parse((await get(root + "status", cookie)).body)[0].machine).toBe("laptop");
    const renew = await get(root, { ...cookie, "x-am-phone-sign-in": "1" });
    expect(renew.code).toBe(401);
    expect(renew.headers["set-cookie"]).toBeUndefined();
    store.revoke("laptop", phone.credential.id);
    expect((await get(root, cookie)).code).toBe(403);
    registry.phoneCredentials.revoke(phone.credential.id);
    const expired = await get(root, { ...html, ...cookie });
    expect(expired.code).toBe(401);
    expect(expired.body).toContain('autocomplete="current-password"');
    expect((await get(root, signIn)).headers["set-cookie"]).toBeUndefined();
  } finally {
    server.closeAllConnections();
    server.close();
    store.close();
    registry.close();
  }
});
