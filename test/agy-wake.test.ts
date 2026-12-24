import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendMessage, type ActionContext } from "../server/actions.ts";
import { AgyWakeBroker, createAgyWakeSender, handleAgyWakeRoute } from "../server/agyWake.ts";
import { desktopInbox } from "../server/desktopTrial.ts";
import { localReviewDelivery } from "../server/localReviewDelivery.ts";
import { initializeMainExceptions, mainException } from "../server/mainExceptions.ts";
import { Registry } from "../server/registry.ts";
import { sendRouterMessage } from "../server/routerActions.ts";
import { checkAgyConversationIdle } from "../server/sources/agyApp.ts";
import { view } from "./helpers.ts";

interface SidecarModule {
  handleOffer(
    offer: unknown,
    runAgentApi?: (args: string[]) => Promise<boolean>,
  ): Promise<{ id: string | null; ok: boolean; reason: string }>;
  runSidecarLoop(opts?: Record<string, unknown>): Promise<void>;
  wakeMessageText(conversationId: string, messageId: number): string;
}

const sidecarPath = new URL("../sidecars/agy-wake/sidecar.mjs", import.meta.url).href;
const { handleOffer, runSidecarLoop, wakeMessageText } = (await import(sidecarPath)) as SidecarModule;

const CONV_ID = "12345678-1234-1234-1234-123456789abc";
const OTHER_CONV_ID = "abcdefab-1234-1234-1234-123456789abc";
const TOKEN = "t".repeat(48);

function createSummariesDb(dir: string) {
  const file = path.join(dir, "conversation_summaries.db");
  const db = new DatabaseSync(file);
  db.exec(`create table conversation_summaries (
    conversation_id text,
    title text,
    status text,
    source text,
    workspace_uris text,
    last_modified_time text,
    killed integer,
    nesting_depth integer,
    parent_conversation_id text,
    agent_name text,
    app_data_dir text,
    not_fully_idle integer
  )`);
  const insert = (overrides: Partial<{
    conversation_id: string;
    title: string;
    status: string;
    source: string;
    killed: number;
    nesting_depth: number;
    parent_conversation_id: string | null;
    app_data_dir: string;
    not_fully_idle: number;
  }> = {}) => {
    db.prepare(
      `insert into conversation_summaries values (?, ?, ?, ?, '[]', '2026-12-24T00:00:00Z', ?, ?, ?, '', ?, ?)`,
    ).run(
      overrides.conversation_id ?? CONV_ID,
      overrides.title ?? "Secret Chat Title",
      overrides.status ?? "CASCADE_RUN_STATUS_IDLE",
      overrides.source ?? "",
      overrides.killed ?? 0,
      overrides.nesting_depth ?? 0,
      overrides.parent_conversation_id === undefined ? "" : overrides.parent_conversation_id,
      overrides.app_data_dir ?? "antigravity",
      overrides.not_fully_idle ?? 0,
    );
  };
  return { file, db, insert };
}

function makeRegistry(dir: string) {
  return new Registry(path.join(dir, "registry.db"));
}

function setupAgents(reg: Registry, convId = CONV_ID) {
  const sender = view({ key: "claude-app:sender", source: "claude-app", kind: "claude", title: "Sender Title" });
  const target = view({
    key: `agy-app:${convId}`,
    source: "agy-app",
    kind: "agy",
    title: "Target Chat Title",
    status: "idle",
    app: { id: convId, model: null },
  });
  const map = reg.reconcile([sender, target], 1, true);
  const sView = { ...sender, id: map.get(sender.key)!.id };
  const tView = { ...target, id: map.get(target.key)!.id };
  return { sender: sView, target: tView, agents: [sView, tView] };
}

