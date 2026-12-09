import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeUsageCache, authErrorOf, claudeUsage, isAuthErrorLine, isExpiryWarning } from "../server/usage.ts";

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
});

describe("expiry warning phrasings and wrapped banners", () => {
  const warnings = [
    "Your login expires in 3 days · run /login to renew",
    "Your login is expiring in 3 days · run /login to renew",
    "Your session expires tomorrow · run /login",
    "Your login will expire soon. Run /login to renew",
    "OAuth token is about to expire · please run /login",
    "Your subscription expires on Dec 9 · run /login",
  ];
  for (const w of warnings) {
    it(`warns, not blocks: ${w}`, () => {
      expect(isExpiryWarning(w)).toBe(true);
      expect(isAuthErrorLine(w)).toBe(false);
      expect(authErrorOf("claude", w)).toBeNull();
    });
  }

  it("a banner wrapped before the renew hint does not block", () => {
    for (const cont of ["· run /login to renew", "run /login to renew", "  · run /login"]) {
      const text = `⚠ Your login expires in 3 days\n${cont}\n● ready`;
      expect(authErrorOf("claude", text)).toBeNull();
    }
  });

  it("a banner wrapped inside the time phrase does not block", () => {
    const text = "⚠ Your login expires in 3\ndays · run /login to renew";
    expect(authErrorOf("claude", text)).toBeNull();
  });

  it("a wrapped banner followed by a real failure still reports the failure", () => {
    const text = "⚠ Your login expires in 3 days\n· run /login to renew\nNot logged in · Please run /login";
    expect(authErrorOf("claude", text)).toBe("claude: Not logged in · Please run /login");
  });

  it("a warning followed on the next line by an independent login command still reports the failure", () => {
    for (const prefix of ["Your login expires in 3 days", "⚠ Your login expires in 3 days"]) {
      const text = `${prefix}\nPlease run /login to continue`;
      expect(authErrorOf("claude", text)).toBe("claude: Please run /login to continue");
    }
  });
});

describe("compound lines keep the real failure", () => {
  it("one line with a warning and a failure", () => {
    for (const line of [
      `${BANNER}. Not logged in`,
      `${BANNER}, Not logged in`,
      `${BANNER}; Not logged in`,
      "Your login expires in 3 days · run /login to renew, Not logged in",
      "Your login expires in 3 days · run /login to renew; Not logged in",
    ]) {
      expect(isAuthErrorLine(line)).toBe(true);
      expect(authErrorOf("claude", line)).toBe("claude: Not logged in");
    }
  });

  it("single-line JSON stdout with a warning and a failure", () => {
    const json = JSON.stringify({ type: "result", is_error: true, result: `${BANNER}\n401 unauthorized token`, usage: { n: 1 } });
    expect(json.includes("\n")).toBe(false);
    expect(authErrorOf("claude", json)).toMatch(/^claude: .*401 unauthorized/);
  });

  it("single-line JSON stdout with only a warning is not a failure", () => {
    const json = JSON.stringify({ type: "result", is_error: false, result: `${BANNER}\nUsage: 12%` });
    expect(authErrorOf("claude", json)).toBeNull();
  });

  it("preserves a denial after a warning in a diagnostic field", () => {
    const text = "Your login expires in 3 days\nNot logged in";
    expect(authErrorOf("claude", JSON.stringify({ message: text }))).toMatch(/Not logged in/);
    expect(authErrorOf("claude", JSON.stringify({ trace: text }))).toBeNull();
  });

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
    });
  }

  it("a failure next to the banner is still reported", () => {
    expect(authErrorOf("claude", `${BANNER}\nNot logged in · Please run /login`)).toBe("claude: Not logged in · Please run /login");
  });
});
