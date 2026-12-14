import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it("withholds the first receipt if the receiving checkout inherits sparse settings", () => {
  const temp = mkdtempSync(join(tmpdir(), "am-relay-sparse-"));
  const repo = join(temp, "repo");
  const checkout = join(temp, "checkout");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    git(temp, "init", "--initial-branch=topic", repo);
    writeFileSync(join(repo, "included.txt"), "included");
    writeFileSync(join(repo, "omitted.txt"), "also required");
    git(repo, "add", "included.txt", "omitted.txt");
    git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "-c", "commit.gpgSign=false",
      "commit", "-m", "base");
    const report = createRelaySnapshot(repo);
    git(repo, "update-ref", report.relayRef, report.revision);
    git(repo, "config", "--local", "core.sparseCheckout", "true");
    mkdirSync(join(repo, ".git/info"), { recursive: true });
    writeFileSync(join(repo, ".git/info/sparse-checkout"), "/included.txt\n");
    expect(() => receiveRelaySnapshot(repo, report, checkout, randomUUID())).toThrow("full checkout");
    const marker = git(checkout, "rev-parse", "--path-format=absolute", "--git-path", "am-relay-receipt");
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
