import { expect, it } from "vitest";
import { AgyUsageCache, authErrorOf, ClaudeUsageCache } from "../server/usage.ts";

it.each([
  { body: { type: "result", is_error: true, result: "No usage windows", error: { status: 401 } }, blocked: true },
  { body: { type: "result", is_error: true, result: "Authentication error", error: { status: 503 } }, blocked: false },
  { body: { status: "ERROR", result: "Quota service unavailable", trace: "Not logged in" }, blocked: false },
])("preserves response fields across cache and rejected-runner paths: $body", async ({ body, blocked }) => {
  const stdout = JSON.stringify(body);
  const expected = blocked ? expect.stringContaining("usage request rejected authentication") : null;
  expect(authErrorOf("agy", stdout)).toEqual(expected);
  for (const Cache of [ClaudeUsageCache, AgyUsageCache]) {
    for (const run of [async () => stdout, async () => { throw new Error(stdout); }]) {
      const cache = new Cache(run);
      await cache.refreshIfDue(1);
      expect(cache.get(1)).toMatchObject({ authError: expected });
    }
  }
});
