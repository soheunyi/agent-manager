import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ActionContext } from "../server/actions.ts";
import * as agyIdea from "../server/agyIdea.ts";
import type { IdeaBinding } from "../server/ideaCaller.ts";
import { ideaMapRequests } from "../server/ideaMapRequests.ts";
import { ideaWorkerRequest } from "../server/ideaRequests.ts";
import { desktopCommands, localTrial } from "../server/localTrial.ts";
import { Registry } from "../server/registry.ts";
import { reserveModeAwareService, reserveServiceProfile } from "../server/registryWriter.ts";
import { trialOperator } from "../server/trialOperator.ts";
import type { WorkerLifecycle } from "../server/workerLifecycle.ts";
import type { Snapshot } from "../shared/types.ts";
import { fixture } from "./idleWorkerFixture.ts";
import { view } from "./helpers.ts";

const TOKEN = "synthetic-token";
const cli = "11111111-2222-3333-4444-555555555555", host = "local_66666666-7777-8888-9999-000000000000";
const conversation = "12345678-aaaa-bbbb-cccc-123456789abc", agy = "agy:" + conversation;
const suggestion = { op: "propose-idea", key: "s1", name: "New question", description: "Study it", why: "No Idea covers it" };
type Reply = Record<string, unknown>;
const wait = setTimeout; // Kept real while the server's own polling delays are skipped.

// Made-up profile in a temporary home. The registry, activation, Main watch, helper, HTTP handler and proof are real.
let session: string, root: string, registry: Registry, codex: DatabaseSync, server: http.Server;
let first: string, second: string, third: string, idea: string, ids: Record<string, string>, transcript: string;
let run: Awaited<ReturnType<typeof start>>;
let op: ReturnType<typeof trialOperator>, mode: ReturnType<typeof op.extend>, summaries: DatabaseSync, agyLog: string;
let turn: { id: string; status: string; items: unknown[] };

const python = (args: string[], env: Record<string, string>) => new Promise<{ code: number; out: string; err: string }>(resolve =>
  execFile("python3", ["-I", "-B", join(import.meta.dirname, "../plugin/skills/agent-manager/idea_request.py"), ...args],
    { env: { PATH: process.env.PATH!, HOME: root, AM_PORT: String((server.address() as AddressInfo).port), ...env } },
    (error, out, err) => resolve({ code: error ? 1 : 0, out, err })));

