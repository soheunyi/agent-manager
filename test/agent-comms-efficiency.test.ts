// Less agent traffic: worker notices carry only the worker's final reply, and a burst of messages to one
// desktop thread sends one wake notice, not one per message.

import { describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { managerMessage, sendMessage, type ActionContext } from "../server/actions.ts";
import { cleanTail, noticeReply, noticeText, type WorkerEvent } from "../server/health.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

// Shape of a live Claude Code worker pane at turn end (2026-12-06): reply, duration, then the input box
// with a suggested next prompt, the usage line and the mode line.
const CLAUDE_TAIL = `⏺ Bash(python3 run_wot.py --cohort LSK)
  ⎿  wrote wot/LSK.npz

⏺ → Native mass differs from n4 by about 2.1 times on LSK.

  → Not done: scoring, which belongs to the scorer.

✻ Sautéed for 15m 59s · done 1:37 PM

────────────────────────────────────────────────────────
❯ commit the wot run folder, scoped
────────────────────────────────────────────────────────
  5h 37% · 7d 6%
  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent
`;

const finished = (ref: string): WorkerEvent => ({ ref, kind: "finished", status: "done", label: "wot", idea: "Paper Framing" }) as WorkerEvent;

describe("worker notice payload", () => {
  it("keeps only the worker's final reply", () => {
    const r = noticeReply(CLAUDE_TAIL);
    expect(r.reply).toBe(true);
    expect(r.text).toContain("Native mass differs from n4");
    expect(r.text).toContain("Not done: scoring");
    expect(r.text).not.toMatch(/run_wot\.py|wrote wot/);
    expect(r.text).not.toMatch(/Sautéed|5h 37%|auto mode/);
  });

  it("drops the suggested next prompt, which reads like a user instruction", () => {
    expect(noticeReply(CLAUDE_TAIL).text).not.toContain("commit the wot run folder");
    expect(noticeText([finished("w6:pN")], new Map([["w6:pN", CLAUDE_TAIL]]))).not.toContain("commit the wot run folder");
  });

  it("keeps a prompt line that has reply text below it", () => {
    const tail = "> do the thing\n\n• Done: 3 files changed.\n";
    expect(noticeReply(tail).text).toContain("Done: 3 files changed.");
  });

  it("says in the notice that the tail was cut to the final reply", () => {
    const text = noticeText([finished("w6:pN")], new Map([["w6:pN", CLAUDE_TAIL]]));
    expect(text).toMatch(/Last 40 lines of its pane, cut to its final reply:\n/);
    expect(text.length).toBeLessThan(CLAUDE_TAIL.length);
  });

  it("asks the coordinator to read the pane when the tail is empty", () => {
    expect(noticeText([finished("w6:pN")], new Map([["w6:pN", "\n\n"]]))).toContain("herdr agent read w6:pN --lines 60");
  });

  it("removes Claude Code usage and mode lines in cleanTail", () => {
    expect(cleanTail("result\n  5h 37% · 7d 6%\n  ⏵⏵ auto mode on (shift+tab to cycle)\n")).toBe("result");
  });
});

const T0 = 1_800_000_000_000;

function setup(wakeCoalesceMs?: number) {
  const reg = new Registry(":memory:");
  const coord = herdrView("w1:p1", "codex", "s-c");
  const codex = view({ key: "codex-app:t1", source: "codex-app", kind: "codex", app: { id: "t1", model: null } });
  const claude = view({ key: "claude-app:local_c", source: "claude-app", app: { id: "local_c", cliSessionId: "cli-c", model: null } });
  const rows = reg.reconcile([coord, codex, claude], T0, true);
  const agents: AgentView[] = [coord, codex, claude].map((v) => ({ ...v, id: rows.get(v.key)!.id }));
  let now = T0;
  const codexNotice = vi.fn(async (_thread: string, _id: number) => undefined);
  const claudeNotice = vi.fn(async (_host: string, _cli: string | null, _id: number) => undefined);
  const ctx: ActionContext = {
    registry: reg,
    agents,
    parentOf: new Map(),
    prompt: async () => undefined,
    now: () => now,
    queueCodexNotice: codexNotice,
    sendClaudeNotice: claudeNotice,
    ...(wakeCoalesceMs === undefined ? {} : { wakeCoalesceMs }),
  };
  return { reg, ctx, agents, codexNotice, claudeNotice, advance: (ms: number) => void (now += ms) };
}

const send = (ctx: ActionContext, to: string, text: string) => sendMessage(ctx, { from: "w1:p1", to, text });

describe("wake coalescing", () => {
  it("sends one wake for a burst while the first message is unread", async () => {
    const { reg, ctx, agents, codexNotice, advance } = setup(600_000);
    const first = await send(ctx, "codex-app:t1", "one");
    advance(30_000);
    const second = await send(ctx, "codex-app:t1", "two");
    expect(first).toMatchObject({ outcome: "queued", codexNotice: "queued" });
    expect(second).toMatchObject({ outcome: "queued", wakeCoalescedWith: first.id });
    expect(second.codexNotice).toBeUndefined();
    expect(codexNotice).toHaveBeenCalledTimes(1);
    expect(reg.inbox(agents[1]!.id).map((m) => m.text)).toEqual(["one", "two"]);
  });

  it("wakes again once the earlier message was read", async () => {
    const { reg, ctx, agents, codexNotice } = setup(600_000);
    const first = await send(ctx, "codex-app:t1", "one");
    reg.markRead([first.id], T0 + 1);
    expect(await send(ctx, "codex-app:t1", "two")).toMatchObject({ codexNotice: "queued" });
    expect(codexNotice).toHaveBeenCalledTimes(2);
    expect(reg.inbox(agents[1]!.id).map((m) => m.text)).toEqual(["two"]);
  });

  it("wakes again after the window, in case the earlier wake was lost", async () => {
    const { ctx, codexNotice, advance } = setup(600_000);
    await send(ctx, "codex-app:t1", "one");
    advance(600_001);
    expect(await send(ctx, "codex-app:t1", "two")).toMatchObject({ codexNotice: "queued" });
    expect(codexNotice).toHaveBeenCalledTimes(2);
  });

  it("does not coalesce into a failed wake", async () => {
    const { ctx, codexNotice } = setup(600_000);
    codexNotice.mockRejectedValueOnce(new Error("codex unavailable"));
    expect(await send(ctx, "codex-app:t1", "one")).toMatchObject({ codexNotice: "unconfirmed" });
    expect(await send(ctx, "codex-app:t1", "two")).toMatchObject({ codexNotice: "queued" });
    expect(codexNotice).toHaveBeenCalledTimes(2);
  });

  it("keeps wakes per thread and covers server alerts to Main", async () => {
    const { ctx, agents, codexNotice, claudeNotice } = setup(600_000);
    await send(ctx, "codex-app:t1", "to codex");
    await send(ctx, "claude-app:local_c", "to claude");
    const alert = await managerMessage(ctx, agents[2]!, "[Agent Manager] a worker is blocked");
    expect(codexNotice).toHaveBeenCalledTimes(1);
    expect(claudeNotice).toHaveBeenCalledTimes(1);
    expect(alert.wakeCoalescedWith).toBeDefined();
  });

  it("coalesces messages sent at the same time", async () => {
    const { ctx, codexNotice } = setup(600_000);
    const [a, b] = await Promise.all([send(ctx, "codex-app:t1", "one"), send(ctx, "codex-app:t1", "two")]);
    expect(codexNotice).toHaveBeenCalledTimes(1);
    expect([a.wakeCoalescedWith, b.wakeCoalescedWith].filter((x) => x !== undefined)).toHaveLength(1);
  });

  it("sends a wake for every message when wakeCoalesceMs is unset", async () => {
    const { ctx, codexNotice } = setup();
    await send(ctx, "codex-app:t1", "one");
    await send(ctx, "codex-app:t1", "two");
    expect(codexNotice).toHaveBeenCalledTimes(2);
  });
});
