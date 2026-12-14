import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { bufferMail } from "../server/hubMail.ts";
import { SlurmWatcher } from "../server/slurmWatcher.ts";

it("keeps a node failure silent through empty polls and restart until the requeued job ends", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-attempt-"));
  const cluster = { alias: "lab", fingerprint: "SHA256:" + "A".repeat(43) };
  const poll = vi.fn().mockResolvedValueOnce("AM_ACCOUNTING\n5|NODE_FAIL|2026-12-14T10:00:00\nAM_DONE")
    .mockResolvedValueOnce("AM_ACCOUNTING\nAM_DONE")
    .mockResolvedValueOnce("5|RUNNING\nAM_ACCOUNTING\n5|RUNNING|Unknown\nAM_DONE")
    .mockResolvedValue("AM_ACCOUNTING\n5|FAILED|2026-12-14T11:00:00\nAM_DONE");
  try {
    const watcher = new SlurmWatcher([cluster], root, poll);
    await watcher.refresh();
    expect(watcher.alerts()).toEqual([]);
    await watcher.refresh();
    expect(watcher.alerts(Date.now() + 3600000)).toEqual([]);
    const next = new SlurmWatcher([cluster], root, poll);
    await next.refresh();
    expect(next.alerts()).toEqual([]);
    await next.refresh();
    await next.refresh();
    expect(next.alerts().map(a => a.category)).toEqual(["Job ended: FAILED"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("installs Codex PostToolUse and picks up only that thread's buffered phone mail", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "am-post-"));
  const env = { HOME: root, PATH: root };
  try {
    fs.mkdirSync(path.join(root, ".codex"));
    const run = (cmd: string) => execFileSync(process.execPath, ["scripts/skill.ts", cmd], { env, encoding: "utf8" });
    run("install");
    expect(run("status")).toContain("Codex PostToolUse hook: installed");
    const config = JSON.parse(fs.readFileSync(path.join(root, ".codex/hooks.json"), "utf8"));
    const command = config.hooks.PostToolUse[0].hooks[0].command;
    const invoke = (session: string) => execFileSync("/bin/sh", ["-c", command], { env, encoding: "utf8",
      input: JSON.stringify({ session_id: session, hook_event_name: "PostToolUse" }) });
    bufferMail("codex", "one", "msg", "demo", path.join(root, ".config/agent-manager/node/mail.db"));
    expect(invoke("two")).toBe("");
    expect(JSON.parse(invoke("one")).hookSpecificOutput).toEqual({
      hookEventName: "PostToolUse", additionalContext: "[Agent Manager] Phone instruction: demo",
    });
    expect(invoke("one")).toBe("");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
