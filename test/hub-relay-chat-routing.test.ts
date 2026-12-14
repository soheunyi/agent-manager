import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

it("pins idea mail at enqueue and retains both chat links through a return and a delayed retry", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-relay-chat-"));
  const relay = join(dir, "relay.db");
  const devices = join(dir, "devices.db");
  const db = new DatabaseSync(relay);
  let store = new HubStore(devices, { relayFile: relay });
  const tree = randomUUID(), idea = randomUUID(), phone = randomUUID();
  const run = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
  const snapshot = { revision: "a".repeat(40), relayRef: "refs/relay/topic" };
  const report = join(dir, "report");
  writeFileSync(report, JSON.stringify(snapshot));
  const pane = "codex-app:same";
  const agent: HubAgent = { pane, session: "same", provider: "codex-app", status: "recent", revision: "fresh" };
  const start = (generation: string, from: string, to: string) => {
    const id = randomUUID();
    run("begin", id, generation, from, to, report);
    const receipt = join(dir, id);
    writeFileSync(receipt, JSON.stringify({ ...snapshot, transferId: id, checkout: "/checked" }));
    return [id, to, receipt] as const;
  };
  try {
    const laptop = store.enroll("laptop"), hub = store.enroll("hub");
    store.grant(phone, "laptop");
    run("register", idea, "laptop");
    run("bind", "0", "laptop", pane);
    const outbound = start("0", "laptop", "hub");
    const before = store.queueIdea(phone, idea, randomUUID(), "for laptop", 1);
    expect(() => run("accept", ...outbound)).toThrow("receiving chat");
    expect(run("status").pending?.id).toBe(outbound[0]);
    expect(run("accept", ...outbound, pane).activeChat?.machine).toBe("hub");
    expect(store.view(phone, 2)[0]?.ideas).toEqual([]);
    expect(() => store.queueIdea(phone, idea, randomUUID(), "no grant", 2)).toThrow();
    store.grant(phone, "hub");
    const after = store.queueIdea(phone, idea, randomUUID(), "for hub", 3);
    store.close();
    store = new HubStore(devices, { relayFile: relay });
    const cancel = start("1", "hub", "laptop");
    expect(run("cancel", cancel[0], "hub").activeChat?.machine).toBe("hub");
    const back = start("2", "hub", "laptop");
    run("accept", ...back, pane);
    expect(run("accept", ...outbound, pane)).toMatchObject({
      activeChat: { machine: "laptop", pane }, chatHistory: [{ machine: "laptop", pane }, { machine: "hub", pane }],
    });
    expect(() => run("accept", ...outbound, "codex-app:other")).toThrow("another chat");
    expect(store.queueIdea(phone, idea, after, "for hub", 4)).toBe(after);
    expect(() => store.queueIdea(phone, idea, after, "different", 4)).toThrow();
    const later = 2 * 86400000;
    expect(store.poll(hub, [], [], () => true, later)).toMatchObject({ commands: [], lookup: [pane] });
    expect(store.poll(hub, [agent], [], () => true, later + 1).commands).toEqual([
      { id: after, action: "send", pane, session: "same", revision: "fresh", text: "for hub" },
    ]);
    expect(store.poll(hub, [agent], [], () => true, later + 2).commands).toEqual([]);
    expect(store.poll(laptop, [agent], [], () => true, later + 2).commands.map(c => c.id)).toEqual([before]);
    store.queueIdea(phone, idea, randomUUID(), "revoke before delivery", later + 3);
    store.revoke("laptop", phone);
    expect(store.poll(laptop, [agent], [], () => true, later + 4).commands).toEqual([]);
  } finally {
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
