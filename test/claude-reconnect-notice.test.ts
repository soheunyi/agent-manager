import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { managerMessage, noticeReturnedClaudeChats, sendMessage, type ActionContext } from "../server/actions.ts";
import { ClaudeWriteUncertain, trackUnwritten, unwrittenNotices } from "../server/claudeReconnect.ts";
import { claudeInboxIdle, sendClaudeNotice } from "../server/desktopNotice.ts";
import { peerSendWithWakeAction } from "../server/peerMailboxActions.ts";
import { Registry } from "../server/registry.ts";
import { sendRouterMessage } from "../server/routerActions.ts";
import { view } from "./helpers.ts";

const HOST = "local_receiver";
const CLI = "cli-receiver";

let dir: string;
let registry: Registry;
let server: net.Server | null;
let frames: string[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "am-rc-"));
  registry = new Registry(":memory:");
  server = null;
  frames = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stop();
  registry.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function stop(): Promise<void> {
  const s = server;
  server = null;
  if (s) await new Promise<void>(resolve => s.close(() => resolve()));
}

async function listen(): Promise<void> {
  const s = net.createServer(socket => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => { buffer += chunk; });
    socket.on("end", () => { if (buffer) frames.push(JSON.parse(buffer).message.content); });
    socket.on("error", () => {});
  });
  server = s;
  await new Promise<void>(resolve => s.listen(path.join(dir, "s"), resolve));
}

const record = (pid: number, extra: object = {}) => fs.writeFile(path.join(dir, `${pid}.json`), JSON.stringify({
  pid, hostSessionId: HOST, sessionId: CLI, messagingSocketPath: path.join(dir, "s"), status: "idle", updatedAt: Date.now() - 60_000, ...extra,
}));

function setup() {
  const main = view({ key: "codex-app:main", source: "codex-app", kind: "codex", app: { id: "main", model: null } });
  const chat = view({ key: `claude-app:${HOST}`, source: "claude-app", app: { id: HOST, model: null, cliSessionId: CLI } });
  const rows = registry.reconcile([main, chat], 0, true);
  const [from, to] = [main, chat].map(a => ({ ...a, id: rows.get(a.key)!.id })) as [typeof main, typeof chat];
  let now = 1_800_000_000_000;
  const ctx: ActionContext = {
    registry, agents: [from, to], parentOf: new Map(), prompt: async () => {}, now: () => ++now, wakeCoalesceMs: 600_000,
    sendClaudeNotice: vi.fn((host, cli, id) => sendClaudeNotice(host, cli, id, dir)),
    confirmClaudeNotice: vi.fn(async () => true),
  };
  const send = (text: string) => sendMessage(ctx, { from: from.id, to: to.id, text });
  const refresh = () => noticeReturnedClaudeChats(ctx, (host, cli) => claudeInboxIdle(host, cli, Date.now(), dir));
  return { ctx, to, send, refresh };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

it("sends one notice for all waiting mail after the chat returns, and none on later refreshes", async () => {
  const { send, refresh } = setup();
  expect(await send("first")).toMatchObject({ outcome: "queued", claudeNotice: "unconfirmed" });
  const second = await send("second");
  await refresh();
  expect(frames).toEqual([]);

  await listen();
  await record(1);
  await Promise.all([refresh(), refresh()]);
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${second.id} is waiting`)]);
});

it("treats a crashed process's leftover record as absent", async () => {
  const { send, refresh } = setup();
  await listen();
  await record(1);
  // A hard link survives the close, as a socket file does after a crash. Nothing listens on it.
  await fs.link(path.join(dir, "s"), path.join(dir, "kept"));
  await stop();
  await fs.rename(path.join(dir, "kept"), path.join(dir, "s"));
  const message = await send("hello");
  expect(message.noticeError).toContain("ECONNREFUSED");
  await refresh();

  await fs.rm(path.join(dir, "s"), { force: true });
  await listen();
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${message.id} is waiting`)]);
});

it("sends nothing when the mail was read before the chat became idle", async () => {
  const { ctx, to, send, refresh } = setup();
  const message = await send("hello");
  await listen();
  await record(1, { status: "busy" });
  await refresh();
  registry.markRead([message.id]);
  await record(1);
  await refresh();
  await settle();
  expect(frames).toEqual([]);
  expect(ctx.registry.inbox(to.id)).toEqual([]);
});

