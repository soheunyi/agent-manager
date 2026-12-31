// Main's guide tells it to send a brief with one shell command. These tests run that exact command, copied out of the
// guide. A brief must reach the one connected chat of a persistent agent without Herdr or worker access, and must go
// nowhere when the link is missing, unclear, replaced or in another Project. No real chat, Herdr or app takes part.

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const guide = (file: string): string => readFileSync(join(root, "plugin/skills", file), "utf8");
const TOKEN = "fixture".repeat(6);
const TEXT = "Check the \"rain\" table.\nDon't change $HOME or `files`.";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function command(idea: string): string {
  const section = guide("agent-manager/main.md").split("\n## Send the brief\n")[1]!.split("\n## ")[0]!;
  const block = /```sh\n([\s\S]*?)```/.exec(section)![1]!;
  expect(block).toContain("<persistent agent ID>");
  expect(block).toContain("\n<the brief>\n");
  return block.replace("<persistent agent ID>", () => idea).replace("<the brief>", () => TEXT);
}

interface Run { ok: boolean; out: string; err: string }
/** Runs the command as an agent does, with the variables of section 1 of the skill. */
function brief(url: string, me: string, idea: string): Promise<Run> {
  const env = { HOME: "/nonexistent", PATH: process.env.PATH, AM: url, ME: me, AM_AUTH: `Authorization: Bearer ${TOKEN}` };
  return new Promise((resolve) => execFile("/bin/sh", ["-c", command(idea)], { env }, (error, out, err) => resolve({ ok: !error, out, err })));
}

