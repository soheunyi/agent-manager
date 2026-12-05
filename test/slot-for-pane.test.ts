// A reused worker pane keeps stopped records of earlier workers. Restarting the pane must check the live
// occupant, not a stopped one: the live dispatch to w8:pK refused with "pane w8:pK runs codex, expected agy".

import { describe, expect, it } from "vitest";
import { DispatchCoordinator, slotForPane, type DispatchExecutor, type DispatchSlot, type VerifyOccupantInput } from "../server/dispatch.ts";
import type { ProviderUsage } from "../shared/types.ts";

const NOW = 1_800_000_000_000;

function usageOf(provider: ProviderUsage["provider"], headroom: number): ProviderUsage {
  return { provider, plan: "pro", windows: [], updatedAt: NOW - 1000, stale: false, headroom, note: null, authError: null };
}

const stoppedAgy: DispatchSlot = {
  pane: "w1:pk",
  state: "stopped",
  idleSince: null,
  kind: "agy",
  model: null,
  launchArgs: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
  lastTask: { id: "t0", label: "old-task", idea: "idea-1" },
  sessionId: "agy-sess",
  agentId: "agent-agy",
};
const liveCodex: DispatchSlot = {
  pane: "w1:pk",
  state: "idle",
  idleSince: NOW - 60 * 60_000,
  kind: "codex",
  model: null,
  lastTask: { id: "t1", label: "mindmap-view", idea: "idea-1" },
  sessionId: "codex-sess",
  agentId: "agent-codex",
};

describe("slotForPane", () => {
  it("prefers the live slot over stopped records in the same pane", () => {
    expect(slotForPane([stoppedAgy, liveCodex], "w1:pk")).toBe(liveCodex);
    expect(slotForPane([stoppedAgy], "w1:pk")).toBe(stoppedAgy);
    expect(slotForPane([liveCodex], "w9:p9")).toBeUndefined();
  });

  it("restarting a pane on another kind expects the live occupant's kind", async () => {
    const verified: VerifyOccupantInput[] = [];
    const executor: DispatchExecutor = {
      async splitWorkerPane() {
        throw new Error("must reuse the free slot, not split");
      },
      async verifyOccupant(input) {
        verified.push(input);
      },
      async startInPane(input) {
        return { paneId: input.paneId, agentId: "agent-new", sessionId: "sess-new" };
      },
      async prompt() {},
      async assign() {},
    };
    const coordinator = new DispatchCoordinator(executor);
    const r = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: [stoppedAgy, liveCodex],
      request: { brief: "Fix it", idea: "idea-1", label: "mindmap-view", kind: "agy" },
      usage: [usageOf("agy", 80), usageOf("codex", 60)],
      now: NOW,
    });
    expect(r.status).toBe("dispatched");
    expect(verified.at(-1)).toMatchObject({ mode: "restart", paneId: "w1:pk", expectedKind: "codex", expectedAgentId: "agent-codex" });
  });
});
