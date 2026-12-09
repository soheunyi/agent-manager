// Regression tests for PR #86 round-3 review findings:
// 1. Automatic dispatch scores the quota pool of the candidate's resolved tier/model.
// 2. Undated usage readings (updatedAt: null) stay unknown and defer independent reviews.
// 3. Short-window throttling is independent of provider bucket order (most restrictive factor wins).
// 4. formatPaceNote distinguishes unmeasured fallback headroom from measured pace.
// 5. coordinator.md matches dispatch safety-floor fallback, short-window bonus, and heavyMinHeadroom.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideDispatch, DispatchError, type DispatchSlot, type ExecutorDefaults } from "../server/dispatch.ts";
import { headroomOf, parseAgyUsage, readClaudeUsage } from "../server/usage.ts";
import { evaluateUsage, formatPaceNote, shouldDowngradeHeavy } from "../shared/usageScore.ts";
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
  opts?: { updatedAt?: number | null; stale?: boolean; authError?: string | null; headroom?: number | null },
): ProviderUsage {
  const updatedAt = opts?.updatedAt !== undefined ? opts.updatedAt : NOW - 10_000;
  const stale = opts?.stale ?? false;
  const headroom =
    opts?.headroom !== undefined
      ? opts.headroom
      : updatedAt === null || stale
        ? null
        : headroomOf(windows, NOW);
  return {
    provider,
    plan: "pro",
    windows,
    updatedAt,
    stale,
    headroom,
    note: null,
    authError: opts?.authError ?? null,
  };
}

describe("Finding 1: automatic dispatch scores the quota pool of the model that will launch", () => {
  const nonGeminiDefaults: ExecutorDefaults = {
    light: {
      codex: { model: "gpt-6.2-sol", effort: "medium" },
      claude: { model: "sonnet", effort: "high" },
      agy: { model: "claude-opus-5-5-high" },
    },
    heavy: {
      codex: { model: "gpt-6.2-astra", effort: "high" },
      claude: { model: "opus", effort: "high" },
      agy: { model: "claude-opus-5-5-high" },
    },
    heavyMinHeadroom: 30,
  };

  it("picks codex instead of launching a configured non-Gemini agy model into an exhausted other:* pool", () => {
    const agy = usage("agy", [
      win("gemini:weekly", 12, 1 * HR, 10080),
      win("gemini:five_hour", 90, 4 * HR, 300),
      win("other:weekly", 0, 1 * HR, 10080),
      win("other:five_hour", 0, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 70, 150 * HR, 10080)]);

    const d = decideDispatch({
      slots: [],
      usage: [agy, codex],
      now: NOW,
      defaults: nonGeminiDefaults,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });

    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-sol" });
  });

  it("scores the downgraded light model pool when a heavy request downgrades agy from Gemini to non-Gemini", () => {
    const splitPoolDefaults: ExecutorDefaults = {
      light: {
        codex: { model: "gpt-6.2-sol", effort: "medium" },
        agy: { model: "claude-sonnet-4-6" },
      },
      heavy: {
        codex: { model: "gpt-6.2-astra", effort: "high" },
        agy: { model: "gemini-4-neon-high" },
      },
      heavyMinHeadroom: 30,
    };
    // Gemini is 20% left resetting in 6d (behind pace, so heavy downgrades to light -> claude-sonnet-4-6),
    // while other:* is 0% (exhausted). Codex is healthy at 70% resetting in 150h.
    const agy = usage("agy", [
      win("gemini:weekly", 20, 6 * DAY, 10080),
      win("gemini:five_hour", 80, 4 * HR, 300),
      win("other:weekly", 0, 1 * HR, 10080),
      win("other:five_hour", 0, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 70, 150 * HR, 10080)]);

    const d = decideDispatch({
      slots: [],
      usage: [agy, codex],
      now: NOW,
      defaults: splitPoolDefaults,
      request: { brief: "Design change", idea: "i1", label: "arch", tier: "heavy", tierReason: "multi-module" },
    });

    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-astra", tier: "heavy" });
  });

  it("overrides explicit kind: agy with no model when its non-Gemini default pool is exhausted", () => {
    const agy = usage("agy", [
      win("gemini:weekly", 80, 3 * DAY, 10080),
      win("gemini:five_hour", 90, 4 * HR, 300),
      win("other:weekly", 0, 3 * DAY, 10080),
      win("other:five_hour", 0, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 70, 150 * HR, 10080)]);

    const d = decideDispatch({
      slots: [],
      usage: [agy, codex],
      now: NOW,
      defaults: nonGeminiDefaults,
      request: { brief: "Implement fix", idea: "i1", label: "impl", kind: "agy" },
    });

    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-sol" });
  });

  it("selects agy with a non-Gemini default when other:* has expiring surplus even if Gemini is 0%", () => {
    const agy = usage("agy", [
      win("gemini:weekly", 0, 3 * DAY, 10080),
      win("gemini:five_hour", 0, 4 * HR, 300),
      win("other:weekly", 12, 1 * HR, 10080),
      win("other:five_hour", 90, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 70, 150 * HR, 10080)]);

    const d = decideDispatch({
      slots: [],
      usage: [agy, codex],
      now: NOW,
      defaults: nonGeminiDefaults,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });

    expect(d).toMatchObject({ action: "new-slot", kind: "agy", model: "claude-opus-5-5-high" });
  });
});

