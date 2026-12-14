import { expect, it } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { extractSnapshotAlertEvents } from "../server/notificationDispatcher.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

it("qualifies event identity, requires explicit machine opt-in and ignores stale reports", () => {
  const db = new HubStore(":memory:");
  try {
    const agent: HubAgent = { pane: "w1:p1", provider: "codex", status: "blocked",
      session: "abc", revision: "1", approval: "sensitive command" };
    const desktop: HubAgent = { pane: "codex-app:xyz", provider: "codex-app",
      status: "recent", session: "xyz", revision: "2", unread: true };
    const machines = ["laptop","cpu"];
    for (const id of machines) db.poll(db.enroll(id), [agent, desktop], [], () => true, 1000);
    expect(db.attention([], 1000)).toEqual([]);
    expect(db.attention(["laptop"], 1000)).toHaveLength(2);
    expect(db.attention(machines, 46000)).toEqual([]);
    const events = extractSnapshotAlertEvents({ generatedAt: 1000, agents: [], health: [] },
      { machineEvents: db.attention(machines, 1000) });
    expect(events.map(x => x.kind).sort()).toEqual(["unread_reply","unread_reply","worker_blocked","worker_blocked"]);
    expect(JSON.stringify(events)).not.toContain("sensitive command");
  } finally { db.close(); }
});
