// Regression tests for PR #86 review findings and missing edge-case coverage:
// all-under-floor fallback, partially/fully reset window pools and >= now boundary,
// secondary window fallback with null windowMinutes, smooth shortFactor at 35%,
// warm follow-up override on <10% 5h, short-window heavy downgrade when pace >= 1,
// and formatPaceNote stale/unknown/on-track cases.

import { describe, expect, it } from "vitest";
import { decideDispatch, type DispatchSlot, type ExecutorDefaults } from "../server/dispatch.ts";
import { headroomOf } from "../server/usage.ts";
import {
  evaluateUsage,
  formatPaceNote,
  isShortWindow,
  shouldDowngradeHeavy,
} from "../shared/usageScore.ts";
import type { ProviderUsage, UsageWindow } from "../shared/types.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HR = 3600_000;
const DAY = 24 * HR;

function win(
  name: string,
  remainingPct: number,
  resetsInMs: number | null,
  windowMinutes: number | null,
): UsageWindow {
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
  opts?: { stale?: boolean; authError?: string | null; headroom?: number | null },
): ProviderUsage {
  const headroom = opts?.headroom !== undefined ? opts.headroom : opts?.stale ? null : headroomOf(windows, NOW);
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

describe("Finding 1: all-under-floor fallback and zero longRemaining tieBonus", () => {
  it("never picks a 0%-remaining provider over an 8-9%-remaining provider when all are under floor", () => {
    const zero5h = usage("claude", [win("seven_day", 10, 1 * HR, 10080), win("five_hour", 0, 4 * HR, 300)]);
    const nine5h = usage("codex", [win("primary", 50, 6 * DAY, 10080), win("five_hour", 9, 4 * HR, 300)]);

    expect(evaluateUsage(zero5h, NOW).underFloor).toBe(true);
    expect(evaluateUsage(nine5h, NOW).underFloor).toBe(true);
    expect(evaluateUsage(zero5h, NOW).tightestRemaining).toBe(0);
    expect(evaluateUsage(nine5h, NOW).tightestRemaining).toBeCloseTo(0.09, 6);

    const autoPick = decideDispatch({
      slots: [],
      usage: [zero5h, nine5h],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Fix bug", idea: "i1", label: "fix" },
    });
    expect(autoPick).toMatchObject({ action: "new-slot", kind: "codex" });

    // Even when claude was asked, under-floor fallback must prefer 9% codex over 0% claude.
    const askedPick = decideDispatch({
      slots: [],
      usage: [zero5h, nine5h],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Fix bug", idea: "i1", label: "fix", kind: "claude" },
    });
    expect(askedPick).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("awards no tieBonus when longRemaining is 0 and prefers 8% weekly over 0% weekly", () => {
    const zero7d = usage("claude", [win("seven_day", 0, 1 * HR, 10080), win("five_hour", 100, 4 * HR, 300)]);
    const eight7d = usage("codex", [win("primary", 8, 7 * DAY, 10080), win("five_hour", 9, 5 * HR, 300)]);

    const evZero = evaluateUsage(zero7d, NOW);
    expect(evZero.longRemaining).toBe(0);
    expect(evZero.score).toBe(0);

    const d = decideDispatch({
      slots: [],
      usage: [zero7d, eight7d],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Fix bug", idea: "i1", label: "fix" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("breaks ties among equal tightestRemaining under-floor providers by higher score", () => {
    const lowPace = usage("claude", [win("seven_day", 8, 6 * DAY, 10080), win("five_hour", 80, 4 * HR, 300)]);
    const highPace = usage("codex", [win("primary", 8, 1 * HR, 10080)]);

    expect(evaluateUsage(lowPace, NOW).tightestRemaining).toBeCloseTo(0.08, 6);
    expect(evaluateUsage(highPace, NOW).tightestRemaining).toBeCloseTo(0.08, 6);

    const d = decideDispatch({
      slots: [],
      usage: [lowPace, highPace],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Fix bug", idea: "i1", label: "fix" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });
});

describe("Finding 2: reset windows and >= now boundary", () => {
  it("does not promote live 5h into longPace when 7d has reset", () => {
    const reset7d = usage("claude", [win("seven_day", 5, -3 * MIN, 10080), win("five_hour", 80, 20 * MIN, 300)]);
    const expiring7d = usage("codex", [win("primary", 20, 4 * HR, 10080)]);

    const evReset = evaluateUsage(reset7d, NOW);
    expect(evReset.underFloor).toBe(false);
    expect(evReset.longRemaining).toBe(1);
    expect(evReset.longPace).toBe(1);
    expect(evReset.shortRemaining).toBeCloseTo(0.8, 6);
    expect(evReset.score).toBeCloseTo(1.04, 6);
    expect(shouldDowngradeHeavy(reset7d, NOW, 30)).toBe(false);
    expect(formatPaceNote(reset7d, NOW)).toBe("Pace: 1.0x sustainable (on track)");

    const d = decideDispatch({
      slots: [],
      usage: [reset7d, expiring7d],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Spend expiring quota", idea: "i1", label: "spend" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("treats an expired 5h window in a partially-live pool as freshly reset", () => {
    const reset5h = usage("claude", [win("seven_day", 50, 6 * DAY, 10080), win("five_hour", 5, -3 * MIN, 300)]);
    const ev = evaluateUsage(reset5h, NOW);
    expect(ev.underFloor).toBe(false);
    expect(ev.shortRemaining).toBe(1);
    expect(ev.shortFactor).toBe(1);
    expect(ev.longRemaining).toBeCloseTo(0.5, 6);
    expect(ev.longPace).toBeCloseTo(0.583, 2);
    expect(shouldDowngradeHeavy(reset5h, NOW, 30)).toBe(false);
  });

  it("still marks underFloor when 7d reset but live 5h is below 10%", () => {
    const low5h = usage("claude", [win("seven_day", 5, -3 * MIN, 10080), win("five_hour", 5, 2 * HR, 300)]);
    const ev = evaluateUsage(low5h, NOW);
    expect(ev.underFloor).toBe(true);
    expect(ev.longRemaining).toBe(1);
    expect(ev.longPace).toBe(1);
    expect(ev.shortRemaining).toBeCloseTo(0.05, 6);
    expect(ev.tightestRemaining).toBeCloseTo(0.05, 6);
  });

  it.each([
    {
      name: "weekly and five-hour",
      windows: [win("seven_day", 5, -5 * MIN, 10080), win("five_hour", 2, -2 * MIN, 300)],
      shortRemaining: 1, longRemaining: 1, score: 1.05,
    },
    {
      name: "five-hour only", windows: [win("five_hour", 2, -2 * MIN, 300)],
      shortRemaining: 1, longRemaining: null, score: 1.05,
    },
    {
      name: "weekly only", windows: [win("seven_day", 0, -MIN, 10080)],
      shortRemaining: null, longRemaining: 1, score: 1,
    },
  ])("scores fully reset windows ($name)", ({ windows, shortRemaining, longRemaining, score }) => {
    const u = usage("claude", windows);
    expect(evaluateUsage(u, NOW)).toMatchObject({
      known: true, underFloor: false, longPace: 1, shortFactor: 1, tightestRemaining: 1,
      shortRemaining, longRemaining, score,
    });
    expect(shouldDowngradeHeavy(u, NOW, 30)).toBe(false);
    expect(formatPaceNote(u, NOW)).toBe("Pace: 1.0x sustainable (on track)");
  });

  it("dispatches to a fully reset pool ahead of an on-pace pool with 40% short-window headroom", () => {
    const reset = usage("claude", [win("seven_day", 5, -5 * MIN, 10080), win("five_hour", 2, -2 * MIN, 300)]);
    const onPace = usage("codex", [win("secondary", 50, 3.5 * DAY, 10080), win("primary", 40, 2 * HR, 300)]);
    const decision = decideDispatch({
      now: NOW, slots: [], usage: [onPace, reset],
      request: { brief: "Review the changes", idea: "i1", label: "review" },
    });

    expect(evaluateUsage(onPace, NOW).score).toBeCloseTo(1.02);
    expect(decision).toMatchObject({ action: "new-slot", kind: "claude" });
  });

  it("aligns resetsAt === now boundary with server/usage.ts headroomOf (live at >= now, reset at < now)", () => {
    const atBoundary = [win("seven_day", 5, 0, 10080), win("five_hour", 80, 2 * HR, 300)];
    expect(headroomOf(atBoundary, NOW)).toBe(5);
    const evBoundary = evaluateUsage(usage("claude", atBoundary), NOW);
    expect(evBoundary.underFloor).toBe(true);
    expect(evBoundary.tightestRemaining).toBeCloseTo(0.05, 6);

    const pastBoundary = [win("seven_day", 5, -1, 10080), win("five_hour", 80, 2 * HR, 300)];
    expect(headroomOf([win("seven_day", 5, -1, 10080)], NOW)).toBe(100);
    const evPast = evaluateUsage(usage("claude", pastBoundary), NOW);
    expect(evPast.underFloor).toBe(false);
    expect(evPast.longRemaining).toBe(1);
    expect(evPast.longPace).toBe(1);
  });
});

describe("Finding 3: isShortWindow secondary fallback with null windowMinutes", () => {
  it("treats secondary with null windowMinutes as a long window while respecting explicit windowMinutes", () => {
    expect(isShortWindow(win("secondary", 50, DAY, null))).toBe(false);
    expect(isShortWindow(win("SECONDARY", 50, DAY, null))).toBe(false);
    expect(isShortWindow(win("primary", 50, HR, null))).toBe(true);
    expect(isShortWindow(win("secondary", 50, HR, 300))).toBe(true);

    const codex = usage("codex", [win("primary", 80, 3 * HR, 300), win("secondary", 20, 1 * HR, null)]);
    const ev = evaluateUsage(codex, NOW);
    expect(ev.longRemaining).toBeCloseTo(0.2, 6);
    expect(ev.shortRemaining).toBeCloseTo(0.8, 6);
    // Without windowMinutes, pace falls back to remaining fraction (0.2 < 1.0), so verify bucketing cleanly.
    const longWithMinutes = usage("codex", [win("primary", 80, 3 * HR, 300), win("secondary", 20, 1 * HR, 10080)]);
    expect(shouldDowngradeHeavy(longWithMinutes, NOW, 30)).toBe(false);
  });
});

describe("Finding 4: #85 shortFactor throttle below 35% stays monotonic", () => {
  it("applies clamp(min(pace(5h), r_5h / 0.35), 0.1, 1) below 35% and stays monotonic as remaining drops", () => {
    const evalAt = (remPct: number) =>
      evaluateUsage(
        usage("claude", [win("seven_day", 60, 3.5 * DAY, 10080), win("five_hour", remPct, 4 * HR, 300)]),
        NOW,
      ).shortFactor;

    const at35 = evalAt(35);
    const at34_9 = evalAt(34.9);
    const at34 = evalAt(34);
    const at25 = evalAt(25);
    const at20 = evalAt(20);
    const at10 = evalAt(10);

    expect(at35).toBe(1);
    expect(at34_9).toBeCloseTo(0.349 / 0.8, 6);
    expect(at34).toBeCloseTo(0.34 / 0.8, 6);
    expect(at34).toBeLessThan(at35);
    expect(at25).toBeLessThan(at34);
    expect(at20).toBeLessThan(at25);
    expect(at10).toBeLessThan(at20);
  });
});

describe("Additional coverage requested by PR #86 review", () => {
  it("overrides warm follow-up reuse-chat when multi-window slot has healthy 7d but <10% on 5h", () => {
    const claudeLow5h = usage("claude", [win("seven_day", 70, 3 * DAY, 10080), win("five_hour", 8, 2 * HR, 300)]);
    const codexHealthy = usage("codex", [win("primary", 60, 4 * DAY, 10080)]);

    const warmSlot: DispatchSlot = {
      pane: "w1:p1",
      state: "idle",
      idleSince: NOW - 2 * MIN,
      kind: "claude",
      model: "sonnet",
      lastTask: { id: "t1", label: "prev", idea: "i1" },
      sessionId: "sess-1",
    };

    const d = decideDispatch({
      slots: [warmSlot],
      usage: [claudeLow5h, codexHealthy],
      now: NOW,
      defaults: DEFAULTS,
      request: { brief: "Continue work", idea: "i1", label: "cont", followUp: { pane: "w1:p1" } },
    });
    expect(d.action).not.toBe("reuse-chat");
    expect(d).toMatchObject({ kind: "codex" });
  });

  it("downgrades heavy tier when 5h < 30% even if pace(5h) >= 1.0", () => {
    // 20% left resetting in 15m => pace = 0.20 / (15/300) = 4.0 >= 1.0, yet still a short window < 30%.
    const fastResetLow5h = usage("claude", [
      win("seven_day", 80, 4 * DAY, 10080),
      win("five_hour", 20, 15 * MIN, 300),
    ]);
    expect(shouldDowngradeHeavy(fastResetLow5h, NOW, 30)).toBe(true);
  });

  it("returns null from formatPaceNote for stale or unknown usage and on-track text for 0.8 <= pace < 1.5", () => {
    const staleUsage = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)], { stale: true });
    const unknownUsage = usage("codex", [], { headroom: null });
    expect(formatPaceNote(staleUsage, NOW)).toBeNull();
    expect(formatPaceNote(unknownUsage, NOW)).toBeNull();

    const pace08 = usage("codex", [win("primary", 40, 3.5 * DAY, 10080)]); // 0.4 / 0.5 = 0.8x
    const pace10 = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)]); // 0.5 / 0.5 = 1.0x
    const pace14 = usage("codex", [win("primary", 70, 3.5 * DAY, 10080)]); // 0.7 / 0.5 = 1.4x
    expect(formatPaceNote(pace08, NOW)).toBe("Pace: 0.8x sustainable (on track)");
    expect(formatPaceNote(pace10, NOW)).toBe("Pace: 1.0x sustainable (on track)");
    expect(formatPaceNote(pace14, NOW)).toBe("Pace: 1.4x sustainable (on track)");
  });
});
