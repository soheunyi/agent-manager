// Run the production inbox route and both hook executables against isolated app and registry data.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import type { Snapshot } from "../shared/types.ts";

function makeAppFixtures(home: string, session: string): void {
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir);
  const codex = new DatabaseSync(path.join(codexDir, "state_5.sqlite"));
  codex.exec(`
    CREATE TABLE threads (id, cwd, title, name, model, updated_at_ms, updated_at,
      agent_nickname, source, archived, thread_source, originator);
    CREATE TABLE thread_spawn_edges (parent_thread_id, child_thread_id, status);
  `);
  codex.prepare(`INSERT INTO threads VALUES (?, ?, 'Codex fixture', NULL, NULL, ?, NULL,
    NULL, NULL, 0, 'user', 'Codex Desktop')`).run(session, home, Date.now());
  codex.close();

  const agyDir = path.join(home, ".gemini", "antigravity");
  fs.mkdirSync(agyDir, { recursive: true });
  const agy = new DatabaseSync(path.join(agyDir, "conversation_summaries.db"));
  agy.exec(`CREATE TABLE conversation_summaries (conversation_id, title, status, source,
    workspace_uris, last_modified_time, killed, parent_conversation_id, agent_name)`);
  agy.prepare(`INSERT INTO conversation_summaries VALUES (?, 'Antigravity fixture',
    'CASCADE_RUN_STATUS_IDLE', 'APP', '[]', ?, 0, NULL, NULL)`).run(session, new Date().toISOString());
  agy.close();

  const claudeDir = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, "local_fixture.json"), JSON.stringify({
    sessionId: "claude-local", cliSessionId: "claude-cli", lastActivityAt: Date.now(),
  }));
}

async function freePort(): Promise<number> {
  const listener = net.createServer();
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => listener.close((err) => err ? reject(err) : resolve()));
  return port;
}

type App = "codex" | "claude" | "agy";

function runHook(app: App, session: string, env: NodeJS.ProcessEnv): Promise<string> {
  const args = app === "agy" ? ["plugin/hooks/inbox-hook.mjs"] : ["scripts/inbox-hook.ts", app];
  const input = app === "agy" ? { conversationId: session } : { session_id: session };
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { env, timeout: 4000 }, (err, stdout) => {
      if (err) return reject(err);
      try {
        const out = stdout ? JSON.parse(stdout) : {};
        resolve(out.hookSpecificOutput?.additionalContext ?? out.injectSteps?.[0]?.userMessage ?? "");
      } catch (error) {
        reject(error);
      }
    });
    child.stdin?.end(JSON.stringify(input));
  });
}

it("keeps legacy and peek inbox reads separate from hook binding state", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-hook-http-"));
  const port = await freePort();
  const session = randomUUID();
  const token = randomBytes(32).toString("hex");
  const registry = path.join(home, "registry.db");
  const config = path.join(home, ".config", "agent-manager");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "token"), token, { mode: 0o600 });
  makeAppFixtures(home, session);
  const env = {
    HOME: home,
    PATH: home,
    AM_PORT: String(port),
    AM_REGISTRY: registry,
    AM_HERDR_SOCKET: path.join(home, "absent.sock"),
  };

  const server = spawn(process.execPath, ["server/main.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(server, "close");
  let stderr = "";
  server.stdout.resume();
  server.stderr.on("data", (data) => { stderr += data; });
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  async function request(url: string, method = "GET", body?: object) {
    const res = await fetch(base + url, { method, headers: auth,
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    expect(res.ok, `${method} ${url} returned ${res.status}`).toBe(true);
    return res.json();
  }
  function queue(agentId: string, text: string): void {
    const db = new DatabaseSync(registry);
    try {
      db.prepare(`INSERT INTO messages (to_agent_id, text, sent_at, via, outcome)
        VALUES (?, ?, ?, 'web', 'queued')`).run(agentId, text, Date.now());
    } finally {
      db.close();
    }
  }

  try {
    await expect.poll(async () => {
      if (server.exitCode !== null) throw new Error(stderr);
      const res = await fetch(base + "/api/snapshot", { headers: auth, signal: AbortSignal.timeout(1000) }).catch(() => null);
      return res?.status;
    }, { timeout: 6000 }).toBe(200);

    const snapshot: Snapshot = await request("/api/snapshot");
    for (const app of ["codex", "claude", "agy"] as const) {
      const agent = snapshot.agents.find((agent) => agent.source === `${app}-app`);
      expect(agent).toBeDefined();
      const id = agent!.id;
      const inbox = `/api/act/inbox?agent=${encodeURIComponent(agent!.key)}`;
      const run = () => runHook(app, app === "claude" ? "claude-cli" : session, env);
      const workstream = await request("/api/workstreams", "POST", { name: "Usage", mainAgentId: id });
      const ws = `/api/workstreams/${workstream.id}`;

      queue(id, "legacy pickup");
      expect(await request(inbox + "&peek=1&context=1")).toMatchObject({ messages: [{ text: "legacy pickup" }] });
      const ordinary = await request(inbox);
      expect(ordinary).toMatchObject({ messages: [{ text: "legacy pickup" }] });
      expect(ordinary).not.toHaveProperty("contextHeader");
      expect(await request(inbox)).toEqual({ agent: agent!.key, messages: [], text: "" });
      if (app === "agy") queue(id, "first hook message");
      const first = await run();
      expect(first).toMatch(/workstream="Usage" place=main/);
      expect(first.includes("first hook message")).toBe(app === "agy");
      expect(await run()).toBe("");

      queue(id, "message only");
      const messageOnly = await run();
      expect(messageOnly).toContain("message only");
      expect(messageOnly).not.toContain("Context:");
      expect(await run()).toBe("");

      await request(ws, "PATCH", { mainAgentId: null });
      queue(id, "member message");
      expect(await run()).toMatch(/place=member idea=none[^\n]*\n\n[\s\S]+member message/);
      expect(await run()).toBe("");

      const idea = await request("/api/ideas", "POST", { parent: workstream.id, name: "Inbox" });
      await request(`/api/agents/${id}`, "PATCH", { ideaId: idea.id });
      expect(await run()).toContain(`idea="Inbox" (${idea.id}) place=idea`);
      expect(await run()).toBe("");

      await request(`${ws}/threads/${id}`, "DELETE");
      queue(id, "after unlink");
      const peek = await request(inbox + "&peek=1&context=1");
      expect(peek).not.toHaveProperty("contextHeader");
      expect(peek.messages).toMatchObject([{ text: "after unlink" }]);
      expect(await run()).toMatch(/binding=cleared[^\n]*\n\n[\s\S]+after unlink/);
      expect(await run()).toBe("");

      const other = await request("/api/workstreams", "POST", { name: "Usage", mainAgentId: id });
      expect(other.id).not.toBe(workstream.id);
      expect(await run()).toMatch(/workstream="Usage" place=main/);
      expect(await run()).toBe("");
    }
  } finally {
    server.kill();
    await closed;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);
