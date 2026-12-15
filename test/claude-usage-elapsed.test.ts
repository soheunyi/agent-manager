import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ClaudeUsageCache, claudeUsage, headroomOf, parseClaudeUsage } from "../server/usage.ts";

const now = Date.UTC(2026, 11, 15, 23);
const parse = (...lines: string[]) => parseClaudeUsage(JSON.stringify({ result: lines.join("\n") }), now).windows;
const session = "Current session: 5% used";
const week = "Current week (all models): 100% used";
const sessionReset = " · resets Dec 15 at 10:18pm (America/New_York)";
const weekReset = " · resets Dec 15 at 10pm (America/New_York)";

it("retains an exhausted week alongside a partially used session with elapsed fields", () => {
  const windows = parse(session + " · 42m of 5h" + sessionReset, week + " · day 7 of 7" + weekReset);
  expect(windows).toEqual([
    { name: "five_hour", usedPercent: 5, resetsAt: Date.UTC(2026, 11, 16, 3, 18), windowMinutes: 300 },
    { name: "seven_day", usedPercent: 100, resetsAt: Date.UTC(2026, 11, 16, 3), windowMinutes: 10080 },
  ]);
  expect(headroomOf(windows, now)).toBe(0);
});

it.each(["1h", "2h 15m", "3h05m"])("accepts %s elapsed alongside a legacy weekly line", elapsed => {
  expect(parse(session + " · " + elapsed + " of 5h" + sessionReset, week + weekReset))
    .toEqual(parse(session + sessionReset, week + weekReset));
});

it("keeps malformed resets unknown without losing exhausted usage", () => {
  const windows = parse(session + " · 42m of 5h · resets in 4 hours",
    week + " · day 7 of 7 · resets Dec 15 at 10pm (Invalid/Zone)");
  expect(windows.map(w => w.resetsAt)).toEqual([null, null]);
  expect(headroomOf(windows, now)).toBe(0);
});

it("preserves reset-free lines and gives elapsed fields no reset semantics", () => {
  expect(parse(session, week).map(w => w.resetsAt)).toEqual([null, null]);
  expect(parse(session + " · 42m of 5h", week + " · day 7 of 7")).toEqual(parse(session, week));
});

it("rejects unrelated fields and reset text with trailing content", () => {
  expect(() => parse(session + " · unrelated" + sessionReset)).toThrow(/no usage lines/);
  expect(parse(week + " · day 7 of 7" + weekReset + " extra")[0]?.resetsAt).toBeNull();
});

it("uses the exhausted weekly reading instead of the older 86% file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-elapsed-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "usage.json");
  writeFileSync(file, JSON.stringify({ updatedAt: now - 1000, rate_limits: {
    seven_day: { used_percentage: 86, resets_at: now / 1000 + 3600 },
  } }));
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => clock.mockRestore());
  const result = session + " · 42m of 5h" + sessionReset + "\n" + week + " · day 7 of 7" + weekReset;
  const cache = new ClaudeUsageCache(async () => JSON.stringify({ is_error: false, result }));
  await cache.refreshIfDue(now);
  const reading = claudeUsage(now, cache, file);
  expect(reading.windows.map(w => w.usedPercent)).toEqual([5, 100]);
  expect(reading.headroom).toBe(0);
});