async function start() {
  const reservation = reserveModeAwareService();
  const f = fixture();
  const replies: Reply[] = [];
  const issue = vi.fn();
  const settled: Promise<unknown>[] = [];
  const agents = ["one", "main", "next", host, conversation].map(id => {
    const claude = id === host;
    if (id === conversation) return view({ key: "agy-app:" + id, id: ids[id]!, source: "agy-app", kind: "agy", app: { id, model: null } });
    return view({ key: (claude ? "claude-app:" : "codex-app:") + id, id: ids[id]!, source: claude ? "claude-app" : "codex-app",
      kind: claude ? "claude" : "codex", app: { id, model: null, ...(claude && { cliSessionId: cli }) } });
  });
  const workstreams = registry.listWorkstreams().map(w => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids }));
  const ctx: ActionContext = { ...f.actionCtx(), agents, registry, workstreams };
  const native = desktopCommands(() => ctx);
  const io = {
    context: () => ctx, live: async () => [], screen: async () => "", account: () => null, issue,
    read: async () => turn,
    reply: async (intent: Parameters<typeof native.reply>[0], output: Reply, current: () => boolean) => {
      if (!current()) return false;
      replies.push(output);
      return [host, agy].includes(intent.binding.threadId) ? native.reply(intent, output, current) : true;
    },
  };
  const live = localTrial(reservation, registry, f.runtime, io)!;
  vi.spyOn(live.service.scheduler, "drain").mockResolvedValue(0);
  const receive = live.service.requests.receive.bind(live.service.requests);
  vi.spyOn(live.service.requests, "receive").mockImplementation(async (...args) => {
    const answer = await receive(...args);
    if (answer.status === 202) settled.push(answer.settled);
    return answer;
  });
  live.poll({ agents, workstreams, ideas: [], generatedAt: 1,
    health: ["registry", "herdr"].map(source => ({ source, ok: true, count: 1, error: null })) } as unknown as Snapshot,
    {} as WorkerLifecycle, 1);
  return { service: live.service, replies, issue, settled,
    async close() { await live.service.close(); if (reservation.db.isOpen) reservation.db.close(); } };
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "main-ideas-")));
  vi.stubEnv("HOME", root);
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "AM_REGISTRY", "AM_HUB_MODE", "AM_HUB_WORKSTREAMS_SHA256", "AM_CODEX_SECOND_WORKERS"])
    vi.stubEnv(key, undefined);
  const desktop = join(root, "Library/Application Support/Claude/claude-code-sessions/a/b");
  for (const dir of [join(root, ".codex"), join(root, ".claude/projects/p"), desktop]) mkdirSync(dir, { recursive: true });
  session = join(desktop, host + ".json");
  writeFileSync(session, JSON.stringify({ sessionId: host, cliSessionId: cli, cwd: "/p" }));
  transcript = join(root, ".claude/projects/p", cli + ".jsonl");
  writeFileSync(transcript, "{}\n");
  const antigravity = join(root, ".gemini/antigravity"), logs = join(antigravity, "brain", conversation, ".system_generated/logs");
  mkdirSync(logs, { recursive: true });
  agyLog = join(logs, "transcript_full.jsonl");
  summaries = new DatabaseSync(join(antigravity, "conversation_summaries.db"));
  summaries.exec("CREATE TABLE conversation_summaries(conversation_id,source,killed,nesting_depth,parent_conversation_id)");
  summaries.prepare("INSERT INTO conversation_summaries VALUES(?,'',0,0,'')").run(conversation);
  codex = new DatabaseSync(join(root, ".codex/state_5.sqlite"));
  codex.exec(`CREATE TABLE threads(id TEXT, originator TEXT, archived INTEGER, thread_source TEXT);
    CREATE TABLE thread_spawn_edges(child_thread_id TEXT);
    INSERT INTO threads VALUES('one','Codex Desktop',0,'user'),('main','Codex Desktop',0,'user'),('next','Codex Desktop',0,'user')`);
  reserveServiceProfile().close();
  writeFileSync(join(root, ".config/agent-manager/token"), TOKEN);
  registry = new Registry(join(root, ".config/agent-manager/registry.db"));
  const chats = [...["one", "main", "next"].map(id => view({ key: "codex-app:" + id, kind: "codex", source: "codex-app" })),
    view({ key: "claude-app:" + host, kind: "claude", source: "claude-app" }),
    view({ key: "agy-app:" + conversation, kind: "agy", source: "agy-app" })];
  const rows = registry.reconcile(chats, 1, true);
  ids = Object.fromEntries(chats.map(c => [c.key.replace(/^(codex|claude|agy)-app:/, ""), rows.get(c.key)!.id]));
  first = registry.createWorkstream("First", ids.main!).id;
  second = registry.createWorkstream("Second", ids[host]!).id; // Has no Idea at all.
  third = registry.createWorkstream("Third", ids[conversation]!).id;
  registry.addThread(first, ids.next!);
  idea = registry.addIdea(first, "Theory", "", "user", false).id;
  registry.setAgentIdea(ids.one!, idea, "user");
  op = trialOperator(() => true);
  mode = op.activate(op.stage({ workstream: first }, 0), []);
  mode = op.extend(mode, { workstream: second, project: "Second" }, []);
  mode = op.extend(mode, { workstream: third, project: "Third" }, []);
  turn = { id: "turn", status: "inProgress", items: [] };
  run = await start();
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", part => { body += part; });
    req.on("end", () => void ideaWorkerRequest(run.service.requests, TOKEN, req.headers.authorization, JSON.parse(body))
      .then(r => res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body))));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
});
afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await run.close();
  registry.close();
  codex.close();
  summaries.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** Waits for the server to finish its request without sitting through its polling delays. */
