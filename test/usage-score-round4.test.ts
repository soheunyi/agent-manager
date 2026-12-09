// Regression tests for PR #86 round-4 review findings:
// 1. Warm follow-up never reuses a model whose own quota pool is exhausted (or mismatches the scored fallback default).
// 2. Short-only readings (five_hour without a long window) still apply the short-window throttle.
// 3. Short-window throttle matches issue #85's exact equation clamp(min(pace(5h), r_5h / 0.35), 0.1, 1) and coordinator.md.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decideDispatch, type DispatchSlot, type ExecutorDefaults } from "../server/dispatch.ts";
import { headroomOf, readClaudeUsage } from "../server/usage.ts";
import { evaluateUsage } from "../shared/usageScore.ts";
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
  opts?: { updatedAt?: number | null; stale?: boolean; authError?: string | null },
): ProviderUsage {
  const updatedAt = opts?.updatedAt !== undefined ? opts.updatedAt : NOW - 10_000;
  const stale = opts?.stale ?? false;
  return {
    provider,
    plan: "pro",
    windows,
    updatedAt,
    stale,
    headroom: updatedAt === null || stale ? null : headroomOf(windows, NOW),
    note: null,
    authError: opts?.authError ?? null,
  };
}

describe("Round 4 Finding 1: warm follow-up checks the actual warm model and pool before reuse", () => {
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

  it("does not reuse an exhausted warm Gemini chat when a Claude follow-up falls back to a healthy non-Gemini agy default", () => {
    const warmGeminiSlot: DispatchSlot = {
      pane: "w1:pw1",
      state: "idle",
      idleSince: NOW - 2 * MIN,
      kind: "agy",
      launchArgs: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
      lastTask: { id: "t1", label: "impl", idea: "i1" },
      sessionId: "sess-gemini",
      lastSummary: "Started implementation.",
    };

    const claude = usage("claude", [win("seven_day", 5, 3.5 * DAY, 10080), win("five_hour", 5, 4 * HR, 300)]);
    const agy = usage("agy", [
      win("gemini:weekly", 0, 3.5 * DAY, 10080),
      win("gemini:five_hour", 0, 4 * HR, 300),
      win("other:weekly", 80, 3.5 * DAY, 10080),
      win("other:five_hour", 80, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)]);

    const d = decideDispatch({
      slots: [warmGeminiSlot],
      usage: [claude, agy, codex],
      now: NOW,
      defaults: nonGeminiDefaults,
      request: {
        brief: "Continue implementation",
        idea: "i1",
        label: "impl",
        followUp: "impl",
        kind: "claude",
      },
    });

    expect(d.action).toBe("fresh-session");
    expect(d).toMatchObject({
      action: "fresh-session",
      pane: "w1:pw1",
      kind: "agy",
      model: "claude-opus-5-5-high",
    });
    if (d.action === "fresh-session") {
      expect(d.handoff).toContain("Started implementation.");
    }
  });

  it("starts a fresh Codex session when the warm Gemini chat is 0% and Codex beats the non-Gemini agy default", () => {
    const warmGeminiSlot: DispatchSlot = {
      pane: "w1:pw1",
      state: "idle",
      idleSince: NOW - 2 * MIN,
      kind: "agy",
      launchArgs: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
      lastTask: { id: "t1", label: "impl", idea: "i1" },
      sessionId: "sess-gemini",
    };

    const claude = usage("claude", [win("seven_day", 5, 3.5 * DAY, 10080), win("five_hour", 5, 4 * HR, 300)]);
    const agy = usage("agy", [
      win("gemini:weekly", 0, 3.5 * DAY, 10080),
      win("gemini:five_hour", 0, 4 * HR, 300),
      win("other:weekly", 30, 3.5 * DAY, 10080),
      win("other:five_hour", 80, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)]);

    const d = decideDispatch({
      slots: [warmGeminiSlot],
      usage: [claude, agy, codex],
      now: NOW,
      defaults: nonGeminiDefaults,
      request: {
        brief: "Continue implementation",
        idea: "i1",
        label: "impl",
        followUp: "impl",
        kind: "claude",
      },
    });

    expect(d).toMatchObject({
      action: "fresh-session",
      pane: "w1:pw1",
      kind: "codex",
      model: "gpt-6.2-sol",
    });
  });

  it("still reuses a healthy warm Gemini chat when no explicit provider is requested even with a non-Gemini agy default", () => {
    const warmGeminiSlot: DispatchSlot = {
      pane: "w1:pw1",
      state: "idle",
      idleSince: NOW - 2 * MIN,
      kind: "agy",
      launchArgs: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
      lastTask: { id: "t1", label: "impl", idea: "i1" },
      sessionId: "sess-gemini",
    };

    const agy = usage("agy", [
      win("gemini:weekly", 50, 3.5 * DAY, 10080),
      win("gemini:five_hour", 80, 4 * HR, 300),
      win("other:weekly", 80, 3.5 * DAY, 10080),
      win("other:five_hour", 80, 4 * HR, 300),
    ]);
    const codex = usage("codex", [win("primary", 50, 3.5 * DAY, 10080)]);

    const d = decideDispatch({
      slots: [warmGeminiSlot],
      usage: [agy, codex],
      now: NOW,
      defaults: nonGeminiDefaults,
      request: {
        brief: "Continue implementation",
        idea: "i1",
        label: "impl",
        followUp: "impl",
      },
    });

    expect(d).toMatchObject({
      action: "reuse-chat",
      pane: "w1:pw1",
      kind: "agy",
      model: "gemini-4-hydrogen-high",
    });
  });
});

