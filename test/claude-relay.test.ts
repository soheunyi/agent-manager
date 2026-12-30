// One idle Claude chat may be asked once to wake a closed chat of the same Project. Claude Desktop is a stand-in here.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { noticeReturnedClaudeChats, sendMessage, type ActionContext } from "../server/actions.ts";
import { ClaudeRelay, RELAY_AFTER_MS, RELAY_VALID_MS, WAKE_LINE, type ClaudeDesktop } from "../server/claudeRelay.ts";
import { ClaudeWriteUncertain, keepUnsentNotices } from "../server/claudeReconnect.ts";
import { claudeAbsent, claudeDesktopLive, sendClaudeRelayNotice } from "../server/desktopNotice.ts";
import { Registry } from "../server/registry.ts";
import { UNREAD_ALERT_MS, UnreadWatch } from "../server/unreadWake.ts";
import { view } from "./helpers.ts";

type Proc = "idle" | "busy" | "none" | "unknown";
let dir: string;
let registry: Registry;
let now: number;
let agents: AgentView[];
let ctx: ActionContext;
let relay: ClaudeRelay;
let procs: Record<string, Proc>;
let archived: Set<string>;
let sessions: Record<string, string>;
let atWork: Set<string>;
let onLive: (() => void) | null;
const ask = vi.fn(async (_host: string, _cli: string): Promise<unknown> => undefined);
const notice = vi.fn(async (_host: string, _cli: string | null, _message: number): Promise<string> => { throw new Error("no live Claude inbox"); });

const desktop: ClaudeDesktop = {
  session: host => archived.has(host) ? null : sessions[host] ?? `cli-${host}`,
  absent: async host => procs[host] === "none",
  live: async (host, _cli, idle) => { onLive?.(); return procs[host] === "idle" || (!idle && procs[host] === "busy"); },
  ask,
};
const agent = (name: string) => agents.find(a => a.title === name)!;
const id = (name: string) => agent(name).id!;