it("rechecks the inbox after the reachability check", async () => {
  const { ctx, send } = setup();
  const message = await send("hello");
  vi.mocked(ctx.sendClaudeNotice!).mockClear();
  await noticeReturnedClaudeChats(ctx, async () => { registry.markRead([message.id]); return true; });
  expect(ctx.sendClaudeNotice).not.toHaveBeenCalled();
});

it.each([
  ["another CLI session", { sessionId: "cli-other" }],
  ["another chat", { hostSessionId: "local_other" }],
  ["a busy chat", { status: "busy" }],
  ["a chat without a status", { status: undefined }],
  ["a chat that became idle just now", { updatedAt: Date.now() + 3_600_000 }],
])("does not notify %s", async (_name, extra) => {
  const { send, refresh } = setup();
  await send("hello");
  await listen();
  await record(1, extra);
  await refresh();
  await settle();
  expect(frames).toEqual([]);
});

it("does not choose between two matching processes", async () => {
  const { send, refresh } = setup();
  await send("hello");
  await listen();
  await record(1);
  await record(2);
  await refresh();
  await settle();
  expect(frames).toEqual([]);
});

it("never repeats a notice that was written, even when it is unconfirmed", async () => {
  const { ctx, send, refresh } = setup();
  ctx.confirmClaudeNotice = async () => false;
  await listen();
  await record(1);
  expect(await send("hello")).toMatchObject({ claudeNotice: "unconfirmed" });
  await refresh();
  await settle();
  expect(frames).toHaveLength(1);
});

it("does not repeat an uncertain write failure", async () => {
  const { ctx, send, refresh } = setup();
  ctx.sendClaudeNotice = vi.fn(async () => { throw new ClaudeWriteUncertain("Claude inbox write timed out"); });
  await send("hello");
  await listen();
  await record(1);
  await refresh();
  expect(ctx.sendClaudeNotice).toHaveBeenCalledTimes(1);
});

it("keeps waiting when the chat disappears again before the write", async () => {
  const { ctx, send, refresh } = setup();
  const message = await send("hello");
  await noticeReturnedClaudeChats(ctx, async () => true);
  await listen();
  await record(1);
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${message.id} is waiting`)]);
});

it("keeps earlier mail when a send meets two matching processes", async () => {
  const { send, refresh } = setup();
  await send("first");
  await listen();
  await record(1);
  await record(2);
  const second = await send("second");
  expect(second.noticeError).toContain("multiple");
  await fs.rm(path.join(dir, "2.json"));
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${second.id} is waiting`)]);
});

it("keeps earlier mail when the sessions directory is missing", async () => {
  const { ctx, send, refresh } = setup();
  await send("first");
  const present = ctx.sendClaudeNotice!;
  ctx.sendClaudeNotice = (host, cli, id) => sendClaudeNotice(host, cli, id, path.join(dir, "missing"));
  const second = await send("second");
  expect(second.noticeError).toContain("ENOENT");
  ctx.sendClaudeNotice = present;
  await listen();
  await record(1);
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${second.id} is waiting`)]);
});

it.each([["confirmed", true], ["unconfirmed", false]])("lets a %s notice from another sender replace the waiting one", async (_name, confirmed) => {
  const { ctx, to, send, refresh } = setup();
  await send("hello");
  await listen();
  await record(1);
  ctx.confirmClaudeNotice = async () => confirmed;
  const alert = await managerMessage(ctx, to, "a worker is blocked");
  await refresh();
  // The unread wake no longer blocks a new one after the coalescing window.
  ctx.wakeCoalesceMs = undefined;
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${alert.id} is waiting`)]);
});

it("keeps earlier mail when another sender's notice is refused before the write", async () => {
  const { ctx, to, send, refresh } = setup();
  const message = await send("hello");
  await listen();
  await record(1);
  await managerMessage({ ...ctx, sendClaudeNotice: async () => { throw new Error("Main changed"); } }, to, "alert");
  await refresh();
  await settle();
  expect(frames).toEqual([expect.stringContaining(`#${message.id} is waiting`)]);
});

it("covers a message the user sends from the web page", async () => {
  const { ctx, to, refresh } = setup();
  const workstream = { id: "ws", name: "Example project", mainId: to.id, threadIds: [to.id], coordinatorId: null };
  await sendRouterMessage({ ...ctx, workstreams: [workstream], ideas: [] }, {
    draftId: "d1", targetAgentId: to.id, expectedWorkstreamId: "ws", expectedIdeaId: null, text: "from the page",
  });
  await listen();
  await record(1);
  await refresh();
  await settle();
  expect(frames).toHaveLength(1);
});

