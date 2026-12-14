import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createRelaySnapshot, receiveRelaySnapshot } from "../scripts/hub-relay-snapshot.ts";

it("rejects a relocated receiving checkout and substituted receipt markers", () => {
  const root = mkdtempSync(join(tmpdir(), "am-bound-receipt-"));
  const git = (...args: string[]) => execFileSync("git", args, {cwd:root, encoding:"utf8", stdio:"pipe"}).trim();
  const repo = join(root, "repo"), checkout = join(root, "original"), moved = join(root, "moved");
  try {
    git("init", "--initial-branch=topic", repo);
    git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@local.invalid", "-c", "commit.gpgSign=false",
      "commit", "--allow-empty", "-m", "base");
    const report = createRelaySnapshot(repo), id = randomUUID();
    git("-C", repo, "update-ref", report.relayRef, report.revision);
    const receipt = receiveRelaySnapshot(repo, report, checkout, id);
    const recover = (path: string) => receiveRelaySnapshot(repo, report, path, id, true);
    git("-C", repo, "worktree", "move", checkout, moved);
    expect(() => recover(moved)).toThrow("location changed");
    symlinkSync(moved, checkout, "dir");
    expect(() => recover(checkout)).toThrow("location changed");
    rmSync(checkout);
    git("-C", repo, "worktree", "move", moved, checkout);
    expect(recover(checkout)).toEqual(receipt);
    const marker = git("-C", checkout, "rev-parse", "--path-format=absolute", "--git-path", "am-relay-receipt");
    renameSync(marker, marker + ".copy");
    symlinkSync(marker + ".copy", marker);
    expect(() => recover(checkout)).toThrow("another transfer");
  } finally { rmSync(root, { recursive:true, force:true }); }
}, 20000);
