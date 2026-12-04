// Live Claude usage from `claude -p "/usage"`: parsing, reset phrases, the cache and the file fallback.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeUsageCache, claudeUsage, parseClaudeUsage, parseResetPhrase } from "../server/usage.ts";

const NOW = Date.UTC(2026, 11, 4, 16, 0); // Dec 4 2026, 11:00 New York
const out = (result: string) => JSON.stringify({ is_error: false, result });
const SAMPLE = out(
  "You are currently using your subscription\n\nCurrent session: 5% used · resets Dec 4 at 4pm (America/New_York)\nCurrent week (all models): 44% used · resets Dec 8 at 10pm (America/New_York)\n",
);

describe("parseResetPhrase", () => {
  it("reads the time in the named zone", () => {
    expect(parseResetPhrase("Dec 4 at 4pm (America/New_York)", NOW)).toBe(Date.UTC(2026, 11, 4, 21, 0));
    expect(parseResetPhrase("Dec 8 at 10:30pm (America/New_York)", NOW)).toBe(Date.UTC(2026, 11, 9, 3, 30));
    expect(parseResetPhrase("Dec 5 at 9am (Asia/Seoul)", NOW)).toBe(Date.UTC(2026, 11, 5, 0, 0));
  });

  it("rolls into next year", () => {
    expect(parseResetPhrase("Jan 2 at 12am (UTC)", NOW)).toBe(Date.UTC(2027, 0, 2, 0, 0));
  });

  it("returns null for another shape or an unknown zone", () => {
    expect(parseResetPhrase("in 3 hours", NOW)).toBeNull();
    expect(parseResetPhrase("Dec 4 at 4pm (Nowhere/Zone)", NOW)).toBeNull();
  });
});

describe("parseClaudeUsage", () => {
  it("gives the 5-hour and weekly windows", () => {
    expect(parseClaudeUsage(SAMPLE, NOW).windows).toEqual([
      { name: "five_hour", usedPercent: 5, resetsAt: Date.UTC(2026, 11, 4, 21, 0), windowMinutes: 300 },
      { name: "seven_day", usedPercent: 44, resetsAt: Date.UTC(2026, 11, 9, 3, 0), windowMinutes: 10080 },
    ]);
  });

  it("throws when there is no usage line", () => {
    expect(() => parseClaudeUsage(out("Please run /login"), NOW)).toThrow(/no usage lines/);
  });
});

describe("claudeUsage", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "am-claude-"));
  const file = path.join(tmp, "claude.json");
  fs.writeFileSync(file, JSON.stringify({ updatedAt: NOW, rate_limits: { seven_day: { used_percentage: 23, resets_at: NOW / 1000 + 3600 } } }));

  it("prefers the live reading", async () => {
    const c = new ClaudeUsageCache(() => Promise.resolve(SAMPLE), 1000);
    await c.refreshIfDue(NOW);
    const u = claudeUsage(NOW, c, file);
    expect(u.windows.map((w) => w.usedPercent)).toEqual([5, 44]);
    expect(u.headroom).toBe(56);
  });

  it("falls back to the status-line file and keeps a sign-in error", async () => {
    const c = new ClaudeUsageCache(() => Promise.resolve(out("Not logged in · Please run /login")), 1000);
    await c.refreshIfDue(NOW);
    const u = claudeUsage(NOW, c, file);
    expect(u.windows.map((w) => w.usedPercent)).toEqual([23]);
    expect(u.authError).toMatch(/^claude: .*Not logged in/);
  });

  it("uses the file before the first run ends", () => {
    const c = new ClaudeUsageCache(() => new Promise(() => {}), 1000);
    expect(claudeUsage(NOW, c, file).windows).toHaveLength(1);
  });
});
