import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateToken, tokenMatches } from "../server/auth.ts";
import { handlePhoneAdminRoute } from "../server/phoneAdminRoutes.ts";
import { hashPhoneToken, PHONE_TOKEN_PREFIX } from "../server/phoneCredentials.ts";
import {
  createPhoneProjectionServer,
  formatPhoneAuthCookie,
  loadPhoneProjectionConfig,
  PHONE_COOKIE_NAME,
  type PhoneProjectionServer,
} from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import {
  buildPhoneHandoffGuide,
  projectSnapshotForPhone,
  type PhoneHandoffGuide,
  type PhoneSnapshot,
} from "../shared/phoneProjection.ts";
import type {
  PhoneCredentialCreateResponse,
  PhoneCredentialRevokeResponse,
  PhoneStatusView,
  Snapshot,
} from "../shared/types.ts";
import { getPhoneStatus, issuePhoneCredential, revokePhoneCredential } from "../web/src/api.ts";
import { FixtureStore, setRuntimeFixtureForTest } from "../web/src/fixtureMode.ts";
import { loadFixtureDataset } from "../web/src/fixtures/m1aFixtures.ts";

const tempDirs: string[] = [];
const openServers: Array<{ close: () => Promise<void> | void }> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-m4c-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setRuntimeFixtureForTest(null);
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RawHttpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawHttpRequest(options: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpReply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function buildSensitiveSnapshot(): Snapshot {
  const now = 1_765_000_000_000;
  return {
    generatedAt: now,
    agents: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        key: "codex-app:secret-main-thread-id",
        source: "codex-app",
        kind: "codex",
        title: "SECRET_MAIN_THREAD_TITLE",
        status: "active",
        projects: ["/Users/alice/private-repo/secret-project"],
        lastActivityAt: now - 10_000,
        role: "user-interface",
        roleNote: "SECRET_ROLE_NOTE_NEVER_LEAK",
        parentKey: null,
        parentSource: null,
        queued: 2,
        task: { text: "SECRET_TASK_BODY_NEVER_LEAK", at: now - 5_000, by: "user" },
        app: { id: "cli-secret-session-42", model: "gpt-5", cliSessionId: "secret-cli-session-99" },
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        key: "pane:pane-secret-orch",
        source: "herdr",
        kind: "claude",
        title: "SECRET_ORCH_TITLE",
        status: "working",
        projects: ["/Users/alice/private-repo/orchestrator-cwd"],
        lastActivityAt: now - 2_000,
        role: "orchestrator",
        roleNote: "SECRET_ORCH_NOTE",
        parentKey: null,
        parentSource: null,
        herdr: {
          paneId: "pane-secret-orch",
          workspaceId: "ws-herdr-secret",
          tabId: "tab-orch-secret",
          name: "orch-secret",
          focused: false,
          agentSession: "herdr-session-secret-1",
          tokens: { am_token: "SHOULD_NEVER_APPEAR_IN_PHONE" },
        },
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        key: "pane:pane-secret-worker",
        source: "herdr",
        kind: "codex",
        title: "SECRET_WORKER_TITLE",
        status: "blocked",
        projects: ["/Users/alice/private-repo/worker-cwd"],
        lastActivityAt: now - 1_000,
        role: "executor",
        roleNote: "SECRET_WORKER_NOTE",
        parentKey: "pane:pane-secret-orch",
        parentSource: "declared",
        ideaId: "44444444-4444-4444-8444-444444444444",
        ideaLabel: "worker-alpha",
        task: { text: "SECRET_PROMPT_TEXT_AND_PANE_OUTPUT", at: now - 500, by: "orch" },
        herdr: {
          paneId: "pane-secret-worker",
          workspaceId: "ws-herdr-secret",
          tabId: "tab-workers-secret",
          name: "worker-secret",
          focused: false,
          agentSession: "herdr-session-secret-2",
        },
      },
    ],
    health: [
      { source: "herdr", ok: false, error: "ENOENT /tmp/herdr-internal-secret.sock", count: 2 },
      { source: "registry", ok: true, error: null, count: 3 },
    ],
    workstreams: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        name: "Atlas Phone Stream",
        mainId: "11111111-1111-4111-8111-111111111111",
        threadIds: ["11111111-1111-4111-8111-111111111111"],
        orchestratorId: "22222222-2222-4222-8222-222222222222",
      },
    ],
    ideas: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        workstreamId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        parentId: null,
        name: "Phone Projection",
        description: "SECRET_IDEA_DESCRIPTION_DETAILS",
        status: "active",
        pending: "done",
        latestFinding: { text: "SECRET_FINDING_TEXT_BODY", at: now - 3_000, by: "orch" },
        rationale: "SECRET_RATIONALE_TEXT",
        pendingReason: "SECRET_PENDING_REASON_TEXT",
        proposedBy: "orch",
        proposedAt: now - 4_000,
        hasPlan: true,
      },
    ],
    rootFindings: {
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa": {
        text: "SECRET_ROOT_FINDING_TEXT",
        at: now - 6_000,
        by: "orch",
      },
    },
    usage: [
      {
        provider: "claude",
        plan: "max-20x",
        windows: [{ name: "five_hour", usedPercent: 35, resetsAt: now + 3600_000, windowMinutes: 300 }],
        updatedAt: now - 60_000,
        stale: false,
        headroom: 65,
        note: "read from /Users/alice/.config/agent-manager/usage/claude.json",
        authError: "OAuth expired for secret-token-xyz",
      },
      {
        provider: "codex",
        plan: "pro",
        windows: [],
        updatedAt: now - 30_000,
        stale: false,
        headroom: 88,
        note: null,
        authError: null,
      },
    ],
    todoCounts: {
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa": { open: 3, total: 5, revision: "v1:abc" },
    },
    remoteInventory: {
      generatedAt: now,
      configError: null,
      machineListError: null,
      revision: 1,
      hub: { observer: "mac-studio", designatedHubId: "mac-studio", role: "active", note: null },
      machines: [
        {
          machineId: "gpu-box-1",
          label: "GPU Cluster A",
          previousLabel: null,
          renamedAt: null,
          target: "alice@gpu-box-1.internal.ts.net",
          session: "secret-tmux-session",
          enabled: true,
          lifecycleState: "active",
          removedAt: null,
          workstreamIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
          observer: "mac-studio",
          checkType: "ssh_host_key_and_herdr_agent_list",
          reachability: "online",
          historyState: "online",
          lastAttemptAt: now - 5_000,
          lastOkAt: now - 5_000,
          failureCategory: null,
          lastError: "ssh -i /Users/alice/.ssh/id_ed25519 failed previously",
          hostKeyStatus: "verified",
          hostKeyFingerprint: "SHA256:secretfp1",
          trustedHostKeyFingerprint: "SHA256:secretfp1",
          observedHostKeyFingerprint: "SHA256:secretfp1",
          expectedHostKeyFingerprint: "SHA256:secretfp1",
          enumerationComplete: true,
          consecutiveFailures: 0,
          nextProbeAt: now + 30_000,
          inventoryAge: 5_000,
          stale: false,
          inFlight: false,
          agentCount: 1,
          staleAgentCount: 0,
        },
      ],
      agents: [
        {
          qualifiedId: "remote:gpu-box-1:remote-pane-7",
          machineId: "gpu-box-1",
          machineLabel: "GPU Cluster A",
          hostLocalId: "remote-pane-7",
          paneId: "remote-pane-7",
          workspaceId: "remote-ws-1",
          tabId: "remote-tab-1",
          terminalId: null,
          kind: "codex",
          title: "SECRET_REMOTE_AGENT_TITLE",
          status: "working",
          cwd: "/home/alice/secret-experiment-run",
          focused: false,
          agentSession: "remote-secret-session",
          workstreamIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],
          firstSeenAt: now - 60_000,
          lastSeenAt: now - 5_000,
          inventoryAge: 5_000,
          stale: false,
          readOnly: true,
        },
      ],
    },
  };
}

