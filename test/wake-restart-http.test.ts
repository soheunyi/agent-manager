// Runs the real server twice on isolated app and registry data, with a stand-in for the Codex command.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { view } from "./helpers.ts";

const THREAD = "11111111-1111-4111-8111-111111111111";
const CLAUDE = "local_absent";
let home: string;
let ids: { codex: string; claude: string };
let stop: (() => Promise<void>) | null = null;

// `codex queue` adds an item, and the app server lists and deletes items. The file outlives the Agent Manager server.
const FAKE_CODEX = `#!${process.execPath}
const fs = require("node:fs"), file = __dirname + "/queue.json";
const load = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const save = items => fs.writeFileSync(file, JSON.stringify(items));
const args = process.argv.slice(2);
if (args[0] === "queue") {
  const items = load(), id = "aaaaaaaa-0000-4000-8000-00000000000" + (items.length + 1);
  save([...items, { id, input: [{ type: "text", text: args[4] }] }]);
  console.log("Queued message " + id + " for thread " + args[2] + ".");
} else require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  let result = {};
  if (method === "thread/queue/list") result = { data: load(), nextCursor: null };
  if (method === "thread/queue/delete") { result = { deleted: true }; save(load().filter(i => i.id !== params.queuedSubmissionId)); }
  if (id) console.log(JSON.stringify({ id, result }));
});
`;
const queue = (): { id: string; input: { text: string }[] }[] => {
  const file = path.join(home, "queue.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
};

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-wake-http-")));
  fs.writeFileSync(path.join(home, "codex"), FAKE_CODEX, { mode: 0o700 });
  fs.mkdirSync(path.join(home, ".codex"));
  const codex = new DatabaseSync(path.join(home, ".codex", "state_5.sqlite"));
  codex.exec(`create table threads (id, cwd, title, name, model, updated_at_ms, updated_at, agent_nickname, source, archived, thread_source, originator, rollout_path);
    create table thread_spawn_edges (parent_thread_id, child_thread_id, status)`);
  codex.prepare("insert into threads values (?, ?, 'Main', null, null, ?, null, null, null, 0, 'user', 'Codex Desktop', null)").run(THREAD, home, Date.now());
  codex.close();
  const claude = path.join(home, "Library", "Application Support", "Claude", "claude-code-sessions");
  fs.mkdirSync(claude, { recursive: true });
  fs.writeFileSync(path.join(claude, `${CLAUDE}.json`), JSON.stringify({ sessionId: CLAUDE, cliSessionId: "cli-absent", title: "Absent", lastActivityAt: Date.now() }));
  const registry = new Registry(path.join(home, "registry.db"));
  const chats = [
    view({ key: `codex-app:${THREAD}`, source: "codex-app", kind: "codex", title: "Main", app: { id: THREAD, model: null } }),
    view({ key: `claude-app:${CLAUDE}`, source: "claude-app", kind: "claude", title: "Absent", app: { id: CLAUDE, model: null, cliSessionId: "cli-absent" } }),
  ];
  const rows = registry.reconcile(chats, Date.now(), true);
  ids = { codex: rows.get(chats[0]!.key)!.id, claude: rows.get(chats[1]!.key)!.id };
  const ws = registry.createWorkstream("Work", ids.codex);
  registry.addThread(ws.id, ids.claude);
  registry.close();
});
afterEach(async () => {
  await stop?.();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

async function start() {
  const listener = net.createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as net.AddressInfo;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const token = randomBytes(32).toString("hex");
  const config = path.join(home, ".config", "agent-manager");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, "token"), token, { mode: 0o600 });
  const server = spawn(process.execPath, ["server/main.ts"], {
    env: { HOME: home, PATH: home, AM_PORT: String(port), AM_REGISTRY: path.join(home, "registry.db"), AM_HERDR_SOCKET: path.join(home, "absent.sock") },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  server.stderr.on("data", data => { stderr += data; });
  const closed = once(server, "close");
  stop = async () => { stop = null; server.kill("SIGTERM"); await closed; };
  const call = async (url: string, body?: object) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return await res.json() as any;
  };
  await vi.waitFor(async () => {
    const { agents } = await call("/api/snapshot");
    expect(agents.map((a: { id?: string }) => a.id), stderr).toEqual(expect.arrayContaining([ids.codex, ids.claude]));
  }, { timeout: 15_000, interval: 100 });
  return call;
}

it("cancels the notice of a message that is picked up after a restart, but not on a peek", async () => {
  let call = await start();
  const sent = await call("/api/act/send", { from: ids.claude, to: ids.codex, text: "report" });
  expect(sent.codexNotice).toBe("queued");
  expect(queue()).toHaveLength(1);
  await stop!();

  call = await start();
  expect((await call(`/api/act/inbox?agent=codex-app:${THREAD}&peek=1`)).messages).toHaveLength(1);
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(queue()).toHaveLength(1);
  expect((await call(`/api/act/inbox?agent=codex-app:${THREAD}`)).messages).toHaveLength(1);
  await vi.waitFor(() => expect(queue()).toEqual([]), { timeout: 5000 });
}, 40_000);

it("tells Main once about mail for a chat without a process, also after a restart", async () => {
  const registry = new Registry(path.join(home, "registry.db"));
  registry.logMessage({ from_agent_id: ids.codex, to_agent_id: ids.claude, text: "brief", sent_at: Date.now() - 11 * 60_000, via: "am", outcome: "queued", error: null });
  registry.close();
  const inbox = async (call: Awaited<ReturnType<typeof start>>, ref: string) => (await call(`/api/act/inbox?agent=${ref}&peek=1`)).messages as { text: string }[];
  let call = await start();
  await vi.waitFor(async () => expect(await inbox(call, `codex-app:${THREAD}`)).toHaveLength(1), { timeout: 10_000, interval: 200 });
  expect((await inbox(call, `codex-app:${THREAD}`))[0]!.text).toContain('"Absent"');
  await stop!();
  call = await start();
  await new Promise(resolve => setTimeout(resolve, 6000));
  expect(await inbox(call, `codex-app:${THREAD}`)).toHaveLength(1);
  expect(await inbox(call, `claude-app:${CLAUDE}`)).toHaveLength(1);
}, 40_000);
