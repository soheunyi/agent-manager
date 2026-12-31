// A reply from herdr that cannot be read must act like a lost connection: the server and desktop chats go on, the read
// counts as failed (never as an empty list), and nothing that herdr may have carried out is sent a second time.
// Every herdr here is a synthetic socket in a temporary folder.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getAgent, HerdrError, herdrRequest, HerdrWatcher, listAgents, listPaneIds, listPanes, listTabs, listWorkspaces, promptAgent, startAgent,
} from "../server/herdr.ts";
import { initializeMapReceipts } from "../server/ideaMapRequests.ts";
import { initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { localIdeaService } from "../server/localIdeaService.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { view } from "./helpers.ts";
import { fixture } from "./idleWorkerFixture.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "bad-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

type Request = { id: string; method: string; params: Record<string, unknown> };
type Reply = (request: Request, socket: net.Socket) => string | undefined;

/** A herdr that answers each request with the text that `reply` returns. */
async function fakeHerdr(dir: string, reply: Reply) {
  const path = join(dir, "h.sock");
  const herdr = { path, reply, calls: [] as Request[] };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      const lines = (buffer += chunk).split("\n");
      buffer = lines.pop()!;
      for (const line of lines) {
        const request = JSON.parse(line) as Request;
        herdr.calls.push(request);
        const text = herdr.reply(request, socket);
        if (text !== undefined) socket.write(text);
      }
    });
  });
  server.listen(path);
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((done) => server.close(done));
  });
  return herdr;
}

const ok = (request: Request, result: unknown = { type: "ok" }): string => JSON.stringify({ id: request.id, result }) + "\n";
const BAD: [string, Reply][] = [
  ["text", () => "<<not json>>\n"],
  ["a cut line", (r) => ok(r).slice(0, -5) + "\n"],
  ["null", () => "null\n"],
  ["a number", () => "7\n"],
  ["a list", () => "[]\n"],
  ["no result and no error", (r) => JSON.stringify({ id: r.id }) + "\n"],
  ["an error without a code", (r) => JSON.stringify({ id: r.id, error: {} }) + "\n"],
];
const invalid = expect.objectContaining({ code: "invalid_reply" });

describe("one request", () => {
  it.each(BAD)("rejects at once when the answer is %s, and is not sent again", async (_name, reply) => {
    const herdr = await fakeHerdr(folder(), reply);
    const calls = await Promise.allSettled([
      listAgents(herdr.path), getAgent("p1", herdr.path), promptAgent("p1", "go", herdr.path), startAgent("p1", "n", "claude", [], herdr.path),
    ]);
    expect(calls).toEqual(calls.map(() => ({ status: "rejected", reason: invalid })));
    expect(herdr.calls.map((c) => c.method).sort()).toEqual(["agent.get", "agent.list", "agent.prompt", "agent.start"]);
    herdr.reply = (r) => ok(r, { agents: [] });
    expect(await listAgents(herdr.path)).toEqual([]);
  });

  it("says that the outcome is unknown and does not repeat the answer", async () => {
    const herdr = await fakeHerdr(folder(), () => "secret screen text\n");
    const error = await promptAgent("p1", "go", herdr.path).catch((e: unknown) => e) as HerdrError;
    expect(error.message).toMatch(/agent\.prompt.*outcome is unknown/);
    expect(error.message).not.toContain("secret");
  });

  it("does not read a missing list as an empty one", async () => {
    const herdr = await fakeHerdr(folder(), (r) => ok(r, {}));
    for (const read of [listAgents, listPaneIds, listWorkspaces]) await expect(read(herdr.path)).rejects.toEqual(invalid);
    for (const read of [listPanes, listTabs]) await expect(read(null, herdr.path)).rejects.toEqual(invalid);
  });

  it("keeps normal answers, refusals and lines for other requests as before", async () => {
    const herdr = await fakeHerdr(folder(), (r) => `${JSON.stringify({ id: "other", result: 1 })}\n${ok(r, { a: 1 })}<<late>>\n`);
    expect(await herdrRequest("x", {}, herdr.path)).toEqual({ a: 1 });
    herdr.reply = (r) => JSON.stringify({ id: r.id, error: { code: "agent_not_found", message: "none" } }) + "\n";
    expect(await getAgent("p1", herdr.path)).toBeNull();
  });
});