async function settle() {
  let done = false;
  const all = Promise.all(run.settled.splice(0)).finally(() => { done = true; });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    while (!done) {
      await new Promise(resolve => wait(resolve, 10));
      await vi.advanceTimersByTimeAsync(5000);
    }
    await all;
  } finally { vi.useRealTimers(); }
}

/** One command in a chat, as its app records it. `during` runs after the server's challenge and before the proof. */
async function send(chat: string, command: object, during?: () => void): Promise<Reply> {
  const raw = JSON.stringify(command), claude = chat === host, began = new Date().toISOString();
  const { code, out, err } = await python(claude ? ["--claude", raw] : chat === agy ? ["--agy", conversation, raw] : [raw],
    chat === agy ? {} : claude ? { CLAUDE_CODE_HOST_SESSION_ID: chat } : { CODEX_THREAD_ID: chat });
  if (code) return { refused: err.trim() };
  during?.();
  const marker = out.trim(), before = run.replies.length;
  if (claude) {
    const own = { sessionId: cli, isSidechain: false, entrypoint: "claude-desktop", userType: "external" };
    const call = "call-" + marker.slice(-8) + before;
    appendFileSync(transcript, [
      { ...own, type: "assistant", uuid: "a" + call, timestamp: began, message: { content: [{ type: "tool_use", name: "Bash", id: call,
        input: { command: `python3 -I -B ~/.claude/skills/agent-manager/idea_request.py --claude '${raw}'` } }] } },
      { ...own, type: "user", uuid: "r" + call, parentUuid: "a" + call, sourceToolAssistantUUID: "a" + call, timestamp: new Date().toISOString(),
        toolUseResult: { stdout: marker, stderr: "", interrupted: false },
        message: { content: [{ type: "tool_result", tool_use_id: call, is_error: false, content: marker }] } },
    ].map(e => JSON.stringify(e) + "\n").join(""));
  } else if (chat === agy) {
    // Only the process check on the hook's socket is replaced. The hook receipt and the transcript are checked for real.
    vi.spyOn(agyIdea, "agyPeer").mockResolvedValue(true);
    const command = `python3 -I -B ~/.gemini/config/plugins/agent-manager/skills/agent-manager/idea_request.py --agy ${conversation} '${raw}'`;
    const result = "Command exited with code 0.\n\nCommand output:\n" + marker, at = new Date().toISOString().slice(0, 19) + "Z";
    writeFileSync(agyLog, [
      { status: "DONE", source: "MODEL", type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "run_command", args: { CommandLine: command } }] },
      { status: "DONE", source: "MODEL", type: "GENERIC", step_index: 2, exit_code: 0, content: `Created At: ${at}\nCompleted At: ${at}\n${result}\r\n` },
    ].map(e => JSON.stringify(e) + "\n").join(""));
    await run.service.requests.confirm({} as Socket, agy, { conversationId: conversation, rootConversationId: conversation,
      command, call: "call_1", result, transcriptPath: agyLog });
  } else {
    turn.items = [{ type: "commandExecution", id: "item", source: "unifiedExecStartup", status: "completed", exitCode: 0,
      command: "/bin/zsh -lc " + JSON.stringify(`python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '${raw}'`),
      aggregatedOutput: marker + "\n", startedAtMs: Date.now() - 1000, completedAtMs: Date.now() }];
  }
  await settle();
  return run.replies[before] ?? { silent: true };
}
const map = () => registry.listIdeas().filter(i => i.id !== idea);
const child = (key = "c1") => send("one", { op: "propose-child", key, name: "Child", description: "Explore", why: "Separate" });