function startDesktopAdminServer(options: {
  desktopToken: string;
  registry: Registry;
  phoneServer: PhoneProjectionServer | null;
  phoneConfig: ReturnType<typeof loadPhoneProjectionConfig>;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  };
  const readJson = (req: http.IncomingMessage) =>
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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const authHeader = req.headers.authorization;
    const given =
      authHeader?.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : method === "GET"
          ? url.searchParams.get("token")
          : null;
    if (!tokenMatches(options.desktopToken, given)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    const handled = await handlePhoneAdminRoute(
      {
        credentials: options.registry.phoneCredentials,
        config: options.phoneConfig,
        isListening: () => Boolean(options.phoneServer?.isListening),
        getBoundHost: () => options.phoneServer?.host ?? null,
        getBoundPort: () => options.phoneServer?.port ?? null,
        activeStreamCount: () => options.phoneServer?.activeStreamCount() ?? 0,
        onRevoke: (id) => options.phoneServer?.disconnectCredential(id) ?? 0,
        sendJson,
        readJson,
      },
      req,
      res,
      url,
      method,
    );
    if (!handled) sendJson(res, 404, { error: "not found" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const handle = {
        port: addr.port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      };
      openServers.push(handle);
      resolve(handle);
    });
  });
}

describe("M4c disabled-by-default config & fail-closed validation", () => {
  it("ships disabled by default and does not instantiate or bind a phone server", () => {
    const reg = new Registry(":memory:");
    const cfg = loadPhoneProjectionConfig({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.ready).toBe(false);
    expect(cfg.host).toBeNull();
    expect(cfg.port).toBeNull();
    expect(cfg.allowedHosts).toEqual([]);
    expect(cfg.configError).toBeNull();

    const srv = createPhoneProjectionServer({
      config: cfg,
      credentials: reg.phoneCredentials,
      getSnapshot: () => buildSensitiveSnapshot(),
    });
    expect(srv).toBeNull();
    reg.close();
  });

  it("fails closed when AM_PHONE_PROJECTION_ENABLED=1 lacks explicit host, port, allowedHosts, or uses wildcards/non-loopback/colliding port", () => {
    const missingHost = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_PORT: "7778",
      AM_PHONE_ALLOWED_HOSTS: "mac.tailnet.ts.net",
    });
    expect(missingHost.ready).toBe(false);
    expect(missingHost.configError).toContain("AM_PHONE_HOST");

    const nonLoopback = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "0.0.0.0",
      AM_PHONE_PORT: "7778",
      AM_PHONE_ALLOWED_HOSTS: "mac.tailnet.ts.net",
    });
    expect(nonLoopback.ready).toBe(false);
    expect(nonLoopback.configError).toContain("loopback");

    const missingPort = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "127.0.0.1",
      AM_PHONE_ALLOWED_HOSTS: "mac.tailnet.ts.net",
    });
    expect(missingPort.ready).toBe(false);
    expect(missingPort.configError).toContain("AM_PHONE_PORT");

    const collidingPort = loadPhoneProjectionConfig(
      {
        AM_PHONE_PROJECTION_ENABLED: "1",
        AM_PHONE_HOST: "127.0.0.1",
        AM_PHONE_PORT: "7777",
        AM_PHONE_ALLOWED_HOSTS: "mac.tailnet.ts.net",
      },
      7777,
    );
    expect(collidingPort.ready).toBe(false);
    expect(collidingPort.configError).toContain("must differ");

    const missingAllowed = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "127.0.0.1",
      AM_PHONE_PORT: "7778",
    });
    expect(missingAllowed.ready).toBe(false);
    expect(missingAllowed.configError).toContain("AM_PHONE_ALLOWED_HOSTS");

    const wildcardAllowed = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "127.0.0.1",
      AM_PHONE_PORT: "7778",
      AM_PHONE_ALLOWED_HOSTS: "*.ts.net",
    });
    expect(wildcardAllowed.ready).toBe(false);
    expect(wildcardAllowed.configError).toContain("without wildcards");
  });
});

