import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentView, NotificationStatusView, ProviderUsage, Snapshot, WorkstreamView } from "../shared/types.ts";
import { Registry } from "../server/registry.ts";
import {
  buildNotificationNavigateUrl,
  loadNotificationConfig,
  NotificationDispatcher,
  redactSecrets,
  type ExecFileLike,
} from "../server/notificationDispatcher.ts";
import { handleNotificationRoute } from "../server/notificationRoutes.ts";
import { readNotificationDeliveries, readNotificationStatus } from "../web/src/api.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m3-notif-"));
  tempDirs.push(dir);
  return path.join(dir, "registry.db");
}

interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyJson: unknown;
}

async function startFakeServer(
  handler?: (req: CapturedHttpRequest, res: http.ServerResponse, count: number) => void,
): Promise<{ url: string; requests: CapturedHttpRequest[]; close: () => Promise<void> }> {
  const requests: CapturedHttpRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let bodyJson: unknown = null;
      try {
        bodyJson = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        bodyJson = null;
      }
      const captured: CapturedHttpRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        bodyText,
        bodyJson,
      };
      requests.push(captured);
      if (handler) {
        handler(captured, res, requests.length);
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  openServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind local fake server");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function makeAgent(overrides: Partial<AgentView> & { id: string; key: string }): AgentView {
  return {
    source: "herdr",
    kind: "claude",
    title: "Worker Title",
    status: "idle",
    projects: ["/Users/alice/secret-repo"],
    lastActivityAt: 1_700_000_000_000,
    role: "executor",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...overrides,
  };
}

function makeSnapshot(opts: {
  wsName?: string;
  workerStatus?: "idle" | "working" | "blocked";
  workerLabel?: string;
  workerId?: string;
  worker2Blocked?: boolean;
  orchStatus?: "idle" | "blocked" | "stopped";
  usage?: ProviderUsage[];
} = {}): Snapshot {
  const wsId = "11111111-1111-4111-8111-111111111111";
  const orchId = "22222222-2222-4222-8222-222222222222";
  const workerId = opts.workerId ?? "33333333-3333-4333-8333-333333333333";
  const worker2Id = "44444444-4444-4444-8444-444444444444";

  const ws: WorkstreamView = {
    id: wsId,
    name: opts.wsName ?? "Secret Project Phoenix",
    mainId: null,
    threadIds: [],
    coordinatorId: orchId,
  };

  const orchStopped = opts.orchStatus === "stopped";
  const orch = makeAgent({
    id: orchId,
    key: "claude:orch-sess-1",
    title: "Phoenix Coordinator",
    status: orchStopped ? "stopped" : (opts.orchStatus ?? "idle"),
    role: "coordinator",
    ...(orchStopped
      ? { stopped: { paneId: "w1:p0", agentSession: "orch-sess-1", stoppedAt: 1_700_000_000_000 } }
      : {
          herdr: {
            paneId: "w1:p0",
            workspaceId: "w1",
            tabId: "t0",
            name: "orch",
            focused: false,
            agentSession: "orch-sess-1",
          },
        }),
  });

  const worker = makeAgent({
    id: workerId,
    key: `claude:worker-sess-${workerId.slice(0, 4)}`,
    title: "Payroll DB Migration",
    status: opts.workerStatus ?? "idle",
    ideaId: wsId,
    ideaLabel: opts.workerLabel ?? "payroll-export",
    herdr: {
      paneId: "w1:p1",
      workspaceId: "w1",
      tabId: "t1",
      name: "worker-1",
      focused: false,
      agentSession: `worker-sess-${workerId.slice(0, 4)}`,
    },
  });

  const agents: AgentView[] = [orch, worker];
  if (opts.worker2Blocked) {
    agents.push(
      makeAgent({
        id: worker2Id,
        key: "codex:worker-sess-2",
        kind: "codex",
        title: "Second Sensitive Worker",
        status: "blocked",
        ideaId: wsId,
        ideaLabel: "billing-sync",
        herdr: {
          paneId: "w1:p2",
          workspaceId: "w1",
          tabId: "t1",
          name: "worker-2",
          focused: false,
          agentSession: "worker-sess-2",
        },
      }),
    );
  }

  return {
    generatedAt: 1_700_000_000_000,
    agents,
    health: [{ source: "herdr", ok: true, error: null, count: agents.length }],
    workstreams: [ws],
    ideas: [],
    usage: opts.usage ?? [],
  };
}