it("leaves server alerts to their own senders", async () => {
  const { ctx, to, refresh } = setup();
  await managerMessage(ctx, to, "a worker is blocked");
  await listen();
  await record(1);
  await refresh();
  await settle();
  expect(frames).toEqual([]);
});

/** Starts two overlapping sends to one chat that already has message 1 waiting. Returns each send's outcome control. */
function overlap() {
  const waiting = unwrittenNotices(registry);
  waiting.set("chat", new Set([1]));
  const start = (messageId: number) => {
    let resolve!: (cli: string) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
    const done = trackUnwritten(registry, "chat", () => promise, true)(HOST, CLI, messageId).catch(() => {});
    return { write: () => { resolve(CLI); return done; }, fail: (err: Error) => { reject(err); return done; } };
  };
  return { waiting, first: start(2), second: start(3) };
}
const refused = () => new Error("connect ECONNREFUSED");
const uncertain = () => new ClaudeWriteUncertain("reset");

it.each([
  ["confirmed write, then the failure", (o: ReturnType<typeof overlap>) => [() => o.second.write(), () => o.first.fail(refused())]],
  ["failure, then the confirmed write", (o: ReturnType<typeof overlap>) => [() => o.first.fail(refused()), () => o.second.write()]],
  ["uncertain write, then the failure", (o: ReturnType<typeof overlap>) => [() => o.second.fail(uncertain()), () => o.first.fail(refused())]],
  ["failure, then the uncertain write", (o: ReturnType<typeof overlap>) => [() => o.first.fail(refused()), () => o.second.fail(uncertain())]],
])("leaves nothing waiting when overlapping sends end as: %s", async (_name, steps) => {
  const o = overlap();
  for (const step of steps(o)) await step();
  expect(o.waiting.get("chat")).toBeUndefined();
});

it("keeps all mail when both overlapping sends fail before the write", async () => {
  const o = overlap();
  await o.second.fail(refused());
  await o.first.fail(refused());
  expect([...o.waiting.get("chat")!].sort()).toEqual([1, 2, 3]);
});

it("keeps mail from a failure that starts after an earlier write", async () => {
  const o = overlap();
  await o.first.write();
  await o.second.write();
  await trackUnwritten(registry, "chat", async () => { throw refused(); }, true)(HOST, CLI, 4).catch(() => {});
  expect([...o.waiting.get("chat")!]).toEqual([4]);
});

it.each([
  ["clears", "a written peer notice", async () => CLI, false],
  ["clears", "an uncertain peer notice", async () => { throw uncertain(); }, false],
  ["keeps", "a peer notice that failed before the write", async () => { throw refused(); }, true],
])("%s waiting mail after %s", async (_verb, _name, sendPeerNotice, kept) => {
  const { ctx, to, send } = setup();
  const from = ctx.agents[0]!;
  const ws = registry.createWorkstream("example", from.id, 1);
  const ideaA = registry.addIdea(ws.id, "A", "", "user", false, 2);
  const ideaB = registry.addIdea(ws.id, "B", "", "user", false, 2);
  registry.setAgentIdea(from.id, ideaA.id, "user", 3);
  registry.setAgentIdea(to.id, ideaB.id, "user", 3);
  registry.ideaLinks.createApprovedLink(ideaA.id, ideaB.id, { by: "user", now: 4 });
  const message = await send("hello");
  const notice = vi.fn(sendPeerNotice);
  const result = await peerSendWithWakeAction({
    ...ctx,
    agents: [{ ...from, ideaId: ideaA.id }, { ...to, ideaId: ideaB.id }],
    workstreams: registry.listWorkstreams().map(w => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids, coordinatorId: null })),
    sendClaudeNotice: notice,
  }, { actor: from.key, toIdea: ideaB.id, text: "peer mail", wake: true, idempotencyKey: "k1" });
  expect(result.held).toBe(false);
  expect(notice).toHaveBeenCalledOnce();
  // Peer mail has its own delivery record, so only the chat message can wait here.
  expect([...(unwrittenNotices(registry).get(to.id) ?? [])]).toEqual(kept ? [message.id] : []);
});

/** Stands in for the socket of the real sender, so a test decides when it connects and how it fails. */
class StubSocket extends EventEmitter {
  written = "";
  timeOut = () => {};
  setTimeout(_ms: number, onTimeout: () => void) { this.timeOut = onTimeout; return this; }
  end(data: string) { this.written += data; return this; }
  destroy(err?: Error) { if (err) this.emit("error", err); return this; }
}