describe("M4c independent phone credentials & SQLite SHA-256 storage", () => {
  it("stores only SHA-256 hashes in phone_credentials with 0600 db perms and defaults allow_sensitive_details=0", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "registry.db");
    const reg = new Registry(dbPath);

    const stat = fs.statSync(dbPath);
    expect(stat.mode & 0o777).toBe(0o600);

    const issued = reg.phoneCredentials.issue({ label: "My iPhone" }, 1_765_000_000_000);
    expect(issued.token.startsWith(PHONE_TOKEN_PREFIX)).toBe(true);
    expect(issued.credential.label).toBe("My iPhone");
    expect(issued.credential.allowSensitiveDetails).toBe(false);
    expect(issued.credential.revokedAt).toBeNull();

    // Verify raw DB row stores ONLY sha256 hash and NEVER the plaintext token.
    const row = reg
      .getDatabase()
      .prepare("select id, label, token_hash, allow_sensitive_details from phone_credentials where id = ?")
      .get(issued.credential.id) as {
      id: string;
      label: string;
      token_hash: string;
      allow_sensitive_details: number;
    };
    expect(row.token_hash).toBe(hashPhoneToken(issued.token));
    expect(row.token_hash).not.toBe(issued.token);
    expect(row.allow_sensitive_details).toBe(0);

    // Confirm raw SQLite file bytes do not contain the plaintext token.
    const rawBytes = fs.readFileSync(dbPath, "latin1");
    expect(rawBytes).not.toContain(issued.token);

    // List metadata never leaks token or token_hash.
    const listed = reg.phoneCredentials.list();
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(issued.token);
    expect(JSON.stringify(listed)).not.toContain(row.token_hash);

    // Verification succeeds and updates last_used_at.
    const verified = reg.phoneCredentials.verify(issued.token, 1_765_000_050_000);
    expect(verified?.id).toBe(issued.credential.id);
    expect(verified?.lastUsedAt).toBe(1_765_000_050_000);

    // Revocation invalidates immediately.
    const rev = reg.phoneCredentials.revoke(issued.credential.id, 1_765_000_100_000);
    expect(rev.alreadyRevoked).toBe(false);
    expect(rev.credential.revokedAt).toBe(1_765_000_100_000);
    expect(reg.phoneCredentials.verify(issued.token, 1_765_000_120_000)).toBeNull();
    expect(reg.phoneCredentials.isActive(issued.credential.id)).toBe(false);

    reg.close();
  });
});