it("lets Main suggest a top-level Idea that only the user can accept, and never adds it twice", async () => {
  const reply = await send("main", suggestion);
  expect(reply).toMatchObject({ op: "propose-idea", key: "s1", recorded: "proposal", state: "waiting" });
  const id = String(reply.id);
  expect(map()).toMatchObject([{ id, workstream_id: first, parent_id: null, pending: "new", proposed_by: ids.main,
    name: "New question", description: "Study it", rationale: "No Idea covers it" }]);
  expect(registry.agentIdeas().has(ids.main!)).toBe(false);

  expect(await send("main", suggestion)).toMatchObject({ id, replayed: true, state: "waiting" });
  await run.close();
  run = await start(); // A restart begins a new binding, yet the retry still finds its receipt.
  expect(await send("main", suggestion)).toMatchObject({ id, replayed: true, state: "waiting" });
  expect(await send("main", { ...suggestion, name: "Changed" })).toMatchObject({ error: expect.stringContaining("same key") });
  expect(map()).toHaveLength(1);

  registry.resolveIdea(id, true);
  expect(await send("main", suggestion)).toMatchObject({ id, replayed: true, state: "decided" });
  expect(registry.getIdea(id)?.pending).toBeNull();
});

it("does not bring back a suggestion the user rejected", async () => {
  const { id } = await send("main", suggestion);
  registry.resolveIdea(String(id), false);
  expect(await send("main", suggestion)).toMatchObject({ id, replayed: true, state: "not-on-map" });
  expect(await send("main", { op: "move-proposal", key: "m1", id })).toMatchObject({ moved: false, reason: "not-on-map" });
  expect(map()).toEqual([]);
});

it("serves a Claude Main whose workstream has no Idea, and answers in its inbox", async () => {
  const reply = await send(host, suggestion);
  expect(map()).toMatchObject([{ id: reply.id, workstream_id: second, parent_id: null, pending: "new", proposed_by: ids[host] }]);
  expect(registry.inbox(ids[host]!).map(m => m.text).join()).toContain(String(reply.id));
  // The same key belongs to each Main separately.
  expect((await send("main", suggestion)).id).not.toBe(reply.id);
  expect(map().map(i => i.workstream_id).sort()).toEqual([first, second].sort());
  writeFileSync(session, JSON.stringify({ sessionId: host, cliSessionId: cli, cwd: "/p", isArchived: true }));
  expect(await send(host, { ...suggestion, key: "s2" })).toEqual({ refused: expect.stringContaining("HTTP 403") });
});

it("serves an Antigravity Main in the same way", async () => {
  const reply = await send(agy, suggestion);
  expect(reply).toMatchObject({ recorded: "proposal", state: "waiting" });
  expect(map()).toMatchObject([{ id: reply.id, workstream_id: third, parent_id: null, pending: "new", proposed_by: ids[conversation] }]);
  expect(registry.inbox(ids[conversation]!).map(m => m.text).join()).toContain(String(reply.id));
  expect(await send(agy, suggestion)).toMatchObject({ id: reply.id, replayed: true });
  expect(await send(agy, { op: "record-finding", key: "f", text: "Tested" })).toEqual({ refused: expect.stringContaining("HTTP 403") });
  summaries.exec("UPDATE conversation_summaries SET killed=1");
  expect(await send(agy, { ...suggestion, key: "s2" })).toEqual({ refused: expect.stringContaining("HTTP 403") });
  expect(map()).toHaveLength(1);
});

it("refuses every Main while the workstreams are draining", async () => {
  await run.close();
  op.drain(mode);
  run = await start();
  for (const chat of ["main", host, agy])
    expect(await send(chat, suggestion), chat).toEqual({ refused: expect.stringContaining("HTTP 403") });
  expect(map()).toEqual([]);
});

it("ends a binding when Main is replaced and restored, even if the clock does not move", async () => {
  const { lookup } = Reflect.get(run.service.requests, "host") as { lookup(thread: string): IdeaBinding | null };
  const db = registry.getDatabase();
  db.exec(`CREATE TEMP TRIGGER stopped_clock AFTER UPDATE ON temp.main_since WHEN NEW.at<>5
    BEGIN UPDATE main_since SET at=5 WHERE workstream=NEW.workstream; END`);
  const swap = () => ["next", "main"].forEach(chat => registry.updateWorkstream(first, { mainAgentId: ids[chat]! }));
  swap();
  const before = lookup("main")!.generation, other = lookup(host)!.generation;
  swap();
  expect(db.prepare("SELECT at FROM temp.main_since WHERE workstream=?").get(first)?.at).toBe(5);
  const after = lookup("main")!.generation;
  expect(after).toBeGreaterThan(before);
  registry.addFinding(idea, "Tested", ids.one!); // Ordinary work and another workstream's Main leave a binding alone.
  expect(lookup("main")!.generation).toBe(after);
  expect(lookup(host)!.generation).toBe(other);
  expect(await send("main", suggestion, swap)).toEqual({ silent: true });
  expect(map()).toEqual([]);
  expect((await send("main", suggestion)).recorded).toBe("proposal");
});

