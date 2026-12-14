import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { HubStore } from "../server/hubStore.ts";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { createHubControl } from "../server/hubControl.ts";
import { createPhoneProjectionServer, loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { syncDevice } from "../server/hubSync.ts";
import { hubEnvironment } from "../scripts/hub.ts";
import type { HerdrAgent } from "../server/herdr.ts";

it("signs in, grants one machine, interrupts a simulated pane and recovers a lost receipt response", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-hub-loop-"));
  const reg = new Registry(":memory:");
  const db = new HubStore(":memory:");
  const machine = "laptop", host = "hub.test.ts.net", user = "test@example.org";
  const token = db.enroll(machine);
  const phone = reg.phoneCredentials.issue({ label: "temporary" });
  const config = loadPhoneProjectionConfig({
    ...hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user),
    AM_PHONE_PORT: "0",
  });
  const login = createPhoneProjectionServer({
    config, credentials: reg.phoneCredentials, getSnapshot: () => ({ generatedAt: 0, agents: [], health: [] }),
  })!;
  const control = createHubControl(config, reg.phoneCredentials, db);
  const pane: HerdrAgent = { pane_id: "w1:p1", agent: "codex", agent_session: { value: "chat" },
    agent_status: "working", state_change_seq: 8, focused: false, tab_id: "t1", workspace_id: "w1" };
  const io = { list: async () => [pane], read: async () => pane, screen: async () => "",
    stop: vi.fn(), approve: vi.fn(), send: vi.fn(), approvals: false };
  const session = { host, machine, token, io, desktop: false, results: false, buffer: new ReceiptBuffer(host, machine, token, dir) };
  try {
    const signIn = await login.listen();
    control.listen(0, "127.0.0.1");
    await once(control, "listening");
    const port = (control.address() as { port: number }).port;
    function request(route: string, headers: Record<string,string>, body?: string, signingIn = false) {
      return new Promise<{ code: number; text: string; cookie?: string }>((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port: signingIn ? signIn.port : port,
          method: body ? "POST" : "GET", path: route, headers: {
            host: signingIn ? host : host + ":8443", "tailscale-user-login": user, ...headers,
          } }, res => {
          let text = "";
          res.setEncoding("utf8").on("data", chunk => text += chunk);
          res.on("end", () => resolve({ code: res.statusCode!, text, cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] }));
        });
        req.on("error", reject);
        req.end(body);
      });
    }
    const transport: typeof fetch = async (url, init) => {
      expect(url).toBe("https://" + host + ":8443/device/poll");
      expect(init?.redirect).toBe("error");
      const reply = await request("/device/poll", init?.headers as Record<string, string>, init?.body as string);
      return new Response(reply.text, { status: reply.code });
    };
    const result = await request("/phone/", { authorization: "Bearer " + phone.token, "x-am-phone-sign-in": "1" }, undefined, true);
    expect(result.code).toBe(204);
    const headers = { cookie: result.cookie! };
    const status = () => request("/phone/control/status", headers);
    expect((await status()).code).toBe(403);
    db.grant(phone.credential.id, machine);
    await syncDevice(session, transport);
    const [report] = JSON.parse((await status()).text);
    const { session: id, pane: handle, revision } = report.agents[0];
    const action = await request("/phone/control/commands", { ...headers, "x-am-control": "1", "content-type": "application/json",
      origin: "https://" + host + ":8443" }, JSON.stringify({ machine, command: {
        id: randomUUID(), action: "stop", pane: handle, session: id, revision,
      } }));
    expect(action.code).toBe(202);
    expect(await syncDevice(session, transport)).toBe(1);
    await expect(syncDevice(session, async (url, init) => {
      await transport(url, init);
      throw new Error("lost response");
    })).rejects.toThrow("lost response");
    session.buffer.close();
    session.buffer = new ReceiptBuffer(host, machine, token, dir);
    expect(session.buffer.pending()).toHaveLength(1);
    expect(await syncDevice(session, transport)).toBe(0);
    expect(io.stop).toHaveBeenCalledExactlyOnceWith("w1:p1");
    expect(io.approve).not.toHaveBeenCalled();
    expect(JSON.parse((await status()).text)[0].recent[0].state).toBe("submitted");
    reg.phoneCredentials.revoke(phone.credential.id);
    expect((await status()).code).toBe(401);
  } finally {
    session.buffer.close();
    control.close();
    await login.close();
    db.close();
    reg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