function start() {
  registry = new Registry(path.join(dir, "registry.db"));
  const chat = (source: "codex-app" | "claude-app", name: string, lastActivityAt: number) => view({
    key: `${source}:${name}`, source, kind: source.slice(0, -4), title: name, lastActivityAt,
    app: { id: name, model: null, ...(source === "claude-app" && { cliSessionId: `cli-${name}` }) },
  } as Parameters<typeof view>[0]);
  const list = [chat("claude-app", "main", 9), chat("claude-app", "closed", 1), chat("claude-app", "older", 2), chat("claude-app", "newer", 3),
    chat("claude-app", "stranger", 8), chat("claude-app", "unlinked", 8), chat("codex-app", "codex", 8)];
  const rows = registry.reconcile(list, 1, true);
  agents = list.map(a => ({ ...a, id: rows.get(a.key)!.id }));
  const ws = (name: string, main: string, threads: string[]) => ({ id: name, name, mainId: id(main), threadIds: threads.map(id), coordinatorId: null }) as WorkstreamView;
  ctx = {
    registry, agents, parentOf: new Map(), prompt: async () => {}, now: () => now, wakeCoalesceMs: 600_000,
    queueCodexNotice: async () => {}, sendClaudeNotice: notice,
    workstreams: [ws("ws", "main", ["main", "closed", "older", "newer", "codex"]), ws("other", "stranger", ["stranger"])],
  };
  keepUnsentNotices(registry);
  relay = new ClaudeRelay(registry.getDatabase(), desktop);
}
const restart = () => { registry.close(); start(); };
const send = (to = "closed", text = "secret body") => sendMessage(ctx, { from: id("codex"), to: id(to), text });
const check = () => relay.check(ctx, chat => atWork.has(chat.title));
const take = (name = "newer", session = `cli-${name}`) => relay.take(ctx, id(name), session);
const read = (name = "closed") => registry.markRead(registry.inbox(id(name)).map(m => m.id));
const asked = () => ask.mock.calls.map(([host]) => host);
const due = async () => { await send(); now += RELAY_AFTER_MS; };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-rl-"));
  now = 1_800_000_000_000;
  procs = { main: "idle", closed: "none", older: "idle", newer: "idle", stranger: "idle", unlinked: "idle" };
  archived = new Set();
  sessions = {};
  atWork = new Set();
  onLive = null;
  vi.clearAllMocks();
  ask.mockResolvedValue(undefined);
  notice.mockRejectedValue(new Error("no live Claude inbox"));
  start();
});
afterEach(() => {
  registry.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the request", () => {
  it("goes once to the idle chat with the latest activity, and gives only the target and a fixed line", async () => {
    await send();
    await check();
    expect(asked()).toEqual([]); // the app can bring the chat back itself
    now += RELAY_AFTER_MS;
    await Promise.all([check(), check()]);
    await check();
    expect(ask).toHaveBeenCalledExactlyOnceWith("newer", "cli-newer");
    const [first, second] = await Promise.all([take(), take()]);
    const text = first || second;
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(text).toContain('"closed"');
    expect(text).toContain(WAKE_LINE);
    expect(text).not.toContain("secret");
    expect(await take()).toBe("");
    // Neither the request nor its pickup counts as a read.
    expect(registry.inbox(id("closed"))).toHaveLength(1);
    expect(relay.asked(ctx, id("closed"))).toBe(true);
    read();
    expect(relay.asked(ctx, id("closed"))).toBe(false);
  });

  it("covers later mail and a restart, and is made again only after the chat read its mail", async () => {
    await due();
    await check();
    await send();
    for (let i = 0; i < 5; i++) { now += RELAY_VALID_MS; await check(); }
    restart();
    now += RELAY_VALID_MS;
    await check();
    expect(ask).toHaveBeenCalledTimes(1);
    read();
    await check();
    expect(ask).toHaveBeenCalledTimes(1);
    await due();
    await check();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each<[string, () => void]>([
    ["has a process", () => { procs.closed = "busy"; }],
    ["may have a process", () => { procs.closed = "unknown"; }],
    ["is archived or has another session", () => { archived.add("closed"); }],
    ["already read its mail", () => { read(); }],
    ["is not in a Project", () => { ctx.workstreams![0]!.threadIds = ctx.workstreams![0]!.threadIds.filter(t => t !== id("closed")); }],
  ])("is not made when the closed chat %s", async (_name, change) => {
    await due();
    change();
    await check();
    expect(asked()).toEqual([]);
  });

  it("is not made after a notice that was or may have been written", async () => {
    for (const result of ["ok", new ClaudeWriteUncertain("closed early")]) {
      if (typeof result === "string") notice.mockResolvedValueOnce(result); else notice.mockRejectedValueOnce(result);
      await due();
      await check();
      read();
    }
    expect(asked()).toEqual([]);
  });

  it("never goes to a chat that is unsuitable, and Main comes last", async () => {
    await send("older"); // has unread mail of its own
    atWork.add("newer");
    await due();
    await check();
    expect(asked()).toEqual(["main"]);
  });

  it("is not made without a suitable chat, and the message and the alert to Main stay", async () => {
    procs.main = "busy";
    procs.older = "none";
    archived.add("newer");
    const watch = new UnreadWatch(registry.getDatabase());
    await send();
    now += UNREAD_ALERT_MS;
    await check();
    await watch.check(ctx, () => false, a => relay.asked(ctx, a));
    expect(asked()).toEqual([]);
    expect(registry.inbox(id("closed"))).toHaveLength(1);
    expect(registry.inbox(id("main"))[0]!.text).toContain("cannot start one in the background");
  });

  it("is reported to Main as asked, not as a success, when the mail stays unread", async () => {
    await due();
    await check();
    await take();
    now += UNREAD_ALERT_MS;
    await new UnreadWatch(registry.getDatabase()).check(ctx, () => false, a => relay.asked(ctx, a));
    expect(registry.inbox(id("main"))[0]!.text).toContain("asked once to wake it, but the messages are still unread");
  });

  it("is not named in the alert after the chat returned and got the ordinary notice", async () => {
    await due();
    await check();
    procs.closed = "idle";
    notice.mockResolvedValue("ok");
    await noticeReturnedClaudeChats(ctx, async () => true);
    expect(notice).toHaveBeenCalledTimes(2);
    now += UNREAD_ALERT_MS;
    await new UnreadWatch(registry.getDatabase()).check(ctx, () => false, a => relay.asked(ctx, a));
    expect(registry.inbox(id("main"))[0]!.text).toContain("The notice was handed over");
  });

  it("is not repeated after an uncertain write, and goes to another chat after a write that never started", async () => {
    ask.mockRejectedValueOnce(new Error("no socket"));
    await due();
    await check();
    expect(asked()).toEqual(["newer", "older"]);
    read();
    ask.mockRejectedValueOnce(new ClaudeWriteUncertain("closed early"));
    await due();
    await check();
    await check();
    expect(asked()).toEqual(["newer", "older", "newer"]);
  });

  it("does not ask the same chat again and again when no request can be written", async () => {
    ask.mockRejectedValue(new Error("no socket"));
    await due();
    for (let i = 0; i < 4; i++) await check();
    expect(asked()).toEqual(["newer", "older", "main"]);
  });

  it("uses one chat for one closed chat at a time, and closed chats never ask each other", async () => {
    procs = { ...procs, older: "none", main: "none" };
    await send("older");
    await due();
    await check();
    expect(asked()).toEqual(["newer"]);
    await take();
    procs.closed = procs.older = "idle";
    read();
    read("older");
    now += RELAY_VALID_MS + 1;
    await check();
    expect(asked()).toEqual(["newer"]);
  });

  it("is dropped when the mail is read or the chat returns during the checks", async () => {
    await due();
    onLive = () => read();
    await check();
    onLive = null;
    await due();
    onLive = () => { procs.closed = "idle"; };
    await check();
    expect(asked()).toEqual([]);
  });
});

describe("the pickup", () => {
  it.each<[string, () => void]>([
    ["the time is over", () => { now += RELAY_VALID_MS + 1; }],
    ["the mail was read", () => { read(); }],
    ["the closed chat returned", () => { procs.closed = "idle"; }],
    ["the closed chat now has another session", () => { agent("closed").app!.cliSessionId = sessions.closed = "cli-new"; }],
    ["Desktop names another session for the closed chat", () => { sessions.closed = "cli-new"; }],
    ["Desktop names another session for the asked chat", () => { sessions.newer = "cli-new"; }],
    ["the closed chat left the Project", () => { ctx.workstreams![0]!.threadIds = ctx.workstreams![0]!.threadIds.filter(t => t !== id("closed")); }],
    ["the asked chat left the Project", () => { ctx.workstreams![0]!.threadIds = ctx.workstreams![0]!.threadIds.filter(t => t !== id("newer")); }],
    ["the asked chat runs somewhere else", () => { procs.newer = "none"; }],
    ["the closed chat returns during the check", () => { onLive = () => { procs.closed = "idle"; }; }],
  ])("gives nothing when %s, also later", async (_name, change) => {
    await due();
    await check();
    procs.newer = "busy"; // its hook runs inside a turn
    change();
    expect(await take()).toBe("");
    onLive = null;
    procs.closed = "none";
    expect(await take()).toBe("");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("gives nothing to another chat or session, and an old request does not hide a new one", async () => {
    await due();
    await check();
    expect(await take("older")).toBe("");
    now += RELAY_VALID_MS + 1;
    procs.older = "none";
    await send("older");
    now += RELAY_AFTER_MS;
    await check();
    expect(asked()).toEqual(["newer", "newer"]);
    expect(await take()).toContain('"older"');
  });

  it("does not use a request for mail that was read to wake the chat for later mail", async () => {
    await due();
    await check();
    read();
    await send();
    expect(await take()).toBe("");
    await check();
    expect(asked()).toEqual(["newer"]); // the later mail has its own waiting time
    now += RELAY_AFTER_MS;
    await check();
    expect(asked()).toEqual(["newer", "newer"]);
    expect(await take()).toContain('"closed"');
    expect(relay.asked(ctx, id("closed"))).toBe(true);
    now += RELAY_VALID_MS;
    await check();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("ends the request when another session of the asked chat runs the hook", async () => {
    await due();
    await check();
    expect(await take("newer", "cli-other")).toBe("");
    expect(await take()).toBe("");
  });
});

describe("Claude's process records", () => {
  const HOST = "local_x", CLI = "cli-x";
  const write = (pid: number, record: object | string) => fs.writeFileSync(path.join(dir, `${pid}.json`), typeof record === "string" ? record : JSON.stringify(record));
  const mine = (extra: object = {}) => ({ hostSessionId: HOST, sessionId: CLI, entrypoint: "claude-desktop", kind: "interactive", status: "idle", updatedAt: 0, messagingSocketPath: path.join(dir, "s"), ...extra });
  const DEAD = 2 ** 30;

  it("count as absent only when every live record is readable and belongs to another chat", async () => {
    write(process.pid, { hostSessionId: "local_y", sessionId: "cli-y" });
    write(DEAD, mine());
    expect(await claudeAbsent(HOST, CLI, dir)).toBe(true);
    for (const record of [mine({ messagingSocketPath: undefined }), { sessionId: CLI }, { hostSessionId: HOST, sessionId: "cli-new" }, "{", {}]) {
      write(process.pid, record);
      expect(await claudeAbsent(HOST, CLI, dir), JSON.stringify(record)).toBe(false);
    }
    expect(await claudeAbsent(HOST, CLI, path.join(dir, "missing"))).toBe(false);
  });

  it("allow a request only to one interactive Desktop process, and the request names no target", async () => {
    const frames: string[] = [];
    const server = net.createServer(socket => { let text = ""; socket.on("data", d => { text += d; }).on("end", () => { frames.push(JSON.parse(text).message.content); }); });
    await new Promise<void>(resolve => server.listen(path.join(dir, "s"), resolve));
    try {
      const live = (idle: boolean) => claudeDesktopLive(HOST, CLI, idle, 10_000, dir);
      write(1, mine());
      expect([await live(true), await live(false)]).toEqual([true, true]);
      await sendClaudeRelayNotice(HOST, CLI, dir);
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      expect(frames[0]).not.toContain("local_");
      write(1, mine({ status: "busy" }));
      expect([await live(true), await live(false)]).toEqual([false, true]);
      for (const other of [{ entrypoint: "cli" }, { kind: "background" }, { hostSessionId: undefined }]) {
        write(1, mine(other));
        expect(await live(false), JSON.stringify(other)).toBe(false);
      }
      write(1, mine());
      write(2, mine());
      expect(await live(false)).toBe(false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
