import { execFileSync } from "node:child_process";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { checkPower, hubEnvironment, launchAgent } from "../scripts/hub.ts";
import { createPhoneProjectionServer, loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { buildDefaultM1aDataset } from "../web/src/fixtures/m1aFixtures.ts";

const status = { BackendState: "Running", Self: { DNSName: "Hub.tail.ts.net.", Online: true } };
const login = "owner@example.org";
const env = hubEnvironment(status, login);
const headers = { host: env.AM_PHONE_ALLOWED_HOSTS, "tailscale-user-login": login };

describe("hub bootstrap", () => {
  it("requires AC power, an encrypted disk and no system sleep on AC", () => {
    const power = "Battery Power:\n sleep 1\nAC Power:\n displaysleep 2\n sleep 0\n";
    const ac = "Now drawing from 'AC Power'\n";
    expect(checkPower("FileVault is On.\n", ac, power)).toEqual([]);
    expect(checkPower("FileVault is Off.", "Battery Power", power.replace("sleep 0", "sleep 1"))).toHaveLength(3);
    expect(checkPower("FileVault is On.", ac, "Battery Power:\n sleep 0\nAC Power:\n displaysleep 0")).toHaveLength(1);
  });

  it("rejects offline, malformed or unscoped Tailscale settings", () => {
    expect(() => hubEnvironment({ ...status, BackendState: "Stopped" }, login)).toThrow();
    for (const DNSName of ["", "localhost", "*.tail.ts.net.", "hub.tail.ts.net,evil.ts.net"]) {
      expect(() => hubEnvironment({ ...status, Self: { DNSName, Online: true } }, login)).toThrow();
    }
    expect(() => hubEnvironment({ ...status, Self: { ...status.Self, Online: false } }, login)).toThrow();
    for (const value of ["", "*", login + ",x@example.com"]) expect(() => hubEnvironment(status, value)).toThrow();
    expect(env.AM_PHONE_ALLOWED_HOSTS).toBe("hub.tail.ts.net");
    expect(env.AM_PHONE_HOST).toBe("127.0.0.1");
    expect(loadPhoneProjectionConfig(env).browserSignIn).toBe(true);
    for (const key of ["AM_PHONE_BROWSER_SIGN_IN", "AM_PHONE_REQUIRE_TAILSCALE_IDENTITY", "AM_PHONE_TRUSTED_TAILSCALE_USERS"]) {
      expect(loadPhoneProjectionConfig({ ...env, [key]: "" }).browserSignIn).toBe(false);
    }
  });

  it("generates a login service without shell interpolation, stored secrets or a build step", () => {
    const xml = launchAgent(env, "/a b/<hub>&", "/usr/bin/node", "/home/user");
    expect(xml).toContain("/a b/&lt;hub&gt;&amp;");
    expect(xml).toContain("<string>/dev/null</string>");
    expect(xml).not.toMatch(/token|npm |tailscale serve|\/bin\/sh/i);
    if (process.platform === "darwin") execFileSync("/usr/bin/plutil", ["-lint", "-"], { input: xml });
  });
});

function get(port: number, path: string, extra: Record<string,string> = {}, method = "GET") {
  return new Promise<{ code?: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    http.request({ hostname: "127.0.0.1", port, path, method, headers: { ...headers, ...extra } }, res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => body += chunk);
      res.on("end", () => resolve({ code: res.statusCode, body, headers: res.headers }));
    }).on("error", reject).end();
  });
}

it("signs a phone into the read-only page only through a trusted identity and revocable bearer", async () => {
  const reg = new Registry(":memory:");
  const phone = reg.phoneCredentials.issue({ label: "test phone" });
  const listener = createPhoneProjectionServer({
    credentials: reg.phoneCredentials,
    config: loadPhoneProjectionConfig({ ...env, AM_PHONE_PORT: "0" }),
    getSnapshot: () => buildDefaultM1aDataset().snapshot,
  })!;
  try {
    const { port } = await listener.listen();
    const html = { accept: "text/html" };
    const loginPage = await get(port, "/phone/", html);
    expect(loginPage.code).toBe(401);
    const nonce = loginPage.body.match(/<script nonce="([^"]+)"/)?.[1];
    expect(nonce).toBeTruthy();
    expect(loginPage.headers["content-security-policy"]).toContain("script-src 'nonce-" + nonce + "'");
    expect(loginPage.body).not.toContain(phone.token);
    expect((await get(port, "/phone/", html)).body).not.toContain(nonce);
    const signIn = { authorization: "Bearer " + phone.token, "x-am-phone-sign-in": "1" };
    expect((await get(port, "/phone/", { ...signIn, host: "bad.host" })).code).toBe(421);
    expect((await get(port, "/phone/", { ...signIn, "tailscale-user-login": "wrong" })).code).toBe(403);
    expect((await get(port, "/phone/?token=x", signIn)).code).toBe(401);
    expect((await get(port, "/phone/", signIn, "POST")).code).toBe(405);
    expect((await get(port, "/phone/", { ...signIn, authorization: "Bearer invalid" })).code).toBe(401);
    expect((await get(port, "/phone/", { authorization: signIn.authorization })).headers["set-cookie"]).toBeUndefined();
    const reply = await get(port, "/phone/", signIn);
    expect(reply.code).toBe(204);
    const value = reply.headers["set-cookie"]![0]!;
    expect(value).toContain("HttpOnly; Secure; SameSite=Strict; Path=/phone; Max-Age=86400");
    const cookie = value.split(";")[0]!;
    expect((await get(port, "/phone/", { cookie })).code).toBe(200);
    expect((await get(port, "/phone/", { cookie, "x-am-phone-sign-in": "1" })).code).toBe(401);
    expect((await get(port, "/api/act/send", { cookie })).code).toBe(403);
    reg.phoneCredentials.revoke(phone.credential.id);
    expect((await get(port, "/phone/", { cookie })).code).toBe(401);
  } finally {
    await listener.close();
    reg.close();
  }
});
