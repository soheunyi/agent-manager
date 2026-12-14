import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it.each(["--skip-worktree", "--assume-unchanged"])(
  "withholds a replacement receipt when %s hides an edit, preserving the edit and index flag",
  (flag) => {
    const dir = mkdtempSync(join(tmpdir(), "am-relay-hidden-"));
    const repo = join(dir, "source");
    const checkout = join(dir, "received");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
    try {
      git("init", "--initial-branch=topic", repo);
      writeFileSync(join(repo, "example"), "original");
      git("-C", repo, "add", "example");
      git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid",
        "-c", "commit.gpgSign=false", "commit", "-m", "base");
      const report = createRelaySnapshot(repo);
      git("-C", repo, "update-ref", report.relayRef, report.revision);
      const id = randomUUID();
      const args = [repo, report, checkout, id] as const;
      const first = receiveRelaySnapshot(...args);
      const recover = () => receiveRelaySnapshot(...args, true);
      expect(recover()).toEqual(first);
      git("-C", checkout, "update-index", flag, "example");
      const flags = git("-C", checkout, "ls-files", "-v");
      writeFileSync(join(checkout, "example"), "local changes hidden from status");
      expect(git("-C", checkout, "status", "--porcelain")).toBe("");
      expect(recover).toThrow("hidden index entries");
      expect(git("-C", checkout, "ls-files", "-v")).toBe(flags);
      expect(readFileSync(join(checkout, "example"), "utf8")).toBe("local changes hidden from status");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