describe("Round 4 Finding 2: short-only readings still apply the short-window throttle", () => {
  it("throttles a five_hour-only Claude reading (20% left, 5h to reset) to 0.05 and picks a 0.15 weekly pool", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-short-only-"));
    try {
      const file = path.join(dir, "claude.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          updatedAt: NOW - 10_000,
          rate_limits: {
            five_hour: { used_percentage: 80, resets_at: Math.floor((NOW + 5 * HR) / 1000) },
          },
        }),
      );

      const claudeShortOnly = readClaudeUsage(file, NOW);
      expect(claudeShortOnly.windows).toHaveLength(1);
      expect(claudeShortOnly.windows[0]?.name).toBe("five_hour");

      const evShortOnly = evaluateUsage(claudeShortOnly, NOW);
      expect(evShortOnly.underFloor).toBe(false);
      expect(evShortOnly.longPace).toBeCloseTo(0.2, 6);
      expect(evShortOnly.shortFactor).toBeCloseTo(0.2, 6);
      expect(evShortOnly.score).toBeCloseTo(0.05, 6);

      const codexWeekly = usage("codex", [win("primary", 15, 7 * DAY, 10080)]);
      const evWeekly = evaluateUsage(codexWeekly, NOW);
      expect(evWeekly.underFloor).toBe(false);
      expect(evWeekly.score).toBeCloseTo(0.15, 6);

      const d = decideDispatch({
        slots: [],
        usage: [claudeShortOnly, codexWeekly],
        now: NOW,
        request: { brief: "Implement fix", idea: "i1", label: "impl" },
      });

      expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Round 4 Finding 3: short-window throttle matches issue #85 formula and coordinator.md", () => {
  it("scores weekly pace 1 with 34% left over 5h at 0.357 and selects a provider scoring 0.70", () => {
    const claudeThrottled = usage("claude", [
      win("seven_day", 50, 3.5 * DAY, 10080), // pace = 0.5 / 0.5 = 1.0
      win("five_hour", 34, 5 * HR, 300), // r5 = 0.34, p5 = 0.34 -> f_5h = clamp(min(0.34, 0.34/0.35), 0.1, 1) = 0.34
    ]);
    const codexSteady = usage("codex", [
      win("primary", 35, 3.5 * DAY, 10080), // pace = 0.35 / 0.5 = 0.70
    ]);

    const evClaude = evaluateUsage(claudeThrottled, NOW);
    const evCodex = evaluateUsage(codexSteady, NOW);

    expect(evClaude.longPace).toBeCloseTo(1.0, 6);
    expect(evClaude.shortFactor).toBeCloseTo(0.34, 6);
    expect(evClaude.score).toBeCloseTo(0.357, 6);
    expect(evCodex.score).toBeCloseTo(0.7, 6);

    const d = decideDispatch({
      slots: [],
      usage: [claudeThrottled, codexSteady],
      now: NOW,
      request: { brief: "Implement fix", idea: "i1", label: "impl" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex" });
  });

  it("uses r_5h / 0.35 when it is tighter than pace(5h) and clamps at SHORT_THROTTLE_MIN = 0.1", () => {
    // r5 = 0.14, time_left = 1.5h of 5h (tau = 0.3) -> p5 = 0.14 / 0.3 = 0.4667, r5 / 0.35 = 0.40 -> min = 0.40.
    const ratioTighter = usage("claude", [
      win("seven_day", 50, 3.5 * DAY, 10080),
      win("five_hour", 14, 1.5 * HR, 300),
    ]);
    expect(evaluateUsage(ratioTighter, NOW).shortFactor).toBeCloseTo(0.4, 6);

    // r5 = 0.02, time_left = 5h -> p5 = 0.02, r5 / 0.35 = 0.057 -> clamped to 0.1.
    const clampedMin = usage("claude", [
      win("seven_day", 50, 3.5 * DAY, 10080),
      win("five_hour", 2, 5 * HR, 300),
    ]);
    expect(evaluateUsage(clampedMin, NOW).shortFactor).toBeCloseTo(0.1, 6);
  });

  it("documents the exact #85 throttle equation in coordinator.md", () => {
    const guide = fs.readFileSync(path.resolve("plugin/skills/agent-manager/coordinator.md"), "utf8");
    expect(guide).toContain("clamp(min(pace(5h), r_5h / 0.35), 0.1, 1)");
    expect(guide).not.toContain("smooth throttle");
  });
});
