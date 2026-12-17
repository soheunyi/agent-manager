import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { replyToIdeaCommand } from "../server/codexDirect.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { IdeaRequests, ideaWorkerRequest, type RequestHost } from "../server/ideaRequests.ts";

const binding = { threadId: "thread", agent: "one", workstream: "ws", idea: "idea-1", generation: 1 };
const raw = JSON.stringify({ op: "dispatch", key: "a", label: "first", brief: "Check the fixture" });
const token = "test-token";
const auth = "Bearer " + token;
const body = { thread: "thread", raw };
const opened: ExecutionStore[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.useRealTimers();
});
function item(marker: string, input = raw) {
  const cmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + input + "'";
  return { type: "commandExecution", id: "item", command: "/bin/zsh -lc " + JSON.stringify(cmd),
    source: "unifiedExecStartup", aggregatedOutput: marker + "\n", status: "completed", exitCode: 0,
    startedAtMs: Date.now() - 5000, completedAtMs: Date.now() };
}
function setup() {
  const live = { ...binding };
  const turn = { id: "turn", status: "inProgress", items: [] as unknown[] };
  const read = vi.fn(async (_thread: string, _full: boolean) => turn);
  const store = new ExecutionStore(":memory:", { deliveryTarget: () => ({
    workstream: live.workstream, agent: live.agent, scope: ideaScope(live.idea), generation: live.generation,
  }) });
  opened.push(store);
  const submit = vi.fn<RequestHost["local"]["submit"]>((owner, key, input, mode) => {
    const { task, kind } = store.submitLocalTask(owner, key, JSON.parse(JSON.stringify({ request: input, completion: mode })));
    if (kind === "mismatch") throw Error("mismatch");
    const result = store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
    if (result.kind !== "queued" && result.kind !== "duplicate") throw Error("no attempt");
    return result.attempt;
  });
  const cancel = vi.fn<RequestHost["local"]["cancel"]>((_owner, attemptId) => {
    const result = store.abandonAttempt({ attemptId, reason: "cancelled" });
    if (result.kind !== "abandoned") throw Error("not queued");
    return result.attempt;
  });
  const host = { lookup: (thread: string) => thread === live.threadId ? live : null,
    store, local: { submit, cancel }, schedule: vi.fn(), reply: vi.fn(async () => true), issue: vi.fn() };
  const service = new IdeaRequests(host, read);
  async function request(input: string) {
    const answer = await service.receive(token, auth, { ...body, raw: input });
    if (answer.status !== 202) throw Error("no challenge");
    turn.items = [item(answer.marker, input)];
    await vi.advanceTimersByTimeAsync(105);
    await answer.settled;
  }
  return { host, read, service, turn, live, request };
}

it("exposes no unauthenticated operation and refuses disabled hosts", async () => {
  const { service, read } = setup();
  expect((await ideaWorkerRequest(undefined, token, auth, body)).status).toBe(409);
  for (const header of [undefined, "anything", token, "Bearer other"]) {
    expect((await ideaWorkerRequest(service, token, header, body)).status).toBe(401);
  }
  expect(read).not.toHaveBeenCalled();
});

it("rejects forged selectors, review markers, invalid tier or accounts before proof", async () => {
  const { service, read } = setup();
  for (const change of [{ actor: "other" }, { idea: "b" }, { accountKey: "second" }, { reviewAuthor: "codex" },
    { followUp: "pane" }, { restore: {} }, { label: "review-pr-1-a" }, { brief: "[fix-pr-9-abc]\nfix" },
    { kind: "worker" }, { tier: "heavy" }, { model: "x" }, { kind: "codex", model: "--override" },
    { op: "cancel" }, { completion: null }, { completion: { batch: "b", size: 2, actor: "other" } }]) {
    const answer = await service.receive(token, auth, { ...body, raw: JSON.stringify({ ...JSON.parse(raw), ...change }) });
    expect(answer.status).toBe(403);
  }
  expect((await service.receive(token, auth, { ...body, raw: '{"op":"status","op":"cancel","key":"a"}' })).status).toBe(403);
  expect((await service.receive(token, auth, { ...body, actor: binding.agent })).status).toBe(400);
  expect(read).not.toHaveBeenCalled();
});

