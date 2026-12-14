import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it("keeps project settings, excludes private state, and applies the same path policy at receipt", () => {
  const fixture = mkdtempSync(join(tmpdir(), "am-relay-private-"));
  const repo = join(fixture, "repo");
  const destination = join(fixture, "received");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const put = (path: string, value: string) => {
    mkdirSync(join(repo, dirname(path)), { recursive: true });
    writeFileSync(join(repo, path), value);
  };
  try {
    mkdirSync(repo);
    git("init", "--initial-branch=fixture");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@local.invalid");
    git("config", "commit.gpgSign", "false");
    put(".claude/launch.json", "{}");
    put(".gitignore", ".npmrc\n");
    git("add", ".");
    git("commit", "-m", "base");
    const base = git("rev-parse", "HEAD");

    const privatePaths = [
      "nested/.claude/projects/demo/session.jsonl",
      "nested/.config/agent-manager/token",
      "Library/Application Support/Claude/claude-code-sessions/session.json",
      "nested/.Gemini/Antigravity/notes.txt",
      ".git-credentials", ".npmrc",
    ].sort();
    for (const path of privatePaths) put(path, "fixture data only");
    git("add", "--force", "--", ...privatePaths);
    put(".claude/launch.json", '{"launch":[]}');
    put("notes/.claude/projects-summary.txt", "ordinary project notes");
    const report = createRelaySnapshot(repo);
    expect(report.changed).toEqual([".claude/launch.json", "notes/.claude/projects-summary.txt"]);
    expect(report.skipped).toEqual(privatePaths.map(path => ({ path, reason: "private path" })));
    const tree = git("ls-tree", "-r", "--name-only", report.revision).split("\n");
    for (const path of privatePaths) expect(tree).not.toContain(path);

    // A sender with the old rules may already have included these fixture files.
    git("commit", "-m", "legacy snapshot fixture");
    const revision = git("rev-parse", "HEAD");
    git("update-ref", report.relayRef, revision);
    expect(() => receiveRelaySnapshot(repo, { base, revision, relayRef: report.relayRef, changed: privatePaths }, destination))
      .toThrow("unexpected changed paths");
    expect(existsSync(destination)).toBe(false);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
});