describe("M4c auth separation, Host/proxy trust, and full fail-closed route matrix", () => {
  it("enforces auth separation, rejects ?token= query strings and untrusted Hosts (421), and fails closed on every non-allowlisted route", async () => {
    const dir = makeTempDir();
    const desktopToken = loadOrCreateToken(path.join(dir, "token"));
    const reg = new Registry(path.join(dir, "registry.db"));
    const snap = buildSensitiveSnapshot();

    const phoneConfig = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "127.0.0.1",
      AM_PHONE_PORT: "0",
      AM_PHONE_ALLOWED_HOSTS: "my-mac.tailnet.ts.net,127.0.0.1",
    });
    expect(phoneConfig.ready).toBe(true);

    const phoneServer = createPhoneProjectionServer({
      config: phoneConfig,
      credentials: reg.phoneCredentials,
      getSnapshot: () => snap,
      pingIntervalMs: 0,
    })!;
    openServers.push(phoneServer);
    const { port: phonePort } = await phoneServer.listen();

    const desktopAdmin = await startDesktopAdminServer({
      desktopToken,
      registry: reg,
      phoneServer,
      phoneConfig,
    });

    // Issue phone credential via desktop 127.0.0.1 control API.
    const issueRes = await rawHttpRequest({
      port: desktopAdmin.port,
      method: "POST",
      path: "/api/phone/credentials",
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ label: "Test Phone" }),
    });
    expect(issueRes.status).toBe(201);
    const issued = JSON.parse(issueRes.body) as PhoneCredentialCreateResponse;
    expect(issued.token.startsWith(PHONE_TOKEN_PREFIX)).toBe(true);

    // 1. Auth separation: phone token MUST NOT work on desktop control server.
    const phoneOnDesktop = await rawHttpRequest({
      port: desktopAdmin.port,
      method: "GET",
      path: "/api/phone/status",
      headers: { authorization: `Bearer ${issued.token}` },
    });
    expect(phoneOnDesktop.status).toBe(401);

    // 2. Auth separation: desktop token MUST NOT work on phone listener.
    const desktopOnPhone = await rawHttpRequest({
      port: phonePort,
      method: "GET",
      path: "/phone/api/snapshot",
      headers: {
        host: "my-mac.tailnet.ts.net",
        authorization: `Bearer ${desktopToken}`,
      },
    });
    expect(desktopOnPhone.status).toBe(401);

    // 3. Query-string tokens MUST be rejected on phone listener (even when valid!).
    for (const p of [
      `/phone/api/snapshot?token=${encodeURIComponent(issued.token)}`,
      `/phone/api/events?token=${encodeURIComponent(issued.token)}`,
      `/phone/api/handoff?access_token=${encodeURIComponent(issued.token)}`,
      `/phone/?token=${encodeURIComponent(issued.token)}`,
    ]) {
      const qRes = await rawHttpRequest({
        port: phonePort,
        method: "GET",
        path: p,
        headers: { host: "my-mac.tailnet.ts.net" },
      });
      expect(qRes.status).toBe(401);
      expect(qRes.body).toContain("query strings");
    }

    // 4. Untrusted Host header MUST be rejected with 421.
    const badHost = await rawHttpRequest({
      port: phonePort,
      method: "GET",
      path: "/phone/api/snapshot",
      headers: {
        host: "evil.attacker.example",
        authorization: `Bearer ${issued.token}`,
      },
    });
    expect(badHost.status).toBe(421);

    // 5. Allowlisted routes succeed (200) via Bearer header AND via HttpOnly cookie.
    const authHeaders = {
      host: "my-mac.tailnet.ts.net",
      authorization: `Bearer ${issued.token}`,
    };
    const snapRes = await rawHttpRequest({ port: phonePort, path: "/phone/api/snapshot", headers: authHeaders });
    expect(snapRes.status).toBe(200);
    const snapHead = await rawHttpRequest({
      port: phonePort,
      method: "HEAD",
      path: "/phone/api/snapshot",
      headers: authHeaders,
    });
    expect(snapHead.status).toBe(200);
    expect(snapHead.body).toBe("");

    // Cookie authentication check (verifies cookie format enforces HttpOnly; Secure; SameSite=Strict).
    const cookieStr = formatPhoneAuthCookie(issued.token);
    expect(cookieStr).toContain("HttpOnly");
    expect(cookieStr).toContain("Secure");
    expect(cookieStr).toContain("SameSite=Strict");
    const cookieRes = await rawHttpRequest({
      port: phonePort,
      path: "/phone/api/snapshot",
      headers: {
        host: "my-mac.tailnet.ts.net",
        cookie: `${PHONE_COOKIE_NAME}=${issued.token}`,
      },
    });
    expect(cookieRes.status).toBe(200);

    const handoffRes = await rawHttpRequest({ port: phonePort, path: "/phone/api/handoff", headers: authHeaders });
    expect(handoffRes.status).toBe(200);

    const phoneHtml = await rawHttpRequest({ port: phonePort, path: "/phone/", headers: authHeaders });
    expect(phoneHtml.status).toBe(200);
    expect(phoneHtml.headers["content-type"]).toContain("text/html");
    expect(phoneHtml.body).toContain("read-only phone view");

    const phoneNoSlash = await rawHttpRequest({
      port: phonePort,
      path: "/phone",
      headers: { ...authHeaders, accept: "application/json" },
    });
    expect(phoneNoSlash.status).toBe(200);
    expect(phoneNoSlash.headers["content-type"]).toContain("application/json");

    // 6. Write methods on allowlisted routes MUST fail with 405.
    for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
      for (const p of ["/phone/api/snapshot", "/phone/api/events", "/phone/api/handoff", "/phone/"]) {
        const r = await rawHttpRequest({ port: phonePort, method, path: p, headers: authHeaders });
        expect(r.status, `${method} ${p}`).toBe(405);
      }
    }

    // 7. Full excluded route matrix — EVERY control/write/open/inbox/mark-read/search/history/unknown-future route fails closed.
    const uuid = "11111111-1111-4111-8111-111111111111";
    const excludedMatrix: Array<{ method: string; path: string }> = [
      { method: "GET", path: "/api/act/inbox" },
      { method: "GET", path: "/api/act/inbox?agent=test" },
      { method: "GET", path: "/api/act/whoami" },
      { method: "POST", path: "/api/act/send" },
      { method: "POST", path: "/api/act/task" },
      { method: "POST", path: "/api/act/handoff" },
      { method: "POST", path: "/api/act/idea" },
      { method: "GET", path: "/api/workstreams" },
      { method: "POST", path: "/api/workstreams" },
      { method: "PATCH", path: `/api/workstreams/${uuid}` },
      { method: "DELETE", path: `/api/workstreams/${uuid}` },
      { method: "POST", path: `/api/workstreams/${uuid}/orchestrator` },
      { method: "POST", path: "/api/ideas" },
      { method: "GET", path: `/api/ideas/${uuid}` },
      { method: "POST", path: `/api/ideas/${uuid}/resolve` },
      { method: "POST", path: `/api/ideas/${uuid}/send` },
      { method: "GET", path: `/api/workstreams/${uuid}/todos` },
      { method: "POST", path: `/api/todos/${uuid}/move` },
      { method: "GET", path: `/api/workstreams/${uuid}/board` },
      { method: "POST", path: `/api/board/topics/${uuid}/messages` },
      { method: "POST", path: `/api/agents/${uuid}/open` },
      { method: "POST", path: `/api/agents/${uuid}/prompt` },
      { method: "GET", path: `/api/agents/${uuid}/output` },
      { method: "GET", path: `/api/agents/${uuid}/messages` },
      { method: "PATCH", path: `/api/agents/${uuid}` },
      { method: "POST", path: "/api/triage/mark-read" },
      { method: "GET", path: "/api/search?q=test" },
      { method: "GET", path: "/api/history" },
      { method: "GET", path: "/api/snapshot" },
      { method: "GET", path: "/api/events" },
      { method: "GET", path: "/api/phone/status" },
      { method: "POST", path: "/api/phone/credentials" },
      { method: "DELETE", path: `/api/phone/credentials/${issued.credential.id}` },
      { method: "GET", path: "/api/future-feature" },
      { method: "POST", path: "/api/future-feature" },
      { method: "GET", path: "/phone/api/admin" },
      { method: "GET", path: "/phone/api/future-endpoint" },
      { method: "GET", path: "/" },
    ];
    for (const entry of excludedMatrix) {
      const r = await rawHttpRequest({
        port: phonePort,
        method: entry.method,
        path: entry.path,
        headers: authHeaders,
      });
      expect([403, 404, 405], `${entry.method} ${entry.path} got ${r.status}`).toContain(r.status);
    }

    // Desktop status endpoint lists active credential metadata without token or hash.
    const statusRes = await rawHttpRequest({
      port: desktopAdmin.port,
      path: "/api/phone/status",
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(statusRes.status).toBe(200);
    const statusBody = JSON.parse(statusRes.body) as PhoneStatusView;
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.listening).toBe(true);
    expect(statusBody.credentials).toHaveLength(1);
    expect(statusRes.body).not.toContain(issued.token);
    expect(statusRes.body).not.toContain(hashPhoneToken(issued.token));

    reg.close();
  });

  it("enforces Tailscale-User-Login allowlist when configured", async () => {
    const reg = new Registry(":memory:");
    const issued = reg.phoneCredentials.issue({ label: "Tailnet Phone" });
    const cfg = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "127.0.0.1",
      AM_PHONE_PORT: "0",
      AM_PHONE_ALLOWED_HOSTS: "mac.tailnet.ts.net",
      AM_PHONE_REQUIRE_TAILSCALE_IDENTITY: "1",
      AM_PHONE_TRUSTED_TAILSCALE_USERS: "alice@example.com",
    });
    const srv = createPhoneProjectionServer({
      config: cfg,
      credentials: reg.phoneCredentials,
      getSnapshot: () => buildSensitiveSnapshot(),
      pingIntervalMs: 0,
    })!;
    openServers.push(srv);
    const { port } = await srv.listen();

    // Missing Tailscale-User-Login -> 403
    const missingHdr = await rawHttpRequest({
      port,
      path: "/phone/api/snapshot",
      headers: { host: "mac.tailnet.ts.net", authorization: `Bearer ${issued.token}` },
    });
    expect(missingHdr.status).toBe(403);

    // Wrong Tailscale-User-Login -> 403
    const wrongUser = await rawHttpRequest({
      port,
      path: "/phone/api/snapshot",
      headers: {
        host: "mac.tailnet.ts.net",
        authorization: `Bearer ${issued.token}`,
        "tailscale-user-login": "mallory@example.com",
      },
    });
    expect(wrongUser.status).toBe(403);

    // Trusted Tailscale-User-Login from loopback -> 200
    const okUser = await rawHttpRequest({
      port,
      path: "/phone/api/snapshot",
      headers: {
        host: "mac.tailnet.ts.net",
        authorization: `Bearer ${issued.token}`,
        "tailscale-user-login": "Alice@Example.com",
      },
    });
    expect(okUser.status).toBe(200);
    reg.close();
  });
});

