import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { readGitDiffStat } from "../server/dispatch/slots.ts";

it("honors the operator's Git discovery ceiling and configuration during a handoff", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "am-handoff-ceiling-")));
  const ceiling = join(root, "projects"), cwd = join(ceiling, "non-repository");
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: root, stdio: "pipe", encoding: "utf8",
  }).trim();
  try {
    mkdirSync(cwd, { recursive: true });
    git("init", "-b", "main");
    writeFileSync(join(root, "parent.txt"), "base\n");
    git("add", "parent.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgSign=false", "commit", "-m", "base");
    writeFileSync(join(root, "parent.txt"), "base\n" + "extra\n".repeat(20));

    // Without a ceiling the nested directory belongs to the parent repository.
    expect(await readGitDiffStat(cwd)).toContain("parent.txt");
    vi.stubEnv("GIT_CEILING_DIRECTORIES", ceiling);
    expect(await readGitDiffStat(cwd)).toBe("");

    // An explicit checkout still works and respects operator-provided config.
    const plain = git("diff", "--stat");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "diff.statGraphWidth");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "2");
    const configured = git("diff", "--stat");
    expect(configured).not.toBe(plain);
    expect(await readGitDiffStat(root)).toBe(configured);
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