describe("the event subscription", () => {
  it.each(BAD.slice(0, 5))("reports %s as an error, subscribes again and hears later events", async (_name, bad) => {
    let first = true;
    const herdr = await fakeHerdr(folder(), (r, socket) => {
      if (!first) return ok(r) + JSON.stringify({ event: "pane.updated" }) + "\n";
      first = false;
      return ok(r) + bad(r, socket);
    });
    const watcher = new HerdrWatcher(herdr.path);
    cleanups.push(() => watcher.stop());
    const errors: unknown[] = [];
    watcher.on("error", (e) => errors.push(e));
    // Not once(): it rejects on the error event that this test expects.
    const change = new Promise((done) => watcher.once("change", done));
    watcher.start();
    await change;
    expect(errors).toEqual([invalid]);
    expect(herdr.calls.map((c) => c.method)).toEqual(["events.subscribe", "events.subscribe"]);
  });
});

describe("a worker", () => {
  /** The real scheduler and ledger for one persistent agent, with simulated panes. */
  function workers() {
    const w = fixture(1);
    w.advance(Date.now());
    const { registry, ws, idea, snapshot } = w;
    const db = registry.getDatabase();
    const main = view({ key: "codex-app:main", kind: "codex", source: "codex-app" });
    const chat = view({ key: "codex-app:first", kind: "codex", source: "codex-app" });
    registry.addThread(ws.id, registry.reconcile([main], 9, true).get(main.key)!.id, 9);
    const agent = registry.reconcile([chat], 10, true).get(chat.key)!.id;
    registry.setAgentIdea(agent, idea.id, "user", 10);
    snapshot.health = (["herdr", "registry"] as const).map((source) => ({ source, ok: true, count: 1, error: null }));
    snapshot.workstreams![0]!.coordinatorId = null;
    snapshot.ideas = [{ id: idea.id, name: "job", workstreamId: ws.id } as NonNullable<typeof snapshot.ideas>[number]];
    const profile = { instance: "fixture", enabledLocal: (id: string) => id === ws.id, primary: (id: string, a: string) => id === "first" && a === agent };
    initializeMapReceipts(db);
    initializeIdeaPins(db);
    pinIdeaOwner(db, profile, { workstream: ws.id, idea: idea.id, threadId: "first", agent });
    const live = async () => [...w.occupants.values()];
    const turn = { id: "turn", status: "inProgress", items: [] as unknown[] };
    const path = join(folder(), "jobs.db");
    const make = () => localIdeaService({
      registry, runtime: w.runtime, workstream: ws.id, profile, phase: "active", path, machine: "local", account: () => null, live,
      alert: async () => {}, issue: () => {}, observe: () => {}, reply: async (_i: unknown, _o: object, guard: () => boolean) => guard(),
      read: async () => turn, connect: (run) => run((async () => ({ thread: { id: "first", status: { type: "idle" } } })) as Parameters<typeof run>[0]),
    });
    const events = () => new WorkerLifecycle({
      current: () => snapshot, list: live, read: async (p) => w.history.get(p) ?? "", dispatch: async () => {},
      terminal: (s, id, event) => service.terminal(s, id, event), blocked: async () => {}, publish: async () => {}, error: () => {},
    });
    let service = make();
    service.recover(snapshot, events());
    cleanups.push(() => service.close());
    return {
      ...w,
      async submit(key: string) {
        const raw = JSON.stringify({ op: "dispatch", key, brief: "Check fixture", label: key, kind: "claude" });
        const result = await service.requests.receive("token", "Bearer token", { thread: "first", raw });
        if (result.status !== 202) throw new Error(`status ${result.status}`);
        turn.items = [{ type: "commandExecution", id: key, command: "/bin/zsh -lc " + JSON.stringify(`python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '${raw}'`),
          source: "unifiedExecStartup", aggregatedOutput: result.marker + "\n", status: "completed", exitCode: 0, startedAtMs: Date.now() - 5000, completedAtMs: Date.now() }];
        await result.settled;
        await service.settle();
      },
      async pump() { service.pump(); await service.settle(); },
      async restart() {
        await service.close();
        await w.refresh();
        service = make();
        service.recover(snapshot, events());
      },
      states: () => service.store.openAttempts(ws.id).map((a) => a.state),
    };
  }

  it("that may have its brief is not prompted again, also after a normal answer and a restart", async () => {
    const herdr = await fakeHerdr(folder(), () => "<<not json>>\n");
    const w = workers();
    const simulate = w.promptAgent.getMockImplementation()!;
    // The text reaches the pane, and only then the answer is damaged.
    w.promptAgent.mockImplementation(async (pane, text) => {
      await simulate(pane, text);
      await promptAgent(pane, text, herdr.path);
    });
    await w.submit("one");
    expect(w.states()).toEqual(["unknown"]);

    herdr.reply = (r) => ok(r);
    await w.pump();
    await w.submit("one");
    await w.restart();
    await w.pump();
    expect(w.states()).toEqual(["unknown"]);
    expect(herdr.calls.map((c) => c.method)).toEqual(["agent.prompt"]);
    expect(w.startAgent).toHaveBeenCalledTimes(1);
  });
});