describe("checkAgyConversationIdle", () => {
  let dir = "";
  let db: DatabaseSync | null = null;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-wake-db-")));
  });

  afterEach(() => {
    db?.close();
    db = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("allows only an exact, idle, primary, non-killed Desktop conversation", () => {
    const s = createSummariesDb(dir);
    db = s.db;
    s.insert();
    expect(checkAgyConversationIdle(CONV_ID, s.file)).toEqual({ eligible: true });
    expect(checkAgyConversationIdle(OTHER_CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ status: "CASCADE_RUN_STATUS_RUNNING" });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ status: "CASCADE_RUN_STATUS_WAITING_FOR_USER" });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ source: "CORTEX_TRAJECTORY_SOURCE_CLI" });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ nesting_depth: 1, parent_conversation_id: OTHER_CONV_ID });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ killed: 1 });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ app_data_dir: "antigravity-cli" });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    s.db.exec("delete from conversation_summaries");
    s.insert({ not_fully_idle: 1 });
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);
  });

  it("sees a turn that is only in the -wal file and refuses when that file cannot be read", () => {
    const s = createSummariesDb(dir);
    db = s.db;
    s.db.exec("pragma journal_mode=wal");
    s.insert();
    s.db.exec("pragma wal_checkpoint(truncate)");
    s.db.exec("update conversation_summaries set status='CASCADE_RUN_STATUS_RUNNING'");
    expect(checkAgyConversationIdle(CONV_ID, s.file).eligible).toBe(false);

    // Main file alone says idle. Without -shm only the immutable open would work, and it must not be used.
    const alone = path.join(dir, "alone.db");
    fs.copyFileSync(s.file, alone);
    fs.chmodSync(dir, 0o500);
    try {
      expect(checkAgyConversationIdle(CONV_ID, alone).eligible).toBe(false);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});

describe("AgyWakeBroker and wakeAfterQueue", () => {
  let dir = "";
  let reg: Registry;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-wake-")));
    reg = makeRegistry(dir);
  });

  afterEach(() => {
    reg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function baseCtx(broker: AgyWakeBroker, agents: ReturnType<typeof setupAgents>["agents"], extra?: Partial<ActionContext>): ActionContext {
    return {
      registry: reg,
      agents,
      parentOf: new Map(),
      prompt: vi.fn(async () => {}),
      now: () => 1_000,
      sendAgyNotice: createAgyWakeSender({
        broker,
        registry: reg,
        checkIdle: () => ({ eligible: true }),
      }),
      ...extra,
    };
  }

  it("returns unavailable immediately with no sidecar and never saves offers for later", async () => {
    const broker = new AgyWakeBroker();
    const { sender, target, agents } = setupAgents(reg);
    const ctx = baseCtx(broker, agents, { wakeCoalesceMs: 600_000 });

    const res = await sendMessage(ctx, { from: sender.id, to: target.id, text: "hello" });
    expect(res).toMatchObject({ outcome: "queued", agyNotice: "unavailable" });
    expect(reg.inbox(target.id)).toHaveLength(1);

    // Connecting later must not receive the earlier offer.
    const poll = await broker.poll(undefined, 25);
    expect(poll).toBeNull();
    broker.close();
  });

  it("hands each offer out once to a connected sidecar and coalesces a second unread message", async () => {
    const broker = new AgyWakeBroker();
    const { sender, target, agents } = setupAgents(reg);
    let now = 1_000;
    const ctx = baseCtx(broker, agents, { wakeCoalesceMs: 600_000, now: () => now });

    const waiter = broker.poll(undefined, 2_000);
    const sendPromise = sendMessage(ctx, { from: sender.id, to: target.id, text: "secret payload 1" });

    const offer = await waiter;
    expect(offer).toMatchObject({ conversation: CONV_ID, message: expect.any(Number) });
    expect(JSON.stringify(offer)).not.toContain("secret payload");
    expect(JSON.stringify(offer)).not.toContain("Sender Title");
    expect(JSON.stringify(offer)).not.toContain("Target Chat Title");

    expect(broker.reportResult(offer!.id, true)).toBe(true);
    // Duplicate result is ignored.
    expect(broker.reportResult(offer!.id, false)).toBe(false);

    const first = await sendPromise;
    expect(first).toMatchObject({ outcome: "queued", agyNotice: "sent" });

    // Second waiter gets nothing; second unread message coalesces without a new offer.
    const secondWaiter = broker.poll(undefined, 30);
    now += 1_000;
    const second = await sendMessage(ctx, { from: sender.id, to: target.id, text: "second message" });
    expect(second.wakeCoalescedWith).toBe(first.id);
    expect(second.agyNotice).toBeUndefined();
    expect(await secondWaiter).toBeNull();

    // After pickup, a third message sends a new wake.
    reg.markRead([first.id, second.id]);
    const thirdWaiter = broker.poll(undefined, 2_000);
    const thirdPromise = sendMessage(ctx, { from: sender.id, to: target.id, text: "third message" });
    const thirdOffer = await thirdWaiter;
    expect(thirdOffer).toMatchObject({ conversation: CONV_ID, message: expect.any(Number) });
    broker.reportResult(thirdOffer!.id, true);
    expect(await thirdPromise).toMatchObject({ outcome: "queued", agyNotice: "sent" });
    broker.close();
  });

  it("does not offer when conversation is ineligible or message is already read", async () => {
    const broker = new AgyWakeBroker();
    const { sender, target, agents } = setupAgents(reg);
    const checkIdle = vi.fn(() => ({ eligible: false as const, reason: "conversation is not idle" }));
    const ctx = baseCtx(broker, agents, {
      wakeCoalesceMs: 600_000,
      sendAgyNotice: createAgyWakeSender({ broker, registry: reg, checkIdle }),
    });

    const w1 = broker.poll(undefined, 30);
    const busy = await sendMessage(ctx, { from: sender.id, to: target.id, text: "while busy" });
    expect(busy).toMatchObject({ outcome: "queued", agyNotice: "unavailable" });
    expect(await w1).toBeNull();
    expect(checkIdle).toHaveBeenCalledWith(CONV_ID);

    // Failed/unavailable attempt released the coalescing claim, so an already-read check runs cleanly next.
    const offerMock = vi.spyOn(broker, "offer");
    const w2 = broker.poll(undefined, 30);
    const queued = reg.logMessage({
      from_agent_id: sender.id,
      to_agent_id: target.id,
      text: "already read",
      sent_at: 1_000,
      via: "am",
      outcome: "queued",
      error: null,
    });
    reg.markRead([queued.id]);
    checkIdle.mockReturnValue({ eligible: true } as unknown as { eligible: false; reason: string });
    const readRes = await ctx.sendAgyNotice!(CONV_ID, queued.id);
    expect(readRes).toBe("unavailable");
    expect(offerMock).not.toHaveBeenCalled();
    expect(await w2).toBeNull();
    broker.close();
  });

  it("treats failed and lost results as unconfirmed, ignores late results, releases claim, and never retries", async () => {
    const broker = new AgyWakeBroker({ resultTimeoutMs: 40 });
    const { sender, target, agents } = setupAgents(reg);
    const ctx = baseCtx(broker, agents, { wakeCoalesceMs: 600_000 });

    // Failed result (ok: false)
    const w1 = broker.poll(undefined, 2_000);
    const p1 = sendMessage(ctx, { from: sender.id, to: target.id, text: "one" });
    const o1 = await w1;
    expect(broker.reportResult(o1!.id, false)).toBe(true);
    expect(await p1).toMatchObject({ outcome: "queued", agyNotice: "unconfirmed" });

    // Lost result (timeout -> unconfirmed, late ok ignored, never re-offered)
    const w2 = broker.poll(undefined, 2_000);
    const p2 = sendMessage(ctx, { from: sender.id, to: target.id, text: "two" });
    const o2 = await w2;
    expect(await p2).toMatchObject({ outcome: "queued", agyNotice: "unconfirmed" });
    expect(broker.reportResult(o2!.id, true)).toBe(false);

    // No duplicate hand-out on a subsequent poll.
    expect(await broker.poll(undefined, 30)).toBeNull();
    broker.close();
  });
});

describe("sidecar validation, fixed text, and HTTP loop", () => {
  it("validates IDs, emits one fixed pointer sentence without sender content, and never uses shell", async () => {
    const runAgentApi = vi.fn(async () => true);

    for (const bad of [
      null,
      { id: "", conversation: CONV_ID, message: 1 },
      { id: "o1", conversation: "not-a-uuid", message: 1 },
      { id: "o1", conversation: CONV_ID.toUpperCase(), message: 1 },
      { id: "o1", conversation: `${CONV_ID};rm -rf /`, message: 1 },
      { id: "o1", conversation: CONV_ID, message: 0 },
      { id: "o1", conversation: CONV_ID, message: -5 },
      { id: "o1", conversation: CONV_ID, message: 1.5 },
      { id: "o1", conversation: CONV_ID, message: "7" },
    ]) {
      const res = await handleOffer(bad, runAgentApi);
      expect(res.ok).toBe(false);
    }
    expect(runAgentApi).not.toHaveBeenCalled();

    const good = await handleOffer(
      { id: "offer-1", conversation: CONV_ID, message: 42, text: "SECRET", sender: "ALICE", title: "PRIVATE" },
      runAgentApi,
    );
    expect(good).toEqual({ id: "offer-1", ok: true, reason: "queued" });
    expect(runAgentApi).toHaveBeenCalledTimes(1);
    const args = (runAgentApi.mock.calls[0] as unknown as [string[]])[0];
    expect(args).toEqual(["send-message", "--title=Agent Manager", CONV_ID, wakeMessageText(CONV_ID, 42)]);
    expect(args).not.toContain("--as-user");
    const joined = args.join(" ");
    expect(joined).toContain("Inbox message #42 is waiting");
    expect(joined).toContain("inbox-hook.mjs --read " + CONV_ID);
    expect(joined).not.toContain("SECRET");
    expect(joined).not.toContain("ALICE");
    expect(joined).not.toContain("PRIVATE");
  });

  it("enforces bearer header on poll/result routes, reconnects, and logs no token", async () => {
    const broker = new AgyWakeBroker({ pollTimeoutMs: 5_000, resultTimeoutMs: 2_000 });
    const logs: string[] = [];
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const readJson = () =>
        new Promise<unknown>((resolve, reject) => {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
            } catch (err) {
              reject(err);
            }
          });
          req.on("error", reject);
        });
      const sendJson = (r: http.ServerResponse, status: number, body: unknown) => {
        r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      };
      const handled = await handleAgyWakeRoute({ broker, token: TOKEN, readJson, sendJson }, req, res, url, req.method ?? "GET");
      if (!handled) sendJson(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const ac = new AbortController();

    try {
      // Missing token and query-param token must both be rejected with 401.
      const r1 = await fetch(`http://127.0.0.1:${port}/api/agy-wake/poll`);
      expect(r1.status).toBe(401);
      const r2 = await fetch(`http://127.0.0.1:${port}/api/agy-wake/poll?token=${TOKEN}`);
      expect(r2.status).toBe(401);

      const seen: string[][] = [];
      const loopPromise = runSidecarLoop({
        port,
        signal: ac.signal,
        readToken: () => TOKEN,
        minBackoffMs: 20,
        maxBackoffMs: 60,
        log: (line: string) => logs.push(line),
        runAgentApi: async (args: string[]) => {
          seen.push(args);
          return true;
        },
      });

      // Wait until the sidecar poll is registered.
      const deadline = Date.now() + 2_000;
      while (!broker.hasWaiter() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(broker.hasWaiter()).toBe(true);

      expect(await broker.offer(CONV_ID, 7)).toBe("sent");
      expect(seen).toHaveLength(1);
      expect(seen[0]![2]).toBe(CONV_ID);
      expect(logs.join("\n")).not.toContain(TOKEN);

      ac.abort();
      broker.close();
      await loopPromise;
    } finally {
      broker.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("agy wake failure paths", () => {
  const readJson = async (req: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  };
  const sendJson = (r: http.ServerResponse, status: number, body: unknown) => {
    r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  async function serve(handler: http.RequestListener): Promise<{ port: number; stop: () => Promise<void> }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      port: (server.address() as { port: number }).port,
      stop: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
  }

  it("rejects bad result calls and forgets a poll whose client left", async () => {
    const broker = new AgyWakeBroker({ pollTimeoutMs: 5_000, resultTimeoutMs: 2_000 });
    const { port, stop } = await serve((req, res) => {
      void handleAgyWakeRoute({ broker, token: TOKEN, readJson, sendJson }, req, res, new URL(req.url!, "http://x"), req.method!);
    });
    const auth = { authorization: `Bearer ${TOKEN}` };
    const json = { ...auth, "content-type": "application/json" };
    const result = (init: RequestInit) => fetch(`http://127.0.0.1:${port}/api/agy-wake/result`, init).then((r) => r.status);
    try {
      const body = JSON.stringify({ id: "gone", ok: true });
      expect(await result({ method: "POST", headers: { "content-type": "application/json" }, body })).toBe(401);
      expect(await result({ headers: auth })).toBe(405);
      expect(await result({ method: "POST", headers: { ...auth, "content-type": "text/plain" }, body })).toBe(415);
      expect(await result({ method: "POST", headers: json, body: "{" })).toBe(400);
      expect(await result({ method: "POST", headers: json, body: JSON.stringify({ id: "gone" }) })).toBe(400);
      expect(await result({ method: "POST", headers: json, body })).toBe(404);

      const ac = new AbortController();
      const poll = fetch(`http://127.0.0.1:${port}/api/agy-wake/poll`, { headers: auth, signal: ac.signal }).catch(() => null);
      await vi.waitFor(() => expect(broker.hasWaiter()).toBe(true));
      ac.abort();
      await poll;
      await vi.waitFor(() => expect(broker.hasWaiter()).toBe(false));

      // A response that closed before the route ran never becomes a waiter.
      const closed = { destroyed: true, writableEnded: false } as http.ServerResponse;
      const req = { headers: auth } as unknown as http.IncomingMessage;
      expect(await handleAgyWakeRoute({ broker, token: TOKEN, readJson, sendJson }, req, closed, new URL("http://x/api/agy-wake/poll"), "GET")).toBe(true);
      expect(broker.hasWaiter()).toBe(false);
    } finally {
      broker.close();
      await stop();
    }
  });

  it("settles open polls and offers when the broker closes", async () => {
    const broker = new AgyWakeBroker();
    const first = broker.poll();
    const offered = broker.offer(CONV_ID, 1);
    expect(await first).toMatchObject({ conversation: CONV_ID, message: 1 });
    const second = broker.poll();
    broker.close();
    expect(await offered).toBe("unconfirmed");
    expect(await second).toBeNull();
    expect(await broker.offer(CONV_ID, 2)).toBe("unavailable");
  });

  it("reports a failed agentapi call, logs a refused report and keeps polling after errors", async () => {
    const offer = { id: "o1", conversation: CONV_ID, message: 3 };
    expect(await handleOffer(offer, async () => false)).toMatchObject({ id: "o1", ok: false });
    expect(await handleOffer(offer, async () => { throw Error("no agentapi"); })).toMatchObject({ id: "o1", ok: false });

    const ac = new AbortController();
    const logs: string[] = [];
    const reports: unknown[] = [];
    let polls = 0;
    const { port, stop } = await serve(async (req, res) => {
      if (req.url === "/api/agy-wake/result") {
        reports.push(await readJson(req));
        sendJson(res, 404, {});
      } else if (++polls === 1) sendJson(res, 500, {});
      else if (polls === 2) sendJson(res, 200, offer);
      else { ac.abort(); res.end(); }
    });
    try {
      await runSidecarLoop({
        port, signal: ac.signal, readToken: () => TOKEN, minBackoffMs: 5, maxBackoffMs: 10,
        log: (line: string) => logs.push(line), runAgentApi: async () => false,
      });
    } finally {
      await stop();
    }
    expect(polls).toBe(3);
    expect(reports).toEqual([{ id: "o1", ok: false }]);
    expect(logs).toEqual([
      expect.stringContaining("poll returned HTTP 500"),
      expect.stringContaining("agentapi failed"),
      expect.stringContaining("wake result returned HTTP 404"),
    ]);
  });
});

describe("agy wake malformed offers", () => {
  it("backs off when the server returns an unusable offer", async () => {
    const ac = new AbortController();
    const times: number[] = [];
    const server = http.createServer((_req, res) => {
      times.push(performance.now());
      if (times.length === 4) ac.abort();
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const runAgentApi = vi.fn(async () => true);
    try {
      await runSidecarLoop({
        port: (server.address() as { port: number }).port,
        signal: ac.signal, readToken: () => TOKEN, minBackoffMs: 20, maxBackoffMs: 40, log: () => {}, runAgentApi,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(times).toHaveLength(4);
    // Pauses of 20, 40 and 40 ms, less timer rounding.
    expect(times[3]! - times[0]!).toBeGreaterThan(90);
    expect(runAgentApi).not.toHaveBeenCalled();
  });
});

describe("desktopTrial, mainExceptions, and routerActions integration", () => {
  let dir = "";
  let reg: Registry;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-paths-")));
    reg = makeRegistry(dir);
  });

  afterEach(() => {
    reg.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("wakes agy-app on wake-requested Idea delivery and keeps quiet deliveries quiet", async () => {
    const { target, agents } = setupAgents(reg);
    const sendAgyNotice = vi.fn(async () => "sent" as const);
    const inbox = desktopInbox(() => ({
      agents,
      registry: reg,
      parentOf: new Map(),
      prompt: async () => {},
      sendAgyNotice,
      now: () => 1_000,
    }));
    const owner = { workstream: "ws", agent: target.id, idea: "idea", threadId: `agy:${CONV_ID}`, generation: 1 };

    expect(await inbox(owner, { kind: "quiet" }, () => true, false)).toBe(true);
    expect(sendAgyNotice).not.toHaveBeenCalled();

    expect(await inbox(owner, { kind: "wake" }, () => true, true)).toBe(true);
    expect(sendAgyNotice).toHaveBeenCalledTimes(1);
    expect(sendAgyNotice).toHaveBeenCalledWith(CONV_ID, expect.any(Number));
  });

  it("reports an uncertain Idea wake, accepts an unavailable one and drops a stale owner", async () => {
    const { target, agents } = setupAgents(reg);
    const sendAgyNotice = vi.fn<(id: string, n: number) => Promise<"sent" | "unconfirmed" | "unavailable">>();
    const inbox = desktopInbox(() => ({
      agents, registry: reg, parentOf: new Map(), prompt: async () => {}, sendAgyNotice, now: () => 1_000,
    }));
    const owner = { workstream: "ws", agent: target.id, idea: "idea", threadId: `agy:${CONV_ID}`, generation: 1 };

    sendAgyNotice.mockResolvedValueOnce("unconfirmed");
    expect(await inbox(owner, { n: 1 }, () => true, true)).toBe(false);
    sendAgyNotice.mockRejectedValueOnce(Error("lost"));
    expect(await inbox(owner, { n: 2 }, () => true, true)).toBe(false);
    sendAgyNotice.mockResolvedValueOnce("unavailable");
    expect(await inbox(owner, { n: 3 }, () => true, true)).toBe(true);
    expect(sendAgyNotice).toHaveBeenCalledTimes(3);

    // The owner changes once the row is stored: no wake, and the row stays.
    const before = reg.inbox(target.id).length;
    expect(await inbox(owner, { n: 4 }, () => reg.inbox(target.id).length === before, true)).toBe(true);
    expect(sendAgyNotice).toHaveBeenCalledTimes(3);
    expect(reg.inbox(target.id)).toHaveLength(before + 1);
  });

  it("wakes agy-app for a review report only while the destination is unchanged", async () => {
    const { target, agents } = setupAgents(reg);
    const ws = reg.createWorkstream("AM", target.id);
    const stream = { id: ws.id, name: ws.name, mainId: target.id, threadIds: [target.id] };
    const sendAgyNotice = vi.fn(async () => "sent" as const);
    let allowed = true;
    const send = localReviewDelivery({
      context: () => ({ registry: reg, agents, parentOf: new Map(), prompt: async () => {}, sendAgyNotice, workstreams: [stream], now: () => 3_000 }),
      app: () => allowed,
    } as unknown as Parameters<typeof localReviewDelivery>[0]);
    const deliver = (text: string, guard = () => {}) =>
      (send as unknown as (ws: unknown, target: unknown, text: string, guard: () => void) => Promise<string>)(stream, target, text, guard);
    expect(await deliver("[notice-pr-1] report")).toBe("delivered");
    expect(sendAgyNotice).toHaveBeenCalledTimes(1);
    allowed = false;
    expect(await deliver("[notice-pr-2] report")).toBe("held");
    expect(sendAgyNotice).toHaveBeenCalledTimes(1);
  });

  it("wakes agy-app Main on mainException and maps router delivery states", async () => {
    const { target, agents } = setupAgents(reg);
    const ws = reg.createWorkstream("AM", target.id);
    initializeMainExceptions(reg.getDatabase());
    const sendAgyNotice = vi.fn(async () => "sent" as const);
    const ctx: ActionContext = {
      registry: reg,
      agents,
      parentOf: new Map(),
      prompt: async () => {},
      sendAgyNotice,
      workstreams: [{ id: ws.id, name: ws.name, mainId: target.id, threadIds: [target.id] }],
      now: () => 2_000,
    };

    const exc = await mainException(
      ctx,
      { workstream: ws.id, permits: (w, a, t) => w === ws.id && a === target.id && t === CONV_ID },
      { kind: "blocked", id: "job-1" },
    );
    expect(exc).toMatchObject({ status: "recorded", wake: "sent" });
    expect(sendAgyNotice).toHaveBeenCalledTimes(1);

    const routerRes = await sendRouterMessage(
      { ...ctx, ideas: [] },
      {
        draftId: "draft-agy-1",
        text: "hello from web",
        targetAgentId: target.id,
        expectedWorkstreamId: ws.id,
        mode: "send",
      },
    );
    expect(routerRes.deliveryState).toBe("notice_attempted");

    sendAgyNotice.mockResolvedValueOnce("unavailable" as unknown as "sent");
    const routerQueued = await sendRouterMessage(
      { ...ctx, ideas: [] },
      {
        draftId: "draft-agy-2",
        text: "hello when offline",
        targetAgentId: target.id,
        expectedWorkstreamId: ws.id,
        mode: "send",
      },
    );
    expect(routerQueued.deliveryState).toBe("queued");

    sendAgyNotice.mockResolvedValueOnce("unconfirmed" as unknown as "sent");
    const routerUncertain = await sendRouterMessage(
      { ...ctx, ideas: [] },
      {
        draftId: "draft-agy-3",
        text: "hello when lost",
        targetAgentId: target.id,
        expectedWorkstreamId: ws.id,
        mode: "send",
      },
    );
    expect(routerUncertain.deliveryState).toBe("uncertain");
  });
});