describe("Finding 2: undated usage readings stay unknown and defer independent reviews", () => {
  it("defers a codex-authored review when Claude status-line file has windows but no updatedAt and agy is unavailable", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-undated-"));
    try {
      const file = path.join(dir, "claude.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          rate_limits: {
            five_hour: { used_percentage: 20, resets_at: Math.floor((NOW + 4 * HR) / 1000) },
            seven_day: { used_percentage: 30, resets_at: Math.floor((NOW + 3 * DAY) / 1000) },
          },
        }),
      );

      const claude = readClaudeUsage(file, NOW);
      expect(claude.updatedAt).toBeNull();
      expect(claude.headroom).toBeNull();
      expect(claude.stale).toBe(false);
      expect(claude.windows).toHaveLength(2);

      const ev = evaluateUsage(claude, NOW);
      expect(ev.known).toBe(false);
      expect(formatPaceNote(claude, NOW)).toBeNull();
      expect(shouldDowngradeHeavy(claude, NOW, 30)).toBe(false);

      const agyUnavailable = usage("agy", [], { updatedAt: null, headroom: null });
      const codexHealthy = usage("codex", [win("primary", 80, 4 * DAY, 10080)]);
      const freeSlot: DispatchSlot = { pane: "w1:p2", kind: "codex", state: "idle", idleSince: NOW - 60_000, turnEnded: true };

      let caught: unknown;
      try {
        decideDispatch({
          slots: [freeSlot],
          usage: [claude, agyUnavailable, codexHealthy],
          now: NOW,
          request: {
            brief: "Independent review",
            idea: "root",
            label: "review-pr-86",
            reviewAuthor: "codex",
          },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DispatchError);
      expect((caught as DispatchError).code).toBe("review_deferred");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Finding 3: throttling is independent of provider bucket order", () => {
  function agyFromGroups(groups: unknown[]): ProviderUsage {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups } },
    });
    const parsed = parseAgyUsage(raw, NOW);
    return {
      provider: "agy",
      plan: "pro",
      windows: parsed.windows,
      updatedAt: parsed.updatedAt,
      stale: false,
      headroom: headroomOf(
        parsed.windows.filter((w) => w.name.startsWith("gemini:")),
        NOW,
      ),
      note: parsed.note,
      authError: parsed.authError,
    };
  }

  it("produces identical score and dispatch decision for both orders of equal-remaining 5h groups", () => {
    const reset15m = new Date(NOW + 15 * MIN).toISOString();
    const reset5h = new Date(NOW + 5 * HR).toISOString();
    const reset3_5d = new Date(NOW + 3.5 * DAY).toISOString();

    const fastGroup = {
      name: "Claude models",
      buckets: [
        { id: "claude-weekly", window: "weekly", remaining_fraction: 0.6, reset_time: reset3_5d },
        { id: "claude-5h", window: "5h", remaining_fraction: 0.2, reset_time: reset15m },
      ],
    };
    const slowGroup = {
      name: "GPT models",
      buckets: [
        { id: "gpt-weekly", window: "weekly", remaining_fraction: 0.6, reset_time: reset3_5d },
        { id: "gpt-5h", window: "5h", remaining_fraction: 0.2, reset_time: reset5h },
      ],
    };

    const agyFastFirst = agyFromGroups([fastGroup, slowGroup]);
    const agySlowFirst = agyFromGroups([slowGroup, fastGroup]);

    const evFastFirst = evaluateUsage(agyFastFirst, NOW, "claude-opus-5-5-high");
    const evSlowFirst = evaluateUsage(agySlowFirst, NOW, "claude-opus-5-5-high");

    expect(evFastFirst.shortFactor).toBeCloseTo(evSlowFirst.shortFactor, 12);
    expect(evFastFirst.score).toBeCloseTo(evSlowFirst.score, 12);
    expect(evFastFirst.score).toBeCloseTo(0.429, 3);
    expect(evSlowFirst.score).toBeCloseTo(0.429, 3);

    // Against a provider scoring 1.0, both orders must consistently pick codex.
    const codex = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)]);
    expect(evaluateUsage(codex, NOW).score).toBeCloseTo(1.0, 6);

    const defaults: ExecutorDefaults = {
      light: {
        codex: { model: "gpt-6.2-sol" },
        agy: { model: "claude-opus-5-5-high" },
      },
    };
    const req = { brief: "Implement fix", idea: "i1", label: "impl" };

    const dFastFirst = decideDispatch({ slots: [], usage: [agyFastFirst, codex], now: NOW, defaults, request: req });
    const dSlowFirst = decideDispatch({ slots: [], usage: [agySlowFirst, codex], now: NOW, defaults, request: req });

    expect(dFastFirst).toMatchObject({ action: "new-slot", kind: "codex" });
    expect(dSlowFirst).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("applies the most restrictive throttle even when the tighter remaining % resets sooner", () => {
    const agyOrderA = usage("agy", [
      win("other:weekly", 60, 3.5 * DAY, 10080),
      win("other:five_hour", 20, 15 * MIN, 300),
      win("other:five_hour", 22, 5 * HR, 300),
    ]);
    const agyOrderB = usage("agy", [
      win("other:weekly", 60, 3.5 * DAY, 10080),
      win("other:five_hour", 22, 5 * HR, 300),
      win("other:five_hour", 20, 15 * MIN, 300),
    ]);

    const evA = evaluateUsage(agyOrderA, NOW, "claude-opus-5-5-high");
    const evB = evaluateUsage(agyOrderB, NOW, "claude-opus-5-5-high");
    expect(evA.shortFactor).toBeCloseTo(evB.shortFactor, 12);
    expect(evA.shortFactor).toBeLessThan(0.5);
    expect(evA.score).toBeCloseTo(evB.score, 12);
  });
});