describe("M4c allowlist-only field projection & opt-in sensitive summaries", () => {
  it("strips all paths, transcripts, pane outputs, log bodies, agent notes/tasks, socket paths, and tokens by default", () => {
    const snap = buildSensitiveSnapshot();
    const projected = projectSnapshotForPhone(snap);
    const serialized = JSON.stringify(projected);

    expect(projected.mode).toBe("read-only");
    expect(projected.allowSensitiveDetails).toBe(false);
    expect(projected.summary.workstreamCount).toBe(1);
    expect(projected.summary.pendingApprovals).toBe(1);
    expect(projected.summary.blockedAgents).toBe(1);
    expect(projected.summary.workingAgents).toBe(2);
    expect(projected.summary.queuedMessages).toBe(2);
    expect(projected.summary.openTodos).toBe(3);
    expect(projected.summary.remoteHostsOnline).toBe(1);
    expect(projected.summary.remoteHostsTotal).toBe(1);

    // Usage headroom & authError boolean preserved without raw error text or paths.
    expect(projected.usage).toEqual([
      {
        provider: "claude",
        headroom: 65,
        stale: false,
        updatedAt: snap.usage![0]!.updatedAt,
        hasAuthError: true,
      },
      {
        provider: "codex",
        headroom: 88,
        stale: false,
        updatedAt: snap.usage![1]!.updatedAt,
        hasAuthError: false,
      },
    ]);

    // Sensitive strings MUST NEVER appear in default projection.
    const forbidden = [
      "/Users/alice",
      "/home/alice",
      "/tmp/herdr-internal-secret.sock",
      "SECRET_MAIN_THREAD_TITLE",
      "SECRET_ROLE_NOTE_NEVER_LEAK",
      "SECRET_TASK_BODY_NEVER_LEAK",
      "SECRET_ORCH_TITLE",
      "SECRET_WORKER_TITLE",
      "SECRET_PROMPT_TEXT_AND_PANE_OUTPUT",
      "SECRET_IDEA_DESCRIPTION_DETAILS",
      "SECRET_FINDING_TEXT_BODY",
      "SECRET_RATIONALE_TEXT",
      "SECRET_PENDING_REASON_TEXT",
      "SECRET_ROOT_FINDING_TEXT",
      "SECRET_REMOTE_AGENT_TITLE",
      "alice@gpu-box-1.internal.ts.net",
      "secret-tmux-session",
      "id_ed25519",
      "SHA256:secretfp1",
      "secret-token-xyz",
      "SHOULD_NEVER_APPEAR_IN_PHONE",
      "pane-secret-worker",
      "cli-secret-session-42",
    ];
    for (const secret of forbidden) {
      expect(serialized, `default projection leaked: ${secret}`).not.toContain(secret);
    }

    // Opt-in projection includes bounded summary fields while STILL excluding paths, tasks, pane IDs, and tokens.
    const optedIn = projectSnapshotForPhone(snap, { allowSensitiveDetails: true });
    const optedStr = JSON.stringify(optedIn);
    expect(optedIn.allowSensitiveDetails).toBe(true);
    expect(optedIn.workstreams[0]!.ideas[0]!.description).toBe("SECRET_IDEA_DESCRIPTION_DETAILS");
    expect(optedIn.workstreams[0]!.ideas[0]!.latestFinding?.text).toBe("SECRET_FINDING_TEXT_BODY");
    expect(optedIn.workstreams[0]!.ideas[0]!.pendingReason).toBe("SECRET_PENDING_REASON_TEXT");
    expect(optedIn.workstreams[0]!.rootFinding?.text).toBe("SECRET_ROOT_FINDING_TEXT");
    expect(optedIn.usage[0]!.plan).toBe("max-20x");

    for (const stillForbidden of [
      "/Users/alice",
      "/home/alice",
      "/tmp/herdr-internal-secret.sock",
      "SECRET_ROLE_NOTE_NEVER_LEAK",
      "SECRET_TASK_BODY_NEVER_LEAK",
      "SECRET_PROMPT_TEXT_AND_PANE_OUTPUT",
      "alice@gpu-box-1.internal.ts.net",
      "secret-token-xyz",
      "SHOULD_NEVER_APPEAR_IN_PHONE",
      "pane-secret-worker",
      "cli-secret-session-42",
    ]) {
      expect(optedStr, `opted-in projection leaked: ${stillForbidden}`).not.toContain(stillForbidden);
    }
  });
});

