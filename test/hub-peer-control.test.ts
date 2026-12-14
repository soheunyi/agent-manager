import { once } from "node:events";
import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";

it("only serves peer polls after wiring the registry relay and verifying the reporting machine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "am-peer-controller-"));
  const owners = join(dir, "owners.db"), devices = join(dir, "devices.db");
  const hub = new HubStore(devices, { relayFile: owners });
  const registry = new Registry(":memory:");
  const user = "operator@example.org", host = "hub.example.ts.net";
  const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { DNSName: host, Online: true } }, user, true));
  const server = createHubControl(config, registry.phoneCredentials, hub);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const port = address.port;
    const poll = (token: string) => new Promise<number | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/device/peer-mail", method: "POST", headers: {
        host: host + ":8443", "tailscale-user-login": user, "content-type": "application/json", authorization: "Bearer " + token,
      } }, res => { res.resume(); res.once("end", () => resolve(res.statusCode)); });
      req.once("error", reject);
      req.end(JSON.stringify({ machine: "laptop", panes: [], receipts: [] }));
    });
    const token = hub.enroll("laptop");
    expect(await poll(token)).toBe(404);
    registry.peerMailbox.relay = new HubPeerRelay(registry.getDatabase(), owners, devices);
    hub.peerRelay = registry.peerMailbox.relay;
    expect(await poll(registry.phoneCredentials.issue({ label: "test" }).token)).toBe(401);
    expect(await poll(hub.enroll("other"))).toBe(403);
    expect(await poll(token)).toBe(200);
    hub.revoke("laptop");
    expect(await poll(token)).toBe(403);
  } finally {
    if (server.listening) await new Promise<void>(done => server.close(() => done()));
    registry.close();
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
