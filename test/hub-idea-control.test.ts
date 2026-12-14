import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";

it("accepts an idea message from a granted phone and delivers through an enrolled device's poll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-idea-control-"));
  const owners = join(dir, "owners.db");
  const db = new DatabaseSync(owners);
  const hub = new HubStore(":memory:", { relayFile: owners });
  const registry = new Registry(":memory:");
  const account = "test@example.org", dns = "hub.sample.ts.net";
  const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { DNSName: dns, Online: true } }, account));
  const server = createHubControl(config, registry.phoneCredentials, hub);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a local test port.");
    const port = address.port;
    function post(path: string, headers: Record<string, string>, data: unknown) {
      return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: {
          host: dns + ":8443", "tailscale-user-login": account, "content-type": "application/json", ...headers,
        } }, res => {
          let body = "";
          res.setEncoding("utf8").on("data", chunk => { body += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body }));
        });
        req.on("error", reject);
        req.end(JSON.stringify(data));
      });
    }
    const phone = registry.phoneCredentials.issue({ label: "fixture" });
    const headers = { cookie: "am_phone_token=" + phone.token, origin: "https://" + dns + ":8443", "x-am-control": "1" };
    const token = hub.enroll("laptop");
    const idea = randomUUID(), tree = randomUUID(), id = randomUUID();
    const pane = "claude-app:chat-b";
    relayOwnerCommand(db, ["register", tree, idea, "laptop"]);
    relayOwnerCommand(db, ["bind", tree, "0", "laptop", pane]);
    const path = "/phone/control/idea-messages";
    const data = { idea, id, text: "Read the handoff" };
    expect((await post(path, headers, data)).status).toBe(403);
    hub.grant(phone.credential.id, "laptop");
    expect((await post(path, { ...headers, origin: "" }, data)).status).toBe(403);
    expect((await post(path, headers, data)).status).toBe(202);
    expect((await post(path, headers, data)).status).toBe(202);
    const device = { authorization: "Bearer " + token };
    const report = { machine: "laptop", receipts: [], agents: [
      { provider: "claude-app", pane, session: "chat-b", revision: "first", status: "recent" },
    ] };
    const reply = await post("/device/poll", device, report);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).commands).toEqual([
      { id, pane, session: "chat-b", revision: "first", action: "send", text: data.text },
    ]);
    expect(JSON.parse((await post("/device/poll", device, report)).body).commands).toEqual([]);
  } finally {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    registry.close();
    hub.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