it.each([
  ["a reset after the connection opens", true, (s: StubSocket) => s.destroy(new Error("ECONNRESET")), "ECONNRESET"],
  ["a timeout after the connection opens", true, (s: StubSocket) => s.timeOut(), "timed out"],
  ["an error before the connection opens", false, (s: StubSocket) => s.destroy(new Error("ECONNREFUSED")), "ECONNREFUSED"],
  ["a timeout before the connection opens", false, (s: StubSocket) => s.timeOut(), "timed out"],
])("the real sender classifies %s", async (_name, connects, fail, reason) => {
  const { to, send, refresh } = setup();
  await listen();
  await record(1);
  const stub = new StubSocket();
  const connect = vi.spyOn(net, "createConnection").mockImplementation((() => {
    setImmediate(() => { if (connects) stub.emit("connect"); fail(stub); });
    return stub;
  }) as unknown as typeof net.createConnection);
  const direct = await sendClaudeNotice(HOST, CLI, 1, dir).catch(err => err);
  expect(direct instanceof ClaudeWriteUncertain).toBe(connects);
  expect(direct.message).toContain(reason);
  expect(stub.written !== "").toBe(connects);

  const message = await send("hello");
  expect(message.noticeError).toContain(reason);
  expect(unwrittenNotices(registry).has(to.id)).toBe(!connects);
  connect.mockRestore();
  await refresh();
  await settle();
  expect(frames).toEqual(connects ? [] : [expect.stringContaining(`#${message.id} is waiting`)]);
});

/** A chat with waiting mail and two overlapping sends from the web page, which set no coalescing claim. */
async function overlappingPageSends() {
  const { ctx, to, send } = setup();
  await send("hello");
  const ends: { write: () => void; fail: () => void }[] = [];
  const notice = vi.fn((_host: string, _cli: string | null, _id: number) => new Promise<string>((resolve, reject) => {
    ends.push({ write: () => resolve(CLI), fail: () => reject(refused()) });
  }));
  ctx.sendClaudeNotice = notice;
  const workstream = { id: "ws", name: "Example project", mainId: to.id, threadIds: [to.id], coordinatorId: null };
  const page = (draftId: string) => sendRouterMessage({ ...ctx, workstreams: [workstream], ideas: [] }, {
    draftId, targetAgentId: to.id, expectedWorkstreamId: "ws", expectedIdeaId: null, text: draftId,
  });
  return { ctx, to, notice, ends, page };
}

it("does not refresh a chat while another send may be writing, and has nothing left once it wrote", async () => {
  const { ctx, to, notice, ends, page } = await overlappingPageSends();
  const first = page("d1");
  const second = page("d2");
  await vi.waitFor(() => expect(ends).toHaveLength(2));
  ends[0]!.fail();
  await first;
  // The list is back, and the second send has not ended.
  expect(unwrittenNotices(registry).has(to.id)).toBe(true);
  const idle = vi.fn(async () => true);
  await noticeReturnedClaudeChats(ctx, idle);
  expect(notice).toHaveBeenCalledTimes(2);

  ends[1]!.write();
  await second;
  await noticeReturnedClaudeChats(ctx, idle);
  expect(notice).toHaveBeenCalledTimes(2);
});

it("notices the chat once after every overlapping send failed before its write", async () => {
  const { ctx, notice, ends, page } = await overlappingPageSends();
  const sends = [page("d1"), page("d2")];
  await vi.waitFor(() => expect(ends).toHaveLength(2));
  ends[1]!.fail();
  ends[0]!.fail();
  await Promise.all(sends);

  const refresh = noticeReturnedClaudeChats(ctx, async () => true);
  await vi.waitFor(() => expect(ends).toHaveLength(3));
  ends[2]!.write();
  await refresh;
  await noticeReturnedClaudeChats(ctx, async () => true);
  expect(notice).toHaveBeenCalledTimes(3);
  expect(notice.mock.calls[2]![2]).toBe(Math.max(...notice.mock.calls.slice(0, 2).map(call => call[2])));
});

it("checks again for a send that starts during the reachability check", async () => {
  const { ctx, to, notice, ends, page } = await overlappingPageSends();
  let first!: Promise<unknown>;
  let second!: Promise<unknown>;
  await noticeReturnedClaudeChats(ctx, async () => {
    first = page("d1");
    second = page("d2");
    await vi.waitFor(() => expect(ends).toHaveLength(2));
    ends[0]!.fail();
    await first;
    expect(unwrittenNotices(registry).has(to.id)).toBe(true);
    return true;
  });
  expect(notice).toHaveBeenCalledTimes(2);
  ends[1]!.write();
  await second;
});
