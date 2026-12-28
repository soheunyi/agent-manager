// A message to a linked desktop chat must lead to a pickup or to one alert for Main, also across a restart.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentView } from "../shared/types.ts";
import { managerMessage, noticeReturnedClaudeChats, sendMessage, type ActionContext } from "../server/actions.ts";
import type { AgyNoticeStatus } from "../server/agyWake.ts";
import { keepUnsentNotices, unwrittenNotices } from "../server/claudeReconnect.ts";
import { Registry } from "../server/registry.ts";
import { atWork, UnreadWatch, UNREAD_ALERT_MS } from "../server/unreadWake.ts";
import { view } from "./helpers.ts";

const MIN = 60_000;
let dir: string;
let registry: Registry;
let now: number;
let agents: AgentView[];
let working: Set<string>;
let ctx: ActionContext;
let watch: UnreadWatch;
const codexNotice = vi.fn(async (_thread: string, _message: number) => {});
const claudeNotice = vi.fn(async (_host: string, _cli: string | null, _message: number): Promise<string> => { throw new Error("no live Claude inbox"); });
const agyNotice = vi.fn(async (_chat: string, _message: number): Promise<AgyNoticeStatus> => "unavailable");
const resume = vi.fn(async (_thread: string, _message: number) => true);

const agent = (name: string) => agents.find(a => a.title === name)!;
const id = (name: string) => agent(name).id!;

function start() {
  registry = new Registry(path.join(dir, "registry.db"));
  const app = (source: "codex-app" | "claude-app" | "agy-app", name: string) => view({
    key: `${source}:${name}`, source, kind: source.slice(0, -4), title: name, app: { id: name, model: null, ...(source === "claude-app" && { cliSessionId: `cli-${name}` }) },
  } as Parameters<typeof view>[0]);
  const list = [app("codex-app", "main"), app("codex-app", "codex"), app("claude-app", "claude"), app("agy-app", "agy"), app("codex-app", "stranger")];
  const rows = registry.reconcile(list, 1, true);
  agents = list.map(a => ({ ...a, id: rows.get(a.key)!.id }));
  ctx = {
    registry, agents, parentOf: new Map(), prompt: async () => {}, now: () => now, wakeCoalesceMs: 600_000,
    queueCodexNotice: codexNotice, sendClaudeNotice: claudeNotice, sendAgyNotice: agyNotice, wakeClosedCodexChat: resume,
    isCodexTurnInProgress: thread => working.has(thread),
    workstreams: [{ id: "ws", name: "WS", mainId: id("main"), threadIds: ["main", "codex", "claude", "agy"].map(id), coordinatorId: null }],
  };
  keepUnsentNotices(registry);
  watch = new UnreadWatch(registry.getDatabase());
}
const restart = () => { registry.close(); start(); };
const send = (to: string, text = "work") => sendMessage(ctx, { from: id("main"), to: id(to), text });
const check = () => watch.check(ctx, chat => atWork(chat, working.has(chat.title)));
const alerts = () => registry.inbox(id("main")).map(m => m.text);
const read = (name: string) => registry.markRead(registry.inbox(id(name)).map(m => m.id));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-unread-"));
  now = 1_800_000_000_000;
  working = new Set();
  vi.clearAllMocks();
  claudeNotice.mockRejectedValue(new Error("no live Claude inbox"));
  agyNotice.mockResolvedValue("unavailable");
  resume.mockResolvedValue(true);
  start();
});
afterEach(() => {
  vi.useRealTimers();
  registry.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a closed Codex chat", () => {
  it("is resumed for any linked sender, at most three times, and its mail stays unread", async () => {
    const message = await sendMessage(ctx, { from: id("claude"), to: id("codex"), text: "from another Idea" });
    await check();
    expect(resume).not.toHaveBeenCalled();
    now += 20_000;
    await check();
    await check();
    expect(resume).toHaveBeenCalledExactlyOnceWith("codex", message.id);
    for (let i = 0; i < 40; i++) { now += MIN / 2; await check(); }
    expect(resume.mock.calls.filter(([thread]) => thread === "codex")).toHaveLength(3);
    expect(codexNotice.mock.calls.filter(([thread]) => thread === "codex")).toHaveLength(1);
    expect(registry.inbox(id("codex"))).toHaveLength(1);
  });

  it("does not use up a try while the app is closed, and starts over for later mail", async () => {
    resume.mockResolvedValue(false);
    await send("codex");
    for (let i = 0; i < 5; i++) { now += MIN; await check(); }
    resume.mockResolvedValue(true);
    now += 1;
    await check();
    expect(resume).toHaveBeenCalledTimes(6);
    await check();
    expect(resume).toHaveBeenCalledTimes(6);
    read("codex");
    await check();
    await send("codex", "next");
    now += 20_000;
    await check();
    expect(resume).toHaveBeenCalledTimes(7);
  });

  it("is left alone while it works, when nothing is unread and when it is not linked", async () => {
    await send("codex");
    await send("stranger");
    working.add("codex");
    now += 30 * MIN;
    await check();
    working.clear();
    read("codex");
    await check();
    expect(resume).not.toHaveBeenCalled();
    expect(alerts()).toEqual([]);
  });
});

