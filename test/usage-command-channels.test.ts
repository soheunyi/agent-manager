import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgyUsageCache, ClaudeUsageCache } from "../server/usage.ts";

describe("usage command evidence", () => {
  it.each([
    ["claude", { type: "result", is_error: true, result: "Not logged in · Please run /login" }, "", "claude: Not logged in · Please run /login"],
    ["claude", { type: "result", result: "usage unavailable", trace: "Not logged in" }, "", null],
    ["agy", { message: "Your login expires tomorrow (run /login to renew)" }, "Error: 401 Unauthorized", "agy: Error: 401 Unauthorized"],
  ] as const)("uses the captured channels when %s exits unsuccessfully", async (provider, stdout, stderr, expected) => {
    const dir = mkdtempSync(path.join(tmpdir(), "am-usage-command-"));
    try {
      // Substitute only the executable. Exercise the production execFile rejection and cache.
      const script = `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(stdout))});\nconsole.error(${JSON.stringify(stderr)});\nprocess.exitCode = 1;\n`;
      writeFileSync(path.join(dir, provider), script, { mode: 0o700 });
      vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
      const cache = provider === "claude" ? new ClaudeUsageCache() : new AgyUsageCache();
      await cache.refreshIfDue(1);
      expect(cache.get(1)?.authError).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses Claude's result field on an unreadable successful command", async () => {
    const out = { type: "result", is_error: false, result: "No usage windows", metadata: "Not logged in" };
    const cache = new ClaudeUsageCache(async () => JSON.stringify(out));
    await cache.refreshIfDue(1);
    expect(cache.get(1)?.authError).toBeNull();
  });
});
