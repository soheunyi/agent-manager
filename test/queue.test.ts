// Messages to desktop-app threads: queued in the manager, picked up by the prompt hook or the skill.

import { describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { reachOf, sendMessage, type ActionContext } from "../server/actions.ts";
import { withHook, withoutHook } from "../scripts/skill.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

function setup() {
  const reg = new Registry(":memory:");
  const orch = herdrView("w1:p1", "claude", "s-o");
  const codex = view({ key: "codex-app:t1", source: "codex-app", app: { id: "t1", model: null } });
  const agy = view({ key: "agy-app:c1", source: "agy-app", app: { id: "c1", model: null } });
  const gone = view({ key: "codex-app:t2", source: "codex-app", app: { id: "t2", model: null }, stopped: { paneId: null, agentSession: null, stoppedAt: T0 } });
  const rows = reg.reconcile([orch, codex, agy, gone], T0, true);
  const agents: AgentView[] = [orch, codex, agy, gone].map((v) => ({ ...v, id: rows.get(v.key)!.id }));
  let prompts = 0;
  const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => void prompts++, now: () => T0 };
  return { reg, ctx, agents, prompts: () => prompts };
}

describe("queue for desktop-app threads", () => {
  it("queues a message to a running app thread without typing anything", async () => {
    const { reg, ctx, agents, prompts } = setup();
    const m = await sendMessage(ctx, { from: "w1:p1", to: "codex-app:t1", text: "result: 12% better" });
    expect(m).toMatchObject({ outcome: "queued", error: null });
    expect(prompts()).toBe(0);
    const id = agents[1]!.id!;
    expect(reg.inbox(id).map((r) => r.text)).toEqual(["result: 12% better"]);
    expect(reg.inboxCounts().get(id)).toBe(1);
  });

  it("persists the message before notifying the exact Codex thread and delivers the payload once", async () => {
    const { reg, ctx, agents } = setup();
    const recipient = agents[1]!.id;
    const notify = vi.fn(async (thread: string, id: number) => {
      expect(thread).toBe("t1");
      const inbox = reg.inbox(recipient);
      expect(inbox).toMatchObject([{ id, text: "original text", from_agent_id: agents[0]!.id }]);
      reg.markRead([id], T0);
    });
    const msg = await sendMessage({ ...ctx, queueCodexNotice: notify }, { from: "w1:p1", to: recipient, text: "original text" });
    expect(msg).toMatchObject({ outcome: "queued", codexNotice: "queued" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(reg.inbox(recipient)).toEqual([]);
  });

  it("keeps the payload for the prompt hook if the native queue is unavailable", async () => {
    const { reg, ctx, agents } = setup();
    const notify = vi.fn().mockRejectedValue(new Error("codex unavailable"));
    const sender = "w1:p1";
    const result = await sendMessage({ ...ctx, queueCodexNotice: notify }, { from: sender, to: agents[1]!.key, text: "pending" });
    expect(result).toMatchObject({ outcome: "queued", codexNotice: "unconfirmed", noticeError: "codex unavailable" });
    expect(reg.inbox(agents[1]!.id)).toMatchObject([{ text: "pending" }]);
    for (const target of [agents[2]!, agents[3]!]) {
      await sendMessage({ ...ctx, queueCodexNotice: notify }, { from: sender, to: target.key, text: "other" });
    }
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("addresses Claude by its desktop and CLI identities and retains the payload if notification fails", async () => {
    const { reg, ctx, agents } = setup();
    const claude = view({ key: "claude-app:local_c", id: "c", app: { id: "local_c", cliSessionId: "cli-c", model: null } });
    const notify = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("no live Claude inbox"));
    const context = { ...ctx, agents: [...agents, claude], sendClaudeNotice: notify };
    const request = { from: "w1:p1", to: claude.key, text: "hello" };
    const first = await sendMessage(context, request);
    expect(notify).toHaveBeenCalledWith("local_c", "cli-c", first.id);
    expect(first).toMatchObject({ outcome: "queued", claudeNotice: "written" });
    expect(await sendMessage(context, request)).toMatchObject({ outcome: "queued", claudeNotice: "unconfirmed" });
    expect(reg.inbox("c")).toHaveLength(2);
    expect(reachOf(claude)).toMatchObject({ notice: "claude-socket" });
  });

  it("marks picked-up messages read, oldest first, once", async () => {
    const { reg, ctx, agents } = setup();
    await sendMessage(ctx, { from: "w1:p1", to: "agy-app:c1", text: "one" });
    await sendMessage(ctx, { from: "w1:p1", to: "agy-app:c1", text: "two" });
    const id = agents[2]!.id!;
    const rows = reg.inbox(id);
    expect(rows.map((r) => r.text)).toEqual(["one", "two"]);
    reg.markRead(rows.map((r) => r.id), T0 + 1);
    expect(reg.inbox(id)).toEqual([]);
    expect(reg.inboxCounts().has(id)).toBe(false);
  });

  it("refuses a stopped app thread", async () => {
    const { ctx } = setup();
    const m = await sendMessage(ctx, { from: "w1:p1", to: "codex-app:t2", text: "hi" });
    expect(m).toMatchObject({ outcome: "error", error: expect.stringMatching(/stopped/) });
  });

  it("tells the orchestrator how each thread picks the message up", () => {
    const { agents } = setup();
    expect(agents.map(reachOf).map((r) => (r.via === "queue" ? `queue:${r.pickup}` : r.via))).toEqual([
      "herdr",
      "queue:next-prompt",
      "queue:inbox-check",
      "none",
    ]);
  });
});

describe("prompt hook config", () => {
  const other = { type: "command" as const, command: "other" };
  const base = { theme: "dark", hooks: { SessionStart: [{ hooks: [other] }], UserPromptSubmit: [{ hooks: [other] }] } };
  const cmd = "'/usr/bin/node' '/repo/scripts/inbox-hook.ts' claude";

  it("adds only its own entry, once, and keeps other hooks", () => {
    const added = withHook(base, cmd);
    expect(added.result).toBe("added");
    expect(added.cfg.hooks!.UserPromptSubmit).toHaveLength(2);
    expect(added.cfg.hooks!.SessionStart).toEqual(base.hooks.SessionStart);
    expect(withHook(added.cfg, cmd).result).toBe("unchanged");
    expect(withHook(added.cfg, cmd.replace("claude", "codex")).result).toBe("updated");
  });

  it("removes only its own entry", () => {
    expect(withoutHook(withHook(base, cmd).cfg)).toEqual({ cfg: base, result: "removed" });
    expect(withoutHook(base).result).toBe("absent");
    expect(withoutHook(withHook({}, cmd).cfg).cfg).toEqual({ hooks: {} });
  });
});