it("refuses a Main that has been a dispatched worker", async () => {
  registry.markDispatched(ids.main!, first, "job", "task");
  registry.closeDispatched(ids.main!);
  expect(await send("main", suggestion)).toEqual({ refused: expect.stringContaining("HTTP 403") });
});

it("keeps the commands of Main and Idea chats apart", async () => {
  const id = "12345678-1234-1234-1234-123456789abc";
  for (const [chat, command] of [
    ["one", suggestion],
    ["one", { op: "move-proposal", key: "m", id }],
    ["next", suggestion], // In the workstream, neither Main nor an Idea chat.
    ["main", { op: "propose-child", key: "k", name: "Child", description: "Explore", why: "Separate" }],
    ["main", { op: "record-finding", key: "k", text: "Tested" }],
    ["main", { op: "propose-status", key: "k", status: "done", why: "Finished" }],
    ["main", { op: "dispatch", key: "k", label: "job", brief: "Read a sample" }],
    ["main", { op: "status", key: "k" }],
    ["main", { ...suggestion, workstream: second }],
    ["main", { ...suggestion, parent: idea }],
    ["main", { ...suggestion, by: "user" }],
    ["main", { op: "move-proposal", key: "m", id, accept: true }],
    ["main", { op: "move-proposal", key: "m", id: "../" + id }],
  ] as const) expect(await send(chat, command), chat + " " + JSON.stringify(command)).toEqual({ refused: expect.stringContaining("HTTP 403") });
  expect(map()).toEqual([]);
  expect((await child()).recorded).toBe("proposal"); // The Idea chat's own way is unchanged.
  expect(map()).toMatchObject([{ parent_id: idea, pending: "new", proposed_by: ids.one }]);
});

it("accepts no claim without the matching native command", async () => {
  const receive = (auth: string) => run.service.requests.receive(TOKEN, auth, { thread: "main", raw: JSON.stringify(suggestion) });
  expect((await receive("Bearer wrong")).status).toBe(401);
  const answer = await receive("Bearer " + TOKEN); // The token alone reaches the challenge, never the map.
  expect(answer.status).toBe(202);
  await settle();
  expect(run.issue).toHaveBeenCalledWith("unconfirmed-proof");
  expect(run.replies).toEqual([]);
  expect(map()).toEqual([]);
});

it("refuses a Main that was replaced, even briefly, and gives its key to no one else", async () => {
  const lead = (chat: string) => registry.updateWorkstream(first, { mainAgentId: ids[chat]! });
  expect(await send("main", suggestion, () => lead("next"))).toEqual({ silent: true });
  lead("main");
  expect(await send("main", suggestion, () => { lead("next"); lead("main"); })).toEqual({ silent: true });
  expect(map()).toEqual([]);

  const { id } = await send("main", suggestion);
  lead("next");
  expect(await send("main", { ...suggestion, key: "s2" })).toEqual({ refused: expect.stringContaining("HTTP 403") });
  expect(await send("next", suggestion)).toMatchObject({ error: expect.any(String) });
  expect(map().map(i => i.id)).toEqual([id]);
  expect((await send("next", { ...suggestion, key: "n1" })).recorded).toBe("proposal");
  codex.exec("UPDATE threads SET archived=1 WHERE id='next'");
  expect(await send("next", { ...suggestion, key: "n2" })).toEqual({ refused: expect.stringContaining("HTTP 403") });
  expect(map()).toHaveLength(2);
});

