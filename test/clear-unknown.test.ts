// Synthetic jobs, chats and Herdr sockets in a temporary home. No real worker, chat or profile is used.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { clearUnknown, listUnknown, previewUnknown, readHerdr, type Live } from "../server/clearUnknown.ts";
import { ExecutionStore, type WorkerRef } from "../server/executionStore.ts";
import type { HerdrAgent, HerdrPane } from "../server/herdr.ts";
import { trialStore } from "../server/localTrialCore.ts";
import { Registry } from "../server/registry.ts";
import { inspectStoppedMode, reserveModeAwareService } from "../server/registryWriter.ts";
import { workersOn } from "../server/workersOn.ts";
import { herdrView, view } from "./helpers.ts";
import { emptyBox } from "./idleWorkerFixture.ts";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "clear-"));
  vi.stubEnv("HOME", home);
  for (const key of ["CODEX_HOME", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256", "AM_HERDR_SOCKET"]) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const registryFile = () => join(home, ".config/agent-manager/registry.db");
function withRegistry<T>(fn: (registry: Registry) => T): T {
  const registry = new Registry(registryFile());
  try { return fn(registry); } finally { registry.close(); }
}
const backups = () => readdirSync(join(home, ".config/agent-manager/writer/backups"));
const nothing = async (): Promise<Live> => ({ agents: [], panes: [] });
const agentRow = (pane: string, agent: string, session?: string) => ({ pane_id: pane, workspace_id: "w", tab_id: "t", agent,
  agent_status: "idle", focused: false, ...(session && { agent_session: { value: session } }) }) as HerdrAgent;
const shell = (pane: string) => ({ pane_id: pane, workspace_id: "w", tab_id: "t", agent: null }) as HerdrPane;

type At = "queued" | "starting" | "running" | "unknown" | "succeeded" | "abandoned";
/** A stopped profile with one project, and tools to put jobs in its ledger. */
function profile() {
  reserveModeAwareService().db.close();
  const { ws, idea } = withRegistry(registry => {
    const ws = registry.createWorkstream("Work", null).id;
    return { ws, idea: registry.addIdea(ws, "Parser", "", "user", false).id };
  });
  workersOn("Work");
  const mode = inspectStoppedMode().mode!;
  const path = trialStore(mode.instance);
  const owner = { workstream: ws, scope: "idea:" + idea, agent: "chat", generation: 1 };
  function ledger<T>(fn: (store: ExecutionStore) => T): T {
    const store = new ExecutionStore(path, { deliveryTarget: () => owner });
    try { return fn(store); } finally { store.close(); }
  }
  /** `ended: false` leaves the worker live in the registry. */
  function job(key: string, at: At, { ended = true, completion = "individual" as string | { batch: string; size: number } } = {}) {
    const pane = herdrView("w:" + key, "claude", "session-" + key);
    const worker = withRegistry(registry => {
      const id = registry.reconcile([pane], 10, true).get(pane.key)!.id;
      if (ended) registry.reconcile([], 20, true);
      return id;
    });
    return ledger(store => {
      const { task } = store.submitLocalTask(owner, key, { request: { idea, label: key, brief: "Do " + key }, completion });
      const queued = store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
      if (queued.kind !== "queued") throw Error(queued.kind);
      const id = queued.attempt.attemptId;
      let ref: WorkerRef = { worker, session: "session-" + key };
      if (at !== "queued") {
        const start = store.beginStart({ attemptId: id, worker: ref, placement: { machine: mode.instance, pane: "w:" + key, provider: "claude", accountKey: null } });
        if (start.kind !== "started") throw Error(start.kind);
        ref = start.attempt.worker!;
        if (at !== "starting") store.markRunning({ attemptId: id, worker: ref });
        if (at === "unknown" || at === "abandoned") store.markUnknown({ attemptId: id, reason: "worker missing or replaced on restart" });
        if (at === "abandoned") store.abandonAttempt({ attemptId: id, reason: "earlier" });
        if (at === "succeeded") store.recordResult({ attemptId: id, worker: ref, outcome: { status: "succeeded", result: "done" } });
      }
      return { id, worker, ref };
    });
  }
  /** Everything in the ledger, without opening it for writing. */
  function rows() {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return ["tasks", "attempts", "results", "outbox", "assignments", "delivery_claims"].map(t => db.prepare(`SELECT * FROM ${t}`).all()); }
    finally { db.close(); }
  }
  return { ws, idea, mode, path, owner, ledger, job, rows };
}

describe("the preview", () => {
  it("names the job, its worker and what waits behind it, and changes nothing", async () => {
    const p = profile();
    const lost = p.job("lost", "unknown");
    const next = p.job("next", "queued");
    const before = p.rows(), saved = backups();
    expect((await listUnknown()).map(({ project, job }) => [project, job.id])).toEqual([["Work", lost.id]]);
    const shown = await previewUnknown(lost.id, nothing);
    expect(shown).toMatchObject({ project: "Work", idea: "Parser", sameChat: false, refusals: [], code: expect.stringMatching(/^[0-9a-f]{12}$/),
      job: { state: "unknown", label: "lost", completion: "individual", pane: "w:lost", session: "session-lost", provider: "claude" }, worker: { endedAt: 20 } });
    expect(shown.others.map(o => [o.id, o.state])).toEqual([[next.id, "queued"]]);
    expect(await previewUnknown(lost.id, nothing)).toEqual(shown);
    expect(p.rows()).toEqual(before);
    expect(backups()).toEqual(saved);
  });

  it.each([["queued", "has not started"], ["starting", "was starting"], ["running", "still counts as running"],
    ["succeeded", "already has a result"], ["abandoned", "already closed"]] as const)("does not treat a %s job as unknown", async (at, text) => {
    const p = profile();
    const { id } = p.job("one", at);
    const before = p.rows();
    const read = vi.fn(nothing);
    const shown = await previewUnknown(id, read);
    expect(shown.code).toBeNull();
    expect(shown.refusals).toEqual([expect.stringContaining(text)]);
    if (at !== "abandoned") await expect(clearUnknown(id, "0".repeat(12), "checked", read)).rejects.toThrow(text);
    expect(p.rows()).toEqual(before);
    expect(await listUnknown()).toEqual([]);
  });

  it("explains a running server, a missing profile and a wrong ID", async () => {
    await expect(listUnknown()).rejects.toThrow("No Project Atlas data");
    expect(readdirSync(home)).toEqual([]);
    const p = profile();
    const { id } = p.job("one", "unknown");
    await expect(previewUnknown("att_none", nothing)).rejects.toThrow("No worker job has the ID");
    const server = reserveModeAwareService();
    try {
      await expect(previewUnknown(id, nothing)).rejects.toThrow("The server is running");
      await expect(clearUnknown(id, "0".repeat(12), "checked", nothing)).rejects.toThrow("The server is running");
    } finally { server.db.close(); }
  });
});

describe("a worker that may still run", () => {
  it.each<[string, Live, string]>([
    ["its session in another pane", { agents: [agentRow("w:9", "claude", "session-lost")], panes: [] }, "session is open"],
    ["its pane with a plain shell", { agents: [], panes: [shell("w:lost")] }, "w:lost still exists"],
    ["its pane with another agent", { agents: [agentRow("w:lost", "codex", "other")], panes: [] }, "w:lost still exists"],
    ["a pane of its kind without a session", { agents: [agentRow("w:9", "claude")], panes: [] }, "could be this worker"],
  ])("is not cleared when Herdr shows %s", async (_name, live, text) => {
    const p = profile();
    const { id } = p.job("lost", "unknown");
    const { code } = await previewUnknown(id, nothing);
    const before = p.rows(), saved = backups();
    const read = async () => live;
    expect(await previewUnknown(id, read)).toMatchObject({ code: null, refusals: [expect.stringContaining(text)] });
    await expect(clearUnknown(id, code!, "It looked old", read)).rejects.toThrow(text);
    expect(p.rows()).toEqual(before);
    expect(backups()).toEqual(saved);
  });

  it("does not stop on agents that are clearly others", async () => {
    const p = profile();
    const { id } = p.job("lost", "unknown");
    const live = { agents: [agentRow("w:1", "claude", "other"), agentRow("w:2", "agy")], panes: [shell("w:1"), shell("w:3")] };
    expect((await previewUnknown(id, async () => live)).refusals).toEqual([]);
  });

  it("is not assumed gone because Herdr does not answer, answers badly or the job is old", async () => {
    const p = profile();
    const { id } = p.job("lost", "unknown");
    const old = new DatabaseSync(p.path);
    old.exec("UPDATE attempts SET updated_at=1");
    old.close();
    const before = p.rows();
    const { code } = await previewUnknown(id, nothing);
    const socket = join(home, "h.sock");
    const missing = () => readHerdr(socket);
    expect((await previewUnknown(id, missing)).refusals).toEqual([expect.stringContaining("Herdr cannot be read")]);
    await expect(clearUnknown(id, code!, "It is old", missing)).rejects.toThrow("Herdr cannot be read");
    const herdr = createServer(conn => conn.on("data", data => conn.write(JSON.stringify({ id: JSON.parse(String(data)).id, result: {} }) + "\n")));
    herdr.listen(socket);
    await once(herdr, "listening");
    try { expect((await previewUnknown(id, missing)).refusals).toEqual([expect.stringContaining("Herdr cannot be read")]); }
    finally { herdr.close(); }
    expect(p.rows()).toEqual(before);
  });

  it("is not cleared while the server has not seen it end, or when its record is gone", async () => {
    const p = profile();
    const { id, worker } = p.job("lost", "unknown", { ended: false });
    expect((await previewUnknown(id, nothing)).refusals).toEqual([expect.stringContaining("not yet seen this worker end")]);
    withRegistry(registry => registry.getDatabase().prepare("UPDATE agents SET ended_at=5, agent_session='other' WHERE id=?").run(worker));
    expect((await previewUnknown(id, nothing)).refusals).toEqual([expect.stringContaining("missing or changed")]);
  });
});

describe("clearing", () => {
  it("closes only the chosen job, keeps its history and a backup, and does nothing the second time", async () => {
    const p = profile();
    const lost = p.job("lost", "unknown"), other = p.job("other", "unknown"), done = p.job("done", "succeeded"), next = p.job("next", "queued");
    const [tasks, attempts, ...rest] = p.rows();
    const saved = backups();
    const { code } = await previewUnknown(lost.id, nothing);
    const cleared = await clearUnknown(lost.id, code!, " Its branch has no commits ", nothing);
    expect(cleared).toEqual({ changed: true, backup: expect.stringContaining("backups") });
    const after = p.rows();
    expect([after[0], ...after.slice(2)]).toEqual([tasks, ...rest]);
    const mine = (all: typeof attempts) => all!.find(a => a.attempt_id === lost.id)!;
    expect(after[1]!.filter(a => a.attempt_id !== lost.id)).toEqual(attempts!.filter(a => a.attempt_id !== lost.id));
    expect(mine(after[1])).toEqual({ ...mine(attempts), state: "abandoned", updated_at: expect.any(Number),
      reason: expect.stringMatching(/^cleared by a person: Its branch has no commits \(unknown since .*: worker missing or replaced on restart\)$/) });
    expect(backups()).toHaveLength(saved.length + 1);
    const image = new DatabaseSync(join(cleared.backup!, `local-${p.mode.instance}.db`), { readOnly: true });
    try { expect(image.prepare("SELECT state FROM attempts WHERE attempt_id=?").get(lost.id)?.state).toBe("unknown"); } finally { image.close(); }

    expect(await clearUnknown(lost.id, code!, "again", nothing)).toEqual({ changed: false, backup: null });
    expect(p.rows()).toEqual(after);
    expect(backups()).toHaveLength(saved.length + 1);
    p.ledger(store => {
      expect(store.openAttempts(p.ws).map(a => a.attemptId)).toEqual([other.id, next.id]);
      expect(store.getAttempt(done.id)?.result?.result).toBe("done");
    });
  });

  it("does not record a late result and does not run a repeated request", async () => {
    const p = profile();
    const { id, ref } = p.job("lost", "unknown");
    await clearUnknown(id, (await previewUnknown(id, nothing)).code!, "checked", nothing);
    p.ledger(store => {
      const before = store.getAttempt(id);
      expect(store.recordResult({ attemptId: id, worker: ref, outcome: { status: "succeeded", result: "late" } }).kind).toBe("late");
      const task = store.getTaskByKey(p.ws, "lost")!;
      expect(store.submitLocalTask(p.owner, "lost", (task.payload as { request: null }).request).kind).toBe("duplicate");
      expect(store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" })).toMatchObject({ kind: "duplicate", attempt: { state: "abandoned" } });
      expect(store.getAttempt(id)).toEqual(before);
      expect(store.localCandidates(p.ws)).toEqual([]);
    });
  });

  it("lets a finished batch report the rest and name the cleared part", async () => {
    const p = profile();
    const completion = { batch: "b", size: 2 };
    const { id } = p.job("lost", "unknown", { completion });
    const done = p.job("done", "succeeded", { completion });
    p.ledger(store => expect(store.localCandidates(p.ws)).toEqual([]));
    await clearUnknown(id, (await previewUnknown(id, nothing)).code!, "checked", nothing);
    p.ledger(store => {
      const [candidate] = store.localCandidates(p.ws);
      expect(store.claimReport(candidate!.receiptId, p.owner)?.report).toMatchObject({ abandonedAfterStart: [id], results: [{ attemptId: done.id }] });
    });
  });

  it("refuses an old or wrong code and an empty note", async () => {
    const p = profile();
    const { id } = p.job("lost", "unknown");
    const { code } = await previewUnknown(id, nothing);
    await expect(clearUnknown(id, "0".repeat(12), "checked", nothing)).rejects.toThrow("does not match");
    for (const note of ["", "  ", "two\nlines", "x".repeat(201)]) await expect(clearUnknown(id, code!, note, nothing)).rejects.toThrow("one line");
    p.job("next", "queued"); // One more job would start now, so the person has to see it.
    const before = p.rows();
    await expect(clearUnknown(id, code!, "checked", nothing)).rejects.toThrow("does not match");
    expect(p.rows()).toEqual(before);
  });

  it("stops when the worker comes back during the backup", async () => {
    const p = profile();
    const { id } = p.job("lost", "unknown");
    const { code } = await previewUnknown(id, nothing);
    const before = p.rows();
    const read = vi.fn(nothing).mockResolvedValueOnce({ agents: [], panes: [] }).mockResolvedValue({ agents: [agentRow("w:9", "claude", "session-lost")], panes: [] });
    await expect(clearUnknown(id, code!, "checked", read)).rejects.toThrow("session is open");
    expect(p.rows()).toEqual(before);
  });

  it("does not settle another job that a crash left starting", async () => {
    const p = profile();
    const { id } = p.job("lost", "unknown");
    p.job("crashed", "starting");
    const before = p.rows();
    await expect(clearUnknown(id, (await previewUnknown(id, nothing)).code!, "checked", nothing)).rejects.toThrow("did not shut down cleanly");
    expect(p.rows()).toEqual(before);
  });
});

it("frees the queue of a real server: the waiting job starts once and the cleared one is not sent again", async () => {
  // One Codex chat, verified by the server through the fake `codex` program below.
  mkdirSync(join(home, ".codex"));
  const chats = new DatabaseSync(join(home, ".codex/state_5.sqlite"));
  chats.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT); CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('one','Codex Desktop',0,'user');`);
  chats.close();
  reserveModeAwareService().db.close();
  withRegistry(registry => {
    const chat = (id: string) => view({ key: "codex-app:" + id, source: "codex-app", kind: "codex" });
    const ids = registry.reconcile([chat("main"), chat("one")], 1, true);
    const ws = registry.createWorkstream("Work", ids.get("codex-app:main")!.id).id;
    registry.setAgentIdea(ids.get("codex-app:one")!.id, registry.addIdea(ws, "Parser", "", "user", false).id, "user");
  });
  workersOn("Work");
  const path = trialStore(inspectStoppedMode().mode!.instance);

  const items: object[] = [];
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(proxy, "listening");
  proxy.on("connection", ws => ws.on("message", data => {
    const { id, method } = JSON.parse(data.toString());
    if (!id) return;
    const result = method === "thread/read" ? { thread: { id: "one", status: { type: "active" } } }
      : method === "thread/turns/list" ? { data: [{ id: "turn", status: "inProgress", items }] } : {};
    ws.send(JSON.stringify({ id, result }));
  }));
  writeFileSync(join(home, "codex"), `#!${process.execPath}\nconst s=require('node:net').connect(${(proxy.address() as { port: number }).port},'127.0.0.1');process.stdin.pipe(s).pipe(process.stdout);`, { mode: 0o700 });
  const token = "fixture".repeat(6);
  writeFileSync(join(home, ".config/agent-manager/token"), token, { mode: 0o600 });

  const base = { ...agentRow("p", "claude", "original"), name: "first", interactive_ready: true };
  let panes: object[] = [base];
  let started = 0;
  const prompts: string[] = [];
  const socket = join(home, "h.sock");
  const herdr = createServer(conn => {
    conn.on("error", () => {});
    let rest = "";
    conn.on("data", chunk => {
      const lines = (rest += chunk).split("\n");
      rest = lines.pop()!;
      for (const text of lines) {
        const { id, method, params: q } = JSON.parse(text);
        let result: unknown = {};
        if (method === "workspace.list") result = { workspaces: [{ workspace_id: "w", label: "Work" }] };
        if (method === "tab.list") result = { tabs: [{ tab_id: "workers", workspace_id: "w", label: "workers" }] };
        // An empty shell waits for the next worker, except when the worker pane is gone for good.
        if (method === "pane.list") result = { panes: [...panes, ...(panes.length === 1 ? [{ pane_id: "worker" + started, workspace_id: "w", tab_id: "workers", agent: null }] : [])] };
        if (method === "agent.list") result = { agents: panes };
        if (method === "agent.get") result = { agent: panes.find(a => (a as HerdrAgent).pane_id === q.target) };
        if (method === "agent.read") result = { text: emptyBox };
        if (method === "agent.start") panes.push({ ...base, pane_id: q.pane_id, tab_id: "workers", name: q.name, agent: q.kind, agent_session: { value: "worker-session-" + started++ } });
        if (method === "agent.prompt") prompts.push(q.text);
        conn.write(JSON.stringify({ id, result }) + "\n");
      }
    });
  });
  herdr.listen(socket);
  await once(herdr, "listening");

  let out = "";
  const env = { HOME: home, PATH: home, AM_PORT: "0", AM_TOKEN_USAGE: "0", AM_HERDR_SOCKET: socket };
  async function serve() {
    out = "";
    const child = spawn(process.execPath, ["server/main.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
    const exit = once(child, "exit");
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { out += d; });
    const stop = async () => { child.kill("SIGINT"); await exit; };
    try { await vi.waitFor(() => expect(out).toContain("agent-manager on "), { timeout: 8000 }); }
    catch (err) { await stop(); throw err; }
    return { url: /agent-manager on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)![1]!, stop };
  }
  async function request(url: string, key: string) {
    const raw = JSON.stringify({ op: "dispatch", key, brief: "Do " + key, label: key, kind: "claude", completion: "individual" });
    const response = await fetch(url + "/api/act/idea-worker", { method: "POST", headers: { Authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ thread: "one", raw }) });
    expect(response.status).toBe(202);
    const { marker } = await response.json() as { marker: string };
    items.push({ type: "commandExecution", id: "cmd-" + key, source: "unifiedExecStartup", status: "completed", exitCode: 0,
      command: "/bin/zsh -lc " + JSON.stringify(`python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '${raw}'`),
      aggregatedOutput: marker + "\n", startedAtMs: Date.now() - 5000, completedAtMs: Date.now() });
  }
  const states = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare("SELECT a.state FROM attempts a ORDER BY a.rowid").all().map(r => r.state); } finally { db.close(); }
  };
  const cli = (...args: string[]) => new Promise<{ code: number; text: string }>(done => execFile(process.execPath, ["scripts/clear-unknown.ts", ...args], { env },
    (err, stdout, stderr) => done({ code: err ? 1 : 0, text: stdout + stderr })));

  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    server = await serve();
    await request(server.url, "lost");
    await vi.waitFor(() => expect(states()).toEqual(["running"]), { timeout: 8000 });
    panes = [base]; // The worker's pane disappears without a result.
    await vi.waitFor(() => expect(states()).toEqual(["unknown"]), { timeout: 12_000 });
    await request(server.url, "next");
    await vi.waitFor(() => expect(states()).toEqual(["unknown", "queued"]), { timeout: 8000 });
    expect((await cli()).text).toContain("The server is running");
    await server.stop();
    server = await serve();
    await new Promise(done => setTimeout(done, 3000));
    expect(states()).toEqual(["unknown", "queued"]); // The problem: a restart does not free the queue.
    expect(prompts).toHaveLength(1);
    await server.stop();
    server = undefined;

    const id = /att_[0-9a-f]{32}/.exec((await cli()).text)![0];
    const preview = await cli(id);
    expect(preview.text).toMatch(/A result that arrives later is not recorded[\s\S]*1 waiting job\(s\)[\s\S]*"next"/);
    expect(preview.text).toContain("same connected chat");
    expect(states()).toEqual(["unknown", "queued"]);
    const code = /--confirm ([0-9a-f]{12})/.exec(preview.text)![1]!;
    expect(await cli(id, "--confirm", code)).toMatchObject({ code: 1, text: expect.stringContaining("both --confirm and --checked") });
    expect(await cli(id, "--confirm", code, "--checked", "Its pane is gone")).toMatchObject({ code: 0, text: expect.stringContaining("Cleared") });
    expect(states()).toEqual(["abandoned", "queued"]);

    server = await serve();
    await vi.waitFor(() => expect(states()).toEqual(["abandoned", "running"]), { timeout: 12_000 });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Do next");
    expect(prompts.filter(text => text.includes("Do lost"))).toHaveLength(1);
  } catch (err) {
    console.error(out.replace(/token=\w+/g, "redacted").slice(-800), prompts.length);
    throw err;
  } finally {
    await server?.stop();
    herdr.close();
    for (const client of proxy.clients) client.terminate();
    proxy.close();
  }
}, 90_000);
