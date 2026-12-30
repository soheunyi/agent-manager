// Runs the real server on isolated app and registry data. A socket in this test stands in for the idle Claude chat.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { view } from "./helpers.ts";

const uuid = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const chats = [1, 2, 3].map(n => ({ host: `local_${uuid(n)}`, cli: uuid(n + 3) }));
const [main, closed, idle] = chats as [typeof chats[0], typeof chats[0], typeof chats[0]];
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

it("asks the idle chat, and gives the target only to that chat's prompt hook, once", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-rh-")));
  cleanup.push(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const records = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions", "account", "org");
  const sessions = path.join(home, ".claude", "sessions");
  fs.mkdirSync(records, { recursive: true });
  fs.mkdirSync(sessions, { recursive: true });
  for (const { host, cli } of chats) fs.writeFileSync(path.join(records, `${host}.json`), JSON.stringify({ sessionId: host, cliSessionId: cli, cwd: home, title: host, lastActivityAt: Date.now() }));

  const prompts: string[] = [];
  const socket = path.join(home, "s");
  const chat = net.createServer(s => { let text = ""; s.on("data", d => { text += d; }).on("end", () => { if (text) prompts.push(JSON.parse(text).message.content); }).on("error", () => {}); });
  await new Promise<void>(resolve => chat.listen(socket, resolve));
  cleanup.push(() => new Promise<void>(resolve => chat.close(() => resolve())));
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, hostSessionId: idle.host, sessionId: idle.cli, entrypoint: "claude-desktop", kind: "interactive", status: "idle", updatedAt: Date.now() - 60_000, messagingSocketPath: socket,
  }));

  const registry = new Registry(path.join(home, "registry.db"));
  const views = chats.map(({ host, cli }) => view({ key: `claude-app:${host}`, title: host, app: { id: host, model: null, cliSessionId: cli } }));
  const rows = registry.reconcile(views, Date.now(), true);
  const ids = views.map(v => rows.get(v.key)!.id) as [string, string, string];
  const ws = registry.createWorkstream("Work", ids[0]);
  registry.addThread(ws.id, ids[1]);
  registry.addThread(ws.id, ids[2]);
  const { id: message } = registry.logMessage({ from_agent_id: ids[0], to_agent_id: ids[1], text: "secret body", sent_at: Date.now() - 60_000, via: "am", outcome: "queued", error: null });
  registry.close();
  // The last server could not write this notice.
  const db = new DatabaseSync(path.join(home, "registry.db"));
  db.exec("create table if not exists unsent_notices (message_id integer primary key, agent_id text not null)");
  db.prepare("insert into unsent_notices values (?, ?)").run(message, ids[1]);
  db.close();

  const listener = net.createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as net.AddressInfo;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const token = randomBytes(32).toString("hex");
  fs.mkdirSync(path.join(home, ".config", "agent-manager"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "agent-manager", "token"), token, { mode: 0o600 });
  const env = { HOME: home, PATH: home, AM_PORT: String(port), AM_REGISTRY: path.join(home, "registry.db"), AM_HERDR_SOCKET: path.join(home, "absent.sock") };
  const server = spawn(process.execPath, ["server/main.ts"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  server.stderr.on("data", d => { stderr += d; });
  const ended = once(server, "close");
  cleanup.push(async () => { server.kill("SIGTERM"); await ended; });

  await vi.waitFor(() => expect(prompts, stderr).toHaveLength(1), { timeout: 20_000, interval: 100 });
  expect(prompts[0]).not.toMatch(/local_|secret/);

  // The unchanged prompt hook, as Claude runs it.
  const hook = async (session: string) => {
    const child = spawn(process.execPath, ["scripts/inbox-hook.ts", "claude"], { env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.stdin.end(JSON.stringify({ session_id: session, cwd: home, hook_event_name: "UserPromptSubmit" }));
    await once(child, "close");
    return out;
  };
  const get = async (query: string) => (await fetch(`http://127.0.0.1:${port}/api/act/inbox?${query}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) })).json() as Promise<{ text: string; messages: unknown[] }>;
  expect((await get(`agent=claude-app:${idle.host}`)).text).toBe("");
  expect((await get(`session=${idle.cli}&context=1&peek=1`)).text).toBe("");
  expect(await hook(main.cli)).not.toContain(closed.host);
  const given = await hook(idle.cli);
  expect(given).toContain(closed.host);
  expect(given).not.toContain("secret");
  expect(await hook(idle.cli)).not.toContain(closed.host);
  expect((await get(`agent=claude-app:${closed.host}&peek=1`)).messages).toHaveLength(1);

  // The woken chat's own hook takes the original message.
  expect(await hook(closed.cli)).toContain("secret body");
  expect((await get(`agent=claude-app:${closed.host}&peek=1`)).messages).toHaveLength(0);
  expect(prompts).toHaveLength(1);
}, 40_000);
