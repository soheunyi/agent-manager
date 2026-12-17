// Model-aware usage pool selection for Antigravity and kind+model honor in op:"dispatch".

import { describe, expect, it } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import {
  decideDispatch,
  type DispatchRequest,
  type DispatchSlot,
  type ExecutorDefaults,
} from "../server/dispatch.ts";
import { Registry } from "../server/registry.ts";
import type { ProviderUsage, UsageWindow, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

const NOW = 1_800_000_000_000;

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

function usageOf(
  provider: ProviderUsage["provider"],
  headroom: number | null,
  extraWindows: UsageWindow[] = [],
): ProviderUsage {
  const baseWindows: UsageWindow[] =
    headroom === null
      ? []
      : [
          {
            name: provider === "agy" ? "gemini:weekly" : "five_hour",
            usedPercent: 100 - headroom,
            resetsAt: NOW + 3600_000,
            windowMinutes: provider === "agy" ? 10080 : 300,
          },
        ];
  return {
    provider,
    plan: "pro",
    windows: [...baseWindows, ...extraWindows],
    updatedAt: NOW - 10_000,
    stale: false,
    headroom,
    note: null,
    authError: null,
  };
}

function agyWithOtherPool(geminiHeadroom: number, otherHeadroom: number | null): ProviderUsage {
  const otherWindows: UsageWindow[] =
    otherHeadroom === null
      ? []
      : [
          { name: "other:weekly", usedPercent: 100 - otherHeadroom, resetsAt: null, windowMinutes: 10080 },
          { name: "other:five_hour", usedPercent: 0, resetsAt: null, windowMinutes: 300 },
        ];
  return usageOf("agy", geminiHeadroom, otherWindows);
}

function makeActionCtx(
  usage: ProviderUsage[],
  defaults: ExecutorDefaults = DEFAULTS,
): { ctx: ActionContext; captured: DispatchRequest[] } {
  const reg = new Registry(":memory:");
  const orch = herdrView("w1:p1", "codex", "sess-orch");
  const rows = reg.reconcile([orch], NOW, true);
  const wsRow = reg.createWorkstream("am", null, NOW);
  const orchId = rows.get(orch.key)!.id;
  reg.setCoordinator(wsRow.id, orchId);
  const agents = [{ ...orch, id: orchId }];
  const wsv: WorkstreamView = { id: wsRow.id, name: "am", mainId: null, threadIds: [], coordinatorId: orchId };
  const captured: DispatchRequest[] = [];
  const ctx: ActionContext = {
    registry: reg,
    agents,
    parentOf: new Map(),
    prompt: async () => undefined,
    now: () => NOW,
    workstreams: [wsv],
    tierDefaultsConfigured: true,
    dispatchWorker: async ({ request }) => {
      captured.push(request);
      const d = decideDispatch({ slots: [], request, usage, now: NOW, defaults });
      if (d.action === "queue") {
        return { queued: true, position: 1, id: "q-1", reason: d.reason };
      }
      return {
        decision: d.action,
        pane: "w1:pw1",
        kind: d.kind,
        model: d.model,
        idea: request.idea,
        label: request.label,
        ...(d.tier ? { tier: d.tier } : {}),
        ...(d.tierDowngraded ? { tierDowngraded: true } : {}),
      };
    },
  };
  return { ctx, captured };
}

describe("dispatch model-aware headroom and kind+model rule", () => {
  it("a. keeps agy + non-Gemini model when Gemini headroom is 5 and other-pool headroom is 100", async () => {
    const usage = [usageOf("claude", 13), usageOf("codex", 60), agyWithOtherPool(5, 100)];
    const d = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage,
      request: { brief: "Review diff", idea: "idea-1", label: "reviewer", kind: "agy", model: "claude-opus-5-5-high" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "agy", model: "claude-opus-5-5-high" });

    const { ctx, captured } = makeActionCtx(usage);
    const res = await ideaAction(ctx, {
      actor: "w1:p1",
      op: "dispatch",
      label: "reviewer",
      brief: "Review diff",
      kind: "agy",
      model: "claude-opus-5-5-high",
    });
    expect(captured[0]?.model).toBe("claude-opus-5-5-high");
    expect(res).toMatchObject({ decision: "new-slot", kind: "agy", model: "claude-opus-5-5-high" });
    expect(res).not.toHaveProperty("modelIgnored");
  });

  it("b. overrides agy + Gemini model when Gemini headroom is 5 and drops the model", () => {
    const usage = [usageOf("claude", 13), usageOf("codex", 60), agyWithOtherPool(5, 100)];
    const d = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage,
      request: { brief: "Review diff", idea: "idea-1", label: "reviewer", kind: "agy", model: "gemini-4-neon-high" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-sol" });
  });

  it("c. ignores model and returns modelIgnored when kind is omitted", async () => {
    const usage = [usageOf("claude", 13), usageOf("codex", 60), agyWithOtherPool(5, 100)];
    const { ctx, captured } = makeActionCtx(usage);
    const res = await ideaAction(ctx, {
      actor: "w1:p1",
      op: "dispatch",
      label: "reviewer",
      brief: "Review diff",
      model: "claude-opus-5-5-high",
    });
    expect(captured[0]?.model).toBeNull();
    expect(res).toMatchObject({
      decision: "new-slot",
      kind: "codex",
      model: "gpt-6.2-sol",
      modelIgnored: "claude-opus-5-5-high",
    });
  });

  it("d. still downgrades heavy tier when no model is named and Claude headroom 13 < floor 30", () => {
    const usage = [usageOf("claude", 13), usageOf("codex", 10), agyWithOtherPool(5, 100)];
    const d = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage,
      request: {
        brief: "Hard refactor",
        idea: "idea-1",
        label: "architect",
        kind: "claude",
        tier: "heavy",
        tierReason: "cross-module design",
      },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "claude", model: "sonnet", tier: "light", tierDowngraded: true });
  });

  it("uses other-pool headroom in resolveTier and keeps explicit model when downgraded", () => {
    const staysHeavy = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage: [usageOf("claude", 13), usageOf("codex", 60), agyWithOtherPool(5, 100)],
      request: {
        brief: "Hard review",
        idea: "idea-1",
        label: "reviewer",
        kind: "agy",
        model: "claude-opus-5-5-high",
        tier: "heavy",
        tierReason: "security review",
      },
    });
    expect(staysHeavy).toMatchObject({ kind: "agy", model: "claude-opus-5-5-high", tier: "heavy" });
    expect(staysHeavy).not.toHaveProperty("tierDowngraded");

    const downgradedOther = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage: [usageOf("claude", 13), usageOf("codex", 60), agyWithOtherPool(100, 20)],
      request: {
        brief: "Hard review",
        idea: "idea-1",
        label: "reviewer",
        kind: "agy",
        model: "claude-opus-5-5-high",
        tier: "heavy",
        tierReason: "security review",
      },
    });
    expect(downgradedOther).toMatchObject({
      kind: "agy",
      model: "claude-opus-5-5-high",
      tier: "light",
      tierDowngraded: true,
    });
  });

  it("overrides agy + non-Gemini model when other-pool headroom is under 10%", () => {
    const d = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage: [usageOf("claude", 50), usageOf("codex", 60), agyWithOtherPool(80, 5)],
      request: { brief: "Review diff", idea: "idea-1", label: "reviewer", kind: "agy", model: "claude-opus-5-5-high" },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "codex", model: "gpt-6.2-sol" });
  });

  it("treats missing other:* windows as unknown headroom (null) for non-Gemini agy models", () => {
    const d = decideDispatch({
      slots: [],
      now: NOW,
      defaults: DEFAULTS,
      usage: [usageOf("claude", 50), usageOf("codex", 60), agyWithOtherPool(5, null)],
      request: {
        brief: "Review diff",
        idea: "idea-1",
        label: "reviewer",
        kind: "agy",
        model: "claude-opus-5-5-high",
        tier: "heavy",
        tierReason: "complex check",
      },
    });
    expect(d).toMatchObject({ action: "new-slot", kind: "agy", model: "claude-opus-5-5-high", tier: "heavy" });
    expect(d).not.toHaveProperty("tierDowngraded");
  });

  it("uses model-aware headroom for warm follow-up under-10% checks", () => {
    const usage = [usageOf("claude", 13), usageOf("codex", 60), agyWithOtherPool(5, 100)];
    const warmOtherSlot: DispatchSlot = {
      pane: "w1:pw1",
      state: "idle",
      idleSince: NOW - 60_000,
      kind: "agy",
      launchArgs: ["--model", "claude-opus-5-5-high", "--mode", "accept-edits"],
      lastTask: { id: "t1", label: "reviewer", idea: "idea-1" },
      sessionId: "sess-1",
    };
    const reuseOther = decideDispatch({
      slots: [warmOtherSlot],
      now: NOW,
      defaults: DEFAULTS,
      usage,
      request: {
        brief: "Check one more file",
        idea: "idea-1",
        label: "reviewer",
        followUp: "reviewer",
        kind: "agy",
        model: "claude-opus-5-5-high",
      },
    });
    expect(reuseOther).toMatchObject({ action: "reuse-chat", pane: "w1:pw1", kind: "agy", model: "claude-opus-5-5-high" });

    const warmGeminiSlot: DispatchSlot = {
      pane: "w1:pw2",
      state: "idle",
      idleSince: NOW - 60_000,
      kind: "agy",
      launchArgs: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
      lastTask: { id: "t2", label: "builder", idea: "idea-1" },
      sessionId: "sess-2",
    };
    const overrideGemini = decideDispatch({
      slots: [warmGeminiSlot],
      now: NOW,
      defaults: DEFAULTS,
      usage,
      request: {
        brief: "Continue",
        idea: "idea-1",
        label: "builder",
        followUp: "builder",
        kind: "agy",
        model: "gemini-4-hydrogen-high",
      },
    });
    expect(overrideGemini).toMatchObject({ action: "fresh-session", pane: "w1:pw2", kind: "codex", model: "gpt-6.2-sol" });
  });
});
