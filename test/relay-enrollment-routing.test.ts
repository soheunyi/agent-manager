import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { peerSendAction, peerSendWithWakeAction } from "../server/peerMailboxActions.ts";
import { Registry } from "../server/registry.ts";
import { checkpointDigest } from "../server/relayCheckpoint.ts";
import { view } from "./helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "routing-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".config", "agent-manager", "hub");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owners = join(dir, "relay-owners.db"), devices = join(dir, "devices.db");
  const store = new HubStore(devices, { relayFile: owners });
  const db = new DatabaseSync(owners);
  const reg = new Registry(":memory:");
  cleanup.push(() => db.close(), () => store.close(), () => reg.close());
  const relay = reg.peerMailbox.relay = new HubPeerRelay(reg.getDatabase(), owners, devices);
  const main = view({ key: "codex-app:main", source: "codex-app", app: { id: "main", model: null } });
  const old = view({ key: "codex-app:old", source: "codex-app", app: { id: "old", model: null } });
  const rows = reg.reconcile([main, old], 1, true);
  main.id = rows.get(main.key)!.id;
  old.id = rows.get(old.key)!.id;
  const ws = reg.createWorkstream("project", main.id, 1);
  const idea = reg.addIdea(ws.id, "task", "", "user", false).id;
  old.ideaId = idea;
  reg.setAgentIdea(old.id, idea, "user");
  const ctx = { registry: reg, agents: [main, old], parentOf: new Map(), prompt: vi.fn(async () => {}), now: Date.now,
    workstreams: [{ id: ws.id, name: ws.name, mainId: main.id, threadIds: [main.id, old.id], coordinatorId: null }] };
  const tree = randomUUID(), transfer = randomUUID(), session = randomUUID(), phone = randomUUID();
  const pane = "codex-app:" + session;
  const agent = { pane, session, provider: "codex-app", status: "recent", revision: "report" } as const;
  const poll = (token: string) => store.poll(token, [agent], [], () => true);
  const token = store.enroll("hub");
  store.grant(phone, "hub");
  poll(token);
  const owner = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
  owner("register", idea, "laptop");
  owner("bind", "0", "laptop", "codex-app:old");
  const data = {revision:"a".repeat(40),base:"b".repeat(40),relayRef:"refs/relay/example",changed:[],skipped:[],
    handoff:{task:"review",done:"accept",next:"test"}};
  const receipt = join(home, "receipt");
  writeFileSync(receipt, JSON.stringify({ ...data, transferId: transfer, checkout: "/example", checkpointSha256: checkpointDigest(data) }));
  owner("begin", transfer, "0", "laptop", "hub", receipt);
  execFileSync(process.execPath, ["scripts/hub-relay-owner.ts", "accept", tree, transfer, "hub", receipt, pane],
    {env: {HOME: home}, stdio:"pipe", timeout:5000});
  const rotate = () => {
    store.revoke("hub");
    const replacement = store.enroll("hub");
    store.grant(phone, "hub");
    poll(replacement);
    return replacement;
  };
  const send = { actor:main.key, toIdea:idea, text:"test message", noReply:true };
  return { ctx, reg, db, send, store, relay, rotate, idea, phone, pane, token, agent, poll, transfer };
}

it("hides a stale idea binding and refuses fresh phone mail without disabling direct chat control", () => {
  const w = fixture();
  expect(w.store.view(w.phone)[0]!.ideas).toEqual([{ idea:w.idea, pane:w.pane }]);
  const first = w.store.queueIdea(w.phone, w.idea, randomUUID(), "before");
  const replacement = w.rotate();
  expect(w.store.view(w.phone)[0]!.ideas).toEqual([]);
  expect(() => w.store.queueIdea(w.phone, w.idea, randomUUID(), "after")).toThrow();
  expect(w.store.queueIdea(w.phone, w.idea, first, "before")).toBe(first);
  const id = randomUUID();
  w.store.queue(w.phone, "hub", {id, action:"send", pane:w.pane, session:w.agent.session,
    text:"direct", revision:w.agent.revision});
  expect(w.poll(replacement).commands.map(c => c.id)).toEqual([id]);
});

it("refuses passive and wake mail in the exchange transaction without falling back to a local copy", async () => {
  const w = fixture();
  const first = peerSendAction(w.ctx, {...w.send, idempotencyKey:"retry"});
  const replacement = w.rotate();
  expect(() => peerSendAction(w.ctx, w.send)).toThrow();
  await expect(peerSendWithWakeAction(w.ctx, { ...w.send, wake:true, idempotencyKey:randomUUID() })).rejects.toThrow();
  expect(peerSendAction(w.ctx, {...w.send, idempotencyKey:"retry"}).exchange.id).toBe(first.exchange.id);
  expect(w.reg.getDatabase().prepare("SELECT id FROM peer_exchanges").all()).toEqual([{id:first.exchange.id}]);
  expect(w.relay.poll("hub",replacement,[w.pane],[]).messages).toEqual([]);
  expect(w.ctx.prompt).not.toHaveBeenCalled();
});

it("keeps offline mail at the correct enrollment and omits the pin from phone responses", () => {
  const w = fixture();
  w.store.poll(w.token, [], [], () => true, Date.now()-60_000);
  const phone = w.store.view(w.phone)[0]!;
  expect(phone.offline).toBe(true);
  const pin = w.db.prepare("SELECT enrollment FROM relay_confirmation_devices WHERE transfer_id=?").get(w.transfer)!;
  expect(JSON.stringify(phone)).not.toContain(String(pin.enrollment));
  expect(JSON.stringify(phone)).not.toContain("digest");
  const id = w.store.queueIdea(w.phone, w.idea, randomUUID(), "for the same hub");
  const mail = peerSendAction(w.ctx,w.send);
  expect(w.poll(w.token).commands.map(c => c.id)).toEqual([id]);
  expect(w.relay.poll("hub",w.token,[w.pane],[]).messages.map(m => m.id)).toEqual([mail.exchange.id]);
});

it.each(["missing record", "missing table"])("withholds new checkpoint mail on %s", scenario => {
  const w = fixture();
  w.db.exec(scenario === "missing table" ? "DROP TABLE relay_confirmation_devices" : "DELETE FROM relay_confirmation_devices");
  expect(w.store.view(w.phone)[0]!.ideas).toEqual([]);
  expect(() => w.store.queueIdea(w.phone, w.idea, randomUUID(), "after")).toThrow();
  expect(() => peerSendAction(w.ctx, w.send)).toThrow();
});