describe("Finding 4: formatPaceNote distinguishes unmeasured fallback headroom from measured pace", () => {
  it("does not display sustainable pace or conserve advice when weekly reset time is unknown", () => {
    const unknownReset = usage("codex", [win("primary", 50, null, 10080)]);
    const note = formatPaceNote(unknownReset, NOW);
    expect(note).toBe("Pace unavailable (50% left)");
    expect(note).not.toContain("0.5x");
    expect(note).not.toContain("sustainable");
    expect(note).not.toContain("behind budget");
    expect(note).not.toContain("conserve");
  });

  it("does not display sustainable pace or conserve advice when window length is missing", () => {
    const unknownWindowLen = usage("codex", [win("secondary", 50, 3 * DAY, null)]);
    const note = formatPaceNote(unknownWindowLen, NOW);
    expect(note).toBe("Pace unavailable (50% left)");
    expect(note).not.toContain("0.5x");
    expect(note).not.toContain("sustainable");
    expect(note).not.toContain("behind budget");
  });

  it("does not display sustainable pace when only raw fallback headroom is present", () => {
    const fallbackOnly = usage("codex", [], { headroom: 50 });
    const note = formatPaceNote(fallbackOnly, NOW);
    expect(note).toBe("Pace unavailable (50% left)");
    expect(note).not.toContain("sustainable");
  });

  it("still reports 5h throttling without fabricating a weekly pace when weekly reset is unknown", () => {
    const unmeasuredWeeklyThrottled5h = usage("claude", [
      win("seven_day", 50, null, 10080),
      win("five_hour", 20, 4 * HR, 300),
    ]);
    const note = formatPaceNote(unmeasuredWeeklyThrottled5h, NOW);
    expect(note).toBe("Pace unavailable (50% left) · 5h throttled (20% left)");
    expect(note).not.toContain("0.5x");
  });

  it("still reports safety floor violation even when reset timing is unknown", () => {
    const lowUnknownReset = usage("codex", [win("primary", 5, null, 10080)]);
    expect(formatPaceNote(lowUnknownReset, NOW)).toBe("Below safety floor (avoid dispatch)");
  });
});

describe("Finding 5: coordinator.md matches dispatch behavior", () => {
  it("documents all-under-floor fallback, short-window score bonus, configurable heavyMinHeadroom, and stays under 24KB", () => {
    const guidePath = path.resolve("plugin/skills/agent-manager/coordinator.md");
    const text = fs.readFileSync(guidePath, "utf8");
    const bytes = Buffer.byteLength(text, "utf8");

    expect(bytes).toBeLessThanOrEqual(24_000);
    expect(text).not.toContain("blocks dispatch");
    expect(text).toMatch(/highest tightest remaining percentage/i);
    expect(text).toContain("+ 0.05 * r_5h");
    expect(text).toContain("heavyMinHeadroom");
    expect(text).toMatch(/default `?30%`?/i);
  });
});
