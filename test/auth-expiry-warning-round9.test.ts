import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { authErrorIn } from "../server/health.ts";
import { AgyUsageCache, ClaudeUsageCache, authErrorOf, isCliAuthLine, stripExpiryWarnings } from "../server/usage.ts";

describe("credential failures in CLI diagnostics", () => {
  it.each([
    "Error: 401: oauth token is invalid",
    "Error: 401: bearer token is missing",
    "Error: 401: authorization is required",
    "Error: 401: your token was revoked",
    "API Error: 401 (Unauthorized)",
    "HTTP 401 (Unauthorised): your bearer token was revoked",
    "Your OAuth token is invalid, and you are not logged in.",
    "Your refresh token was already used, and you must sign in again.",
    "Your access token has been revoked, please sign in again so you can continue.",
    "OAuth token has expired, please obtain a new token or refresh your existing token.",
  ])("reports %s", (line) => {
    expect(isCliAuthLine(line)).toBe(true);
    expect(authErrorIn(line)).toBe(line);
    expect(authErrorOf("claude", line)).toBe(`claude: ${line}`);
  });

  it.each([
    "OAuth token has expired, please log in again -> marks the provider unavailable.",
    "OAuth token has expired, please log in again is what Claude prints when the token dies.",
    "OAuth token has expired, please retry => marks the provider unavailable.",
    "Your token has expired, please obtain a new token or refresh your existing token is what Claude prints.",
    "API Error: 401 (Unauthorized) is what Claude prints.",
    "The next check uses (Unauthorized).",
    "(Unauthorized)",
    "Error: 401: your bearer token is valid",
  ])("ignores commentary or positive token status in %s", (line) => {
    expect(isCliAuthLine(line)).toBe(false);
    expect(authErrorIn(line)).toBeNull();
  });
});

describe("expiry timing qualifiers and parenthesized renewal commands", () => {
  const failure = "Not logged in";
  it.each([
    "Your session expires in 2 hours, 30 minutes · run /login to renew",
    "Your session expires in 2 hours and 30 minutes · run /login",
    "Your session expires in 1 hour,\n30 minutes · run /login to renew",
    "Your subscription expires at 17:00 UTC · run /login",
    "Your subscription expires at 17:00 GMT+05:30 · run /login",
    "Your login expires in 3 days (Dec 12, 2026) · run /login",
    "Your login expires in 3 days (run /login to renew)",
    "Your login expires tomorrow · (please run `/login` to renew)",
  ])("removes the complete renewal banner and retains an adjacent failure: %s", (banner) => {
    expect(stripExpiryWarnings(banner).trim()).toBe("");
    expect(authErrorIn(banner)).toBeNull();
    expect(authErrorOf("claude", banner)).toBeNull();
    expect(authErrorOf("claude", JSON.stringify({ message: banner }))).toBeNull();
    const mixed = `${banner}\n${failure}`;
    expect(authErrorIn(mixed)).toBe(failure);
    expect(authErrorOf("claude", mixed)).toBe(`claude: ${failure}`);
  });

  it("preserves an independent login instruction after a qualified time", () => {
    const login = "Please run /login to continue";
    const text = "Your subscription expires at 17:00 UTC\n" + login;
    expect(authErrorIn(text)).toBe(login);
    expect(authErrorOf("claude", text)).toBe(`claude: ${login}`);
  });
});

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