it("never executes on a bearer, a marker alone or command mismatch, and bounds parallel proofs", async () => {
  vi.useFakeTimers();
  const { service, host, turn } = setup();
  const reply = await service.receive(token, auth, body);
  if (reply.status !== 202) throw Error();
  expect((await service.receive(token, auth, body)).status).toBe(409);
  turn.items = [item(reply.marker, '{"op":"status","key":"a"}')];
  await vi.runAllTimersAsync();
  await reply.settled;
  expect(host.issue).toHaveBeenCalledWith("unconfirmed-proof");
  expect(host.local.submit).not.toHaveBeenCalled();
  expect(host.reply).not.toHaveBeenCalled();
});

it("accepts only owner-side replies, binds keys to Ideas and preserves results on retries", async () => {
  vi.useFakeTimers();
  const { host, live, request } = setup();
  await request(raw);
  await request(raw);
  const [a] = host.store.openAttempts("ws");
  expect(host.store.openAttempts("ws")).toHaveLength(1);
  expect(host.local.submit).toHaveBeenCalledWith({ workstream: "ws", agent: "one", generation: 1, scope: ideaScope("idea-1") },
    expect.any(String), expect.objectContaining({ idea: "idea-1" }), "individual");
  await request('{"op":"status","key":"a"}');
  expect(host.reply).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ state: "queued",
    attempt: a!.attemptId }), expect.any(Function));
  live.idea = "idea-2";
  await request('{"op":"cancel","key":"a"}');
  expect(host.local.cancel).not.toHaveBeenCalled();
  await request(raw);
  expect(host.store.openAttempts("ws")).toHaveLength(2);
  live.idea = "idea-1";
  await request('{"op":"cancel","key":"a"}');
  expect(host.local.cancel).toHaveBeenCalledTimes(1);
  expect(host.store.getAttempt(a!.attemptId)?.state).toBe("abandoned");
  expect(host.store.openAttempts("ws")).toHaveLength(1);
});

it("declines a stale binding and never repeats work after a lost context append", async () => {
  vi.useFakeTimers();
  const { live, service, turn, host, request } = setup();
  const reply = await service.receive(token, auth, body);
  if (reply.status !== 202) throw Error();
  turn.items = [item(reply.marker)];
  live.generation++;
  await vi.runAllTimersAsync();
  await reply.settled;
  expect(host.local.submit).not.toHaveBeenCalled();
  host.reply.mockRejectedValueOnce(Error("lost"));
  await request(raw);
  expect(host.issue).toHaveBeenCalledWith("unconfirmed-reply");
  expect(host.local.submit).toHaveBeenCalledTimes(1);
  expect(host.reply).toHaveBeenCalledTimes(1);
});

it("appends a verified response only as application tool data, never a new turn", async () => {
  const rpc = vi.fn(async (method: string) => {
    if (method === "thread/read") return { thread: { id: "thread", status: { type: "active" } } };
    if (method === "thread/turns/list") return { data: [{ id: "turn", status: "inProgress" }] };
    return {};
  });
  const r = vi.fn(rpc) as unknown as Parameters<typeof replyToIdeaCommand>[0];
  const args = { op: "status", key: "a" };
  expect(await replyToIdeaCommand(r, "thread", "turn", args, {}, () => false)).toBe(false);
  expect(await replyToIdeaCommand(r, "thread", "other", args, {}, () => true)).toBe(false);
  expect(await replyToIdeaCommand(r, "thread", "turn", args, { state: "done" }, () => true)).toBe(true);
  expect(rpc.mock.calls.map(c => c[0])).toEqual([...Array(3).fill(["thread/read", "thread/turns/list"]).flat(), "thread/inject_items"]);
});

