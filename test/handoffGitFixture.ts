import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { vi } from "vitest";

// A test run started by a Git hook must not redirect fixture writes or
// supply the baseline settings used by the handoff reader.
export function handoffGitFixture(root: string) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "empty.gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");

  // Capture this before the test injects a different repository or config.
  const env = { ...process.env, HOME: root };
  return (...args: string[]) => execFileSync("git", args, {
    cwd: root, env, stdio: "pipe", encoding: "utf8",
  }).trim();
}
