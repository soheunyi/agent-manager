// Unit and dispatch integration tests for time-aware usage scoring (shared/usageScore.ts)
// covering expiring weekly surplus, 5h hard floors, 5h soft throttling, heavy tier retention
// on expiring weekly pools, agy other:* pools, reviewProvider, and Usage hover notes.

import { describe, expect, it } from "vitest";
import { decideDispatch, type ExecutorDefaults } from "../server/dispatch.ts";
import {
  evaluateUsage,
  formatPaceNote,
  shouldDowngradeHeavy,
  windowPace,
} from "../shared/usageScore.ts";
import type { ProviderUsage, UsageWindow } from "../shared/types.ts";

const NOW = 1_800_000_000_000;
const HR = 3600_000;
const DAY = 24 * HR;

function win(name: string, remainingPct: number, resetsInMs: number | null, windowMinutes: number): UsageWindow {
  return {
    name,
    usedPercent: 100 - remainingPct,
    resetsAt: resetsInMs === null ? null : NOW + resetsInMs,
    windowMinutes,
  };
}

function usage(
  provider: ProviderUsage["provider"],
  windows: UsageWindow[],
  opts?: { stale?: boolean; authError?: string | null },
): ProviderUsage {
  const live = windows.filter((w) => w.resetsAt === null || w.resetsAt > NOW);
  const headroom = opts?.stale ? null : live.length === 0 ? 100 : 100 - Math.max(...live.map((w) => w.usedPercent));
  return {
    provider,
    plan: "pro",
    windows,
    updatedAt: NOW - 10_000,
    stale: opts?.stale ?? false,
    headroom,
    note: null,
    authError: opts?.authError ?? null,
  };
}

const DEFAULTS: ExecutorDefaults = {
  light: {
    codex: { model: "gpt-6.2-sol", effort: "medium" },
    claude: { model: "sonnet", effort: "high" },
    agy: { model: "gemini-4-hydrogen-high" },
  },
  heavy: {
    codex: { model: "gpt-6.2-astra", effort: "high" },
    claude: { model: "opus", effort: "high" },
    agy: { model: "gemini-4-neon-high" },
  },
  heavyMinHeadroom: 30,
};