describe("a restart", () => {
  it("still sends the notice that the last server held back for a running turn, once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    working.add("codex");
    void send("codex");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(codexNotice).not.toHaveBeenCalled();
    const old = registry;
    vi.clearAllTimers();
    old.close();
    start();
    working.clear();
    await noticeReturnedClaudeChats(ctx, async () => false);
    await noticeReturnedClaudeChats(ctx, async () => false);
    expect(codexNotice).toHaveBeenCalledOnce();
  });

  it.each([
    ["a guarded sender", () => managerMessage({ ...ctx, queueCodexNotice: async () => { throw new Error("Main changed"); } }, agent("codex"), "server notice")],
    ["the server's own alert", () => managerMessage(ctx, agent("codex"), "server notice")],
  ])("never sends a held Codex notice for %s, but keeps the mail", async (_name, notify) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    working.add("codex");
    void notify();
    await vi.advanceTimersByTimeAsync(5_000);
    vi.clearAllTimers();
    registry.close();
    start();
    working.clear();
    expect(unwrittenNotices(registry).size).toBe(0);
    await noticeReturnedClaudeChats(ctx, async () => true, () => true);
    expect(codexNotice).not.toHaveBeenCalled();
    expect(registry.inbox(id("codex"))).toHaveLength(1);
  });

  it("keeps an earlier held message waiting while a sender without retry waits too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    ctx.wakeCoalesceMs = undefined;
    working.add("codex");
    void send("codex");
    void managerMessage(ctx, agent("codex"), "server notice");
    await vi.advanceTimersByTimeAsync(5_000);
    vi.clearAllTimers();
    const [allowed] = registry.inbox(id("codex"));
    registry.close();
    start();
    working.clear();
    await noticeReturnedClaudeChats(ctx, async () => false);
    await noticeReturnedClaudeChats(ctx, async () => false);
    expect(codexNotice).toHaveBeenCalledExactlyOnceWith("codex", allowed!.id);
  });

  it("does not repeat a Codex notice that was already handed over", async () => {
    await send("codex");
    restart();
    await noticeReturnedClaudeChats(ctx, async () => true, () => true);
    expect(codexNotice).toHaveBeenCalledOnce();
  });

  it("keeps the mail of an absent Claude chat waiting and sends one notice when it is back", async () => {
    await send("claude", "one");
    await send("claude", "two");
    restart();
    await noticeReturnedClaudeChats(ctx, async () => false);
    expect(claudeNotice).toHaveBeenCalledTimes(2);
    claudeNotice.mockResolvedValue("cli-claude");
    await noticeReturnedClaudeChats(ctx, async () => true);
    await noticeReturnedClaudeChats(ctx, async () => true);
    expect(claudeNotice).toHaveBeenCalledTimes(3);
    restart();
    expect(unwrittenNotices(registry).size).toBe(0);
  });

  it("sends one Codex notice for all mail that the last server held back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    working.add("codex");
    void sendMessage({ ...ctx, wakeCoalesceMs: undefined }, { from: id("main"), to: id("codex"), text: "one" });
    void sendMessage({ ...ctx, wakeCoalesceMs: undefined }, { from: id("main"), to: id("codex"), text: "two" });
    await vi.advanceTimersByTimeAsync(5_000);
    vi.clearAllTimers();
    registry.close();
    start();
    working.clear();
    ctx.wakeCoalesceMs = undefined;
    expect(unwrittenNotices(registry).get(id("codex"))?.size).toBe(2);
    let end!: () => void;
    codexNotice.mockImplementationOnce(() => new Promise<void>(resolve => { end = resolve; }));
    const first = noticeReturnedClaudeChats(ctx, async () => false);
    await vi.advanceTimersByTimeAsync(0);
    await noticeReturnedClaudeChats(ctx, async () => false); // Another refresh while the notice is still being sent.
    end();
    await first;
    await noticeReturnedClaudeChats(ctx, async () => false);
    expect(codexNotice).toHaveBeenCalledOnce();
    expect(registry.inbox(id("codex"))).toHaveLength(2);
  });

  it("forgets mail that was read meanwhile", async () => {
    await send("claude");
    read("claude");
    restart();
    expect(unwrittenNotices(registry).size).toBe(0);
  });
});

