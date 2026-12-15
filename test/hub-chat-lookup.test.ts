import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

function chat(n: number): HubAgent {
  const session = String(n).padStart(3, "0");
  return { provider: "codex-app", pane: "codex-app:" + session, session, revision: "v1", status: "recent" };
}

it("finds a relayed chat behind 256 missing direct recipients and delivers only on the bound machine", () => {
  const dir = mkdtempSync(join(tmpdir(), "am-lookup-"));
  const relayFile = join(dir, "owners.db");
  const db = new DatabaseSync(relayFile);
  const store = new HubStore(":memory:", { relayFile });
  try {
    const phone = randomUUID(), tree = randomUUID(), idea = randomUUID(), id = randomUUID();
    const laptop = store.enroll("laptop"), hub = store.enroll("hub");
    store.grant(phone, "laptop");
    store.grant(phone, "hub");
    const missing = Array.from({ length: 256 }, (_, i) => chat(i));
    const target = chat(256);
    relayOwnerCommand(db, ["register", tree, idea, "hub"]);
    relayOwnerCommand(db, ["bind", tree, "0", "hub", target.pane]);
    store.poll(hub, missing, [], () => true, 0);
    for (const agent of missing) {
      store.queue(phone, "hub", { ...agent, action: "send", id: randomUUID(), text: "direct" }, 60000);
    }
    store.queueIdea(phone, idea, id, "resume here", 60001);

    const poll = (token: string, agents: HubAgent[]) => store.poll(token, agents, [], () => true, 61000);
    const first = poll(hub, []);
    expect(first.commands).toEqual([]);
    expect(first.lookup).toHaveLength(256);
    expect(poll(laptop, [target])).toEqual({ machine: "laptop", commands: [] });
    const next = poll(hub, []);
    expect(next.commands).toEqual([]);
    expect(next.lookup).toHaveLength(256);
    expect(new Set(next.lookup).size).toBe(256);
    expect(first.lookup).not.toContain(target.pane);
    expect(next.lookup).toContain(target.pane);
    const found = poll(hub, [target]);
    expect(found.commands).toEqual([expect.objectContaining({ id, pane: target.pane, text: "resume here" })]);
    expect(found.lookup).not.toContain(target.pane);
    expect(poll(hub, [target]).commands).toEqual([]);
  } finally {
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("advances independent lookup windows even when the previous boundary chat disappears", () => {
  const store = new HubStore(":memory:");
  try {
    const phone = randomUUID();
    const devices = ["laptop", "hub"].map(machine => {
      const token = store.enroll(machine);
      store.grant(phone, machine);
      for (const offset of [0, 256, 512]) {
        const batch = Array.from({ length: offset === 512 ? 2 : 256 }, (_, i) => chat(i + offset));
        store.poll(token, batch, [], () => true, 0);
        for (const agent of batch) {
          store.queue(phone, machine, { ...agent, id: randomUUID(), action: "send", text: "private" }, 1);
        }
      }
      return token;
    });
    const first = devices.map(token => store.poll(token, [], [], () => true, 2).lookup!);
    expect(first[0]).toEqual(first[1]);
    const boundary = first[0]!.at(-1)!;
    const recipient = chat(Number(boundary.split(":")[1]));
    for (const token of devices) {
      const second = store.poll(token, [recipient], [], () => true, 3);
      expect(second.commands).toHaveLength(1);
      const third = store.poll(token, [], [], () => true, 4);
      expect(new Set([...first[0]!, ...second.lookup!, ...third.lookup!]).size).toBe(514);
      expect(third.lookup).not.toContain(boundary);
      expect(store.poll(token, [], [], () => false, 6)).toEqual({ machine: expect.any(String), commands: [] });
    }
  } finally { store.close(); }
});
