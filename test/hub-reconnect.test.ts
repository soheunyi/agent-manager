import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { HubStore } from "../server/hubStore.ts";
import { collectReports, executeCommand } from "../server/hubNode.ts";
import type { HubAgent, HubCommand } from "../shared/hubProtocol.ts";
import type { HerdrAgent } from "../server/herdr.ts";

const desktop: HubAgent = { provider: "codex-app", session: "chat", pane: "codex-app:chat", revision: "v1", status: "recent" };

it.each(["deliver", "revoked", "expired", "different revision", "grant removed"])(
  "rechecks queued desktop mail at reconnect: %s", reason => {
    const store = new HubStore(":memory:");
    try {
      const token = store.enroll("laptop");
      const phone = randomUUID();
      store.grant(phone, "laptop");
      store.poll(token, [desktop], [], () => true, 0);
      const request: HubCommand = { id: randomUUID(), pane: desktop.pane, session: desktop.session,
        revision: desktop.revision, action: "send", text: "check status" };
      expect(() => store.queue(phone, "laptop", { ...request, action: "open", text: undefined }, 60000)).toThrow();
      store.queue(phone, "laptop", request, 60000);
      expect(() => store.queue(phone, "laptop", { ...request, id: randomUUID() }, 120000)).toThrow();
      expect(store.poll(token, [], [], () => true, 180000).commands).toEqual([]);
      expect(store.view(phone, 180000)[0]?.recent[0]?.state).toBe("waiting");
      if (reason === "grant removed") store.revoke("laptop", phone);
      const report = reason === "different revision" ? { ...desktop, revision: "v2" } : desktop;
      const time = reason === "expired" ? 86460000 : 190000;
      const result = store.poll(token, [report], [], () => reason !== "revoked", time);
      expect(result.commands).toEqual(reason === "deliver" ? [request] : []);
      expect(store.poll(token, [desktop], [], () => true, time + 500).commands).toEqual([]);
      if (reason === "deliver") expect(store.view(phone, time + 500)[0]?.recent[0]?.state).toBe("claimed");
    } finally { store.close(); }
  });

it("can interrupt a freshly revalidated approval without approving it", async () => {
  const pane: HerdrAgent = { pane_id: "w1:p1", agent: "codex", agent_session: { value: "first" },
    agent_status: "blocked", state_change_seq: 8, focused: false, tab_id: "t1", workspace_id: "w1" };
  const io = { list: async () => [pane], read: async () => pane, screen: async () =>
    "Would you like to run the following command?\n$ npm test\n› 1. Yes, proceed (y)\n2. No, and tell Codex what to do differently (esc)",
    stop: vi.fn(), approve: vi.fn(), send: vi.fn(), approvals: true };
  const reports = await collectReports(io);
  expect(reports[0]?.approval).toContain("npm test");
  const receipt = await executeCommand(io, { ...reports[0]!, id: randomUUID(), action: "stop" }, reports);
  expect(receipt.result).toBe("submitted");
  expect(io.stop).toHaveBeenCalledOnce();
  expect(io.approve).not.toHaveBeenCalled();
});
