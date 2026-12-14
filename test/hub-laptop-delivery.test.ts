import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as desktop from "../server/hubDesktop.ts";
import * as mail from "../server/hubMail.ts";
import { ReceiptBuffer } from "../server/hubReceipts.ts";
import { HubStore } from "../server/hubStore.ts";
import { syncDevice } from "../server/hubSync.ts";
import { codexRowToView } from "../server/sources/codexApp.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "am-laptop-")); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});
const view = (id: string) => codexRowToView({
  id, title: "test", cwd: "/tmp", updated_at: 12, name: null, model: null, updated_at_ms: null,
}, 12000);

it("installs the full checkout hooks in an isolated home and consumes each local message once", () => {
  for (const app of [".codex", ".claude"]) fs.mkdirSync(path.join(root, app));
  const env = { HOME: root, PATH: root };
  const run = (cmd: string) => execFileSync(process.execPath, ["scripts/skill.ts", cmd], { env, encoding: "utf8" });
  run("install");
  const status = run("status");
  expect(status).toContain("Codex UserPromptSubmit hook: installed");
  expect(status).toContain("Claude Code UserPromptSubmit hook: installed");
  for (const [app, file] of [["codex", ".codex/hooks.json"], ["claude", ".claude/settings.json"]] as const) {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    const hook = cfg.hooks.UserPromptSubmit[0].hooks[0].command;
    const invoke = () => execFileSync("/bin/sh", ["-c", hook], { env, encoding: "utf8", input: '{"session_id":"demo"}' });
    mail.bufferMail(app, "demo", app, "message for " + app, path.join(root, ".config/agent-manager/node/mail.db"));
    expect(JSON.parse(invoke()).hookSpecificOutput.additionalContext).toContain("message for " + app);
    expect(invoke()).toBe("");
  }
});

it("distinguishes private buffer setup failure from a lost receipt after insertion", async () => {
  const base = view("demo");
  const target = { ...base, source: "claude-app" as const, app: { ...base.app!, cliSessionId: "cli" } };
  const cmd = { ...desktop.desktopReport(target)!, id: "id", action: "send" as const, text: "check" };
  const file = path.join(root, "mail.db");
  const original = mail.bufferMail;
  const insert = vi.spyOn(mail, "bufferMail").mockImplementation((app, session, id, text) => {
    original(app, session, id, text, file);
    throw Error("lost acknowledgment");
  });
  fs.chmodSync(root, 0o755);
  expect((await desktop.desktopCommand(cmd, [target])).result).toBe("failed");
  expect(fs.existsSync(file)).toBe(false);
  fs.chmodSync(root, 0o700);
  expect((await desktop.desktopCommand(cmd, [target])).result).toBe("uncertain");
  expect(mail.pickupMail("claude", "cli", file)).toContain("check");
  expect((await desktop.desktopCommand(cmd, [target, target])).result).toBe("stale");
  expect(insert).toHaveBeenCalledTimes(2);
});

it.each([255, 257])("accepts %i panes and omits ambiguous desktop sessions", async count => {
  const store = new HubStore(":memory:");
  const machine = "laptop", host = "hub.tail.ts.net", token = store.enroll(machine);
  const buffer = new ReceiptBuffer(host, machine, token, root);
  const panes = Array.from({ length: count }, (_, i): HerdrAgent => ({
    pane_id: "w1:p" + i, agent: "codex", agent_session: { value: "chat" + i },
    agent_status: "working", state_change_seq: 1, focused: false, tab_id: "t1", workspace_id: "w1",
  }));
  const io = { list: async () => panes, read: vi.fn(), screen: vi.fn(), stop: vi.fn(), approve: vi.fn(), send: vi.fn(), approvals: false };
  vi.spyOn(desktop, "desktopViews").mockResolvedValue([view("duplicate"), view("good"), view("duplicate")]);
  try {
    await syncDevice({ machine, host, token, buffer, io, desktop: true, results: false }, async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const agents: HubAgent[] = body.agents;
      expect(agents).toHaveLength(256);
      expect(agents.at(-1)?.pane).toBe(count === 255 ? "codex-app:good" : "w1:p255");
      return Response.json(store.poll(token, agents, body.receipts, () => true));
    });
  } finally { buffer.close(); store.close(); }
});
