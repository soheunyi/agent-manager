// The link in "Inbox message #N is waiting" notices: the read-only message lookup, its route behind the
// API token check, and the link text itself.

import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import { sendClaudeNotice, setMessageViewOrigin } from "../server/desktopNotice.ts";
import { handleMessageRoute } from "../server/messageRoutes.ts";
import { Registry, type MessageRow } from "../server/registry.ts";

const TOKEN = "test-token";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function queued(reg: Registry, to: string, text: string, from: string | null = null, via: MessageRow["via"] = "am"): MessageRow {
  return reg.logMessage({ from_agent_id: from, to_agent_id: to, text, sent_at: 1000, via, outcome: "queued", error: null });
}

describe("registry.message", () => {
  it("returns one message by ID without marking it picked up", () => {
    const reg = new Registry(":memory:");
    const m = queued(reg, "agent-b", "hello");
    expect(reg.message(m.id)).toMatchObject({ id: m.id, to_agent_id: "agent-b", text: "hello", read_at: null });
    expect(reg.message(m.id)?.read_at ?? null).toBeNull();
    expect(reg.inbox("agent-b").map((r) => r.id)).toEqual([m.id]);
    expect(reg.message(m.id + 999)).toBeUndefined();
  });
});

describe("GET /api/messages/:id", () => {
  /** A server with the same token check main.ts runs before every /api route. */
  async function serve(reg: Registry) {
    const agents = [
      { id: "agent-a", title: "Coordinator A" },
      { id: "agent-b", title: "Thread B" },
    ];
    const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const method = req.method ?? "GET";
      if (!tokenMatches(TOKEN, tokenFromRequest(req.headers.authorization, url))) return sendJson(res, 401, { error: "unauthorized" });
      if (!handleMessageRoute({ getMessage: (id) => reg.message(id), agents: () => agents, sendJson }, req, res, url, method)) sendJson(res, 404, { error: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as net.AddressInfo).port;
    return (p: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${p}`, init);
  }
  const auth = { authorization: `Bearer ${TOKEN}` };

  it("refuses a request without the token or with a wrong one", async () => {
    const reg = new Registry(":memory:");
    const m = queued(reg, "agent-b", "secret");
    const get = await serve(reg);
    expect((await get(`/api/messages/${m.id}`)).status).toBe(401);
    expect((await get(`/api/messages/${m.id}`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  });

  it("returns the message with sender and recipient names, and leaves it queued", async () => {
    const reg = new Registry(":memory:");
    const fromAgent = queued(reg, "agent-b", "from an agent", "agent-a");
    const fromUser = queued(reg, "agent-b", "from the user", null, "web");
    const get = await serve(reg);

    const res = await get(`/api/messages/${fromAgent.id}`, { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      message: { id: fromAgent.id, fromAgentId: "agent-a", text: "from an agent", sentAt: 1000, via: "am", outcome: "queued", error: null, readAt: null },
      toAgentId: "agent-b",
      from: "Coordinator A",
      to: "Thread B",
    });
    expect(await (await get(`/api/messages/${fromUser.id}`, { headers: auth })).json()).toMatchObject({ from: "the user", to: "Thread B" });

    expect(reg.message(fromAgent.id)?.read_at ?? null).toBeNull();
    expect(reg.inbox("agent-b").map((r) => r.id)).toEqual([fromAgent.id, fromUser.id]);
  });

  it("answers 404 for an unknown number and 405 for a write", async () => {
    const reg = new Registry(":memory:");
    const m = queued(reg, "agent-b", "x");
    const get = await serve(reg);
    expect((await get(`/api/messages/${m.id + 50}`, { headers: auth })).status).toBe(404);
    expect((await get(`/api/messages/${m.id}`, { method: "POST", headers: auth })).status).toBe(405);
    expect(reg.inbox("agent-b")).toHaveLength(1);
  });
});

describe("inbox notice link", () => {
  /** A fake Claude session whose messaging socket records the frames it receives. */
  async function fakeSession() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "am-notice-"));
    const sock = path.join(root, "s.sock");
    const frames: string[] = [];
    const server = net.createServer((c) => {
      let buf = "";
      c.on("data", (d) => (buf += d));
      c.on("end", () => frames.push(buf.trim()));
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    await fs.writeFile(path.join(root, "4242.json"), JSON.stringify({ sessionId: "cli-x", hostSessionId: "local_x", messagingSocketPath: sock }));
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    });
    const send = async (messageId: number): Promise<string> => {
      await sendClaudeNotice("local_x", "cli-x", messageId, root);
      for (let i = 0; i < 50 && frames.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const frame = JSON.parse(frames.shift()!) as { message: { content: string } };
      return frame.message.content;
    };
    return { send };
  }

  // These run in order: the origin is module state, set once the server listens.
  it("leaves the link out until the server knows its origin", async () => {
    const { send } = await fakeSession();
    expect(await send(5)).toBe("[Agent Manager] Inbox message #5 is waiting. See the agent-manager skill.");
  });

  it("links to the message on the startup link's origin and keeps the text the confirmation looks for", async () => {
    setMessageViewOrigin("http://127.0.0.1:50510");
    const { send } = await fakeSession();
    const text = await send(958);
    expect(text).toBe("[Agent Manager] Inbox message #958 is waiting. See the agent-manager skill. View: http://127.0.0.1:50510/?message=958");
    expect(text).toContain("Inbox message #958 is waiting");
  });
});
