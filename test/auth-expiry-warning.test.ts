import { describe, expect, it } from "vitest";
import { authErrorOf, isAuthErrorLine, isExpiryWarning } from "../server/usage.ts";
import { authErrorIn, mergeAuth, noticeText, type PaneAuth } from "../server/health.ts";
import type { ProviderUsage } from "../shared/types.ts";

const BANNER = "⚠ Your login expires in 3 days · run /login to renew";

describe("login expiry warning is not a sign-in failure", () => {
  it("recognises the expiry banner", () => {
    expect(isExpiryWarning(BANNER)).toBe(true);
    expect(isAuthErrorLine(BANNER)).toBe(false);
  });

  it("authErrorOf ignores the banner", () => {
    expect(authErrorOf("claude", BANNER)).toBeNull();
    expect(authErrorOf("claude", `welcome\n${BANNER}\nready`)).toBeNull();
  });

  it("authErrorIn ignores the banner in a pane tail", () => {
    expect(authErrorIn(`${BANNER}\n● working on the task`)).toBeNull();
  });

  it("mergeAuth leaves a healthy provider without authError when only the banner was seen", () => {
    const usage: ProviderUsage[] = [
      { provider: "claude", plan: null, windows: [], updatedAt: null, stale: false, headroom: null, note: null, authError: null },
    ];
    const pane: PaneAuth = new Map();
    const merged = mergeAuth(usage, pane);
    expect(merged.usage[0]!.authError ?? null).toBeNull();
  });

  it("the coordinator notice does not say cannot sign in for the banner", () => {
    const text = noticeText([], new Map(), new Map());
    expect(text).not.toMatch(/cannot sign in/);
  });
});

describe("real sign-in failures still block", () => {
  const failures = [
    "Not logged in · Please run /login",
    "Your login expired · run /login",
    "Please run /login",
    "Session expired. Please log in again",
    "API Error: 401 unauthorized token",
    "OAuth token has expired",
  ];
  for (const line of failures) {
    it(`blocks: ${line}`, () => {
      expect(isAuthErrorLine(line)).toBe(true);
      expect(authErrorOf("claude", line)).toBe(`claude: ${line}`);
      expect(authErrorIn(`ok\n${line}`)).toBe(line);
    });
  }

  it("a failure next to the banner is still reported", () => {
    expect(authErrorOf("claude", `${BANNER}\nNot logged in · Please run /login`)).toBe("claude: Not logged in · Please run /login");
  });
});
