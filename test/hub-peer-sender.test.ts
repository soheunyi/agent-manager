import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { enrollmentKey } from "../server/machineRegistry.ts";
import { peerSendAction, peerSendWithWakeAction, continuePeerExchangeAction } from "../server/peerMailboxActions.ts";
import { Registry } from "../server/registry.ts";
import { view } from "./helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const key = (token: string) => enrollmentKey(createHash("sha256").update(token).digest("hex"));

function testRoute(origin: "laptop" | "hub" | "missing" = "laptop") {
  const dir = mkdtempSync(join(tmpdir(), "peer-sender-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "owners.db"), devices = join(dir, "devices.db");
  const store = new HubStore(devices, { relayFile: file }), owners = new DatabaseSync(file);
  const reg = new Registry(":memory:"), db = reg.getDatabase();
  cleanup.push(() => owners.close(), () => store.close(), () => reg.close());
  const tokens = { laptop: store.enroll("laptop"), hub: store.enroll("hub") };
  const relay = reg.peerMailbox.relay = new HubPeerRelay(db, file, devices, origin === "missing" ? undefined : key(tokens[origin]));
  const chat = (id: string) => view({ key: "codex-app:" + id, kind: "codex", source: "codex-app", app: { id, model: null } });
  const parent = chat("parent"), original = chat("original"), next = chat("next");
  const agents = [parent, original, next];
  const rows = reg.reconcile(agents, 1, true);
  for (const a of agents) a.id = rows.get(a.key)!.id;
  const ws = reg.createWorkstream("test", parent.id);
  const idea = reg.addIdea(ws.id, "synthetic", "", "user", false);
  reg.setAgentIdea(original.id, idea.id, "user");
  original.ideaId = idea.id;
  const ctx = { registry: reg, agents, parentOf: new Map(), now: Date.now, prompt: vi.fn(async () => {}),
    workstreams: [{ id: ws.id, name: ws.name, mainId: parent.id, threadIds: agents.map(a => a.id), coordinatorId: null }] };
  const tree = randomUUID(), transfer = randomUUID();
  const own = (op: string, ...args: string[]) => relayOwnerCommand(owners, [op, tree, ...args]);
  const report = { revision: "a".repeat(40), relayRef: "refs/relay/topic" };
  const snapshot = join(dir, "snapshot"), receipt = join(dir, "receipt");
  writeFileSync(snapshot, JSON.stringify(report));
  writeFileSync(receipt, JSON.stringify({ ...report, transferId: transfer, checkout: "/fixture" }));
  own("register", idea.id, "laptop");
  own("bind", "0", "laptop", original.key);
  const poll = (token: string, session = "original") => store.poll(token, [
    { pane: "codex-app:" + session, provider: "codex-app", session, revision: "rev", status: "active" }], [], () => false);
  poll(tokens.laptop);
  poll(tokens.hub);
  const begin = () => own("begin", transfer, "0", "laptop", "hub", snapshot);
  const accept = (pane: string) => own("accept", transfer, "hub", receipt, pane);
  const cancel = () => own("cancel", transfer, "laptop");
  const send = (idempotencyKey = randomUUID(), actor = original.key) =>
    peerSendAction(ctx, { actor, toIdea: ws.id, text: "synthetic", noReply: true, idempotencyKey });
  const wake = (idempotencyKey = randomUUID()) =>
    peerSendWithWakeAction(ctx, { actor: original.key, toIdea: ws.id, text: "synthetic", noReply: true, wake: true, idempotencyKey });
  return { dir, tokens, store, owners, reg, original, next, ctx, idea, transfer, db, relay, poll, begin, accept, cancel, send, wake };
}

it("allows the current local sender, freezes both sends in flight and resumes only on cancellation", async () => {
  const w = testRoute();
  const id = randomUUID(), first = w.send(id);
  w.begin();
  expect(() => w.send()).toThrow(/relay sender/);
  await expect(w.wake()).rejects.toThrow(/relay sender/);
  expect(w.send(id).exchange.id).toBe(first.exchange.id);
  expect(w.db.prepare("SELECT id FROM messages").all()).toHaveLength(1);
  expect(w.db.prepare("SELECT 1 FROM peer_wake_chains").get()).toBeUndefined();
  w.cancel();
  expect(w.send().exchange.id).not.toBe(first.exchange.id);
});

it("blocks the former user link after acceptance and verifies the replacement link independently", () => {
  const w = testRoute("hub");
  w.begin();
  w.accept(w.next.key);
  w.poll(w.tokens.hub, "next");
  expect(() => w.send()).toThrow(/relay sender/);
  expect(() => w.send(randomUUID(), w.next.key)).toThrow();
  w.reg.setAgentIdea(w.original.id, null, "user");
  w.reg.setAgentIdea(w.next.id, w.idea.id, "user");
  w.next.ideaId = w.idea.id;
  expect(w.send(randomUUID(), w.next.key).exchange.fromAgentId).toBe(w.next.id);
});

it("rejects a matching native session on the other machine and keeps held wakes paused", async () => {
  const w = testRoute();
  const id = randomUUID(), first = await w.wake(id);
  for (let i = 1; i < 6; i++) await w.wake();
  const held = await w.wake();
  expect(held.held).toBe(true);
  w.begin();
  w.accept(w.original.key);
  expect(() => w.send()).toThrow(/relay sender/);
  await expect(w.wake()).rejects.toThrow(/relay sender/);
  expect((await w.wake(id)).exchange.id).toBe(first.exchange.id);
  await expect(continuePeerExchangeAction(w.ctx, held.exchange.id, { expectedPausedRevision: held.pausedRevision! }))
    .rejects.toThrow(/relay sender/);
  expect(w.db.prepare("SELECT status FROM peer_exchanges WHERE id=?").get(held.exchange.id)?.status).toBe("held");
  expect(w.db.prepare("SELECT 1 FROM messages").all()).toHaveLength(6);
});

it("refuses a missing pin, stale or absent observations and a replacement enrollment", () => {
  expect(() => testRoute("missing").send()).toThrow(/relay sender/);
  const w = testRoute();
  w.db.exec("UPDATE peer_devices.devices SET received=1");
  expect(() => w.send()).toThrow(/relay sender/);
  w.poll(w.tokens.laptop, "other");
  expect(() => w.send()).toThrow(/relay sender/);
  w.store.revoke("laptop");
  w.poll(w.store.enroll("laptop"));
  expect(() => w.send()).toThrow(/relay sender/);
});

it("requires the Codex acknowledgment and a later report for a checkpoint", () => {
  const w = testRoute("hub");
  w.begin();
  w.accept(w.original.key);
  w.owners.exec("CREATE TABLE relay_confirmation_devices(transfer_id TEXT PRIMARY KEY, enrollment TEXT)");
  w.owners.prepare("INSERT INTO relay_checkpoints VALUES(?,?,?, ?,NULL)").run(w.transfer, "a".repeat(64), "location", "challenge");
  w.owners.prepare("INSERT INTO relay_confirmation_devices VALUES(?,?)").run(w.transfer, key(w.tokens.hub));
  expect(() => w.send()).toThrow(/relay sender/);
  w.owners.prepare("UPDATE relay_checkpoints SET confirmed_at=?").run(Date.now());
  expect(() => w.send()).toThrow(/relay sender/);
  w.owners.prepare("UPDATE relay_checkpoints SET confirmed_at=?").run(Date.now() - 1000);
  expect(w.send().exchange.fromAgentId).toBe(w.original.id);
  w.owners.prepare("UPDATE relay_confirmation_devices SET enrollment=?").run(key(w.tokens.laptop));
  expect(() => w.send()).toThrow(/relay sender/);
});

it("prints only the local enrollment fingerprint without starting the reporter", () => {
  const w = testRoute();
  const file = join(w.dir, "device");
  writeFileSync(file, w.tokens.laptop, { mode: 0o600 });
  const out = execFileSync(process.execPath, ["scripts/hub-node.ts", "fixture.sample.ts.net", "laptop", file, "--enrollment-id"],
    { env: { HOME: w.dir }, encoding: "utf8", timeout: 5000 });
  expect(out.trim()).toBe(key(w.tokens.laptop));
});

it("blocks local fallback when the configured control store is unavailable", async () => {
  const w = testRoute();
  w.reg.peerMailbox.requireRelay = true;
  w.reg.peerMailbox.relay = undefined;
  expect(() => w.send()).toThrow(/routing unavailable/);
  await expect(w.wake()).rejects.toThrow(/routing unavailable/);
  expect(w.db.prepare("SELECT 1 FROM peer_exchanges").get()).toBeUndefined();
});

it("allows a verified sender after a legacy handoff without a checkpoint table", () => {
  const w = testRoute("hub");
  w.begin();
  w.accept(w.original.key);
  w.owners.exec("DROP TABLE relay_checkpoints");
  expect(w.send().exchange.fromAgentId).toBe(w.original.id);
  w.owners.exec("CREATE TABLE relay_confirmation_devices(transfer_id TEXT PRIMARY KEY, enrollment TEXT)");
  w.owners.prepare("INSERT INTO relay_confirmation_devices VALUES(?,?)").run(w.transfer, key(w.tokens.hub));
  expect(() => w.send()).toThrow(/relay sender/);
});

it("holds phone and peer instructions, wake hints and sender authority on a legacy overlap", async () => {
  const w = testRoute();
  const device = w.tokens.laptop, pane = w.original.key, phone = randomUUID();
  w.store.grant(phone, "laptop");
  const direct = w.store.queue(phone, "laptop", { id: randomUUID(), action: "send", pane,
    revision: "rev", session: "original", text: "before" });
  const peer = await peerSendWithWakeAction(w.ctx, { actor: w.ctx.agents[0]!.key, toIdea: w.idea.id, text: "peer",
    wake: true, noReply: true, idempotencyKey: randomUUID() });
  expect(w.relay.idle("laptop", device)).toBe(false);
  // The optional authority may have been installed after both listeners opened.
  w.owners.exec(`CREATE TABLE dispatch_operations(worktree TEXT,state TEXT);
    INSERT INTO dispatch_operations SELECT worktree,'started' FROM owners`);
  const byIdea = w.store.queueIdea(phone, w.idea.id, randomUUID(), "during");
  const original = { provider: "codex-app", pane, session: "original", revision: "rev", status: "active" } as const;
  const next = { ...original, pane: w.next.key, session: "next" };
  const poll = () => w.store.poll(device, [original, next], [], () => true).commands.map(c => c.id);
  expect(poll()).toEqual([]);
  const other = w.store.queue(phone, "laptop", { id: randomUUID(), action: "send", pane: next.pane,
    revision: "rev", session: next.session, text: "other" });
  expect(poll()).toEqual([other]);
  expect(w.relay.idle("laptop", device)).toBe(true);
  expect(w.relay.poll("laptop", device, [], [])).toMatchObject({ lookup: [], messages: [] });
  expect(w.relay.poll("laptop", device, [pane], []).messages).toEqual([]);
  expect(() => w.send()).toThrow(/relay sender/);
  await expect(w.wake()).rejects.toThrow(/relay sender/);
  w.owners.exec("UPDATE dispatch_operations SET state='released'");
  expect(poll()).toEqual([direct]);
  expect(poll()).toEqual([byIdea]);
  expect(w.relay.idle("laptop", device)).toBe(false);
  expect(w.relay.poll("laptop", device, [pane], []).messages).toMatchObject([{ id: peer.exchange.id, wake: true }]);
  expect(w.send().exchange.fromAgentId).toBe(w.original.id);
});
