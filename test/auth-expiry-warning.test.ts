import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeUsageCache, claudeUsage } from "../server/usage.ts";

describe("Claude quota fallback", () => {
  it("ClaudeUsageCache ignores a multiline renewal warning with an escaped newline in JSON", async () => {
    const now = Date.UTC(2026, 11, 8, 12, 0);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-claude-expiry-"));
    const file = path.join(tmp, "claude.json");
    fs.writeFileSync(file, JSON.stringify({ updatedAt: now, rate_limits: {} }));
    try {
      for (const result of [
        "Your login expires in 3 days\n· run /login to renew",
        "⚠ Your login expires in 3 days\n· run /login to renew",
        "Your login expires in 3\ndays · run /login to renew",
      ]) {
        const json = JSON.stringify({ type: "result", is_error: false, result });
        expect(json).toContain("\\n");
        const cache = new ClaudeUsageCache(() => Promise.resolve(json), 1000);
        await cache.refreshIfDue(now);
        const u = claudeUsage(now, cache, file);
        expect(u.authError).toBeNull();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ClaudeUsageCache still reports a separate sign-in failure after a multiline JSON renewal warning", async () => {
    const now = Date.UTC(2026, 11, 8, 12, 0);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-claude-expiry-fail-"));
    const file = path.join(tmp, "claude.json");
    fs.writeFileSync(file, JSON.stringify({ updatedAt: now, rate_limits: {} }));
    try {
      const cases = [
        {
          result: "Your login expires in 3 days\n· run /login to renew\nNot logged in · Please run /login",
          expected: /^claude: .*Not logged in/,
        },
        {
          result: "Your login expires in 3 days\nPlease run /login to continue",
          expected: /^claude: .*Please run \/login to continue/,
        },
      ];
      for (const { result, expected } of cases) {
        const cache = new ClaudeUsageCache(() => Promise.resolve(JSON.stringify({ type: "result", is_error: false, result })), 1000);
        await cache.refreshIfDue(now);
        const u = claudeUsage(now, cache, file);
        expect(u.authError).toMatch(expected);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

it("removes a weekday and calendar date from a renewal banner in the Claude usage-command path", async () => {
  const banner = "Your login expires on Mon, Dec 12 · run /login to renew";
  for (const [result, reason] of [[banner, null], [banner + "\nNot logged in", "claude: Not logged in"]] as const) {
    const cache = new ClaudeUsageCache(async () => JSON.stringify({ type: "result", is_error: true, result }));
    await cache.refreshIfDue(1);
    expect(cache.get(1)?.authError).toBe(reason);
  }
});

const failure = "Your token has expired";

it.each([
  { error: { message: failure } },
  { errors: [{ message: "network unavailable" }, { message: failure }] },
])("reads separate errors in a Claude usage response", async (fields) => {
  const cache = new ClaudeUsageCache(async () => JSON.stringify({
    type: "result", is_error: true, result: "No usage windows", trace: "Not logged in", ...fields,
  }));
  await cache.refreshIfDue(1);
  expect(cache.get(1)?.authError).toBe("claude: " + failure);
});
