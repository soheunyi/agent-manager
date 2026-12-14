// Antigravity PreInvocation hook tests: manifest shape, stdin validation, exact agy-app:<id>
// inbox lookup, fail-open behavior, timeout handling, token hygiene, and non-consuming notifications.

import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PLUGIN_DIR } from "../scripts/skill.ts";

// Each hook case starts a fresh node process. Under a full parallel suite one start can take
// over a second, so the default 5 s budget is too tight for tests that start several.
const SPAWN_TEST_TIMEOUT_MS = 20_000;

const dirs: string[] = [];
const servers: http.Server[] = [];

function makeHome(token?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-agy-hook-"));
  dirs.push(dir);
  if (token !== undefined) {
    const cfg = path.join(dir, ".config", "agent-manager");
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, "token"), token, { mode: 0o600 });
  }
  return dir;
}

async function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("unexpected server address");
  return { server, port: addr.port };
}

async function runPluginHook(stdin: string, env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number }> {
  const hooksJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "hooks.json"), "utf8")) as {
    "agent-manager-inbox": { PreInvocation: Array<{ type: string; command: string; timeout?: number }> };
  };
  const cmd = hooksJson["agent-manager-inbox"].PreInvocation[0]!.command;
  return new Promise((resolve) => {
    const child = execFile(
      "/bin/sh",
      ["-c", cmd],
      { cwd: PLUGIN_DIR, env: { ...process.env, ...env } },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number"
          ? Number((err as NodeJS.ErrnoException & { code?: number }).code)
          : err
            ? 1
            : 0;
        resolve({ stdout, stderr, code });
      },
    );
    child.stdin?.end(stdin);
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections?.();
          s.close(() => resolve());
        }),
    ),
  );
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("Antigravity PreInvocation plugin hook", () => {
  it("declares a flat PreInvocation command handler in plugin/hooks.json", () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "hooks.json"), "utf8")) as Record<string, unknown>;
    const entry = cfg["agent-manager-inbox"] as { PreInvocation?: Array<{ type?: string; command?: string; timeout?: number }> };
    expect(Array.isArray(entry?.PreInvocation)).toBe(true);
    expect(entry.PreInvocation).toHaveLength(1);
    expect(entry.PreInvocation![0]).toMatchObject({ type: "command", timeout: 5 });
    expect(entry.PreInvocation![0]!.command).toContain("./hooks/inbox-hook.mjs");
    expect(fs.existsSync(path.join(PLUGIN_DIR, "hooks", "inbox-hook.mjs"))).toBe(true);
  });

  it("fails open with {} on malformed input, missing conversationId, or missing token", async () => {
    const home = makeHome("secret-token-xyz");
    const noTokenHome = makeHome();
    const cases: Array<[string, string]> = [
      ["", home],
      ["not json{{{", home],
      ["[]", home],
      [JSON.stringify({ hookEventName: "PreInvocation" }), home],
      [JSON.stringify({ conversationId: "   " }), home],
      [JSON.stringify({ conversationId: 12345 }), home],
      [JSON.stringify({ conversationId: "c1; echo unexpected" }), home],
      [JSON.stringify({ conversationId: "conv-1" }), noTokenHome],
    ];
    for (const [stdin, dir] of cases) {
      const res = await runPluginHook(stdin, { HOME: dir, AM_PORT: "1" });
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({});
      expect(res.stderr).toBe("");
      expect(res.stdout).not.toContain("secret-token-xyz");
    }
  }, SPAWN_TEST_TIMEOUT_MS);

  it("fails open with {} when the Agent Manager is unavailable, returns an error, or times out", async () => {
    const token = "super-secret-bearer-token";
    const home = makeHome(token);

    // Closed port
    const closed = await startServer((_req, res) => res.end());
    const closedPort = closed.port;
    await new Promise<void>((resolve) => closed.server.close(() => resolve()));
    const r1 = await runPluginHook(JSON.stringify({ conversationId: "conv-down" }), { HOME: home, AM_PORT: String(closedPort) });
    expect(r1.code).toBe(0);
    expect(JSON.parse(r1.stdout)).toEqual({});
    expect(r1.stderr).toBe("");
    expect(r1.stdout + r1.stderr).not.toContain(token);

    // Non-200 HTTP response
    const errSrv = await startServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    const r2 = await runPluginHook(JSON.stringify({ conversationId: "conv-401" }), { HOME: home, AM_PORT: String(errSrv.port) });
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout)).toEqual({});
    expect(r2.stdout + r2.stderr).not.toContain(token);

    // Timeout (server stalls past 2s)
    const slowSrv = await startServer((_req, _res) => {
      // Intentionally never respond.
    });
    const started = Date.now();
    const r3 = await runPluginHook(JSON.stringify({ conversationId: "conv-slow" }), { HOME: home, AM_PORT: String(slowSrv.port) });
    const elapsed = Date.now() - started;
    expect(r3.code).toBe(0);
    expect(JSON.parse(r3.stdout)).toEqual({});
    expect(elapsed).toBeLessThan(4000);
    expect(r3.stdout + r3.stderr).not.toContain(token);
  }, SPAWN_TEST_TIMEOUT_MS);

  it("peeks at the exact inbox, emits a safe system notice and suppresses repeats", async () => {
    const token = "tok-never-leak-9876";
    const home = makeHome(token);
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const unread =
      "[Agent Manager] 1 message queued for you while you were idle. To reply, use the agent-manager skill (send) with the sender's ref.\n" +
      "- from Coordinator (ref w8:p1), 12/3/2026: MARKER-ONCE-42";

    const srv = await startServer((req, res) => {
      seen.push({ url: req.url ?? "", auth: req.headers.authorization });
      res.writeHead(200, { "Content-Type": "application/json" });
      const text = unread;
      res.end(JSON.stringify({ agent: "agy-app:conv-abc", messages: text ? [{ from: "Coordinator", fromRef: "w8:p1", text: "MARKER-ONCE-42", sentAt: 1 }] : [], text }));
    });

    const input = JSON.stringify({ conversationId: "conv-abc", invocationNum: 1, hookEventName: "PreInvocation" });
    const first = await runPluginHook(input, { HOME: home, AM_PORT: String(srv.port) });
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const parsedFirst = JSON.parse(first.stdout) as { injectSteps?: Array<Record<string, unknown>> };
    expect(parsedFirst).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("--read conv-abc") } }],
    });
    expect(first.stdout).not.toMatch(/userMessage|MARKER-ONCE-42|Coordinator|w8:p1/);
    expect(first.stdout + first.stderr).not.toContain(token);

    // Repeated invocation on the same conversation gets {} even while the message remains unread.
    const second = await runPluginHook(
      JSON.stringify({ conversationId: "conv-abc", invocationNum: 2, hookEventName: "PreInvocation" }),
      { HOME: home, AM_PORT: String(srv.port) },
    );
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({});
    expect(second.stderr).toBe("");

    const nextTurn = await runPluginHook(JSON.stringify({ conversationId: "conv-abc", invocationNum: 0 }),
      { HOME: home, AM_PORT: String(srv.port) });
    expect(JSON.parse(nextTurn.stdout)).toEqual(parsedFirst);
    expect(seen).toEqual([
      { url: "/api/act/inbox?agent=agy-app%3Aconv-abc&peek=1", auth: `Bearer ${token}` },
      { url: "/api/act/inbox?agent=agy-app%3Aconv-abc&peek=1", auth: `Bearer ${token}` },
      { url: "/api/act/inbox?agent=agy-app%3Aconv-abc&peek=1", auth: `Bearer ${token}` },
    ]);
  });

  it("handles empty inbox cleanly with {}", async () => {
    const home = makeHome("tok-empty");
    let hits = 0;
    const srv = await startServer((_req, res) => {
      hits++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ agent: "agy-app:conv-empty", messages: [], text: "" }));
    });
    const res = await runPluginHook(JSON.stringify({ conversationId: "conv-empty" }), { HOME: home, AM_PORT: String(srv.port) });
    expect(res.code).toBe(0);
    expect(hits).toBe(1);
    expect(JSON.parse(res.stdout)).toEqual({});
    expect(res.stderr).toBe("");
  });
});
