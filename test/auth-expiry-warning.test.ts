import { expect, it } from "vitest";
import { ClaudeUsageCache, claudeUsage } from "../server/usage.ts";

it.each([
  ["Your login expires in 3 days\n· run /login to renew", null],
  ["Your login expires in 3 days\n· run /login to renew\nNot logged in", "claude: Not logged in"],
  ["Your login expires in 3 days\nPlease run /login to continue", "claude: Please run /login to continue"],
])("preserves the direct Claude cache fallback for %s", async (result, expected) => {
  const cache = new ClaudeUsageCache(async () => JSON.stringify({ type: "result", is_error: false, result }));
  await cache.refreshIfDue(1);
  expect(claudeUsage(1, cache, "/dev/null").authError).toBe(expected);
});
