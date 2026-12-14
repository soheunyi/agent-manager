import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it("recovers a lost receipt only for the original clean checkout and transfer", () => {
  const temp = mkdtempSync(join(tmpdir(), "am-relay-recover-"));
  const repo = join(temp, "source");
  const checkout = join(temp, "checkout");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: temp, stdio: "pipe" });
  try {
    git("init", "--initial-branch=topic", repo);
    git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "-c", "commit.gpgSign=false",
      "commit", "--allow-empty", "-m", "base");
    const report = createRelaySnapshot(repo);
    git("-C", repo, "update-ref", report.relayRef, report.revision);
    const id = randomUUID();
    const receipt = receiveRelaySnapshot(repo, report, checkout, id);
    const recover = (transfer: string) => receiveRelaySnapshot(repo, report, checkout, transfer, true);
    expect(recover(id)).toEqual(receipt);
    expect(() => recover(randomUUID())).toThrow("another transfer");
    expect(() => receiveRelaySnapshot(repo, report, repo, id, true)).toThrow("detached receiving worktree");
    writeFileSync(join(checkout, "unsaved"), "local edit");
    expect(() => recover(id)).toThrow("local changes");
    expect(readFileSync(join(checkout, "unsaved"), "utf8")).toBe("local edit");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("carries an explicitly staged ignored file from disk while leaving its staged version intact", () => {
  const temp = mkdtempSync(join(tmpdir(), "am-relay-index-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: temp, encoding: "utf8", stdio: "pipe" });
  try {
    git("init", "--initial-branch=topic");
    writeFileSync(join(temp, ".gitignore"), "*.local-data\n");
    git("add", ".gitignore");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "base");
    const path = "measurements.local-data";
    writeFileSync(join(temp, path), "staged");
    git("add", "--force", path);
    writeFileSync(join(temp, path), "current");
    writeFileSync(join(temp, "scratch.local-data"), "ignored");
    const report = createRelaySnapshot(temp);
    expect(report.changed).toEqual([path]);
    expect(git("show", report.revision + ":" + path)).toBe("current");
    expect(git("show", ":" + path)).toBe("staged");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
