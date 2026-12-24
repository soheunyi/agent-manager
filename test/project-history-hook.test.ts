// New project-history notes named by the Claude, Codex and Antigravity prompt hooks.

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { formatNews, historyDir, takeNews } from "../plugin/hooks/project-history.mjs";

const TIMEOUT = 20_000;
let root: string;
let home: string;
let repo: string;
let history: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "am-history-")));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  history = path.join(repo, "project-history");
  fs.mkdirSync(home);
  fs.mkdirSync(history, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const note = (name: string) => fs.writeFileSync(path.join(history, name), "# Note\n");
const wait = () => new Promise((resolve) => setTimeout(resolve, 10));

function run(args: string[], input: object, env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // No token and a closed port: history must not depend on the Agent Manager server.
    const child = execFile(process.execPath, args, { env: { PATH: process.env.PATH, HOME: home, AM_PORT: "1", ...env } },
      (err, stdout) => err ? reject(err) : resolve(stdout));
    child.stdin?.end(JSON.stringify(input));
  });
}

it("finds the main checkout's history from a linked worktree and ignores the skill package", () => {
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  const worktree = path.join(root, "worktree");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", worktree]);
  fs.mkdirSync(path.join(worktree, "src"));
  expect(historyDir(path.join(worktree, "src"))).toBe(history);
  expect(historyDir("relative")).toBeNull();
  expect(historyDir(undefined)).toBeNull();
  fs.writeFileSync(path.join(history, "SKILL.md"), "");
  expect(historyDir(repo)).toBeNull();
});

it("records the first look silently, then reports each new note once per chat", async () => {
  note("2026-12-01_old.md");
  expect(takeNews(home, "a", [repo])).toEqual([]);
  expect(takeNews(home, "b", [repo])).toEqual([]);
  await wait();
  note("2026-12-02_new.md");
  note("draft.md");
  fs.appendFileSync(path.join(history, "2026-12-01_old.md"), "edited");
  fs.renameSync(path.join(history, "2026-12-01_old.md"), path.join(history, "2026-12-01_[superseded]_old.md"));
  expect(takeNews(home, "a", [repo, path.join(repo, ".")]).map((h) => h.notes.map((n) => n.name))).toEqual([["2026-12-02_new.md"]]);
  expect(takeNews(home, "a", [repo])).toEqual([]);
  expect(takeNews(home, "b", [repo])).toHaveLength(1);
});

it("caps the list and removes control characters from names", () => {
  const notes = Array.from({ length: 7 }, (_, i) => ({ name: `2026-12-0${i + 1}_a\nb.md`, at: i }));
  const lines = formatNews([{ dir: "/h", notes }]).split("\n");
  expect(lines).toHaveLength(7);
  expect(lines[1]).toBe("- 2026-12-01_a b.md");
  expect(lines[6]).toBe("- and 2 more");
});

it.each(["claude", "codex"])("adds new names to a %s prompt but not to a tool call", async (app) => {
  const args = ["scripts/inbox-hook.ts", app];
  const input = { session_id: "s", cwd: repo, hook_event_name: "UserPromptSubmit" };
  expect(await run(args, input)).toBe("");
  await wait();
  note("2026-12-02_new.md");
  expect(await run(args, { ...input, hook_event_name: "PostToolUse" })).toBe("");
  const out = JSON.parse(await run(args, input)) as { hookSpecificOutput: { additionalContext: string } };
  expect(out.hookSpecificOutput.additionalContext).toContain("- 2026-12-02_new.md");
  expect(await run(args, input)).toBe("");
}, TIMEOUT);

