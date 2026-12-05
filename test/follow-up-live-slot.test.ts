// A follow-up to a reused pane must hand off from the worker that is live there, not from a stopped
// earlier worker in the same pane. Live: followUp "w8:pK" got a handoff from "identity-link-fix"
// (stopped) instead of "mindmap-view" (the codex worker still in the pane).

import { describe, expect, it } from "vitest";
import { decideDispatch, type DispatchDecision, type DispatchSlot } from "../server/dispatch.ts";
import type { ProviderUsage } from "../shared/types.ts";

const NOW = 1_800_000_000_000;

function usageOf(provider: ProviderUsage["provider"], headroom: number): ProviderUsage {
  return { provider, plan: "pro", windows: [], updatedAt: NOW - 1000, stale: false, headroom, note: null, authError: null };
}

const stoppedEarlier: DispatchSlot = {
  pane: "w1:pk",
  state: "stopped",
  idleSince: null,
  kind: "agy",
  model: null,
  lastTask: { id: "t0", label: "identity-link-fix", idea: "idea-0", summary: "old summary" },
  sessionId: "agy-sess",
  agentId: "agent-agy",
};
const liveWorker: DispatchSlot = {
  pane: "w1:pk",
  state: "idle",
  idleSince: NOW - 60 * 60_000,
  kind: "codex",
  model: null,
  lastTask: { id: "t1", label: "mindmap-view", idea: "idea-1", summary: "built the radial map" },
  sessionId: "codex-sess",
  agentId: "agent-codex",
};
const usage = [usageOf("agy", 80), usageOf("codex", 60)];

// Only the start-fresh decisions carry a handoff, so narrow before reading it.
function handoffOf(d: DispatchDecision): string | undefined {
  return "handoff" in d ? d.handoff : undefined;
}

describe("follow-up to a reused pane", () => {
  it("hands off from the live worker when followUp names the pane", () => {
    const d = decideDispatch({
      slots: [stoppedEarlier, liveWorker],
      request: { brief: "Next step", idea: "idea-1", label: "mindmap-view", followUp: "w1:pk" },
      usage,
      now: NOW,
    });
    expect(handoffOf(d)).toContain('label "mindmap-view"');
    expect(handoffOf(d)).toContain("built the radial map");
    expect(handoffOf(d)).not.toContain("identity-link-fix");
  });

  it("still hands off from a stopped worker when it is the only one in the pane", () => {
    const d = decideDispatch({
      slots: [stoppedEarlier],
      request: { brief: "Next step", idea: "idea-0", label: "identity-link-fix", followUp: "w1:pk" },
      usage,
      now: NOW,
    });
    expect(handoffOf(d)).toContain('label "identity-link-fix"');
  });
});
