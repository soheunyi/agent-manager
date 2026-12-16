import { afterEach, expect, it, vi } from "vitest";
import { ideaDelivery } from "../server/ideaDelivery.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { forwardResults, type Completion } from "../server/resultRouting.ts";

const owner = { workstream: "ws", scope: ideaScope("a"), agent: "first", generation: 1 };
const binding = { ...owner, threadId: "primary", idea: "a" };
const stores: ExecutionStore[] = [];
afterEach(() => { for (const db of stores.splice(0)) db.close(); });

function fixture(initial = "idle", useProxy = false) {
  const db = new ExecutionStore(":memory:", { deliveryTarget: () => owner });
  stores.push(db);
  function finish(key: string, completion: Completion = "individual", failed = false, result = "private report " + key) {
    const { task } = db.submitLocalTask(owner, key, { request: { idea: "a" }, completion });
    const a = db.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
    if (a.kind !== "queued") throw Error();
    const attemptId = a.attempt.attemptId;
    const start = db.beginStart({ attemptId, worker: { worker: "worker", session: "session" },
      placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
    if (start.kind !== "started") throw Error();
    db.recordResult({ attemptId, worker: start.attempt.worker!,
      outcome: { status: failed ? "failed" : "succeeded", result } });
  }
  const live = { ...binding };
  const control = { state: initial, flags: [] as string[], before: (_method: string) => {},
    injection: {} as unknown, turn: { id: "new-turn", status: "inProgress" } as unknown };
  const observe = vi.fn();
  const current = vi.fn(() => live);
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const rpc = async <T>(method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    control.before(method);
    if (method === "thread/read") return { thread: { id: "primary",
      status: { type: control.state, activeFlags: control.flags } } } as T;
    if (method === "thread/inject_items") return control.injection as T;
    if (method === "turn/start") {
      control.state = "active";
      return { turn: control.turn } as T;
    }
    throw Error("unexpected RPC");
  };
  const host = ideaDelivery({ current, observe }, useProxy ? undefined : run => run(rpc));
  return { db, finish, calls, control, observe, current, live, run: () => forwardResults(db, "ws", host),
    writes: () => calls.filter(c => c.method !== "thread/read") };
}

it("places independent results in the active primary thread as untrusted tool data only", async () => {
  const h = fixture("active");
  h.finish("one");
  expect(await h.run()).toEqual({ accepted: 1, unknown: 0 });
  expect(h.writes().map(c => c.method)).toEqual(["thread/inject_items"]);
  const { threadId, items } = h.writes()[0]!.params;
  expect(threadId).toBe("primary");
  expect(items).toMatchObject([{ type: "function_call", name: "agent_manager_worker_results" },
    { type: "function_call_output" }]);
  const [call, reply] = items as { call_id: string; output: string }[];
  expect(call!.call_id).toBe(reply!.call_id);
  expect(JSON.parse(reply!.output).untrusted.results[0].result).toBe("private report one");
  expect(h.observe).toHaveBeenCalledTimes(1);
});

it("serializes idle checks and uses no user input or steer for concurrent pollers", async () => {
  const h = fixture();
  h.finish("a");
  h.finish("b");
  await Promise.all([h.run(), h.run()]);
  expect(h.writes().map(c => c.method)).toEqual(["thread/inject_items", "turn/start", "thread/inject_items"]);
  expect(h.writes()[1]!.params).toEqual({ threadId: "primary", input: [] });
  expect(h.observe.mock.calls.map(c => c[0])).toEqual(["context-accepted","wake-requested","turn-started","context-accepted"]);
});

it("never contacts record-only successes or partial batches and preserves failure notification", async () => {
  const h = fixture();
  const batch = { batch: "group", size: 2 };
  h.finish("quiet", "record-only");
  h.finish("first", batch);
  await h.run();
  expect(h.calls).toHaveLength(0);
  expect(h.current).not.toHaveBeenCalled();
  h.finish("last", batch);
  h.finish("failed", "record-only", true);
  expect(await h.run()).toEqual({ accepted: 2, unknown: 0 });
  const items = JSON.stringify(h.writes());
  expect(items).not.toContain("quiet");
  for (const key of ["first","last","failed"]) expect(items).toContain("private report " + key);
});

it.each(["notLoaded", "blocked", "changed", "offline", "mismatch"])("never writes on %s", async fault => {
  const h = fixture();
  h.control.before = () => {
    if (fault === "changed") h.live.generation++;
    if (fault === "blocked") h.control.flags.push("waitingOnApproval");
    if (fault === "notLoaded") h.control.state = "notLoaded";
    if (fault === "offline") throw Error();
    if (fault === "mismatch") h.live.threadId = "replacement";
  };
  h.finish("one");
  expect(await h.run()).toEqual({ accepted: 0, unknown: 1 });
  expect(h.writes()).toHaveLength(0);
});

it.each(["lost-injection", "lost-turn", "replaced"])("holds uncertain delivery without replay after %s", async fault => {
  const h = fixture();
  h.control.before = method => {
    if (method === "thread/inject_items" && fault === "lost-injection") throw Error();
    if (method === "turn/start" && fault === "lost-turn") throw Error();
    if (method === "thread/inject_items" && fault === "replaced") h.live.generation++;
  };
  h.finish("one");
  expect(await h.run()).toEqual({ accepted: 0, unknown: 1 });
  expect(await h.run()).toEqual({ accepted: 0, unknown: 0 });
  expect(h.writes()).toHaveLength(fault === "lost-turn" ? 2 : 1);
});

it.each(["active", "idle", "blocked", "notLoaded"])("rechecks state after injection for %s", async state => {
  const h = fixture(state === "active" ? "idle" : "active");
  h.control.before = m => { if (m === "thread/inject_items") h.control.state = state; };
  h.observe.mockImplementation(() => { throw Error("offline"); });
  h.finish("one");
  expect((await h.run()).accepted).toBe(Number(state === "active" || state === "idle"));
  expect(h.writes()).toHaveLength(state === "idle" ? 2 : 1);
});

it("holds malformed context and wake acknowledgments without replay", async () => {
  for (const injection of [null, [], "yes", { error: true }]) {
    const h = fixture();
    h.control.injection = injection;
    h.finish("one");
    expect((await h.run()).unknown).toBe(1);
    await h.run();
    expect(h.writes()).toHaveLength(1);
  }
  for (const turn of [null, { id: "" }, { id: "t", status: "failed" }]) {
    const h = fixture();
    h.control.turn = turn;
    h.finish("one");
    expect((await h.run()).unknown).toBe(1);
    await h.run();
    expect(h.writes()).toHaveLength(2);
  }
});

it.each([1, 12])("sends a bounded reference and retains all %i large results", async size => {
  const h = fixture();
  const result = size === 1 ? '"'.repeat(110000) : "a".repeat(30000);
  for (let i = 0; i < size; i++) h.finish(String(i), size === 1 ? "individual" : { batch: "large", size }, i === 0, result);
  expect(await h.run()).toEqual({ accepted: 1, unknown: 0 });
  const items = h.writes()[0]!.params.items as { output: string }[];
  expect(Buffer.byteLength(JSON.stringify(items))).toBeLessThanOrEqual(256 * 1024);
  const summary = JSON.parse(items[1]!.output).untrusted;
  expect(summary).toMatchObject({ truncated: true, totalResults: size, failed: 1, omittedResults: 0 });
  expect(summary.results).toHaveLength(size);
  for (const r of summary.results) expect(h.db.getAttempt(r.attempt)?.result?.result).toBe(result);
});

it("uses only the configured disposable owner proxy and never resumes a thread", async () => {
  const { once } = await import("node:events");
  const { createServer } = await import("node:http");
  const { WebSocketServer } = await import("ws");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, delimiter } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "owner-"));
  const socket = join(dir, "test.sock");
  const server = createServer();
  const proxy = new WebSocketServer({ server });
  const methods: string[] = [];
  try {
    await writeFile(join(dir, "codex"), `#!/usr/bin/env node
const socket = require("node:net").createConnection(process.argv[process.argv.indexOf("--sock") + 1]);
process.stdin.pipe(socket).pipe(process.stdout);
socket.on("close", () => process.exit(0));
`, { mode: 0o700 });
    vi.stubEnv("PATH", dir + delimiter + process.env.PATH);
    vi.stubEnv("AM_CODEX_APP_SERVER_SOCKET", socket);
    proxy.on("connection", peer => peer.on("message", data => {
      const { id, method } = JSON.parse(data.toString());
      methods.push(method);
      if (method === "initialized") return;
      const result = method === "thread/read" ? { thread: { id: "primary", status: { type: "active" } } } : {};
      peer.send(JSON.stringify({ id, result }));
    }));
    server.listen(socket);
    await once(server, "listening");
    const h = fixture("active", true);
    h.finish("one");
    expect((await h.run()).accepted).toBe(1);
    expect(methods).toEqual(["initialize", "initialized", "thread/read", "thread/inject_items", "thread/read"]);
  } finally {
    vi.unstubAllEnvs();
    for (const peer of proxy.clients) peer.terminate();
    proxy.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