describe("windowPace and evaluateUsage", () => {
  it("prefers 10% weekly left resetting in 1h over 50% weekly left resetting in 6d", () => {
    const expiring = usage("codex", [win("primary", 10, 1 * HR, 10080)]);
    const longReserve = usage("claude", [win("seven_day", 50, 6 * DAY, 10080), win("five_hour", 90, 4 * HR, 300)]);

    const evExp = evaluateUsage(expiring, NOW);
    const evLong = evaluateUsage(longReserve, NOW);
    expect(evExp.underFloor).toBe(false);
    expect(evExp.longPace).toBeCloseTo(16.8, 1);
    expect(evLong.longPace).toBeCloseTo(0.583, 2);
    expect(evExp.score).toBeGreaterThan(evLong.score);

    const d = decideDispatch({
      slots: [],
      usage: [expiring, longReserve],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("blocks a provider whose 5h window is under 10% even when its 7d window resets in 1h", () => {
    const blocked5h = usage("claude", [win("seven_day", 10, 1 * HR, 10080), win("five_hour", 8, 4 * HR, 300)]);
    const reserve = usage("codex", [win("primary", 50, 6 * DAY, 10080)]);

    expect(evaluateUsage(blocked5h, NOW).underFloor).toBe(true);
    expect(evaluateUsage(reserve, NOW).underFloor).toBe(false);

    const d = decideDispatch({
      slots: [],
      usage: [blocked5h, reserve],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("soft-throttles a provider with healthy 7d when its 5h window is tight and behind pace", () => {
    const tight5h = usage("claude", [win("seven_day", 70, 3.5 * DAY, 10080), win("five_hour", 20, 4 * HR, 300)]);
    const steady = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)]);

    const evTight = evaluateUsage(tight5h, NOW);
    const evSteady = evaluateUsage(steady, NOW);
    expect(evTight.underFloor).toBe(false);
    expect(evTight.shortFactor).toBeLessThan(0.5);
    expect(evSteady.score).toBeGreaterThan(evTight.score);

    const d = decideDispatch({
      slots: [],
      usage: [tight5h, steady],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("does not burn scarce 6d weekly quota just because a 5h window resets soon", () => {
    const scarceWeekly = usage("claude", [win("seven_day", 20, 6 * DAY, 10080), win("five_hour", 40, 0.5 * HR, 300)]);
    const healthyWeekly = usage("codex", [win("primary", 60, 3.5 * DAY, 10080)]);

    const d = decideDispatch({
      slots: [],
      usage: [scarceWeekly, healthyWeekly],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("keeps 10% expiring weekly quota eligible and blocks below 10%", () => {
    const tenPctWeekly = usage("codex", [win("primary", 10, 1 * HR, 10080)]);
    const ninePctWeekly = usage("codex", [win("primary", 9, 1 * HR, 10080)]);
    expect(evaluateUsage(tenPctWeekly, NOW).underFloor).toBe(false);
    expect(evaluateUsage(ninePctWeekly, NOW).underFloor).toBe(true);
  });

  it("clamps very short remaining reset times cleanly without NaN or Infinity", () => {
    const almostReset = win("seven_day", 10, 1000, 10080);
    const pace = windowPace(almostReset, NOW);
    expect(Number.isFinite(pace)).toBe(true);
    expect(pace).toBeLessThanOrEqual(20);
  });
});

describe("shouldDowngradeHeavy and reviewProvider with time-aware formula", () => {
  it("keeps heavy tier when 7d is 10% left resetting in 1h with healthy 5h, but downgrades when 5h < 30% or 7d behind pace", () => {
    const expiringWeekly = usage("claude", [win("seven_day", 10, 1 * HR, 10080), win("five_hour", 60, 3 * HR, 300)]);
    const tight5h = usage("claude", [win("seven_day", 80, 2 * DAY, 10080), win("five_hour", 20, 3 * HR, 300)]);
    const behindWeekly = usage("codex", [win("primary", 20, 5 * DAY, 10080)]);

    expect(shouldDowngradeHeavy(expiringWeekly, NOW, 30)).toBe(false);
    expect(shouldDowngradeHeavy(tight5h, NOW, 30)).toBe(true);
    expect(shouldDowngradeHeavy(behindWeekly, NOW, 30)).toBe(true);

    const d = decideDispatch({
      slots: [],
      usage: [expiringWeekly, usage("codex", [win("primary", 50, 6 * DAY, 10080)])],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Design", idea: "i1", label: "arch", tier: "heavy", tierReason: "multi-module" },
    });
    expect(d).toMatchObject({ kind: "claude", model: "opus", tier: "heavy" });
    expect(d).not.toHaveProperty("tierDowngraded");
  });

  it("picks the highest time-aware alternative in reviewProvider and respects agy other:* pool", () => {
    const agy = usage("agy", [
      win("gemini:weekly", 10, 1 * HR, 10080),
      win("gemini:five_hour", 80, 3 * HR, 300),
      win("other:weekly", 90, 6 * DAY, 10080),
      win("other:five_hour", 100, 5 * HR, 300),
    ]);
    const claude = usage("claude", [win("seven_day", 50, 6 * DAY, 10080), win("five_hour", 90, 4 * HR, 300)]);
    const codex = usage("codex", [win("primary", 80, 5 * DAY, 10080)]);

    const review = decideDispatch({
      slots: [],
      usage: [agy, claude, codex],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Review PR", idea: "i1", label: "rev", reviewAuthor: "codex" },
    });
    expect(review).toMatchObject({ kind: "agy" });

    // Non-Gemini model on agy uses other:* pool (0.9 / (6/7) = 1.05x) instead of gemini:* (16.8x).
    const evOther = evaluateUsage(agy, NOW, "claude-opus-5-5-high");
    expect(evOther.longPace).toBeCloseTo(1.05, 2);
  });
});

describe("formatPaceNote", () => {
  it("formats clear hover notes for expiring surplus, behind budget, 5h throttled, and below floor", () => {
    expect(formatPaceNote(usage("codex", [win("primary", 10, 1 * HR, 10080)]), NOW)).toContain("resets soon");
    expect(formatPaceNote(usage("codex", [win("primary", 50, 6 * DAY, 10080)]), NOW)).toContain("conserve");
    expect(
      formatPaceNote(usage("claude", [win("seven_day", 70, 3.5 * DAY, 10080), win("five_hour", 20, 4 * HR, 300)]), NOW),
    ).toContain("5h throttled");
    expect(
      formatPaceNote(usage("claude", [win("seven_day", 50, 3 * DAY, 10080), win("five_hour", 5, 4 * HR, 300)]), NOW),
    ).toContain("Below safety floor");
  });
});
