import { randomUUID } from "node:crypto";
import http from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { createHubControl } from "../server/hubControl.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { hubEnvironment } from "../scripts/hub.ts";
import { approvalPrompt, collectReports, executeCommand, reportOf } from "../server/hubNode.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import type { HubAgent, HubCommand } from "../shared/hubProtocol.ts";

const dbs: HubStore[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const phone = randomUUID();
const agent: HubAgent = { pane: "w1:p1", session: "first", revision: "rev", provider: "codex", status: "working" };
const stop = (): HubCommand => ({ id: randomUUID(), pane: agent.pane, session: agent.session, revision: agent.revision, action: "stop" });
function setup() {
  const db = new HubStore(":memory:");
  dbs.push(db);
  const laptop = db.enroll("laptop");
  const cpu = db.enroll("cpu");
  db.grant(phone, "laptop");
  db.poll(laptop, [agent], [], () => true);
  db.poll(cpu, [{ ...agent, session: "other" }], [], () => true);
  return { db, laptop, cpu };
}

it("does not cross grants, device tokens or colliding pane IDs", () => {
  const { db, laptop, cpu } = setup();
  expect(db.view(phone).map(x => x.machine)).toEqual(["laptop"]);
  expect(() => db.queue(phone, "cpu", stop())).toThrow();
  const command = stop();
  db.queue(phone, "laptop", command);
  expect(() => db.queue(phone, "laptop", stop())).toThrow();
  expect(db.poll(cpu, [agent], [], () => true).commands).toEqual([]);
  expect(db.poll(laptop, [agent], [], () => true).commands).toEqual([command]);
  expect(db.poll(laptop, [agent], [], () => true).commands).toEqual([]);
  const receipt = { id: command.id, result: "submitted" } as const;
  db.poll(cpu, [], [receipt], () => true);
  expect(db.view(phone)[0]?.recent[0]?.state).toBe("claimed");
  db.poll(laptop, [], [receipt], () => true);
  expect(db.view(phone)[0]?.recent[0]?.state).toBe("submitted");
  db.revoke("laptop");
  expect(() => db.poll(laptop, [], [], () => true)).toThrow();
  expect(() => db.view(phone)).toThrow();
});

it("expires old commands, distinguishes offline from stopped and rejects changed sessions", () => {
  const { db, laptop } = setup();
  const now = Date.now();
  db.queue(phone, "laptop", stop(), now);
  const host = db.view(phone, now + 46000)[0]!;
  expect(host.offline).toBe(true);
  expect(host.agents[0]!.status).toBe("working");
  expect(() => db.queue(phone, "laptop", stop(), now + 46000)).toThrow();
  expect(db.poll(laptop, [agent], [], () => true, now + 47000).commands).toEqual([]);
  db.queue(phone, "laptop", stop(), now + 48000);
  expect(db.poll(laptop, [{ ...agent, session: "replacement" }], [], () => true, now + 49000).commands).toEqual([]);
  expect(db.view(phone, now + 49000)[0]?.recent.map(x => x.state)).toEqual(["stale", "expired"]);
});

it("revalidates grants and phone credentials before delivery", () => {
  const { db, laptop } = setup();
  db.queue(phone, "laptop", stop());
  expect(db.poll(laptop, [agent], [], () => false).commands).toEqual([]);
  db.queue(phone, "laptop", stop());
  db.revoke("laptop", phone);
  expect(db.poll(laptop, [agent], [], () => true).commands).toEqual([]);
  expect(() => db.view(phone)).toThrow();
});

it("accepts only scoped phone calls and bearer device reports behind the trusted proxy", async () => {
  const { db, laptop } = setup();
  const reg = new Registry(":memory:");
  const issued = reg.phoneCredentials.issue({ label: "test" });
  const user = "trusted@example.org";
  const host = "host.tail.ts.net";
  const config = loadPhoneProjectionConfig(hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user));
  const server = createHubControl(config, reg.phoneCredentials, db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const cookie = { cookie: "am_phone_token=" + issued.token };
  const origin = "https://" + host + ":8443";
  const headers = { ...cookie, origin, "x-am-control": "1" };
  function request(path: string, extra: Record<string,string>, body?: unknown) {
    return new Promise<{ status?: number; data: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, method: body ? "POST" : "GET",
        headers: { host: host + ":8443", "tailscale-user-login": user, "content-type": "application/json", ...extra } }, res => {
        let data = "";
        res.setEncoding("utf8").on("data", value => data += value);
        res.on("end", () => resolve({ status: res.statusCode, data }));
      });
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  try {
    const base = "/phone/control/";
    expect((await request(base, cookie)).status).toBe(403);
    db.grant(issued.credential.id, "laptop");
    expect((await request(base, cookie)).status).toBe(200);
    expect((await request(base + "status", { ...cookie, "tailscale-user-login": "other" })).status).toBe(403);
    expect((await request(base + "status", { ...cookie, host })).status).toBe(403);
    expect((await request(base + "?token=x", cookie)).status).toBe(400);
    expect((await request("/api/act/send", headers, {})).status).toBe(404);
    const body = { machine: "laptop", command: stop() };
    expect((await request(base + "commands", { ...headers, origin: "https://evil.invalid" }, body)).status).toBe(403);
    expect((await request(base + "commands", cookie, body)).status).toBe(403);
    expect((await request(base + "commands", headers, body)).status).toBe(202);
    const report = { machine: "cpu", agents: [agent], receipts: [] };
    expect((await request("/device/poll", cookie, report)).status).toBe(401);
    const bearer = { authorization: "Bearer " + laptop };
    expect((await request(base, bearer)).status).toBe(401);
    expect((await request("/device/poll", bearer, report)).status).toBe(403);
    const poll = await request("/device/poll", bearer, { ...report, machine: "laptop" });
    expect(JSON.parse(poll.data)).toEqual({ machine: "laptop", commands: [body.command] });
    reg.phoneCredentials.revoke(issued.credential.id);
    expect((await request(base, headers)).status).toBe(401);
  } finally {
    server.close();
    reg.close();
  }
});

const prompt = `Would you like to run the following command?

  $ npm test

› 1. Yes, proceed (y)
  2. No, and tell Codex what to do differently (esc)`;
const pane: HerdrAgent = { pane_id: "w1:p1", agent: "codex", agent_session: { value: "first" },
  agent_status: "blocked", state_change_seq: 9, focused: false, tab_id: "t1", workspace_id: "w1" };

it("only offers focused one-time approvals and rechecks the exact request", async () => {
  expect(approvalPrompt(prompt.replace("npm test", "echo $TOKEN"))).toBeUndefined();
  expect(approvalPrompt(prompt.replace("› 1.", "1."))).toBeUndefined();
  const io = { list: async () => [pane], screen: vi.fn(async () => prompt), read: vi.fn(async () => pane),
    send: vi.fn(), approve: vi.fn(), stop: vi.fn(), approvals: true };
  const sent = await collectReports(io);
  expect(sent[0]!.approval).toContain("npm test");
  expect((await collectReports({ ...io, approvals: false }))[0]?.approval).toBeUndefined();
  const cmd: HubCommand = { ...stop(), action: "approve", revision: sent[0]!.revision };
  io.screen.mockResolvedValueOnce(prompt.replace("npm test", "npm run build"));
  expect((await executeCommand(io, cmd, sent)).result).toBe("stale");
  io.read.mockResolvedValueOnce({ ...pane, state_change_seq: 10 });
  expect((await executeCommand(io, cmd, sent)).result).toBe("stale");
  expect(io.approve).not.toHaveBeenCalled();
  expect((await executeCommand(io, cmd, sent)).result).toBe("submitted");
  expect(io.approve).toHaveBeenCalledTimes(1);
  expect(reportOf({ ...pane, agent_session: null })).toBeUndefined();
});