describe("the server", () => {
  it("stays up, keeps desktop messages, shows a lost connection and recovers by itself", async () => {
    const home = folder();
    const token = "fixture".repeat(6);
    for (const dir of [".config/agent-manager", ".codex/sessions", "bin"]) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".config/agent-manager/token"), token, { mode: 0o600 });
    const db = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
    db.exec(`CREATE TABLE threads(id TEXT, cwd TEXT, title TEXT, name TEXT, model TEXT, updated_at_ms INTEGER, updated_at INTEGER, agent_nickname TEXT,
      source TEXT, originator TEXT, archived INTEGER, thread_source TEXT, rollout_path TEXT);
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT);`);
    const chats = [randomUUID(), randomUUID()];
    for (const id of chats) {
      db.prepare("INSERT INTO threads VALUES(?,?,'chat','chat','gpt-5',?,?,null,null,'Codex Desktop',0,'user',null)").run(id, home, Date.now(), Math.floor(Date.now() / 1000));
    }
    db.close();

    const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "idle", focused: false,
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: randomUUID() } };
    const results: Record<string, unknown> = { "agent.list": { agents: [pane] }, "tab.list": { tabs: [] }, "workspace.list": { workspaces: [] } };
    const normal: Reply = (r) => ok(r, results[r.method]);
    let watch: net.Socket | undefined;
    const herdr = await fakeHerdr(home, (r, socket) => {
      if (r.method === "events.subscribe") watch = socket;
      return normal(r, socket);
    });

    // PATH holds no program, so no installed CLI can start.
    const child = spawn(process.execPath, [join(import.meta.dirname, "../server/main.ts")], {
      env: { HOME: home, PATH: join(home, "bin"), AM_PORT: "0", AM_TOKEN_USAGE: "0", AM_HERDR_SOCKET: herdr.path }, stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(child, "exit");
    cleanups.push(async () => { child.kill("SIGTERM"); await exit; });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const url = await vi.waitFor(() => {
      const found = /agent-manager on (http:\/\/127\.0\.0\.1:\d+)\//.exec(out);
      if (!found) throw new Error(out);
      return found[1]!;
    }, 15_000);
    const api = async (path: string, body?: object) => (await fetch(url + path, {
      method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }),
    })).json();
    const state = async () => {
      const snapshot = await api("/api/snapshot");
      return { herdr: snapshot.health.find((h: { source: string }) => h.source === "herdr"), pane: snapshot.agents.find((a: { herdr?: object }) => a.herdr) };
    };
    const healthy = () => vi.waitFor(async () => {
      const now = await state();
      expect(now.herdr.ok).toBe(true);
      return now.pane;
    }, 12_000);
    const id = (await healthy()).id as string;
    const chat = (await api("/api/snapshot")).agents.find((a: { key: string }) => a.key === `codex-app:${chats[1]}`).id as string;
    const from = `codex-thread:${chats[0]}`;

    // 1. The answer to one prompt is damaged. It is logged as unknown and stays a single prompt.
    herdr.reply = (r, socket) => r.method === "agent.prompt" ? "<<not json>>\n" : normal(r, socket);
    expect(await api("/api/act/send", { from, to: "w1:p1", text: "once" })).toMatchObject({ outcome: "error", error: expect.stringContaining("outcome is unknown") });

    // 2. Every answer and the event stream are damaged.
    herdr.reply = () => "<<not json>>\n";
    watch!.write("<<not json>>\n");
    const lost = await vi.waitFor(async () => {
      const now = await state();
      expect(now.herdr.ok).toBe(false);
      return now;
    }, 12_000);
    expect(lost.herdr.error).toContain("invalid_reply");
    expect(await api("/api/act/send", { from, to: chat, text: "still here" })).toMatchObject({ outcome: "queued" });
    expect((await api(`/api/act/inbox?agent=${chat}`)).messages).toHaveLength(1);
    expect(child.exitCode).toBeNull();

    // 3. herdr answers normally again. The same agent returns without a restart, and nothing was repeated.
    herdr.reply = normal;
    expect((await healthy()).id).toBe(id);
    expect(herdr.calls.filter((c) => c.method === "agent.prompt")).toHaveLength(1);
    expect(out).toContain("herdr watcher: invalid_reply");
    expect(child.exitCode).toBeNull();
  }, 60_000);
});
