// Which worker takes an independent review: another provider than the author's, and never the author's own pane.
import { expect, it } from "vitest";
import { decideDispatch, type DispatchSlot, type WorkerKind } from "../server/dispatch.ts";
import type { ProviderUsage } from "../shared/types.ts";

function usage(provider: WorkerKind, headroom: number | null): ProviderUsage {
  return { provider, headroom, windows: [], plan: null, updatedAt: 0, stale: false, note: null, authError: null };
}

const free: DispatchSlot = { pane: "w1:p2", kind: "codex", state: "idle", idleSince: 0, turnEnded: true };
const request = { reviewAuthor: "codex" as const, brief: "Independent review", idea: "root", label: "review-pr-1-ticket" };

it("requires a fresh independent provider, allowing own-provider fallback only for measured exhaustion", () => {
  function pick(claude: number | null, agy: number | null, codex = 99, override: Partial<ProviderUsage> = {}) {
    return decideDispatch({ slots: [free], now: 1, request,
      usage: [{ ...usage("claude", claude), ...override }, usage("agy", agy), usage("codex", codex)] });
  }
  expect(pick(10, 9)).toMatchObject({ action: "fresh-session", kind: "claude" });
  expect(pick(5, 50)).toMatchObject({ action: "fresh-session", kind: "agy" });
  expect(pick(9, 0)).toMatchObject({ action: "fresh-session", kind: "codex" });
  expect(() => pick(9, 0, 9)).toThrow(/deferred/);
  expect(() => pick(null, 0)).toThrow(/deferred/);
  expect(() => pick(5, 0, 99, { authError: "sign in" })).toThrow(/deferred/);
  expect(() => pick(80, 0, 99, { authError: "sign in" })).toThrow(/deferred/);
  expect(() => pick(3, 0, 99, { stale: true })).toThrow(/deferred/);
});

it("keeps an idle implementer out of the reviewer's pane", () => {
  const choice = decideDispatch({ now: 1, request: { ...request, reviewImplementer: "implementer" },
    slots: [{ ...free, agentId: "implementer" }, { ...free, pane: "w1:p3", agentId: "independent" }],
    usage: [usage("claude", 50)] });
  expect(choice).toMatchObject({ action: "fresh-session", pane: "w1:p3", kind: "claude" });
});