describe("M4c live SSE projection, reconnect parity, and immediate revocation", () => {
  it("streams projected snapshots, enforces identical projection on reconnect, and immediately closes live SSE on revoke", async () => {
    const dir = makeTempDir();
    const desktopToken = loadOrCreateToken(path.join(dir, "token"));
    const reg = new Registry(path.join(dir, "registry.db"));
    let liveSnap = buildSensitiveSnapshot();

    const phoneConfig = loadPhoneProjectionConfig({
      AM_PHONE_PROJECTION_ENABLED: "1",
      AM_PHONE_HOST: "127.0.0.1",
      AM_PHONE_PORT: "0",
      AM_PHONE_ALLOWED_HOSTS: "mac.tailnet.ts.net",
    });
    const phoneServer = createPhoneProjectionServer({
      config: phoneConfig,
      credentials: reg.phoneCredentials,
      getSnapshot: () => liveSnap,
      pingIntervalMs: 0,
    })!;
    openServers.push(phoneServer);
    const { port: phonePort } = await phoneServer.listen();

    const desktopAdmin = await startDesktopAdminServer({
      desktopToken,
      registry: reg,
      phoneServer,
      phoneConfig,
    });

    const issued = reg.phoneCredentials.issue({ label: "Live SSE Phone" });

    // Helper to connect to /phone/api/events and collect SSE frames.
    const connectSse = (tok: string) =>
      new Promise<{
        status: number;
        chunks: string[];
        waitForChunk: (predicate: (joined: string) => boolean, timeoutMs?: number) => Promise<string>;
        closed: Promise<void>;
        destroy: () => void;
      }>((resolve, reject) => {
        const chunks: string[] = [];
        const waiters: Array<() => void> = [];
        let isClosed = false;
        let resolveClosed!: () => void;
        const closed = new Promise<void>((r) => {
          resolveClosed = r;
        });

        const req = http.request(
          {
            host: "127.0.0.1",
            port: phonePort,
            method: "GET",
            path: "/phone/api/events",
            headers: {
              host: "mac.tailnet.ts.net",
              authorization: `Bearer ${tok}`,
            },
          },
          (res) => {
            res.on("data", (buf: Buffer) => {
              chunks.push(buf.toString("utf8"));
              for (const fn of waiters) fn();
            });
            res.on("end", () => {
              isClosed = true;
              resolveClosed();
            });
            res.on("close", () => {
              isClosed = true;
              resolveClosed();
            });
            resolve({
              status: res.statusCode ?? 0,
              chunks,
              waitForChunk: (predicate, timeoutMs = 3000) =>
                new Promise<string>((resWait, rejWait) => {
                  const check = () => {
                    const joined = chunks.join("");
                    if (predicate(joined)) {
                      clearTimeout(timer);
                      resWait(joined);
                      return true;
                    }
                    return false;
                  };
                  const timer = setTimeout(
                    () => rejWait(new Error(`SSE timeout; received so far: ${chunks.join("")}`)),
                    timeoutMs,
                  );
                  if (!check()) waiters.push(() => void check());
                }),
              closed,
              destroy: () => {
                if (!isClosed) req.destroy();
              },
            });
          },
        );
        req.on("error", (err) => {
          if (!isClosed) reject(err);
        });
        req.end();
      });

    // 1. Connect SSE #1 and verify initial default projection strips sensitive fields.
    const sse1 = await connectSse(issued.token);
    expect(sse1.status).toBe(200);
    const firstPayload = await sse1.waitForChunk((s) => s.includes("\n\n"));
    expect(firstPayload).toContain("Atlas Phone Stream");
    expect(firstPayload).not.toContain("/Users/alice");
    expect(firstPayload).not.toContain("SECRET_TASK_BODY_NEVER_LEAK");
    const parsedFirst = JSON.parse(firstPayload.replace(/^data:\s*/, "").trim()) as PhoneSnapshot;
    expect(parsedFirst.summary.openTodos).toBe(3);
    expect(phoneServer.activeStreamCount()).toBe(1);

    // 2. Disconnect and reconnect: reconnect MUST enforce identical projection.
    sse1.destroy();
    await sse1.closed;

    const sse2 = await connectSse(issued.token);
    expect(sse2.status).toBe(200);
    const reconnectPayload = await sse2.waitForChunk((s) => s.includes("\n\n"));
    const parsedReconnect = JSON.parse(reconnectPayload.replace(/^data:\s*/, "").trim()) as PhoneSnapshot;
    expect(parsedReconnect).toEqual(parsedFirst);
    expect(reconnectPayload).not.toContain("/Users/alice");
    expect(reconnectPayload).not.toContain("SECRET_FINDING_TEXT_BODY");

    // 3. Broadcast an update and verify live stream receives projected change without sensitive leaks.
    liveSnap = {
      ...liveSnap,
      generatedAt: liveSnap.generatedAt + 5_000,
      todoCounts: { "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa": { open: 4, total: 6, revision: "v1:def" } },
    };
    phoneServer.broadcast(liveSnap);
    const updatedStream = await sse2.waitForChunk((s) => s.includes('"openTodos":4'));
    expect(updatedStream).not.toContain("/Users/alice");

    // 4. Revoke credential via desktop DELETE /api/phone/credentials/:id -> immediately closes live SSE stream!
    const revokeRes = await rawHttpRequest({
      port: desktopAdmin.port,
      method: "DELETE",
      path: `/api/phone/credentials/${issued.credential.id}`,
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(revokeRes.status).toBe(200);
    const revokeBody = JSON.parse(revokeRes.body) as PhoneCredentialRevokeResponse;
    expect(revokeBody.alreadyRevoked).toBe(false);
    expect(revokeBody.disconnectedStreams).toBe(1);

    await sse2.closed;
    expect(sse2.chunks.join("")).toContain("credential_revoked");
    expect(phoneServer.activeStreamCount()).toBe(0);

    // 5. Reconnecting with revoked credential MUST fail with 401.
    const reconnectDenied = await rawHttpRequest({
      port: phonePort,
      path: "/phone/api/events",
      headers: {
        host: "mac.tailnet.ts.net",
        authorization: `Bearer ${issued.token}`,
      },
    });
    expect(reconnectDenied.status).toBe(401);

    reg.close();
  });
});

describe("M4c native steering handoff & FixtureStore parity", () => {
  it("lists all four official native steering tools without fabricated custom deep links", () => {
    const handoff: PhoneHandoffGuide = buildPhoneHandoffGuide();
    expect(handoff.mode).toBe("read-only");
    expect(handoff.customDeepLinksClaimed).toBe(false);
    expect(handoff.targets.map((t) => t.officialName)).toEqual([
      "Herdr mobile app",
      "ChatGPT Codex Remote Control",
      "Claude mobile Remote Control",
      "Antigravity Remote Control",
    ]);
    for (const target of handoff.targets) {
      expect(target.deepLink).toBeNull();
      expect(target.howToSteer.length).toBeGreaterThan(0);
    }
    const serialized = JSON.stringify(handoff);
    expect(serialized).not.toMatch(/[a-z][a-z0-9+.-]*:\/\//i);
    expect(serialized).not.toContain(PHONE_TOKEN_PREFIX);
  });

  it("supports disabled-by-default phone status, credential issuance, and revocation in FixtureStore via web/src/api.ts", async () => {
    const dataset = loadFixtureDataset("ordinary")!;
    const store = new FixtureStore(dataset);
    setRuntimeFixtureForTest({ active: true, error: null, store });

    const initial = await getPhoneStatus();
    expect(initial.enabled).toBe(false);
    expect(initial.listening).toBe(false);
    expect(initial.credentials).toEqual([]);
    expect(initial.setupInstructions.disabledByDefault).toBe(true);
    expect(initial.setupInstructions.tailscaleServeAutoRun).toBe(false);
    expect(initial.handoff.customDeepLinksClaimed).toBe(false);
    expect(initial.handoff.targets).toHaveLength(4);

    const created = await issuePhoneCredential({ label: "Fixture iPhone", allowSensitiveDetails: false });
    expect(created.token.startsWith("amp_fixture_")).toBe(true);
    expect(created.credential.label).toBe("Fixture iPhone");
    expect(created.credential.allowSensitiveDetails).toBe(false);
    expect(created.credential.revokedAt).toBeNull();

    const afterIssue = await getPhoneStatus();
    expect(afterIssue.credentials).toHaveLength(1);
    expect(JSON.stringify(afterIssue)).not.toContain(created.token);

    const revoked = await revokePhoneCredential(created.credential.id);
    expect(revoked.alreadyRevoked).toBe(false);
    expect(revoked.credential.revokedAt).not.toBeNull();
    expect(revoked.disconnectedStreams).toBe(0);

    const afterRevoke = await getPhoneStatus();
    expect(afterRevoke.credentials[0]!.revokedAt).not.toBeNull();
  });
});
