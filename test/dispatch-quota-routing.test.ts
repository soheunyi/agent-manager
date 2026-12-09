import { expect, it } from "vitest";
import { decideDispatch, DEFAULT_AGY_MODEL, workerLaunchArgs, type DispatchSlot } from "../server/dispatch.ts";
import { parseAgyUsage } from "../server/usage.ts";
import type { ProviderUsage, UsageWindow } from "../shared/types.ts";
import { evaluateUsage } from "../shared/usageScore.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const WEEK_HOURS = 7 * 24;
const OTHER_MODEL = "claude-opus-5-5-high";
const request = { brief: "Continue implementation", idea: "routing", label: "worker" };
const warmSlot: DispatchSlot = {
  pane: "w1:p1", state: "idle", idleSince: NOW - 60_000, kind: "agy", model: OTHER_MODEL,
};

function weekly(name: string, leftPercent: number, hoursToReset = WEEK_HOURS): UsageWindow {
  return { name, usedPercent: 100 - leftPercent, resetsAt: NOW + hoursToReset * HOUR, windowMinutes: WEEK_HOURS * 60 };
}

function usage(provider: ProviderUsage["provider"], ...windows: UsageWindow[]): ProviderUsage {
  return { provider, windows, plan: null, updatedAt: NOW, stale: false, headroom: null, note: null, authError: null };
}

it.each([
  { geminiLeft: 0, action: "reuse-chat", model: OTHER_MODEL },
  { geminiLeft: 10, action: "fresh-session", model: DEFAULT_AGY_MODEL },
])("weighs a warm 9% pool against fresh pools with 5%, 2%, and $geminiLeft%", ({ geminiLeft, action, model }) => {
  const decision = decideDispatch({
    now: NOW, slots: [warmSlot], request: { ...request, followUp: warmSlot.pane },
    defaults: { light: { agy: { model: DEFAULT_AGY_MODEL } } },
    usage: [
      usage("agy", weekly("other:weekly", 9), weekly("gemini:weekly", geminiLeft)),
      usage("codex", weekly("secondary", 5)),
      usage("claude", weekly("seven_day", 2)),
    ],
  });
  expect(decision).toMatchObject({ action, kind: "agy", pane: warmSlot.pane, model });
});

it("launches the scored Gemini default when a Claude override lands on a warm non-Gemini pane", () => {
  const decision = decideDispatch({
    now: NOW, slots: [warmSlot], request: { ...request, followUp: warmSlot.pane, kind: "claude" },
    usage: [
      usage("claude", weekly("seven_day", 2)),
      usage("agy", weekly("gemini:weekly", 10, 1), weekly("other:weekly", 11)),
      usage("codex", weekly("secondary", 100)),
    ],
  });
  expect(decision).toMatchObject({ action: "fresh-session", kind: "agy", pane: warmSlot.pane });
  if (decision.action !== "fresh-session") throw new Error("expected fresh session");
  expect(workerLaunchArgs(decision.kind, decision.model)).toContain(DEFAULT_AGY_MODEL);
});

it("routes to the live 16.8x weekly pool even when another non-Gemini group has expired", () => {
  const group = (name: string, remaining: number, hours: number) => ({
    name, buckets: [{ window: "weekly", remaining_fraction: remaining, reset_time: new Date(NOW + hours * HOUR).toISOString() }],
  });
  const groups = [group("Claude", 0, -1), group("GPT", 0.1, 1)];
  const parsed = parseAgyUsage(JSON.stringify({ command: { data: { groups } } }), NOW);
  const agy = usage("agy", ...parsed.windows);
  const codex = usage("codex", weekly("secondary", 50, WEEK_HOURS / 4));
  const decision = decideDispatch({
    now: NOW, slots: [], request, usage: [codex, agy], defaults: { light: { agy: { model: OTHER_MODEL } } },
  });
  expect(decision).toMatchObject({ action: "new-slot", kind: "agy", model: OTHER_MODEL });
  expect(evaluateUsage(agy, NOW, OTHER_MODEL).score).toBeCloseTo(16.8);
  expect(evaluateUsage(codex, NOW).score).toBe(2);
});