describe("an Antigravity chat that was busy or had no sidecar", () => {
  it("gets one wake when it can take it", async () => {
    const message = await send("agy");
    expect(message.agyNotice).toBe("unavailable");
    await noticeReturnedClaudeChats(ctx, async () => true);
    expect(agyNotice).toHaveBeenCalledOnce();
    agyNotice.mockResolvedValue("sent");
    await noticeReturnedClaudeChats(ctx, async () => true, () => true);
    await noticeReturnedClaudeChats(ctx, async () => true, () => true);
    expect(agyNotice).toHaveBeenCalledTimes(2);
  });

  it("is not woken later for a sender that did not ask for it", async () => {
    await managerMessage(ctx, agent("agy"), "server notice");
    expect(unwrittenNotices(registry).size).toBe(0);
    await noticeReturnedClaudeChats(ctx, async () => true, () => true);
    expect(agyNotice).toHaveBeenCalledOnce();
  });

  it("keeps earlier mail waiting when a guard refuses another notice before the offer", async () => {
    const { id: waiting } = await send("agy");
    const guard = () => { throw new Error("Main changed"); };
    await managerMessage({ ...ctx, wakeCoalesceMs: undefined, sendAgyNotice: guard }, agent("agy"), "server notice");
    expect([...unwrittenNotices(registry).get(id("agy"))!]).toEqual([waiting]);
  });

  it("is not offered again after an unconfirmed result or an error", async () => {
    agyNotice.mockResolvedValueOnce("unconfirmed");
    await send("agy");
    agyNotice.mockRejectedValueOnce(new Error("lost"));
    await send("agy");
    await noticeReturnedClaudeChats(ctx, async () => true, () => true);
    expect(agyNotice).toHaveBeenCalledTimes(2);
  });
});

describe("mail that nobody picks up", () => {
  it("leads to one alert for Main, which survives a restart and names the reason", async () => {
    const first = await send("claude");
    await send("claude", "second");
    const other = await send("codex");
    now += UNREAD_ALERT_MS - 1;
    await check();
    expect(alerts()).toEqual([]);
    now += 1;
    await check();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain(`"claude", message #${first.id} and 1 more: Claude has no running process`);
    expect(alerts()[0]).toContain(`"codex", message #${other.id}: The notice went to Codex`);
    await check();
    restart();
    now += 60 * MIN;
    await check();
    expect(alerts()).toHaveLength(1);
    expect(registry.inbox(id("claude"))).toHaveLength(2);

    read("claude");
    await send("claude", "later");
    now += UNREAD_ALERT_MS;
    await check();
    expect(alerts()).toHaveLength(2);
    expect(alerts()[1]).not.toContain('"codex"');
  });

  it("says when a notice was handed over but the inbox stayed unread", async () => {
    claudeNotice.mockResolvedValue("cli-claude");
    await send("claude");
    now += UNREAD_ALERT_MS;
    await check();
    expect(alerts()[0]).toContain("handed over");
  });

  it.each(["working", "blocked"] as const)("waits while an Antigravity chat is %s", async status => {
    await send("agy");
    agent("agy").status = status;
    now += 2 * UNREAD_ALERT_MS;
    await check();
    expect(alerts()).toEqual([]);
    agent("agy").status = "idle";
    await check();
    expect(alerts()[0]).toContain('"agy"');
  });

  it("still reports new mail behind a message from days ago, once", async () => {
    await send("codex", "old");
    now += 25 * 60 * MIN;
    await check();
    expect(resume).not.toHaveBeenCalled();
    const fresh = await send("codex", "new");
    now += UNREAD_ALERT_MS;
    await check();
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]).toContain(`message #${fresh.id}:`);
    now += 23 * 60 * MIN;
    await send("codex", "newer");
    now += 2 * 60 * MIN; // The reported message is old now, but the chat still did not read it.
    await check();
    expect(alerts()).toHaveLength(1);
  });

  it("never alerts Main about its own mail or about mail from days ago", async () => {
    await sendMessage(ctx, { from: id("claude"), to: id("main"), text: "report" });
    await send("claude");
    now += 25 * 60 * MIN;
    await check();
    expect(alerts()).toEqual(["report"]);
  });
});
