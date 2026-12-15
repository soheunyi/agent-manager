import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readGitDiffStat } from "../server/dispatch/slots.ts";

it.each(["ordinary", "linked"])("reads only the intended %s checkout when the manager inherited another Git context", async kind => {
  const root = mkdtempSync(join(tmpdir(), "am-handoff-git-"));
  const repo = join(root, "project");
  const checkout = join(root, "task");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  try {
    git("init", "-b", "main", repo);
    for (const name of ["project.txt", "task.txt"]) writeFileSync(join(repo, name), "base\n");
    git("-C", repo, "add", ".");
    git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgSign=false", "commit", "-m", "base");
    if (kind === "linked") git("-C", repo, "worktree", "add", "-b", "task", checkout);
    else git("clone", "--no-hardlinks", repo, checkout);
    writeFileSync(join(repo, "project.txt"), "other project\n");
    writeFileSync(join(checkout, "task.txt"), "worker edit\n");
    const expected = await readGitDiffStat(checkout);
    expect(expected).toContain("task.txt");
    expect(expected).not.toContain("project.txt");

    vi.stubEnv("GIT_DIR", join(repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", repo);
    vi.stubEnv("GIT_INDEX_FILE", join(repo, ".git", "index"));
    expect(await readGitDiffStat(checkout)).toBe(expected);
    expect(await readGitDiffStat(root)).toBe("");
    expect(process.env.GIT_WORK_TREE).toBe(repo);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
