import { once } from "node:events";
import http from "node:http";
import { expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";

it("lets an HTML visitor switch credentials after losing the last grant without restoring access", async () => {
  const registry = new Registry(":memory:"),
    store = new HubStore(":memory:");
  const user = "fixture@example.invalid",
    dns = "hub.fixture.ts.net";
  const config = loadPhoneProjectionConfig(
    hubEnvironment({ BackendState: "Running", Self: { DNSName: dns, Online: true } }, user, true),
  );
  const server = createHubControl(config, registry.phoneCredentials, store);
  try {
    const old = registry.phoneCredentials.issue({ label: "old" });
    const active = registry.phoneCredentials.issue({ label: "active" });
    store.enroll("laptop");
    store.grant(old.credential.id, "laptop");
    store.grant(active.credential.id, "laptop");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const get = (path: string, extra: Record<string, string> = {}) =>
      new Promise<{ code: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
        http
          .get(
            {
              hostname: "127.0.0.1",
              port,
              path,
              headers: {
                host: dns + ":8443",
                "tailscale-user-login": user,
                cookie: "am_phone_token=" + old.token,
                accept: "text/html",
                ...extra,
              },
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8").on("data", (c) => (body += c));
              res.on("end", () => resolve({ code: res.statusCode!, headers: res.headers, body }));
            },
          )
          .on("error", reject);
      });
    const root = "/phone/control/";
    expect((await get(root)).code).toBe(200);
    store.revoke("laptop", old.credential.id);
    const screen = await get(root);
    expect(screen.code).toBe(403);
    expect(screen.headers["content-type"]).toContain("text/html");
    expect(screen.headers["set-cookie"]).toBeUndefined();
    expect(screen.body).toContain("Machine access is unavailable");
    expect(screen.body).toContain('type="text" id="phone-account" autocomplete="username"');
    expect(screen.body).not.toContain(old.token);
    const status = await get(root + "status");
    expect(status.code).toBe(403);
    expect(status.headers["content-type"]).toBe("application/json");
    const sign = (token: string) => get(root, { authorization: "Bearer " + token, "x-am-phone-sign-in": "1" });
    expect((await sign(old.token)).code).toBe(403);
    const replacement = await sign(active.token);
    expect(replacement.code).toBe(204);
    expect(replacement.headers["set-cookie"]?.[0]).toContain("am_phone_token=" + active.token + ";");
    expect((await get(root)).code).toBe(403);
  } finally {
    server.closeAllConnections();
    server.close();
    store.close();
    registry.close();
  }
});