function invokeRoute(
  dispatcher: NotificationDispatcher,
  method: string,
  rawUrl: string,
): { handled: boolean; status: number; body: unknown } {
  let status = 0;
  let body: unknown = null;
  const fakeReq = { method, url: rawUrl, headers: {} } as unknown as http.IncomingMessage;
  const fakeRes = {} as unknown as http.ServerResponse;
  const handled = handleNotificationRoute(
    {
      getStatus: () => dispatcher.getStatus(),
      listDeliveries: (opts) => dispatcher.listDeliveries(opts),
      sendJson: (_res, s, b) => {
        status = s;
        body = b;
      },
    },
    fakeReq,
    fakeRes,
    new URL(rawUrl, "http://127.0.0.1:7777"),
    method,
  );
  return { handled, status, body };
}

afterEach(async () => {
  setRuntimeFixtureForTest(null);
  vi.restoreAllMocks();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("M3 additive notification_deliveries table and registry permissions", () => {
  it("adds notification_deliveries cleanly, preserves existing rows across restart, and keeps 0600 perms", () => {
    const file = tempDb();
    const reg1 = new Registry(file);
    const ws = reg1.createWorkstream("Preserved Stream", null);
    const idea = reg1.addIdea(ws.id, "Preserved Idea", "desc", "user", false);

    const tables = (
      reg1.getDatabase().prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(tables).toContain("notification_deliveries");
    expect(tables).toContain("workstreams");
    expect(tables).toContain("ideas");
    expect(tables).toContain("todos");

    const mode = fs.statSync(file).mode & 0o777;
    expect(mode).toBe(0o600);

    reg1.notifications.ensureActiveEpisode({
      episodeId: "ep_persist_1",
      episodeKey: "worker_blocked:agent-1",
      eventRef: "ev_persist00001",
      kind: "worker_blocked",
      channel: "webhook",
      summary: "Agent Manager alert: Worker needs approval [ev_persist00001]",
      navigateUrl: "http://127.0.0.1:7777/?focusEvent=ev_persist00001",
      now: 1000,
    });
    reg1.close();

    const reg2 = new Registry(file);
    expect(reg2.getWorkstream(ws.id)?.name).toBe("Preserved Stream");
    expect(reg2.getIdea(idea.id)?.name).toBe("Preserved Idea");
    const active = reg2.notifications.findActive("worker_blocked:agent-1", "webhook");
    expect(active?.episode_id).toBe("ep_persist_1");
    expect(active?.event_ref).toBe("ev_persist00001");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    reg2.close();
  });
});

describe("M3 disabled-by-default guarantee", () => {
  it("ships Telegram, webhook, and macOS all OFF by default and makes zero fetch/spawn calls", async () => {
    const reg = new Registry(":memory:");
    const fetchSpy = vi.fn();
    const execSpy = vi.fn();

    // Case 1: completely empty environment
    const d1 = new NotificationDispatcher({
      store: reg.notifications,
      env: {},
      platform: "darwin",
      fetchImpl: fetchSpy as unknown as typeof fetch,
      execFileImpl: execSpy as unknown as ExecFileLike,
    });
    const status1 = d1.getStatus(1000);
    expect(status1.enabled).toBe(false);
    expect(status1.privacy).toEqual({
      pushEnabled: false,
      includeTitles: false,
      redactedByDefault: true,
      clickAction: "navigate_only",
    });
    expect(status1.channels.every((c) => c.enabled === false)).toBe(true);
    await d1.syncNow(makeSnapshot({ workerStatus: "blocked", orchStatus: "stopped" }), undefined, 1000);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();
    expect(reg.notifications.counts().total).toBe(0);

    // Case 2: credentials configured, but AM_PUSH_ENABLED / channel opt-in NOT set -> STILL OFF!
    const d2 = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_TELEGRAM_TOKEN: "123456:SUPER_SECRET_BOT_TOKEN",
        AM_TELEGRAM_CHAT: "999888777",
        AM_WEBHOOK_URL: "http://127.0.0.1:9999/hook",
      },
      platform: "darwin",
      fetchImpl: fetchSpy as unknown as typeof fetch,
      execFileImpl: execSpy as unknown as ExecFileLike,
    });
    const status2 = d2.getStatus(2000);
    expect(status2.enabled).toBe(false);
    expect(status2.channels.every((c) => c.enabled === false)).toBe(true);
    // Secrets never echoed even when configured
    const serialized = JSON.stringify(status2);
    expect(serialized).not.toContain("SUPER_SECRET_BOT_TOKEN");
    expect(serialized).not.toContain("999888777");
    expect(serialized).not.toContain("127.0.0.1:9999");

    await d2.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 2000);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(execSpy).not.toHaveBeenCalled();

    // Case 3: AM_PUSH_ENABLED=1 WITHOUT channel-specific opt-in -> STILL OFF!
    const cfg3 = loadNotificationConfig(
      {
        AM_PUSH_ENABLED: "1",
        AM_TELEGRAM_TOKEN: "123456:SECRET",
        AM_TELEGRAM_CHAT: "999",
        AM_WEBHOOK_URL: "http://127.0.0.1:9999/hook",
      },
      "darwin",
    );
    expect(cfg3.telegram.enabled).toBe(false);
    expect(cfg3.webhook.enabled).toBe(false);
    expect(cfg3.macos.enabled).toBe(false);

    // Case 4: channel opt-in WITHOUT AM_PUSH_ENABLED=1 -> STILL OFF!
    const cfg4 = loadNotificationConfig(
      {
        AM_TELEGRAM_ENABLED: "1",
        AM_TELEGRAM_TOKEN: "123456:SECRET",
        AM_TELEGRAM_CHAT: "999",
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: "http://127.0.0.1:9999/hook",
      },
      "darwin",
    );
    expect(cfg4.telegram.enabled).toBe(false);
    expect(cfg4.webhook.enabled).toBe(false);

    reg.close();
  });
});

