import { once } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";
import { createHubControl } from "../server/hubControl.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { hubEnvironment } from "../scripts/hub.ts";

it("binds action requests to their device and only accepts a scoped, same-origin human decision", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-actions-"));
  const file = path.join(root, "actions.json");
  const action = { machine: "cpu", name: "lookup", kind: "github.pr", repo: "project/repo", number: 1 };
  fs.writeFileSync(file, JSON.stringify([action]), { mode: 0o600 });
  const db = new HubStore(":memory:", file);
  const registry = new Registry(":memory:");
  const credential = registry.phoneCredentials.issue({ label: "fixture" });
  const id = randomUUID(), token = db.enroll("cpu");
  const host = "hub.example.ts.net", user = "example@example.org";
  const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
  const srv = createHubControl(config, registry.phoneCredentials, db);
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as { port: number }).port;
  function request(route: string, headers: Record<string, string>, body?: object) {
    return new Promise<{ code: number; body: string }>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1", port, method: body ? "POST" : "GET", path: route,
        headers: { host: host + ":8443", "tailscale-user-login": user, "content-type": "application/json", ...headers },
      }, res => {
        let value = "";
        res.setEncoding("utf8").on("data", chunk => value += chunk);
        res.once("end", () => resolve({ code: res.statusCode!, body: value }));
      });
      req.once("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  const bearer = { authorization: "Bearer " + token };
  const phone = { cookie: "am_phone_token=" + credential.token, origin: "https://" + host + ":8443", "x-am-control": "1" };
  const body = { machine: "cpu", name: "lookup", id };
  const deny = { machine: "cpu", id, approve: false };
  try {
    expect((await request("/device/actions", phone, body)).code).toBe(401);
    expect((await request("/device/actions", bearer, { ...body, script: "x" })).code).toBe(400);
    const reply = await request("/device/actions", bearer, body);
    expect(reply.code).toBe(200);
    expect(reply.body).not.toContain("project/repo");
    expect((await request("/phone/control/actions", phone, deny)).code).toBe(403);
    db.grant(credential.credential.id, "cpu");
    expect((await request("/phone/control/status", phone)).body).toContain("project/repo#1");
    expect((await request("/phone/control/actions", { ...phone, origin: "https://other.invalid" }, deny)).code).toBe(403);
    fs.writeFileSync(file, JSON.stringify([{ ...action, number: 2 }]));
    expect((await request("/phone/control/status", phone)).body).toContain('"target":null');
    expect((await request("/phone/control/actions", phone, deny)).code).toBe(200);
    expect((await request("/device/actions", bearer, body)).body).toContain('"state":"denied"');
  } finally {
    srv.close();
    registry.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
