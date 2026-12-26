import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { managerMessage, noticeReturnedClaudeChats, sendMessage, type ActionContext } from "../server/actions.ts";
import { ClaudeWriteUncertain } from "../server/claudeReconnect.ts";
import { claudeInboxIdle, sendClaudeNotice } from "../server/desktopNotice.ts";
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