it("gives Antigravity a command on the first call of a turn and keeps names out of the notice", async () => {
  const hook = ["plugin/hooks/inbox-hook.mjs"];
  const input = { conversationId: "conv", workspacePaths: [repo], hookEventName: "PreInvocation", invocationNum: 3 };
  const stop = { conversationId: "conv", hookEventName: "Stop" };
  expect(await run(hook, input)).toBe("{}");
  await wait();
  note("2026-12-02_new.md");
  expect(await run(hook, input)).toBe("{}"); // same turn
  await run(hook, stop);
  expect(await run(hook, { ...input, rootConversationId: "parent" })).toBe("{}");
  const out = JSON.parse(await run(hook, input)) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
  const text = out.injectSteps[0]!.systemMessage.systemMessage;
  expect(text).toContain("1 new project-history note");
  expect(text).toContain("--history conv");
  expect(text).not.toContain("2026-12-02");
  expect(text).not.toContain(repo);
  expect(await run([...hook, "--history", "conv"], {})).toContain("- 2026-12-02_new.md");
  await expect(run([...hook, "--history", "conv"], {}, { ANTIGRAVITY_CONVERSATION_ID: "other" })).rejects.toThrow();
  await run(hook, stop);
  expect(await run(hook, input)).toBe("{}"); // already told
}, TIMEOUT);

it("reports the first note of a history that started empty", async () => {
  expect(takeNews(home, "a", [repo])).toEqual([]);
  await wait();
  note("2026-12-02_first.md");
  expect(takeNews(home, "a", [repo]).map((h) => h.notes.map((n) => n.name))).toEqual([["2026-12-02_first.md"]]);
});

it("prints only the announced Antigravity notes and leaves a later one for the next turn", async () => {
  const hook = ["plugin/hooks/inbox-hook.mjs"];
  const input = { conversationId: "conv", workspacePaths: [repo], hookEventName: "PreInvocation", invocationNum: 0 };
  const read = () => run([...hook, "--history", "conv"], {});
  await run(hook, input);
  await wait();
  note("2026-12-02_announced.md");
  // Call 0 starts a turn even when no Stop was seen.
  expect(await run(hook, input)).toContain("1 new project-history note");
  await wait();
  note("2026-12-03_later.md");
  expect(await read()).toContain("2026-12-02_announced.md");
  expect(await read()).not.toContain("2026-12-03_later.md");
  expect(await run(hook, input)).toContain("1 new project-history note");
  expect(await read()).toContain("2026-12-03_later.md");
  expect(await read()).not.toContain("2026-12-02_announced.md");
  // A turn without news clears the list.
  expect(await run(hook, input)).toBe("{}");
  expect(await read()).toBe("");
}, TIMEOUT);

it("still prints the other histories when one folder is gone", async () => {
  const hook = ["plugin/hooks/inbox-hook.mjs"];
  const other = path.join(root, "other");
  fs.mkdirSync(path.join(other, "project-history"), { recursive: true });
  const input = { conversationId: "conv", workspacePaths: [other, repo], hookEventName: "PreInvocation", invocationNum: 0 };
  await run(hook, input);
  await wait();
  note("2026-12-02_kept.md");
  fs.writeFileSync(path.join(other, "project-history", "2026-12-02_gone.md"), "");
  expect(await run(hook, input)).toContain("2 new project-history note");
  fs.rmSync(other, { recursive: true });
  expect(await run([...hook, "--history", "conv"], {})).toContain("2026-12-02_kept.md");
}, TIMEOUT);

it("gives Antigravity an inbox notice and a history notice in one call", async () => {
  fs.mkdirSync(path.join(home, ".config", "agent-manager"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config", "agent-manager", "token"), "t");
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ messages: [{ id: 1 }], text: "hi" })));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    const env = { AM_PORT: String((server.address() as AddressInfo).port) };
    const input = { conversationId: "conv", workspacePaths: [repo], hookEventName: "PreInvocation", invocationNum: 0 };
    const hook = ["plugin/hooks/inbox-hook.mjs"];
    await run(hook, input, env);
    await wait();
    note("2026-12-02_new.md");
    const out = JSON.parse(await run(hook, input, env)) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
    expect(out.injectSteps.map((s) => /--(read|history) conv$/.exec(s.systemMessage.systemMessage)?.[1])).toEqual(["read", "history"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}, TIMEOUT);