it("moves a waiting child to the top level and changes only its place", async () => {
  const id = String((await child()).id);
  registry.addFinding(id, "Early note", ids.one!);
  const before = registry.getIdea(id)!, notes = registry.findings(id);
  const move = { op: "move-proposal", key: "m1", id };
  expect(await send("main", move)).toEqual({ op: "move-proposal", key: "m1", id, recorded: "move", state: "waiting" });
  const after = registry.getIdea(id)!;
  expect(after).toEqual({ ...before, parent_id: null, updated_at: after.updated_at });
  expect(registry.findings(id)).toEqual(notes);
  expect(await send("main", move)).toMatchObject({ id, replayed: true, state: "waiting" });
  expect(await send("main", { ...move, key: "m2" })).toMatchObject({ moved: false, reason: "already-top-level" });
  // The Idea chat's old receipt still points to the same suggestion.
  expect(await child()).toMatchObject({ id, replayed: true });
  expect(map()).toHaveLength(1);
});

it("lets the user's decision win over a move and never crosses workstreams", async () => {
  const id = String((await child()).id);
  const move = (key: string) => ({ op: "move-proposal", key, id });
  expect(await send(host, move("x"))).toMatchObject({ moved: false, reason: "not-on-map" });
  expect(await send("main", move("m1"), () => registry.resolveIdea(id, true))).toMatchObject({ moved: false, reason: "decided" });
  expect(registry.getIdea(id)).toMatchObject({ parent_id: idea, pending: null });
  const other = String((await child("c2")).id);
  expect(await send("main", { ...move("m2"), id: other }, () => registry.resolveIdea(other, false)))
    .toMatchObject({ moved: false, reason: "not-on-map" });
  expect(await send("main", { ...move("m3"), id: idea })).toMatchObject({ moved: false, reason: "decided" });
  expect(map().map(i => i.id)).toEqual([id]);
});

it("keeps neither the suggestion nor the move when its receipt cannot be saved", async () => {
  const id = String((await child()).id);
  registry.getDatabase().exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON main.local_map_receipts BEGIN SELECT RAISE(ABORT,'fault'); END");
  expect(await send("main", suggestion)).toMatchObject({ error: expect.any(String) });
  expect(await send("main", { op: "move-proposal", key: "m1", id })).toMatchObject({ error: expect.any(String) });
  expect(map()).toMatchObject([{ id, parent_id: idea, pending: "new" }]);
});

it("checks the role and the current Main again when it writes", () => {
  const { store, owners } = run.service;
  const binding: IdeaBinding = { threadId: "main", agent: ids.main!, workstream: first, idea: first, generation: 5 };
  let live: IdeaBinding | null = binding;
  const requests = ideaMapRequests(registry, store, owners, () => live);
  const write = (command: object, b = binding) =>
    requests.record({ binding: b, raw: JSON.stringify(command), turnId: "t", itemId: "i" });
  const owner = owners.byThread("one")!;
  expect(() => write(suggestion, owner)).toThrow("Unconfirmed");
  expect(() => write({ op: "record-finding", key: "f", text: "Tested" })).toThrow("Unconfirmed");
  for (live of [null, { ...binding, generation: 6 }, { ...binding, agent: ids.next! }, { ...binding, workstream: second }])
    expect(() => write(suggestion)).toThrow("Unconfirmed");
  live = binding;
  registry.updateWorkstream(first, { mainAgentId: ids.next! });
  expect(() => write(suggestion)).toThrow("Unconfirmed");
  registry.updateWorkstream(first, { mainAgentId: ids.main! });
  expect(map()).toEqual([]);
  expect(write(suggestion)).toMatchObject({ recorded: "proposal" });
  const { id } = map()[0]!;
  expect(() => registry.moveProposalToRoot(id)).toThrow("not a waiting sub-idea"); // Already at the top level.
  expect(() => registry.moveProposalToRoot(registry.addIdea(idea, "Accepted", "", "user", false).id)).toThrow("not a waiting sub-idea");
});
