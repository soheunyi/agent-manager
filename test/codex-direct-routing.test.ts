import { afterEach, expect, it, vi } from "vitest";
import { sendMessage } from "../server/actions.ts";
import { Registry } from "../server/registry.ts";
import { sendRouterMessage } from "../server/routerActions.ts";
import type { AgentView } from "../shared/types.ts";

function desktop(id: string): AgentView {
  return { id, key: "codex-app:" + id, source: "codex-app", kind: "codex", title: id,
    location: { kind: "app", source: "codex-app" }, app: { id, model: null },
    status: "idle", projects: [], lastActivityAt: null, role: "unassigned", roleNote: "", parentKey: null, parentSource: null };
}

const cases = [
  { result: "accepted", outcome: "submitted", state: "submitted", queued: 0 },
  { result: "unavailable", outcome: "queued", state: "notice_attempted", queued: 1 },
  { result: "lost receipt", outcome: "error", state: "uncertain", queued: 0 },
] as const;
let reg: Registry;
afterEach(() => reg.close());

for (const entry of ["agent send", "web router"] as const) {
  it.each(cases)(entry + " handles $result exactly once", async ({ result, outcome, state, queued }) => {
    reg = new Registry(":memory:");
    const to = desktop("target");
    const from = desktop("sender");
    const ws = reg.createWorkstream("Test", null);
    const sendCodexDirect = vi.fn(async () => {
      if (result === "lost receipt") throw new Error("receipt lost");
      return result === "accepted";
    });
    const ctx = { registry: reg, agents: [from, to], parentOf: new Map(), now: () => 1000,
      workstreams: [{id: ws.id, name: ws.name, mainId: to.id, threadIds: [to.id], coordinatorId: null}],
      ideas: [], prompt: vi.fn(), sendCodexDirect, queueCodexNotice: vi.fn(async () => {}) };
    const text = "Review the change";
    if (entry === "agent send") {
      const msg = await sendMessage(ctx, { from: from.key, to: to.key, text });
      expect(msg.outcome).toBe(outcome);
    } else {
      const req = {draftId: "same-draft", targetAgentId: to.id, expectedWorkstreamId: ws.id, expectedIdeaId: null,
        expectedProvider: "codex-app" as const, expectedKind: "codex", expectedSessionId: to.id,
        mode: "send" as const, confirmed: true, text};
      const first = await sendRouterMessage(ctx, req);
      expect(first.deliveryState).toBe(state);
      const retry = await sendRouterMessage(ctx, req);
      expect(retry).toMatchObject({ deduplicated: true, messageId: first.messageId, deliveryState: state });
    }
    expect(sendCodexDirect).toHaveBeenCalledTimes(1);
    expect(ctx.queueCodexNotice).toHaveBeenCalledTimes(queued);
    expect(reg.inbox(to.id)).toHaveLength(queued);
    expect(reg.messagesTo(to.id)).toMatchObject([{text, outcome, error: result === "lost receipt" ? "receipt lost" : null}]);
  });
}
