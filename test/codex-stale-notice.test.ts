// A Codex notice whose message was already picked up must not open another turn, also after a server restart.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cli = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), execFile: cli }));

import { managerMessage, type ActionContext } from "../server/actions.ts";
import { cancelNotices, CodexWakeStore, isUneditedNotice, PendingWakes, type WakeReceipt } from "../server/codexWake.ts";
import { queueCodexNotice, setMessageViewOrigin } from "../server/desktopNotice.ts";
import { Registry } from "../server/registry.ts";
import { TranscriptIndexer } from "../server/transcriptIndexer.ts";
import { view } from "./helpers.ts";

const THREAD = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = 1_800_000_000_000;

let dir: string;
let registry: Registry;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-stale-"));
  registry = new Registry(path.join(dir, "registry.db"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  registry.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What Codex keeps: it does not restart with the server. */
class Queue {
  items: WakeReceipt[] = [];
  offline = false;
  calls = 0;
  add(threadId: string, id: string): WakeReceipt {
    const receipt = { threadId, queuedSubmissionId: id };
    this.items.push(receipt);
    return receipt;
  }
  cancel = async (receipts: WakeReceipt[]) => {
    this.calls++;
    if (this.offline) throw new Error("offline");
    this.items = this.items.filter(i => !receipts.some(r => r.threadId === i.threadId && r.queuedSubmissionId === i.queuedSubmissionId));
  };
  get ids() { return this.items.map(i => i.queuedSubmissionId); }
}

const server = () => {
  const wakes = new PendingWakes();
  wakes.keepIn(new CodexWakeStore(registry.getDatabase()));
  return wakes;
};
const restart = () => {
  registry.close();
  registry = new Registry(path.join(dir, "registry.db"));
  return server();
};
const message = (text = "work", to = "target") =>
  registry.logMessage({ from_agent_id: null, to_agent_id: to, text, sent_at: NOW, via: "am", outcome: "queued", error: null }).id;

describe("cancelling a notice after its message was picked up", () => {
  it("finds the notice by its ID after a restart and leaves everything else in Codex", async () => {
    const queue = new Queue();
    const read = message(), unread = message("later", "other");
    let wakes = server();
    await wakes.track(read, Promise.resolve(queue.add(THREAD, "read")));
    queue.add(THREAD, "typed by the user");
    await wakes.track(unread, Promise.resolve(queue.add(OTHER, "unread")));

    wakes = restart();
    registry.markRead([read]);
    await wakes.pickedUp([read], queue.cancel);
    expect(queue.ids).toEqual(["typed by the user", "unread"]);
    expect(await wakes.submissionsFor(OTHER)).toEqual(new Set(["unread"]));
    expect(await wakes.submissionsFor(THREAD)).toEqual(new Set());
    await wakes.retryPickedUp(NOW, queue.cancel);
    expect(queue.calls).toBe(1);
  });

  it("finishes a cancellation that the last server did not reach", async () => {
    const queue = new Queue();
    const read = message(), unread = message();
    await server().track(read, Promise.resolve(queue.add(THREAD, "read")));
    await server().track(unread, Promise.resolve(queue.add(THREAD, "unread")));
    registry.markRead([read]);
    await restart().retryPickedUp(NOW, queue.cancel);
    expect(queue.ids).toEqual(["unread"]);
  });

  it("tries again after a failure, with growing pauses, and never touches unread messages", async () => {
    const queue = new Queue();
    const wakes = server();
    const read = message(), unread = message();
    await wakes.track(read, Promise.resolve(queue.add(THREAD, "read")));
    await wakes.track(unread, Promise.resolve(queue.add(THREAD, "unread")));
    registry.markRead([read]);
    queue.offline = true;
    await expect(wakes.pickedUp([read], queue.cancel)).rejects.toThrow("offline");
    const start = Date.now();
    await wakes.retryPickedUp(start, queue.cancel);
    expect(queue.calls).toBe(1);
    await expect(wakes.retryPickedUp(start + 6_000, queue.cancel)).rejects.toThrow("offline");
    await wakes.retryPickedUp(start + 12_000, queue.cancel);
    expect(queue.calls).toBe(2);
    queue.offline = false;
    await wakes.retryPickedUp(start + 17_000, queue.cancel);
    expect(queue.ids).toEqual(["unread"]);
    await wakes.retryPickedUp(start + 60_000, queue.cancel);
    expect(queue.calls).toBe(3);
  });

  it("cancels when the pickup comes before Codex returns the ID", async () => {
    const queue = new Queue();
    const wakes = server();
    const id = message();
    let done!: (r: WakeReceipt) => void;
    const tracked = wakes.track(id, new Promise<WakeReceipt>(resolve => { done = resolve; }));
    registry.markRead([id]);
    const picked = wakes.pickedUp([id], queue.cancel);
    done(queue.add(THREAD, "late"));
    await Promise.all([tracked, picked]);
    expect(queue.ids).toEqual([]);
    await wakes.retryPickedUp(NOW, queue.cancel);
    expect(queue.calls).toBe(1);
  });

  it("leaves a notice in place when its ID was never received", async () => {
    const queue = new Queue();
    const wakes = server();
    const id = message();
    queue.add(THREAD, "unknown");
    await wakes.track(id, Promise.resolve(null));
    registry.markRead([id]);
    await wakes.pickedUp([id], queue.cancel);
    await restart().retryPickedUp(NOW, queue.cancel);
    expect(queue.ids).toEqual(["unknown"]);
  });
});

describe("the request to Codex", () => {
  const notice = (n: number) => `[Agent Manager] Inbox message #${n} is waiting. See the agent-manager skill. View: http://127.0.0.1:7777/?message=${n}`;
  const text = (value: string) => ({ id: "x", input: [{ type: "text", text: value }] });

  it("recognizes the notice exactly as it is sent", async () => {
    cli.mockImplementation((_bin: string, _args: string[], _opts: object, done: (err: null, out: { stdout: string }) => void) => done(null, { stdout: "" }));
    setMessageViewOrigin("http://127.0.0.1:7777");
    await queueCodexNotice(THREAD, 7);
    expect(isUneditedNotice(text(cli.mock.calls[0]![1].at(-1)))).toBe(true);
    expect(isUneditedNotice(text(notice(7) + " Also fix the title."))).toBe(false);
    expect(isUneditedNotice(text("Inbox message #7 is waiting."))).toBe(false);
    expect(isUneditedNotice({ id: "x", input: [...text(notice(7)).input, { type: "image" }] })).toBe(false);
  });

  const codex = (items: object[], nextCursor: string | null = null) => {
    fs.writeFileSync(path.join(dir, "codex"), `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  require("node:fs").appendFileSync(${JSON.stringify(path.join(dir, "requests"))}, line + "\\n");
  const result = method === "thread/queue/list" ? { data: ${JSON.stringify(items)}, nextCursor: ${JSON.stringify(nextCursor)} } : { deleted: true };
  if (id) console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
    vi.stubEnv("PATH", dir);
  };
  const deleted = () => fs.readFileSync(path.join(dir, "requests"), "utf8").trim().split("\n").map(l => JSON.parse(l))
    .filter(r => r.method === "thread/queue/delete").map(r => r.params.queuedSubmissionId);
  const receipt = (queuedSubmissionId: string) => ({ threadId: THREAD, queuedSubmissionId });

  it("deletes only a notice that still waits unchanged", async () => {
    codex([{ ...text(notice(1)), id: "notice" }, { ...text("Do this next"), id: "edited" }, { ...text(notice(2)), id: "newer" }]);
    await cancelNotices([receipt("notice"), receipt("edited"), receipt("started")]);
    expect(deleted()).toEqual(["notice"]);
  });

  it("does nothing when it cannot see the whole queue", async () => {
    codex([{ ...text(notice(1)), id: "notice" }], "more");
    await expect(cancelNotices([receipt("notice"), receipt("beyond")])).rejects.toThrow("too long");
    expect(deleted()).toEqual([]);
  });
});

describe("messages that arrive while a notice-driven turn works", () => {
  it("opens no further turn once the inbox was picked up, and still wakes for a message after that", async () => {
    const file = path.join(dir, "sessions", "chat.jsonl");
    fs.mkdirSync(path.dirname(file));
    const event = (type: string, at: number, more = {}) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type, ...more } }) + "\n";
    fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: THREAD } }) + "\n" + event("task_started", NOW - 120_000) +
      event("user_message", NOW - 119_000, { message: "[Agent Manager] Inbox message #1 is waiting. See the agent-manager skill." }));
    const chat = view({ key: `codex-app:${THREAD}`, source: "codex-app", kind: "codex", app: { id: THREAD, model: null } });
    const target = { ...chat, id: registry.reconcile([chat], NOW, true).get(chat.key)!.id };
    const indexer = new TranscriptIndexer(registry.transcripts, { claudeDir: path.join(dir, "none"), codexDir: path.join(dir, "sessions"), now: () => NOW });
    await indexer.scanOnce();
    const working = () => registry.transcripts.triageSnapshot([target], { now: NOW }).byAgentKey[target.key]?.turnInProgress === true;
    expect(working()).toBe(true);

    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"], now: NOW });
    const queue = new Queue();
    const wakes = server();
    const ctx: ActionContext = {
      registry, agents: [target], parentOf: new Map(), prompt: async () => {}, now: Date.now, wakeCoalesceMs: 600_000,
      isCodexTurnInProgress: working,
      queueCodexNotice: (thread, id) => wakes.track(id, Promise.resolve(queue.add(thread, `notice ${id}`))),
    };
    const first = managerMessage(ctx, target, "request");
    await vi.advanceTimersByTimeAsync(14_000);
    expect(queue.ids).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    const a = await first;
    const b = await managerMessage(ctx, target, "follow-up");
    const c = await managerMessage(ctx, target, "approval");
    expect([b.wakeCoalescedWith, c.wakeCoalescedWith]).toEqual([a.id, a.id]);

    // A look at the inbox is not a pickup, so the notice must stay.
    expect(registry.inbox(target.id)).toHaveLength(3);
    await wakes.retryPickedUp(Date.now(), queue.cancel);
    expect(queue.ids).toEqual([`notice ${a.id}`]);

    const taken = registry.inbox(target.id).map(m => m.id);
    expect(taken).toEqual([a.id, b.id, c.id]);
    registry.markRead(taken);
    const cancelling = wakes.pickedUp(taken, queue.cancel);
    const late = managerMessage(ctx, target, "review result");
    await vi.advanceTimersByTimeAsync(15_000);
    await cancelling;
    const d = await late;
    expect(d.codexNotice).toBe("queued");
    expect(queue.ids).toEqual([`notice ${d.id}`]);
    expect(registry.inbox(target.id).map(m => m.id)).toEqual([d.id]);
  });
});
