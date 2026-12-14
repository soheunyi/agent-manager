import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

it.each(["cancel", "accept"])("pauses phone and peer delivery across restart until %s", decision => {
  const dir = mkdtempSync(join(tmpdir(), "am-pending-"));
  const owners = join(dir, "owners.db"), devices = join(dir, "devices.db");
  const db = new DatabaseSync(owners), peers = new DatabaseSync(":memory:");
  let store = new HubStore(devices, { relayFile: owners });
  const tree = randomUUID(), idea = randomUUID(), transfer = randomUUID(), phone = randomUUID();
  const own = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
  const source: HubAgent = { provider:"codex-app", pane:"codex-app:first", session:"first", revision:"a", status:"recent" };
  const other: HubAgent = { ...source, pane:"codex-app:other", session:"other" };
  const report = join(dir, "report.json");
  writeFileSync(report, JSON.stringify({ revision:"1".repeat(40), relayRef:"refs/relay/topic", transferId:transfer, checkout:"/checked" }));
  try {
    peers.exec(`CREATE TABLE peer_exchanges(id TEXT PRIMARY KEY, text TEXT, from_idea_name TEXT,
      from_idea_id TEXT, exchange_id TEXT, wake INTEGER, no_reply INTEGER, message_id INTEGER, created_at INTEGER)`);
    const relay = new HubPeerRelay(peers, owners, devices);
    const laptop = store.enroll("laptop"), hub = store.enroll("hub");
    store.grant(phone, "laptop");
    store.grant(phone, "hub");
    own("register", idea, "laptop");
    own("bind", "0", "laptop", source.pane);
    const peerId = randomUUID();
    peers.prepare("INSERT INTO peer_exchanges VALUES (?, 'hello', 'source', 'idea', NULL, 1, 1, 1, 1)").run(peerId);
    relay.record(peerId, idea, relay.target(idea)!.id, false);
    const earlier = store.queueIdea(phone, idea, randomUUID(), "already addressed");
    expect(own("begin", transfer, "0", "laptop", "hub", report).writableMachine).toBeNull();
    const later = store.queueIdea(phone, idea, randomUUID(), "during handoff");
    store.close();
    store = new HubStore(devices, { relayFile: owners });
    expect(store.poll(laptop, [], [], () => true)).toEqual({machine:"laptop", commands:[]});
    expect(relay.poll("laptop", laptop, [], [])).toMatchObject({messages:[], lookup:[]});
    expect(relay.poll("laptop", laptop, [source.pane], [])).toMatchObject({messages:[]});
    expect(store.poll(laptop, [source, other], [], () => true).commands).toEqual([]);
    const direct = store.queue(phone, "laptop", {id:randomUUID(), action:"send", text:"unrelated",
      pane:other.pane, session:other.session, revision:other.revision});
    expect(store.poll(laptop, [source, other], [], () => true).commands.map(c => c.id)).toEqual([direct]);
    if (decision === "accept") own("accept", transfer, "hub", report, source.pane);
    else own("cancel", transfer, "laptop");
    for (const id of [earlier, later]) {
      expect(store.poll(laptop, [source], [], () => true).commands.map(c => c.id)).toEqual([id]);
    }
    expect(relay.poll("laptop", laptop, [source.pane], []).messages.map(m => m.id)).toEqual([peerId]);
    expect(relay.poll("hub", hub, [source.pane], []).messages).toEqual([]);
    const latest = store.queueIdea(phone, idea, randomUUID(), "after resolution");
    const owner = decision === "accept" ? hub : laptop;
    expect(store.poll(owner, [source], [], () => true).commands.map(c => c.id)).toEqual([latest]);
  } finally {
    store.close();
    peers.close();
    db.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
