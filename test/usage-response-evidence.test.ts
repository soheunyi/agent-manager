import { createVerifiedUsageReader } from "../server/providerAuth.ts";
import { expect, it } from "vitest";
import { AgyUsageCache, authErrorOf, ClaudeUsageCache, readUsageWithCaches } from "../server/usage.ts";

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

it.each([
  { status: 401, message: "Unauthorized", reason: "usage request rejected authentication" },
  { status: 503, message: "Authentication error", reason: null },
  { status: 503, message: "Authentication error\nNot logged in", reason: "Not logged in" },
])("agrees on explicit status even when both providers also report quota: $status, $message", async ({ status, message, reason }) => {
  const now = Date.now();
  const claude = async () => JSON.stringify({ status, message, result: "Current session: 5% used" });
  const agy = async () => JSON.stringify({ status, message, command: { data: {
    groups: [{ name: "Gemini", buckets: [{ window: "weekly", remaining_fraction: 0.95 }] }],
  } } });
  const claudeCache = new ClaudeUsageCache(claude);
  const agyCache = new AgyUsageCache(agy);
  await Promise.all([claudeCache.refreshIfDue(now), agyCache.refreshIfDue(now)]);
  const direct = readUsageWithCaches(now, claudeCache, agyCache);
  const verified = createVerifiedUsageReader(claude, agy);
  for (const provider of ["claude", "agy"]) {
    const expected = reason && `${provider}: ${reason}`;
    expect(direct.find(u => u.provider === provider)).toMatchObject({ headroom: 95, authError: expected });
    await expect.poll(() => verified(now).find(u => u.provider === provider)).toMatchObject({
      headroom: 95, authError: expected && `${expected} (source: ${provider} /usage command)`,
    });
  }
});