describe("the brief command against prepared answers", () => {
  const chat = (id: string, patch: object = {}) => ({ id, key: `codex-app:${id}`, ideaId: "rain", app: { id }, ...patch });
  const base = () => ({
    who: { isMain: true, agent: { id: "main" }, workstream: { id: "ws" } } as Record<string, unknown>,
    ws: { id: "ws", mainId: "main", threadIds: ["main", "chat"], workerRouting: { mode: "server", state: "unavailable", eligibleIdeas: [] } } as Record<string, unknown>,
    idea: { id: "rain", workstreamId: "ws", status: "open", pending: null } as Record<string, unknown>,
    agents: [chat("chat"), { id: "worker", ideaId: "rain", herdr: { paneId: "w1:p1" } }] as object[],
  });
  type State = ReturnType<typeof base>;

  async function run(change: (state: State) => void, broken?: string) {
    const state = base();
    change(state);
    const sent: { from: string; to: string; text: string }[] = [];
    const server = createServer((req, res) => {
      if (broken && req.url!.startsWith(broken)) return void req.socket.destroy();
      let body = "";
      req.on("data", (d) => (body += d)).on("end", () => {
        if (req.method === "POST") sent.push(JSON.parse(body));
        res.end(JSON.stringify(req.method === "POST" ? { outcome: "queued" }
          : req.url!.startsWith("/api/act/whoami") ? state.who
          : { workstreams: [state.ws, { id: "other", mainId: "x", threadIds: ["away"] }], ideas: [state.idea], agents: state.agents }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => server.close());
    const result = await brief(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "codex-thread:main", "rain");
    return { ...result, sent };
  }

  it.each(["unavailable", "no-eligible-idea", "draining", "active"])("sends once when worker dispatch is %s and nobody is eligible", async (state) => {
    const { ok, sent } = await run((s) => { s.ws.workerRouting = { mode: "server", state, eligibleIdeas: [] }; });
    expect(ok).toBe(true);
    expect(sent).toEqual([{ from: "codex-thread:main", to: "chat", text: `For persistent agent rain: ${TEXT}\n` }]);
  });

  it.each<[string, string, (state: State) => void]>([
    ["the chat is not Main", "not Main", (s) => { s.who.isMain = false; }],
    ["another chat became Main", "not Main", (s) => { s.ws.mainId = "next"; }],
    ["whoami is an error", "not Main", (s) => { s.who = { error: "unknown agent" }; }],
    ["the persistent agent does not exist", "no such persistent agent", (s) => { s.idea.id = "gone"; }],
    ["it belongs to another Project", "no such persistent agent", (s) => { s.idea.workstreamId = "other"; }],
    ["the user has not accepted it yet", "waits for a decision", (s) => { s.idea.pending = "new"; }],
    ["its closure waits", "waits for a decision", (s) => { s.idea.pending = "done"; }],
    ["it is closed", "closed", (s) => { s.idea.status = "dropped"; }],
    ["only a worker carries its ID", "no connected chat", (s) => { s.agents.shift(); }],
    ["two chats carry its ID", "more than one", (s) => { s.agents.push(chat("second")); }],
    ["the chat moved to another Project", "not in this Project", (s) => { s.agents = [chat("away")]; }],
    ["the linked chat is Main", "not in this Project", (s) => { s.agents = [chat("main")]; }],
    ["the linked chat has stopped", "not in this Project", (s) => { s.agents = [chat("chat", { stopped: { stoppedAt: 1 } })]; }],
  ])("sends nothing when %s", async (_name, reason, change) => {
    const { ok, err, sent } = await run(change);
    expect(sent).toEqual([]);
    expect(ok).toBe(false);
    expect(err).toContain("not sent:");
    expect(err).toContain(reason);
  });

  it.each(["/api/act/whoami", "/api/snapshot"])("sends nothing when %s gives no answer", async (route) => {
    const { ok, err, sent } = await run(() => {}, route);
    expect(sent).toEqual([]);
    expect(ok).toBe(false);
    expect(err).not.toContain("sending to");
  });

  it("shows that a brief can be saved when only the send gives no answer", async () => {
    const { ok, out, err } = await run(() => {}, "/api/act/send");
    expect({ ok, out }).toEqual({ ok: false, out: "" });
    expect(err).toContain("sending to chat");
  });
});

describe("the brief command against a server without Herdr", () => {
  /** Codex chats as the app stores them, and a real server. PATH is empty, so no installed CLI can start. */
  async function start(chats: Record<string, string>) {
    const home = mkdtempSync(join(tmpdir(), "brief-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    for (const dir of [".config/agent-manager", ".codex/sessions", "bin"]) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".config/agent-manager/token"), TOKEN, { mode: 0o600 });
    const db = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
    db.exec(`CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, name TEXT, model TEXT, updated_at_ms INTEGER, updated_at INTEGER, agent_nickname TEXT,
      source TEXT, originator TEXT, archived INTEGER, thread_source TEXT, rollout_path TEXT);
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT);`);
    for (const [name, id] of Object.entries(chats)) {
      const rollout = join(home, ".codex/sessions", `rollout-${id}.jsonl`);
      writeFileSync(rollout, "\n");
      db.prepare("INSERT INTO threads VALUES(?,?,?,?,'gpt-5',?,?,null,null,'Codex Desktop',0,'user',?)")
        .run(id, home, name, name, Date.now(), Math.floor(Date.now() / 1000), rollout);
    }
    db.close();
    const child = spawn(process.execPath, [join(root, "server/main.ts")], {
      cwd: root,
      env: { HOME: home, PATH: join(home, "bin"), AM_PORT: "0", AM_TOKEN_USAGE: "0", AM_HERDR_SOCKET: join(home, "none.sock") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(child, "exit");
    cleanups.push(async () => { child.kill("SIGTERM"); await exit; });
    let out = "";
    const url = await new Promise<string>((resolve, reject) => {
      const read = (d: Buffer) => {
        out += d;
        const found = /agent-manager on (http:\/\/127\.0\.0\.1:\d+)\//.exec(out);
        if (found) resolve(found[1]!);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("exit", () => reject(new Error(out)));
    });
    const api = async (method: string, path: string, body?: object): Promise<{ status: number; body: any }> => {
      const res = await fetch(url + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }) });
      return { status: res.status, body: await res.json() };
    };
    return { url, api };
  }

  it("delivers a brief once, follows a replaced link, and still refuses workers", async () => {
    const chats = { main: randomUUID(), rain: randomUUID(), next: randomUUID(), away: randomUUID() };
    const { url, api } = await start(chats);
    const agents = (await api("GET", "/api/snapshot")).body.agents as { id: string; key: string }[];
    const id = (name: keyof typeof chats): string => agents.find((a) => a.key === `codex-app:${chats[name]}`)!.id;
    const inbox = async (name: keyof typeof chats): Promise<string[]> =>
      (await api("GET", `/api/act/inbox?agent=${id(name)}`)).body.messages.map((m: { text: string }) => m.text);
    const project = async (name: string, main: string): Promise<string> =>
      (await api("POST", "/api/workstreams", { name, mainAgentId: main })).body.id;

    const soil = await project("Soil", id("main"));
    const other = await project("Other", id("away"));
    const rain = (await api("POST", "/api/ideas", { parent: soil, name: "Rain", description: "" })).body.id as string;
    const foreign = (await api("POST", "/api/ideas", { parent: other, name: "Wind", description: "" })).body.id as string;
    const me = `codex-thread:${chats.main}`;

    const unlinked = await brief(url, me, rain);
    expect(unlinked.err).toContain("no connected chat");

    await api("PATCH", `/api/agents/${id("rain")}`, { ideaId: rain });
    const who = (await api("GET", `/api/act/whoami?agent=${me}`)).body;
    expect(who.workerRouting).toEqual({ mode: "server", state: "unavailable", eligibleIdeas: [] });

    const first = await brief(url, me, rain);
    expect(JSON.parse(first.out)).toMatchObject({ outcome: "queued" });
    expect(await inbox("rain")).toEqual([`For persistent agent ${rain}: ${TEXT}`]);
    expect(await inbox("rain")).toEqual([]);

    // A worker still needs verified access, also for the chat that got the brief.
    const worker = await api("POST", "/api/act/idea-worker", { thread: chats.rain, raw: JSON.stringify({ op: "dispatch", key: "k", label: "l", brief: "b" }) });
    expect(worker.status).toBe(409);

    expect((await brief(url, me, foreign)).err).toContain("no such persistent agent");
    expect((await brief(url, `codex-thread:${chats.rain}`, rain)).err).toContain("not Main");

    await api("PATCH", `/api/agents/${id("next")}`, { ideaId: rain });
    expect((await brief(url, me, rain)).ok).toBe(true);
    expect(await inbox("next")).toHaveLength(1);
    expect(await inbox("rain")).toEqual([]);
    // The earlier chat can see that it lost the role that a late brief names.
    expect((await api("GET", `/api/act/whoami?agent=codex-thread:${chats.rain}`)).body.idea).toBeNull();
  }, 30_000);
});

describe("the guides", () => {
  it("do not make worker access a condition for a brief", () => {
    const main = guide("agent-manager/main.md");
    expect(main).not.toMatch(/only those in `workerRouting\.eligibleIdeas` count/);
    expect(main).not.toMatch(/If the state is not active or the owner is missing, leave the task unassigned/);
    expect(main).toContain("None of this stops a brief.");
    expect(guide("project-atlas/SKILL.md")).toContain("It works without Herdr and without workers.");
  });

  it("keep the check for workers and tell a replaced chat not to start", () => {
    expect(guide("agent-manager/main.md")).toContain("Main never submits a worker request.");
    const idea = guide("agent-manager/idea.md");
    expect(idea).toContain("Check `dispatch=server state=active enrolled=yes`");
    expect(idea).toMatch(/connection is gone, do not start/);
  });

  // Antigravity refuses a skill file over 24,000 bytes.
  it.each(["project-atlas/SKILL.md", "agent-manager/main.md", "agent-manager/idea.md"])("keep %s small enough for Antigravity", (file) => {
    expect(Buffer.byteLength(guide(file))).toBeLessThanOrEqual(24_000);
  });
});