describe("M3 opt-in Telegram & webhook delivery with privacy boundary (local fake HTTP servers)", () => {
  it("redacts titles by default, uses opaque eventRef and navigation-only URL, and signs webhooks", async () => {
    const fakeTg = await startFakeServer();
    const fakeWh = await startFakeServer();
    const reg = new Registry(":memory:");

    const tgToken = "123456789:AAFakeSecretTelegramToken_XYZ";
    const tgChat = "-1001234567890";
    const whSecret = "super-secret-hmac-key-42";

    const dispatcher = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_TELEGRAM_ENABLED: "1",
        AM_TELEGRAM_TOKEN: tgToken,
        AM_TELEGRAM_CHAT: tgChat,
        AM_TELEGRAM_API_BASE: fakeTg.url,
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${fakeWh.url}/notify`,
        AM_WEBHOOK_SECRET: whSecret,
        AM_PUSH_COOLDOWN_MS: "0",
      },
      platform: "darwin",
      uiBaseUrl: "http://127.0.0.1:7777",
    });

    const snap = makeSnapshot({
      wsName: "Top Secret M&A Deal",
      workerStatus: "blocked",
      workerLabel: "confidential-audit",
      usage: [
        {
          provider: "claude",
          plan: "max",
          windows: [],
          updatedAt: 1_700_000_000_000,
          stale: false,
          headroom: null,
          note: null,
          authError: "claude: Bearer sk-secret-leak-token expired at /Users/alice/private",
        },
      ],
    });

    await dispatcher.syncNow(snap, undefined, 10_000);

    expect(fakeTg.requests).toHaveLength(2);
    expect(fakeWh.requests).toHaveLength(2);

    // Verify Telegram endpoint & minimal redacted body
    const tgReq = fakeTg.requests[0]!;
    expect(tgReq.url).toBe(`/bot${tgToken}/sendMessage`);
    const tgBody = tgReq.bodyJson as { chat_id: string; text: string; disable_web_page_preview: boolean };
    expect(tgBody.chat_id).toBe(tgChat);
    expect(tgBody.disable_web_page_preview).toBe(true);
    expect(tgBody.text).toMatch(/\[ev_[0-9a-f]{12}\]/);
    expect(tgBody.text).toContain("http://127.0.0.1:7777/?focusEvent=ev_");

    // Privacy boundary: sensitive titles, labels, paths, and raw pane auth errors MUST NOT appear
    for (const req of [...fakeTg.requests, ...fakeWh.requests]) {
      expect(req.bodyText).not.toContain("Top Secret M&A Deal");
      expect(req.bodyText).not.toContain("confidential-audit");
      expect(req.bodyText).not.toContain("Payroll DB Migration");
      expect(req.bodyText).not.toContain("sk-secret-leak-token");
      expect(req.bodyText).not.toContain("/Users/alice/private");
      expect(req.bodyText).not.toContain("33333333-3333-4333-8333-333333333333");
      expect(req.bodyText).not.toContain(tgToken);
      expect(req.bodyText).not.toContain(whSecret);
    }

    // Verify Webhook JSON shape, HMAC signature, and navigation-only URL
    const whReq = fakeWh.requests[0]!;
    const whBody = whReq.bodyJson as Record<string, unknown>;
    expect(whBody.version).toBe(1);
    expect(whBody.type).toBe("alert");
    expect(whBody.redacted).toBe(true);
    expect(whBody.clickAction).toBe("navigate_only");
    expect(String(whBody.eventRef)).toMatch(/^ev_[0-9a-f]{12}$/);
    const expectedSig = `sha256=${crypto.createHmac("sha256", whSecret).update(whReq.bodyText).digest("hex")}`;
    expect(whReq.headers["x-agent-manager-signature"]).toBe(expectedSig);

    // Navigation URL is strictly read-only (never approval/prompt/inbox/token)
    const navUrl = new URL(String(whBody.navigateUrl));
    expect(navUrl.pathname).toBe("/");
    expect([...navUrl.searchParams.keys()]).toEqual(["focusEvent"]);
    expect(navUrl.href).not.toContain("/api/");
    expect(navUrl.href).not.toContain("token=");

    // Multi-channel delivery for the same episode shares one episodeId and eventRef
    const deliveries = dispatcher.listDeliveries().deliveries;
    const workerDeliveries = deliveries.filter((d) => d.kind === "worker_blocked");
    expect(workerDeliveries).toHaveLength(2);
    expect(workerDeliveries[0]!.episodeId).toBe(workerDeliveries[1]!.episodeId);
    expect(workerDeliveries[0]!.eventRef).toBe(workerDeliveries[1]!.eventRef);

    // Status & delivery endpoints never leak tokens or secrets
    const statusText = JSON.stringify(dispatcher.getStatus(10_000));
    const deliveriesText = JSON.stringify(dispatcher.listDeliveries());
    for (const text of [statusText, deliveriesText]) {
      expect(text).not.toContain(tgToken);
      expect(text).not.toContain(tgChat);
      expect(text).not.toContain(whSecret);
      expect(text).not.toContain(fakeWh.url);
    }

    reg.close();
  });

  it("includes sanitized titles ONLY when AM_PUSH_INCLUDE_TITLES=1 is explicitly opted in", async () => {
    const fakeWh = await startFakeServer();
    const reg = new Registry(":memory:");

    const dispatcher = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${fakeWh.url}/hook`,
        AM_PUSH_INCLUDE_TITLES: "1",
        AM_PUSH_COOLDOWN_MS: "0",
      },
    });

    await dispatcher.syncNow(
      makeSnapshot({ wsName: "Research Alpha", workerStatus: "blocked", workerLabel: "eval-runner" }),
      undefined,
      10_000,
    );

    expect(fakeWh.requests).toHaveLength(1);
    const body = fakeWh.requests[0]!.bodyJson as { summary: string; redacted: boolean };
    expect(body.redacted).toBe(false);
    expect(body.summary).toContain("Research Alpha / eval-runner");
    expect(dispatcher.getStatus(10_000).privacy.includeTitles).toBe(true);

    reg.close();
  });

  it("redacts tokens and webhook URLs from stored errors and status output", async () => {
    const tgToken = "987654:SecretBotTokenValue_ABC123";
    const whSecret = "wh-secret-999";
    const fakeTg = await startFakeServer((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end(`Unauthorized for bot${tgToken} Bearer my-secret-bearer`);
    });
    const reg = new Registry(":memory:");

    const dispatcher = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_TELEGRAM_ENABLED: "1",
        AM_TELEGRAM_TOKEN: tgToken,
        AM_TELEGRAM_CHAT: "555666",
        AM_TELEGRAM_API_BASE: fakeTg.url,
        AM_WEBHOOK_SECRET: whSecret,
      },
    });

    await dispatcher.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 5000);

    const status = dispatcher.getStatus(5000);
    const deliveries = dispatcher.listDeliveries();
    const combined = JSON.stringify({ status, deliveries });
    expect(combined).not.toContain(tgToken);
    expect(combined).not.toContain("my-secret-bearer");
    expect(combined).toContain("[REDACTED]");
    // 401 is non-retryable -> marked failed immediately
    expect(deliveries.deliveries[0]!.status).toBe("failed");
    expect(deliveries.deliveries[0]!.nextRetryAt).toBeNull();

    // Direct redactSecrets check
    const scrubbed = redactSecrets(
      `failed https://user:pass@example.com/hook?token=abc123&key=xyz ${whSecret}`,
      [whSecret],
    );
    expect(scrubbed).not.toContain("pass");
    expect(scrubbed).not.toContain("abc123");
    expect(scrubbed).not.toContain("xyz");
    expect(scrubbed).not.toContain(whSecret);

    reg.close();
  });
});