it("keeps the helper token and all results out of the HTTP receipt and command output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "idea-"));
  const { service, host, turn } = setup();
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const r = await ideaWorkerRequest(service, token, req.headers.authorization, JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(r.status);
    res.end(JSON.stringify(r.body));
  });
  try {
    mkdirSync(join(dir, ".config/agent-manager"), { recursive: true });
    writeFileSync(join(dir, ".config/agent-manager/token"), token);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    const { stdout } = await promisify(execFile)("python3", ["-I", "-B", "plugin/skills/agent-manager/idea_request.py", raw],
      { env: { HOME: dir, PATH: process.env.PATH, CODEX_THREAD_ID: "thread", AM_PORT: String(address.port) } });
    expect(stdout.trim()).toMatch(/^AM-IDEA-PROOF [0-9a-f]{32} [0-9a-f]{64}$/);
    expect(host.local.submit).not.toHaveBeenCalled();
    turn.items = [item(stdout.trim())];
    await vi.waitFor(() => expect(host.local.submit).toHaveBeenCalledTimes(1), { timeout: 2000 });
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("supports explicit related follow-up and avoids leaking results for a different Idea", async () => {
  vi.useFakeTimers();
  const { host, live, request } = setup();
  await request(raw);
  const a = host.store.openAttempts("ws")[0]!;
  const start = host.store.beginStart({ attemptId: a.attemptId, worker: { worker: "w", session: "s" },
    placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
  if (start.kind !== "started") throw Error();
  host.store.recordResult({ attemptId: a.attemptId, worker: start.attempt.worker!, outcome: { status: "succeeded", result: "test result" } });
  await request('{"op":"status","key":"a"}');
  expect(host.reply).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ result: "test result" }), expect.any(Function));
  await request(JSON.stringify({ ...JSON.parse(raw), key: "follow", followUp: a.attemptId, completion: "record-only" }));
  expect(host.local.submit).toHaveBeenLastCalledWith(expect.anything(), expect.anything(),
    expect.objectContaining({ followUp: a.attemptId }), "record-only");
  live.idea = "other";
  await request('{"op":"status","key":"a"}');
  expect(host.reply).toHaveBeenLastCalledWith(expect.anything(), { op: "status", key: "a", state: "not-found" }, expect.any(Function));
});

it("authenticates before revealing whether the endpoint is enabled", async () => {
  expect((await ideaWorkerRequest(undefined, token, undefined, body)).status).toBe(401);
  expect((await ideaWorkerRequest(undefined, token, "Bearer wrong", body)).status).toBe(401);
});

it("never passes a foreign or unavailable follow-up to the dispatch adapter", async () => {
  vi.useFakeTimers();
  const { host, live, request } = setup();
  await request(raw);
  const a = host.store.openAttempts("ws")[0]!;
  const follow = (id: string) => request(JSON.stringify({ ...JSON.parse(raw), key: "follow", followUp: id }));
  await follow("att_" + "0".repeat(32));
  await follow(a.attemptId);
  const start = host.store.beginStart({ attemptId: a.attemptId, worker: { worker: "w", session: "s" },
    placement: { machine: "here", pane: "p", provider: "agy", accountKey: null } });
  if (start.kind !== "started") throw Error();
  host.store.recordResult({ attemptId: a.attemptId, worker: start.attempt.worker!, outcome: { status: "succeeded", result: "private" } });
  for (const change of [{ idea: "other" }, { workstream: "foreign" }, { agent: "other" }, { generation: 2 }]) {
    Object.assign(live, binding, change);
    await follow(a.attemptId);
  }
  Object.assign(live, binding);
  const { task } = host.store.submitTask({ workstream: "ws", scope: ideaScope(live.idea),
    idempotencyKey: "legacy", payload: { agent: live.agent, generation: live.generation, protocol: "legacy" } });
  const legacy = host.store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
  if (legacy.kind !== "queued") throw Error();
  const worker = { worker: "old", session: "prior" };
  const attemptId = legacy.attempt.attemptId;
  host.store.beginStart({ attemptId, worker });
  host.store.recordResult({ attemptId, worker, outcome: { status: "succeeded", result: "legacy" } });
  await follow(attemptId);
  expect(host.local.submit).toHaveBeenCalledTimes(1);
  expect(host.schedule).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(host.reply.mock.calls)).not.toContain("private");
});

it("requires a verified native Idea turn for a closed set of review options",async()=>{
  vi.useFakeTimers();
  const {host,service,request}=setup();
  const review=vi.fn(async()=>({state:"planned"}));
  Object.assign(host,{review});
  const plan={op:"review-plan",key:"first",pr:5,head:"a".repeat(40),depth:"light",tier:"heavy"};
  for (const patch of [{pr:0},{head:"short"},{depth:"skip"},{tier:"custom"},{agent:"forged"},{idea:"other"}]) {
    const res=await service.receive(token,auth,{...body,raw:JSON.stringify({...plan,...patch})});
    expect(res.status).toBe(403);
  }
  expect(review).not.toHaveBeenCalled();
  await request(JSON.stringify(plan));
  expect(review).toHaveBeenCalledWith(binding,plan,expect.any(Function));
  expect(host.local.submit).not.toHaveBeenCalled();
});
