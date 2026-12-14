import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import { createHubControl } from "../server/hubControl.ts";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { hubEnvironment } from "../scripts/hub.ts";

it("checks arguments and private device files and reports a lost reply without printing secrets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-client-"));
  const file = path.join(dir, "device"), mock = path.join(dir, "offline.mjs");
  const token = "amd_" + "0".repeat(64);
  fs.writeFileSync(file, token, {mode:0o600});
  fs.writeFileSync(mock, 'globalThis.fetch = async () => { throw Error("private diagnostics"); };');
  function request(host: string) {
    return spawnSync(process.execPath, ["--import", mock, "scripts/hub-action.ts", host, "cpu", file, "lookup", randomUUID()],
      {encoding:"utf8", timeout:5000});
  }
  try {
    expect(request("invalid.example").status).toBe(2);
    fs.chmodSync(file, 0o644);
    expect(request("hub.test.ts.net").stderr).toContain("Private device file required");
    fs.chmodSync(file, 0o600);
    const lost = request("hub.test.ts.net");
    expect(lost.status).toBe(1);
    expect(lost.stderr).toContain("Check the same UUID");
    expect(lost.stderr + lost.stdout).not.toContain(token);
    expect(lost.stderr).not.toContain("private diagnostics");
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

it("rejects a wrong bearer and non-object JSON before creating device actions", async () => {
  const host = "hub.test.ts.net", user = "test@example.invalid";
  const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState:"Running", Self:{ Online:true, DNSName:host } }, user));
  const registry = new Registry(":memory:"), db = new HubStore(":memory:");
  const token = db.enroll("cpu");
  const server = createHubControl(config, registry.phoneCredentials, db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as {port:number}).port;
  async function send(key: string, value: unknown) {
    const { request } = await import("node:http");
    return new Promise<number | undefined>((resolve,reject) => {
      const req = request({hostname:"127.0.0.1", port, method:"POST", path:"/device/actions",
        headers:{host:host+":8443", "tailscale-user-login":user, "content-type":"application/json", authorization:"Bearer "+key}},
        res => {res.resume(); resolve(res.statusCode);});
      req.on("error", reject);
      req.end(JSON.stringify(value));
    });
  }
  try {
    expect(await send("amd_"+"0".repeat(64), {machine:"cpu", id:randomUUID(), name:"lookup"})).toBe(403);
    for (const value of [false, [], "text", 1]) expect(await send(token, value)).toBe(400);
    expect(await send(token, null)).not.toBe(200);
  } finally { server.close(); registry.close(); db.close(); }
});
