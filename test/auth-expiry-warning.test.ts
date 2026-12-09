import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeUsageCache, authErrorOf, claudeUsage, isAuthErrorLine, isExpiryWarning } from "../server/usage.ts";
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
    const reason = authErrorIn(`${BANNER}\n● working on the task`);
    if (reason) pane.set("claude", { reason, at: 1 });
    expect(pane.size).toBe(0);
    expect(mergeAuth(usage, pane).usage[0]!.authError ?? null).toBeNull();
  });

  it("the coordinator notice does not say cannot sign in for the banner", () => {
    const ev = { ref: "w1:p2", label: null, idea: null, kind: "finished" as const, status: "idle" };
    const tail = `${BANNER}\n● done`;
    const reason = authErrorIn(tail);
    const auth = new Map<string, { provider: string; reason: string }>();
    if (reason) auth.set(ev.ref, { provider: "claude", reason });
    const text = noticeText([ev], new Map([[ev.ref, tail]]), auth);
    expect(text).not.toMatch(/cannot sign in/);
  });

  it("the notice does say cannot sign in for a real failure, so the check above can fail", () => {
    const ev = { ref: "w1:p2", label: null, idea: null, kind: "finished" as const, status: "idle" };
    const reason = authErrorIn(`${BANNER}\nNot logged in · Please run /login`)!;
    expect(noticeText([ev], new Map(), new Map([[ev.ref, { provider: "claude", reason }]]))).toMatch(/cannot sign in/);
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
      expect(authErrorIn(w)).toBeNull();
    });
  }

  it("a banner wrapped before the renew hint does not block", () => {
    for (const cont of ["· run /login to renew", "run /login to renew", "  · run /login"]) {
      const text = `⚠ Your login expires in 3 days\n${cont}\n● ready`;
      expect(authErrorIn(text)).toBeNull();
      expect(authErrorOf("claude", text)).toBeNull();
    }
  });

  it("a banner wrapped inside the time phrase does not block", () => {
    const text = "⚠ Your login expires in 3\ndays · run /login to renew";
    expect(authErrorIn(text)).toBeNull();
    expect(authErrorOf("claude", text)).toBeNull();
  });

  it("a wrapped banner followed by a real failure still reports the failure", () => {
    const text = "⚠ Your login expires in 3 days\n· run /login to renew\nNot logged in · Please run /login";
    expect(authErrorIn(text)).toBe("Not logged in · Please run /login");
    expect(authErrorOf("claude", text)).toBe("claude: Not logged in · Please run /login");
  });

  it("a warning followed on the next line by an independent login command still reports the failure", () => {
    for (const prefix of ["Your login expires in 3 days", "⚠ Your login expires in 3 days"]) {
      const text = `${prefix}\nPlease run /login to continue`;
      expect(authErrorIn(text)).toBe("Please run /login to continue");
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
      expect(authErrorIn(line)).toBe("Not logged in");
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

  it("a warning without a renew hint does not hide the next JSON field", () => {
    const json = '{"a":"Your login expires in 3 days\\nNot logged in"}';
    expect(authErrorOf("claude", json)).toMatch(/Not logged in/);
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

describe("pane scan ignores agent prose and quoted text", () => {
  const claudeProse = '/login\\", 401, expired token) still blocks.';
  const agyProse = 'pane before run /login, the second line (\\"· run /login to';
  const variants = (s: string) => [s, s.replace(/\\"/g, '"')];

  for (const s of [...variants(claudeProse), ...variants(agyProse)]) {
    it(`ignores: ${s}`, () => {
      expect(authErrorIn(s)).toBeNull();
      expect(authErrorIn(`● ${s}`)).toBeNull();
      expect(authErrorIn(`working\n${s}\n● next`)).toBeNull();
    });
  }

  const prose = [
    'I changed it so "Not logged in" no longer triggers an alert',
    "the check treats `run /login` as a warning when the banner wraps",
    "Claude says Not logged in when the token is gone, so we block",
    "The fix keeps (401 unauthorized token) as a failure",
    "● I fixed the case where please log in again showed up in my notes",
    '● Warning: "Not logged in" is the test fixture for the error path.',
    '● Error: "Not logged in" is the test fixture for the error path.',
    '{"message":"Not logged in"}',
    '{"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}',
  ];
  for (const s of prose) {
    it(`ignores prose: ${s}`, () => expect(authErrorIn(s)).toBeNull());
  }

  it("ignores a fenced JSON example in a full pane tail and keeps provider usage healthy", () => {
    const tail = [
      "❯ document the error shape",
      "● Here is the error payload returned when the session is missing:",
      "",
      "  ```json",
      '  {"message":"Not logged in"}',
      "  ```",
      "",
      "● Done.",
      "────────────────────────────────────────",
      "❯ ",
    ].join("\n");
    expect(authErrorIn(tail)).toBeNull();

    const usage: ProviderUsage[] = [
      { provider: "claude", plan: null, windows: [], updatedAt: null, stale: false, headroom: null, note: null, authError: null },
    ];
    const pane: PaneAuth = new Map();
    const reason = authErrorIn(tail);
    if (reason) pane.set("claude", { reason, at: 1 });
    expect(pane.size).toBe(0);
    expect(mergeAuth(usage, pane).usage[0]!.authError ?? null).toBeNull();
  });

  it("ignores a framed API error shown inside a fenced code block, but detects a genuine one outside", () => {
    const fencedOnly = [
      "● Verified the scanner on this sample:",
      "```text",
      '⎿ API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired\\nPlease run /login"}}',
      "```",
      "● All tests pass.",
    ].join("\n");
    expect(authErrorIn(fencedOnly)).toBeNull();

    const withRealFailure = [
      "● Here is the schema:",
      "```json",
      '{"message":"Not logged in"}',
      "```",
      '⎿ API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired\\nPlease run /login"}}',
    ].join("\n");
    expect(authErrorIn(withRealFailure)).toMatch(/401|OAuth token has expired/);

    const truncatedFenceThenReal = [
      '  "message": "Not logged in"',
      "```",
      'API Error: 401 {"message":"Not logged in"}',
    ].join("\n");
    expect(authErrorIn(truncatedFenceThenReal)).toBe('API Error: 401 {"message":"Not logged in"}');

    const truncatedFenceRealThenFencedJson = [
      '  "status": "ok"',
      "```",
      "Not logged in · Please run /login",
      "```json",
      '{"ok": true}',
      "```",
    ].join("\n");
    expect(authErrorIn(truncatedFenceRealThenFencedJson)).toBe("Not logged in · Please run /login");
  });

  const real = [
    "Not logged in · Please run /login",
    "● Not logged in · Please run /login",
    "⎿  API Error: 401 unauthorized token",
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}',
    '⎿ API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired\\nPlease run /login"}}',
    '⎿ API Error: 401 {"type":"error","error":{"message":"OAuth token has expired\\nPlease run /login"}}',
    'API Error: 401 {"message":"Not logged in"}',
    "│ Session expired. Please log in again │",
    "Invalid API credentials",
    'Error: "Not logged in". Please run /login.',
    'error: "Not logged in". Please run /login.',
    "error: please log in again",
    "error: not logged in",
    "api error: 401 unauthorized token",
    "http 401: auth required",
  ];
  for (const s of real) {
    it(`still blocks real output: ${s}`, () => expect(authErrorIn(`ok\n${s}`)).not.toBeNull());
  }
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
