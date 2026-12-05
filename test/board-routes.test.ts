// Authenticated HTTP page APIs, seat reply/summary endpoints, hand-off buttons, and W2 flow wiring.

import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tokenFromRequest, tokenMatches } from "../server/auth.ts";
import type { BoardActionContext } from "../server/boardActions.ts";
import { handleBoardRoute, type BoardFlowHandlers, type BoardRouteContext } from "../server/boardRoutes.ts";
import type { BoardFlowContext } from "../server/boardStore.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const TOKEN = "0123456789abcdef0123456789abcdef";

function startTestServer(flowOverrides: Partial<BoardFlowHandlers> = {}) {
  const reg = new Registry(":memory:");
  const main = view({ key: "codex-app:main", source: "codex-app", app: { id: "main", model: null } });
  const skepticAgent = herdrView("w1:p1", "claude", "s-skeptic");
  const rows = reg.reconcile([main, skepticAgent], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;

  const ws1 = reg.createWorkstream("alpha", id(main), T0);
  const ws2 = reg.createWorkstream("beta", null, T0);
  const agents = [main, skepticAgent].map((v) => ({ ...v, id: id(v) }));
  const workstreams: WorkstreamView[] = [
    { id: ws1.id, name: ws1.name, mainId: id(main), threadIds: [id(main)], orchestratorId: null },
    { id: ws2.id, name: ws2.name, mainId: null, threadIds: [], orchestratorId: null },
  ];

  const snapshot: Snapshot = { generatedAt: T0, agents, health: [], workstreams };
  const flowCalls: string[] = [];

  const flow: BoardFlowHandlers = {
    onUserBoardMessage: vi.fn(async (_ctx: BoardFlowContext, topicId: string, msg, opts) => {
      flowCalls.push(`user:${topicId}:${msg.id}:${opts?.mode ?? "open"}`);
    }),
    onSeatBoardReply: vi.fn(async (_ctx: BoardFlowContext, topicId: string, msg, req) => {
      flowCalls.push(`reply:${topicId}:${msg.id}:${req.id}`);
    }),
    synthesizeTopic: vi.fn(async (ctx: BoardFlowContext, topicId: string) => {
      flowCalls.push(`synth:${topicId}`);
      return ctx.store.postSystemMessage(topicId, { text: "Agree: A. Split: B.", kind: "synthesis" }, ctx.now());
    }),
    startBoardSeat: vi.fn(async (ctx: BoardFlowContext, seatId: string) => {
      flowCalls.push(`start:${seatId}`);
      const row = ctx.store.updateSeat(seatId, { paneId: "w1:p4" }, ctx.now());
      const seat = ctx.store.listSeatViews(row.board_id, ctx.snapshot.agents).find((s) => s.id === seatId)!;
      return { seat, paneId: "w1:p4", agentId: null, message: "started" };
    }),
    reviveBoardSeat: vi.fn(async (ctx: BoardFlowContext, seatId: string) => {
      flowCalls.push(`revive:${seatId}`);
      const row = ctx.store.getSeat(seatId)!;
      const seat = ctx.store.listSeatViews(row.board_id, ctx.snapshot.agents).find((s) => s.id === seatId)!;
      return { seat, paneId: row.pane_id ?? "w1:p1", agentId: row.agent_id, message: "revived" };
    }),
    interruptTopic: vi.fn(async (ctx: BoardFlowContext, topicId: string) => {
      flowCalls.push(`interrupt:${topicId}`);
      return ctx.store.cancelTopicOpenState(topicId, ctx.now());
    }),
    ...flowOverrides,
  };

  let now = T0;
  const actionContext = (): BoardActionContext => ({
    registry: reg,
    boardStore: reg.boards,
    agents,
    parentOf: new Map(),
    prompt: async () => undefined,
    queueCodexNotice: async () => undefined,
    now: () => ++now,
    workstreams,
    boardSeats: reg.boards.listAllSeatViews(agents),
  });
  const flowContext = (): BoardFlowContext => ({
    registry: reg,
    store: reg.boards,
    snapshot,
    herdrSocket: "/tmp/nonexistent.sock",
    promptAgent: async () => undefined,
    readAgent: async () => "",
    listAgents: async () => [],
    startAgent: async () => undefined,
    refresh: async () => undefined,
    scheduleRefresh: () => undefined,
    now: () => ++now,
  });

  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const readJson = (req: http.IncomingMessage) =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        } catch {
          reject(new RegistryError(400, "body must be JSON"));
        }
      });
    });

  const routeCtx: BoardRouteContext = {
    actionContext,
    flowContext,
    flow,
    refresh: async () => undefined,
    scheduleRefresh: () => undefined,
    sendJson,
    readJson,
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const given = method === "GET" ? tokenFromRequest(req.headers.authorization, url) : tokenFromRequest(req.headers.authorization, new URL("http://x/"));
    if (!tokenMatches(TOKEN, given)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const handled = await handleBoardRoute(routeCtx, req, res, url, method);
    if (!handled) sendJson(res, 404, { error: "not found" });
  });

  return { server, reg, ws1, ws2, skepticAgent, flow, flowCalls, id };
}

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function listen(s: http.Server): Promise<string> {
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const addr = s.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

async function api(base: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const h: Record<string, string> = { authorization: `Bearer ${TOKEN}`, ...headers };
  if (body !== undefined && !h["content-type"]) h["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

describe("advisory board HTTP routes", () => {
  it("enforces authentication and content-type rules", async () => {
    const { server, ws1 } = startTestServer();
    const base = await listen(server);

    const noAuth = await fetch(`${base}/api/workstreams/${ws1.id}/board`);
    expect(noAuth.status).toBe(401);

    // Query token works for GET, rejected for POST.
    const queryGet = await fetch(`${base}/api/workstreams/${ws1.id}/board?token=${TOKEN}`);
    expect(queryGet.status).toBe(200);
    const queryPost = await fetch(`${base}/api/workstreams/${ws1.id}/board?token=${TOKEN}`, { method: "POST" });
    expect(queryPost.status).toBe(401);

    // Missing content-type on required JSON POST returns 415.
    const badCt = await fetch(`${base}/api/workstreams/${ws1.id}/board/topics`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ title: "X" }),
    });
    expect(badCt.status).toBe(415);
  });

  it("serves board setup, topic creation, read views, and seat CRUD", async () => {
    const { server, ws1 } = startTestServer();
    const base = await listen(server);

    const before = await api(base, "GET", `/api/workstreams/${ws1.id}/board`);
    expect(before.status).toBe(200);
    expect(before.data.board).toBeNull();
    expect((before.data.presets as unknown[]).length).toBe(3);

    const ensured = await api(base, "POST", `/api/workstreams/${ws1.id}/board`, {});
    expect(ensured.status).toBe(200);
    const boardId = (ensured.data.board as { id: string }).id;
    expect((ensured.data.seats as unknown[]).length).toBe(3);

    const addedSeat = await api(base, "POST", `/api/boards/${boardId}/seats`, {
      name: "pragmatist",
      roleText: "Timeline & cost",
      kind: "codex",
      model: "gpt-5",
    });
    expect(addedSeat.status).toBe(200);
    const seatId = addedSeat.data.id as string;

    const patchedSeat = await api(base, "PATCH", `/api/board/seats/${seatId}`, { label: "Pragmatist Lead" });
    expect(patchedSeat.status).toBe(200);
    expect(patchedSeat.data.label).toBe("Pragmatist Lead");

    const topic = await api(base, "POST", `/api/boards/${boardId}/topics`, { title: "Pricing model" });
    expect(topic.status).toBe(200);
    const topicId = topic.data.id as string;

    const detail = await api(base, "GET", `/api/board/topics/${topicId}`);
    expect(detail.status).toBe(200);
    expect((detail.data.topic as { title: string }).title).toBe("Pricing model");
    expect((detail.data.seats as unknown[]).length).toBe(4);

    const removedSeat = await api(base, "DELETE", `/api/board/seats/${seatId}`);
    expect(removedSeat.status).toBe(200);
    expect(removedSeat.data.deleted).toBe(true);
  });

  it("wires user messages, seat reply/summary, flow endpoints, and hand-off buttons", async () => {
    const { server, reg, ws1, ws2, skepticAgent, flowCalls, id } = startTestServer();
    const base = await listen(server);

    const ensured = await api(base, "POST", `/api/workstreams/${ws1.id}/board`, {});
    const boardId = (ensured.data.board as { id: string }).id;
    const skepticId = (ensured.data.seats as { id: string; name: string }[]).find((s) => s.name === "skeptic")!.id;
    await api(base, "PATCH", `/api/board/seats/${skepticId}`, { agentId: id(skepticAgent), paneId: "w1:p1" });

    const topicRes = await api(base, "POST", `/api/boards/${boardId}/topics`, { title: "Architecture" });
    const topicId = topicRes.data.id as string;

    // User message triggers flow.onUserBoardMessage.
    const msgRes = await api(base, "POST", `/api/board/topics/${topicId}/messages`, { text: "Should we use SQLite?" });
    expect(msgRes.status).toBe(200);
    const userMsgId = (msgRes.data.message as { id: string }).id;
    await new Promise((r) => setTimeout(r, 10));
    expect(flowCalls).toContain(`user:${topicId}:${userMsgId}:open`);

    // Open a request for skeptic (as W2 flow runner does) and test /api/act/board/context + reply.
    const round = reg.boards.createRound({ boardId, topicId, mode: "open", triggerMessageId: userMsgId, now: T0 + 10 });
    const req = reg.boards.openRequest({ boardId, topicId, roundId: round.id, seatId: skepticId, mode: "open", promptMessageId: userMsgId, now: T0 + 10 });

    const ctxRes = await api(base, "GET", `/api/act/board/context?actor=w1:p1`);
    expect(ctxRes.status).toBe(200);
    expect((ctxRes.data.openRequest as { id: string }).id).toBe(req.id);

    const replyRes = await api(base, "POST", "/api/act/board/reply", {
      actor: "w1:p1",
      topicId,
      requestId: req.id,
      text: "Yes, WAL mode fits single-node.",
      stance: "held",
    });
    expect(replyRes.status).toBe(200);
    const replyMsgId = (replyRes.data.message as { id: string }).id;
    await new Promise((r) => setTimeout(r, 10));
    expect(flowCalls).toContain(`reply:${topicId}:${replyMsgId}:${req.id}`);

    // Duplicate reply returns 409.
    const dupRes = await api(base, "POST", "/api/act/board/reply", {
      actor: "w1:p1",
      topicId,
      requestId: req.id,
      text: "duplicate",
    });
    expect(dupRes.status).toBe(409);

    // Side-chat summary endpoint.
    const sumRes = await api(base, "POST", "/api/act/board/summary", {
      actor: "w1:p1",
      topicId,
      text: "1:1 recap: verified WAL concurrency.",
    });
    expect(sumRes.status).toBe(200);
    expect((sumRes.data.message as { kind: string }).kind).toBe("summary");

    // Flow action routes: synthesize, start, revive, interrupt.
    const synthRes = await api(base, "POST", `/api/board/topics/${topicId}/synthesize`);
    expect(synthRes.status).toBe(200);
    expect(synthRes.data.kind).toBe("synthesis");
    const synthMsgId = synthRes.data.id as string;

    expect((await api(base, "POST", `/api/board/seats/${skepticId}/start`)).status).toBe(200);
    expect((await api(base, "POST", `/api/board/seats/${skepticId}/revive`)).status).toBe(200);
    expect((await api(base, "POST", `/api/board/topics/${topicId}/interrupt`)).status).toBe(200);

    // Hand-off: Send to Main (codex-app main -> queued 202) and Save as finding.
    const mainRes = await api(base, "POST", `/api/board/messages/${synthMsgId}/send-to-main`, {});
    expect(mainRes.status).toBe(202);
    expect(mainRes.data.outcome).toBe("queued");

    const idea1 = reg.addIdea(ws1.id, "SQLite WAL", "", "user", false);
    const ideaOther = reg.addIdea(ws2.id, "Other ws idea", "", "user", false);
    const findOk = await api(base, "POST", `/api/board/messages/${synthMsgId}/save-finding`, { ideaId: idea1.id });
    expect(findOk.status).toBe(200);
    expect(reg.latestFindings().get(idea1.id)?.text).toBe("Agree: A. Split: B.");

    const findCross = await api(base, "POST", `/api/board/messages/${synthMsgId}/save-finding`, { ideaId: ideaOther.id });
    expect(findCross.status).toBe(403);
  });
});