describe("M3 deduplication, restart persistence, bounded retry/backoff, cooldown, and recovery", () => {
  it("deduplicates across refreshes AND SQLite restarts, then sends recovery notice on clear", async () => {
    const fakeWh = await startFakeServer();
    const file = tempDb();
    const env: NodeJS.ProcessEnv = {
      AM_PUSH_ENABLED: "1",
      AM_WEBHOOK_ENABLED: "1",
      AM_WEBHOOK_URL: `${fakeWh.url}/hook`,
      AM_PUSH_COOLDOWN_MS: "0",
    };

    const blockedSnap = makeSnapshot({ workerStatus: "blocked" });
    const clearedSnap = makeSnapshot({ workerStatus: "idle" });

    // Session 1: initial alert + repeated refreshes -> exactly 1 delivery
    const reg1 = new Registry(file);
    const d1 = new NotificationDispatcher({ store: reg1.notifications, env });
    await d1.syncNow(blockedSnap, undefined, 10_000);
    await d1.syncNow(blockedSnap, undefined, 15_000);
    await d1.syncNow(blockedSnap, undefined, 20_000);
    expect(fakeWh.requests).toHaveLength(1);
    const firstEventRef = (fakeWh.requests[0]!.bodyJson as { eventRef: string }).eventRef;
    reg1.close();

    // Session 2 (simulated server restart): same blocked alert -> strictly deduplicated (still 1 delivery!)
    const reg2 = new Registry(file);
    const d2 = new NotificationDispatcher({ store: reg2.notifications, env });
    await d2.syncNow(blockedSnap, undefined, 25_000);
    expect(fakeWh.requests).toHaveLength(1);

    // Alert clears -> sends recovery notice with matching eventRef and marks row recovered
    await d2.syncNow(clearedSnap, undefined, 30_000);
    expect(fakeWh.requests).toHaveLength(2);
    const recPayload = fakeWh.requests[1]!.bodyJson as { type: string; eventRef: string; summary: string };
    expect(recPayload.type).toBe("recovery");
    expect(recPayload.eventRef).toBe(firstEventRef);
    expect(recPayload.summary).toContain("resolved");

    const afterClear = d2.listDeliveries().deliveries;
    expect(afterClear).toHaveLength(1);
    expect(afterClear[0]!.status).toBe("recovered");
    expect(afterClear[0]!.active).toBe(false);
    expect(afterClear[0]!.recoveredAt).toBe(30_000);

    // Subsequent refreshes while cleared send nothing
    await d2.syncNow(clearedSnap, undefined, 35_000);
    expect(fakeWh.requests).toHaveLength(2);

    // Worker blocks AGAIN later -> brand new episode + new eventRef delivered!
    await d2.syncNow(blockedSnap, undefined, 40_000);
    expect(fakeWh.requests).toHaveLength(3);
    const secondEventRef = (fakeWh.requests[2]!.bodyJson as { eventRef: string }).eventRef;
    expect(secondEventRef).not.toBe(firstEventRef);
    expect(d2.listDeliveries().total).toBe(2);

    reg2.close();
  });

  it("retries transiently failing deliveries with exponential backoff and caps at maxAttempts", async () => {
    let failCount = 2;
    const fakeWh = await startFakeServer((_req, res) => {
      if (failCount > 0) {
        failCount -= 1;
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("temporarily unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const file = tempDb();
    const env: NodeJS.ProcessEnv = {
      AM_PUSH_ENABLED: "1",
      AM_WEBHOOK_ENABLED: "1",
      AM_WEBHOOK_URL: `${fakeWh.url}/hook`,
      AM_PUSH_COOLDOWN_MS: "0",
      AM_PUSH_RETRY_BASE_MS: "1000",
      AM_PUSH_MAX_ATTEMPTS: "4",
    };

    const reg1 = new Registry(file);
    const d1 = new NotificationDispatcher({ store: reg1.notifications, env });
    await d1.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 10_000);

    // Attempt 1 failed -> pending with 1000ms backoff
    let row = d1.listDeliveries().deliveries[0]!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.nextRetryAt).toBe(11_000);

    // Before backoff expires -> no retry yet
    await d1.processDueRetries(10_500);
    expect(fakeWh.requests).toHaveLength(1);

    // Restart SQLite before attempt 2 to prove durable retry queue
    reg1.close();
    const reg2 = new Registry(file);
    const d2 = new NotificationDispatcher({ store: reg2.notifications, env });

    // Attempt 2 at 11_000 fails -> exponential backoff 2000ms (nextRetryAt = 13_000)
    await d2.processDueRetries(11_000);
    row = d2.listDeliveries().deliveries[0]!;
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(2);
    expect(row.nextRetryAt).toBe(13_000);

    // Attempt 3 at 13_000 succeeds -> delivered!
    await d2.processDueRetries(13_000);
    row = d2.listDeliveries().deliveries[0]!;
    expect(row.status).toBe("delivered");
    expect(row.attempts).toBe(3);
    expect(row.nextRetryAt).toBeNull();
    expect(row.lastError).toBeNull();
    expect(fakeWh.requests).toHaveLength(3);
    reg2.close();

    // Verify bounded exhaustion when server always returns 500
    const alwaysFail = await startFakeServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    const reg3 = new Registry(":memory:");
    const d3 = new NotificationDispatcher({
      store: reg3.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${alwaysFail.url}/hook`,
        AM_PUSH_RETRY_BASE_MS: "500",
        AM_PUSH_MAX_ATTEMPTS: "3",
      },
    });
    await d3.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 1000);
    await d3.processDueRetries(1500);
    await d3.processDueRetries(2500);
    await d3.processDueRetries(100_000); // should NOT retry past maxAttempts=3
    expect(alwaysFail.requests).toHaveLength(3);
    const failedRow = d3.listDeliveries().deliveries[0]!;
    expect(failedRow.status).toBe("failed");
    expect(failedRow.attempts).toBe(3);
    expect(failedRow.nextRetryAt).toBeNull();
    reg3.close();
  });

  it("cancels pending retries without sending a recovery notice if the episode clears before delivery", async () => {
    const alwaysFail = await startFakeServer((_req, res) => {
      res.writeHead(503);
      res.end("down");
    });
    const reg = new Registry(":memory:");
    const d = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${alwaysFail.url}/hook`,
        AM_PUSH_RETRY_BASE_MS: "1000",
      },
    });

    await d.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 1000);
    expect(d.listDeliveries().deliveries[0]!.status).toBe("pending");
    expect(alwaysFail.requests).toHaveLength(1);

    await d.syncNow(makeSnapshot({ workerStatus: "idle" }), undefined, 1200);
    const row = d.listDeliveries().deliveries[0]!;
    expect(row.status).toBe("suppressed");
    expect(row.active).toBe(false);
    expect(row.nextRetryAt).toBeNull();
    expect(row.recoveredAt).toBe(1200);
    // No recovery HTTP call was sent for an undelivered alert
    expect(alwaysFail.requests).toHaveLength(1);
    reg.close();
  });

  it("enforces per-channel cooldown and suppresses bursts without outbound calls", async () => {
    const fakeWh = await startFakeServer();
    const reg = new Registry(":memory:");
    const d = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${fakeWh.url}/hook`,
        AM_PUSH_COOLDOWN_MS: "60000",
      },
    });

    // Episode 1 delivers at t=10_000
    await d.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 10_000);
    expect(fakeWh.requests).toHaveLength(1);

    // Episode 2 (second blocked worker) arrives at t=20_000 inside 60s cooldown -> suppressed!
    await d.syncNow(makeSnapshot({ workerStatus: "blocked", worker2Blocked: true }), undefined, 20_000);
    expect(fakeWh.requests).toHaveLength(1);
    const deliveries = d.listDeliveries().deliveries;
    expect(deliveries.some((x) => x.status === "suppressed")).toBe(true);
    expect(deliveries.some((x) => x.status === "delivered")).toBe(true);

    // Episode 3 (replacement worker) arrives at t=75_000 (after 60s cooldown) -> delivered!
    await d.syncNow(
      makeSnapshot({ workerStatus: "blocked", worker2Blocked: true, workerId: "new-worker", orchStatus: "stopped" }),
      undefined,
      75_000,
    );
    // The prior worker also receives a recovery notification.
    expect(fakeWh.requests).toHaveLength(3);
    reg.close();
  });
});

describe("M3 isolation, macOS graceful degradation, external M2/M4 alerts, and routes", () => {
  it("isolates hanging/throwing channels so scheduleSync never throws or stalls refresh, and healthy channels still deliver", async () => {
    // Server 1 hangs forever (until AbortController timeout); Server 2 responds fast
    const hangingServer = await startFakeServer((_req, _res) => {
      // intentionally never respond
    });
    const healthyServer = await startFakeServer();
    const reg = new Registry(":memory:");

    const dispatcher = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_TELEGRAM_ENABLED: "1",
        AM_TELEGRAM_TOKEN: "111:slow-token",
        AM_TELEGRAM_CHAT: "222",
        AM_TELEGRAM_API_BASE: hangingServer.url,
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${healthyServer.url}/hook`,
        AM_PUSH_TIMEOUT_MS: "150",
        AM_PUSH_COOLDOWN_MS: "0",
      },
      logger: { warn: () => undefined, error: () => undefined },
    });

    const t0 = Date.now();
    // scheduleSync MUST return synchronously and immediately (non-blocking)
    dispatcher.scheduleSync(makeSnapshot({ workerStatus: "blocked" }));
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(50);

    await dispatcher.waitForIdle();
    // Healthy webhook still delivered despite Telegram timing out!
    expect(healthyServer.requests).toHaveLength(1);
    const rows = dispatcher.listDeliveries().deliveries;
    const whRow = rows.find((r) => r.channel === "webhook");
    const tgRow = rows.find((r) => r.channel === "telegram");
    expect(whRow?.status).toBe("delivered");
    expect(tgRow?.status).toBe("pending");
    expect(tgRow?.lastError).toBeTruthy();
    reg.close();
  });

  it("gracefully degrades macOS notifications on Linux, headless macOS, missing terminal-notifier, and denied permissions", async () => {
    const reg = new Registry(":memory:");
    const execSpy = vi.fn();

    // 1. Linux -> disabled gracefully, zero spawns
    const linuxDisp = new NotificationDispatcher({
      store: reg.notifications,
      env: { AM_MACOS_NOTIFICATIONS: "1" },
      platform: "linux",
      execFileImpl: execSpy as unknown as ExecFileLike,
    });
    expect(linuxDisp.getStatus().channels.find((c) => c.channel === "macos")?.enabled).toBe(false);
    expect(linuxDisp.getStatus().channels.find((c) => c.channel === "macos")?.reason).toContain("linux");
    await linuxDisp.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 1000);
    expect(execSpy).not.toHaveBeenCalled();

    // 2. Headless macOS -> disabled gracefully, zero spawns
    const headlessDisp = new NotificationDispatcher({
      store: reg.notifications,
      env: { AM_MACOS_NOTIFICATIONS: "1", AM_HEADLESS: "1" },
      platform: "darwin",
      execFileImpl: execSpy as unknown as ExecFileLike,
    });
    expect(headlessDisp.getStatus().channels.find((c) => c.channel === "macos")?.enabled).toBe(false);
    await headlessDisp.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 1000);
    expect(execSpy).not.toHaveBeenCalled();

    // 3. macOS with terminal-notifier -> clickable navigation-only -open URL
    const calls: { file: string; args: readonly string[] }[] = [];
    const tnDisp = new NotificationDispatcher({
      store: reg.notifications,
      env: { AM_MACOS_NOTIFICATIONS: "1", AM_PUSH_COOLDOWN_MS: "0" },
      platform: "darwin",
      uiBaseUrl: "http://127.0.0.1:7777",
      execFileImpl: async (file, args) => {
        calls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    });
    await tnDisp.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 2000);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe("terminal-notifier");
    const openIdx = calls[0]!.args.indexOf("-open");
    expect(openIdx).toBeGreaterThan(-1);
    const openUrl = calls[0]!.args[openIdx + 1]!;
    expect(openUrl).toMatch(/^http:\/\/127\.0\.0\.1:7777\/\?focusEvent=ev_[0-9a-f]{12}$/);
    expect(openUrl).not.toContain("/api/");
    expect(openUrl).not.toContain("token=");

    // 4. macOS without terminal-notifier (ENOENT) -> falls back to argv-safe osascript
    const reg2 = new Registry(":memory:");
    const fallbackCalls: { file: string; args: readonly string[] }[] = [];
    const fallbackDisp = new NotificationDispatcher({
      store: reg2.notifications,
      env: { AM_MACOS_NOTIFICATIONS: "1", AM_PUSH_COOLDOWN_MS: "0" },
      platform: "darwin",
      execFileImpl: async (file, args) => {
        fallbackCalls.push({ file, args });
        if (file === "terminal-notifier") {
          const err = new Error("spawn terminal-notifier ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return { stdout: "", stderr: "" };
      },
    });
    await fallbackDisp.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 3000);
    expect(fallbackCalls.map((c) => c.file)).toEqual(["terminal-notifier", "osascript"]);
    expect(fallbackCalls[1]!.args).toContain("--");
    expect(fallbackDisp.listDeliveries().deliveries[0]!.status).toBe("delivered");

    // 5. macOS denied permissions (-1743 / not authorized) -> degrades gracefully without throwing or retrying
    const reg3 = new Registry(":memory:");
    const deniedDisp = new NotificationDispatcher({
      store: reg3.notifications,
      env: { AM_MACOS_NOTIFICATIONS: "1" },
      platform: "darwin",
      execFileImpl: async (file) => {
        if (file === "terminal-notifier") {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        throw new Error("execution error: Not authorized to send Apple events to System Events. (-1743)");
      },
    });
    await deniedDisp.syncNow(makeSnapshot({ workerStatus: "blocked" }), undefined, 4000);
    const macStatus = deniedDisp.getStatus(4000).channels.find((c) => c.channel === "macos")!;
    expect(macStatus.enabled).toBe(false);
    expect(macStatus.reason).toContain("permission denied");
    const deniedRow = deniedDisp.listDeliveries().deliveries[0]!;
    expect(deniedRow.status).toBe("failed");
    expect(deniedRow.nextRetryAt).toBeNull();

    reg.close();
    reg2.close();
    reg3.close();
  });

  it("supports optional M2 unread-reply and M4 host-event inputs without breaking normal snapshot refreshes", async () => {
    const fakeWh = await startFakeServer();
    const reg = new Registry(":memory:");
    const d = new NotificationDispatcher({
      store: reg.notifications,
      env: {
        AM_PUSH_ENABLED: "1",
        AM_WEBHOOK_ENABLED: "1",
        AM_WEBHOOK_URL: `${fakeWh.url}/hook`,
        AM_PUSH_COOLDOWN_MS: "0",
      },
    });

    const idleSnap = makeSnapshot({ workerStatus: "idle" });
    await d.syncNow(
      idleSnap,
      {
        unreadReplies: [{ threadKey: "codex-app:thr-1", title: "Private Thread Title", workstreamName: "Secret WS" }],
        hostEvents: [{ machineId: "gpu-box-1", eventCode: "transport_unreachable", label: "Lab GPU", category: "host unreachable" }],
      },
      1000,
    );
    expect(fakeWh.requests).toHaveLength(2);
    // Default privacy boundary redacts thread/workstream/host labels
    for (const r of fakeWh.requests) {
      expect(r.bodyText).not.toContain("Private Thread Title");
      expect(r.bodyText).not.toContain("Secret WS");
      expect(r.bodyText).not.toContain("Lab GPU");
    }

    // Normal snapshot refresh without `extras` does NOT prematurely clear external M2/M4 episodes
    await d.syncNow(idleSnap, undefined, 2000);
    expect(fakeWh.requests).toHaveLength(2);
    expect(d.getStatus(2000).activeEpisodes).toBe(2);

    // Passing empty `unreadReplies: []` clears only unread_reply and sends its recovery notice
    await d.syncNow(idleSnap, { unreadReplies: [] }, 3000);
    expect(fakeWh.requests).toHaveLength(3);
    expect((fakeWh.requests[2]!.bodyJson as { kind: string; type: string }).kind).toBe("unread_reply");
    expect((fakeWh.requests[2]!.bodyJson as { kind: string; type: string }).type).toBe("recovery");
    expect(d.getStatus(3000).activeEpisodes).toBe(1);

    // Passing empty `hostEvents: []` clears host_event too
    await d.syncNow(idleSnap, { hostEvents: [] }, 4000);
    expect(fakeWh.requests).toHaveLength(4);
    expect((fakeWh.requests[3]!.bodyJson as { kind: string; type: string }).kind).toBe("host_event");
    expect(d.getStatus(4000).activeEpisodes).toBe(0);

    reg.close();
  });

  it("enforces navigation-only URLs and read-only HTTP routes + FixtureStore parity", async () => {
    const nav = buildNotificationNavigateUrl("http://127.0.0.1:7777/api/act/inbox?token=secret", "ev_abc123def456");
    expect(nav).toBe("http://127.0.0.1:7777/?focusEvent=ev_abc123def456");

    const reg = new Registry(":memory:");
    const d = new NotificationDispatcher({ store: reg.notifications, env: {} });

    // Status route
    const rStatus = invokeRoute(d, "GET", "/api/notifications/status");
    expect(rStatus.handled).toBe(true);
    expect(rStatus.status).toBe(200);
    expect((rStatus.body as NotificationStatusView).enabled).toBe(false);

    // Deliveries route + query validation
    const rDeliv = invokeRoute(d, "GET", "/api/notifications/deliveries?limit=10&channel=telegram&status=delivered");
    expect(rDeliv.handled).toBe(true);
    expect(rDeliv.status).toBe(200);
    expect(rDeliv.body).toEqual({ deliveries: [], total: 0 });

    expect(invokeRoute(d, "GET", "/api/notifications/deliveries?limit=999").status).toBe(400);
    expect(invokeRoute(d, "GET", "/api/notifications/deliveries?channel=sms").status).toBe(400);
    expect(invokeRoute(d, "GET", "/api/notifications/deliveries?status=bogus").status).toBe(400);
    expect(invokeRoute(d, "POST", "/api/notifications/status").status).toBe(405);
    expect(invokeRoute(d, "DELETE", "/api/notifications/deliveries").status).toBe(405);
    expect(invokeRoute(d, "GET", "/api/other").handled).toBe(false);

    // FixtureStore parity with zero live network calls
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const dataset = loadFixtureDataset("ordinary");
    expect(dataset).toBeTruthy();
    setRuntimeFixtureForTest({ active: true, error: null, store: new FixtureStore(dataset!) });

    const fxStatus = await readNotificationStatus();
    expect(fxStatus.enabled).toBe(false);
    expect(fxStatus.privacy.pushEnabled).toBe(false);
    expect(fxStatus.privacy.includeTitles).toBe(false);
    expect(fxStatus.privacy.clickAction).toBe("navigate_only");
    expect(fxStatus.channels.map((c) => c.channel)).toEqual(["telegram", "webhook", "macos"]);

    const fxDeliveries = await readNotificationDeliveries({ limit: 10 });
    expect(fxDeliveries).toEqual({ deliveries: [], total: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();

    reg.close();
  });
});
