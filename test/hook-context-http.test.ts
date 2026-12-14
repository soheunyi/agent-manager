// Run the production inbox route and both hook executables against isolated app and registry data.
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { resolveAgentDot } from "../shared/statusDot.ts";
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
        resolve(out.hookSpecificOutput?.additionalContext ?? out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "");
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
    const db = new DatabaseSync(registry, { timeout: 3000 });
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
    function agentFor(app: App) {
      const agent = snapshot.agents.find((agent) => agent.source === `${app}-app`);
      if (!agent) throw new Error(`Missing ${app} fixture in the snapshot`);
      return agent;
    }

    const codex = agentFor("codex");
    // The desktop source reports recent activity even with no transcript turn in progress.
    expect(codex.status).toBe("active");
    expect(resolveAgentDot(codex, snapshot.triage, snapshot.workstreams ?? [], snapshot.generatedAt).status).toBe("idle");
    const claude = agentFor("claude");
    const agy = agentFor("agy");
    const inbox = `/api/act/inbox?agent=${encodeURIComponent(codex.key)}`;
    const hookInbox = inbox + "&context=1";
    const first = await request("/api/workstreams", "POST", { name: "Usage", mainAgentId: codex.id });
    const second = await request("/api/workstreams", "POST", { name: "Review", mainAgentId: claude.id });
    await request("/api/workstreams", "POST", { name: "Antigravity", mainAgentId: agy.id });
    const original = `/api/workstreams/${first.id}`;
    const destination = `/api/workstreams/${second.id}`;

    queue(codex.id, "legacy pickup");
    const peek = await request(hookInbox + "&peek=1");
    expect(peek.messages).toMatchObject([{ text: "legacy pickup" }]);
    expect(peek).not.toHaveProperty("contextHeader");
    const legacy = await request(`/api/act/inbox?session=${session}`);
    expect(legacy.messages).toMatchObject([{ text: "legacy pickup" }]);
    expect(legacy).not.toHaveProperty("contextHeader");
    const empty = { agent: codex.key, messages: [], text: "" };
    expect(await request(inbox)).toEqual(empty);
    expect(await runHook("codex", session, env)).toMatch(/workstream="Usage" place=main/);
    expect(await request(hookInbox)).toEqual(empty);

    queue(codex.id, "message only");
    const messageOnly = await runHook("codex", session, env);
    expect(messageOnly).toContain("message only");
    expect(messageOnly).not.toContain("Context:");
    expect(await request(hookInbox)).toEqual(empty);

    await request(original, "PATCH", { mainAgentId: null });
    queue(codex.id, "member message");
    const member = await request(hookInbox);
    expect(member.contextHeader).toContain("place=member idea=none");
    expect(member.messages).toMatchObject([{ text: "member message" }]);
    const idea = await request("/api/ideas", "POST", { parent: first.id, name: "Inbox" });
    await request(`/api/agents/${codex.id}`, "PATCH", { ideaId: idea.id });
    expect((await request(hookInbox)).contextHeader).toContain(`idea="Inbox" (${idea.id}) place=idea`);
    expect(await request(hookInbox)).toEqual(empty);

    await request(`${destination}/threads`, "POST", { agentId: codex.id });
    const moved = await request(hookInbox);
    expect(moved.contextHeader).toContain('workstream="Review" place=member idea=none');
    expect(await request(`/api/act/whoami?agent=${encodeURIComponent(codex.key)}`)).toMatchObject({ idea: null });
    expect(await request(hookInbox)).toEqual(empty);

    const newIdea = await request("/api/ideas", "POST", { parent: second.id, name: "Destination idea" });
    await request(`/api/agents/${codex.id}`, "PATCH", { ideaId: newIdea.id });
    expect((await request(hookInbox)).contextHeader).toContain(`idea="Destination idea" (${newIdea.id}) place=idea`);

    await request(`${destination}/threads/${codex.id}`, "DELETE");
    queue(codex.id, "after unlink");
    const pending = await request(hookInbox + "&peek=1");
    expect(pending).not.toHaveProperty("contextHeader");
    expect(pending.messages).toMatchObject([{ text: "after unlink" }]);
    expect(await runHook("codex", session, env)).toMatch(/binding=cleared[^\n]*\n\n[\s\S]+after unlink/);
    expect(await request(hookInbox)).toEqual(empty);

    await request(`${original}/threads`, "POST", { agentId: codex.id });
    expect((await request(hookInbox)).contextHeader).toMatch(/workstream="Usage" place=main/);

    queue(claude.id, "Claude first turn");
    expect(await runHook("claude", "claude-cli", env)).toMatch(/place=main[^\n]*\n\n[\s\S]+Claude first turn/);
    expect(await runHook("claude", "claude-cli", env)).toBe("");

    const agyInbox = `/api/act/inbox?agent=${encodeURIComponent(agy.key)}&context=1`;
    expect(await request(agyInbox)).not.toHaveProperty("contextHeader");
    queue(agy.id, "Antigravity first turn");
    const agyPeek = await request(agyInbox + "&peek=1");
    expect(agyPeek.messages).toMatchObject([{ text: "Antigravity first turn" }]);
    expect(agyPeek.text).toContain("Antigravity first turn");
    expect(await runHook("agy", session, env)).toContain("--read " + session);
    expect((await request(agyInbox + "&peek=1")).messages).toEqual(agyPeek.messages);
    const read = () => new Promise<string>((resolve, reject) => {
      execFile(process.execPath, ["plugin/hooks/inbox-hook.mjs", "--read", session], { env },
        (err, stdout) => err ? reject(err) : resolve(stdout));
    });
    expect(await read()).toBe(agyPeek.text);
    expect(await read()).toBe("");
    expect(await runHook("agy", session, env)).toBe("");
  } finally {
    server.kill();
    await closed;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 45_000);
