// Confirming a Claude wake notice by its trace in the receiver's transcript.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmClaudeNotice } from "../server/desktopNotice.ts";
import { sendMessage, type ActionContext } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import { herdrView, view } from "./helpers.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});
async function projects(sid: string, lines: string[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "am-proj-"));
  dirs.push(root);
  await fs.mkdir(path.join(root, "-repo"));
  const file = path.join(root, "-repo", `${sid}.jsonl`);
  await fs.writeFile(file, lines.join("\n") + "\n");
  return { root, file };
}
const line = (id: number) => JSON.stringify({ type: "queue-operation", content: `[Agent Manager] Inbox message #${id} is waiting.` });

describe("confirmClaudeNotice", () => {
  it("finds a notice that lands after the call starts", async () => {
    const { root, file } = await projects("S", ['{"type":"user"}']);
    setTimeout(() => void fs.appendFile(file, line(42) + "\n"), 300);
    expect(await confirmClaudeNotice("S", 42, 3000, root)).toBe(true);
  });

  it("does not take another message's notice, and gives up after the time limit", async () => {
    const { root } = await projects("S", [line(4)]);
    expect(await confirmClaudeNotice("S", 42, 600, root)).toBe(false);
    expect(await confirmClaudeNotice("missing", 4, 100, root)).toBe(false);
  });
});

describe("sendMessage with a confirmation", () => {
  function setup() {
    const reg = new Registry(":memory:");
    const orch = herdrView("w1:p1", "claude", "s-o");
    const claude = view({ key: "claude-app:local_c", source: "claude-app", app: { id: "local_c", cliSessionId: "cli-c", model: null } });
    const rows = reg.reconcile([orch, claude], 0, true);
    const agents = [orch, claude].map((v) => ({ ...v, id: rows.get(v.key)!.id }));
    const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => undefined, now: () => 0 };
    return { ctx };
  }

  it("reports delivered only when the transcript shows the notice", async () => {
    const { ctx } = setup();
    const send = vi.fn().mockResolvedValue("cli-c");
    const yes = await sendMessage({ ...ctx, sendClaudeNotice: send, confirmClaudeNotice: async () => true }, { from: "w1:p1", to: "claude-app:local_c", text: "a" });
    expect(yes).toMatchObject({ outcome: "queued", claudeNotice: "delivered" });
    const no = await sendMessage({ ...ctx, sendClaudeNotice: send, confirmClaudeNotice: async () => false }, { from: "w1:p1", to: "claude-app:local_c", text: "b" });
    expect(no).toMatchObject({ outcome: "queued", claudeNotice: "unconfirmed", noticeError: expect.stringMatching(/inbox/) });
  });
});
