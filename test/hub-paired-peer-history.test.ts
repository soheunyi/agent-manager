import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import {
  inspectGeneration,
  pairGenerations,
  prepareGeneration,
  syncGeneration,
} from "../server/offlineMachineRegistry.ts";
import { PeerMailboxStore } from "../server/peerMailbox.ts";
import { Registry, RegistryError } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { enrollmentKey } from "../server/machineRegistry.ts";

const digest = (raw: Buffer | string) => createHash("sha256").update(raw).digest("hex");
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.unstubAllEnvs();
});

async function fixture(importHeld = false) {
  const home = mkdtempSync(join(tmpdir(), "paired-peer-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv("HOME", home);
  vi.stubEnv("AM_REGISTRY", undefined);
  const path = (s: string) => join(home, s);
  let ws = "",
    idea = "";
  async function seed(machine: string) {
    const file = path(machine + ".db");
    const registry = new Registry(file, { cacheFile: ":memory:" });
    try {
      const db = registry.getDatabase();
      db.exec(`PRAGMA journal_mode=DELETE;
      INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES ('sender','codex-app','codex','codex-app','same',1,2);
      INSERT INTO messages(to_agent_id,text,sent_at,via,outcome) VALUES ('sender','legacy',2,'web','queued')`);
      if (machine === "laptop") {
        ws = registry.createWorkstream("work", "sender", 1).id;
        idea = registry.addIdea(ws, "target", "", "user", false).id;
        if (importHeld) {
          db.exec(
            "INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES ('local','codex-app','codex','codex-app','other',1,2)",
          );
          for (let i = 0; i < 7; i++)
            registry.peerMailbox.reserveAutoWakeOrHold({
              workstreamId: ws,
              relationship: "child",
              linkId: null,
              linkRevision: null,
              fromIdeaId: ws,
              toIdeaId: idea,
              fromAgentId: "sender",
              toAgentId: "local",
              fromIdeaName: "root",
              toIdeaName: "target",
              text: "legacy wake",
              noReply: true,
              deliveryMode: "inbox_queued",
              idempotencyKey: randomUUID(),
              requestedExchangeId: null,
              createdAt: 5 + i,
            });
        }
      }
    } finally {
      registry.close();
    }
    const b = await backupRegistry(file, path(machine + "-backup"));
    return prepareGeneration(b.backupDir, b.sha256, machine, path(machine + "-seed"));
  }
  const pair = pairGenerations(await seed("laptop"), await seed("hub"), path("pair"));
  const ownersFile = path("owners.db"),
    devices = path("devices.db");
  const store = new HubStore(devices, { relayFile: ownersFile });
  cleanup.push(() => store.close());
  const laptop = store.enroll("laptop"),
    hub = store.enroll("hub");
  const owners = new DatabaseSync(ownersFile);
  cleanup.push(() => owners.close());
  const pane = "codex-app:receiver",
    tree = randomUUID();
  const own = (op: string, ...args: string[]) => relayOwnerCommand(owners, [op, tree, ...args]);
  own("register", idea, "hub");
  own("bind", "0", "hub", pane);
  function move(generation: number, from: string, to: string) {
    const transferId = randomUUID(),
      report = path("report"),
      receipt = path("receipt");
    const snap = { revision: "a".repeat(40), relayRef: "refs/relay/task" };
    writeFileSync(report, JSON.stringify(snap), { mode: 0o600 });
    writeFileSync(receipt, JSON.stringify({ ...snap, transferId, checkout: "/synthetic" }), { mode: 0o600 });
    own("begin", transferId, String(generation), from, to, report);
    own("accept", transferId, to, receipt, pane);
  }
  const file = path("working.db");
  writeFileSync(file, gunzipSync(readFileSync(pair.image)), { flag: "wx", mode: 0o600 });
  function open() {
    const db = new DatabaseSync(file);
    cleanup.push(() => {
      if (db.isOpen) db.close();
    });
    db.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF");
    const mailbox = new PeerMailboxStore(db);
    const relay = (mailbox.relay = new HubPeerRelay(db, ownersFile, devices, enrollmentKey(digest(hub))));
    const input = () => ({
      workstreamId: ws,
      relationship: "child" as const,
      linkId: null,
      linkRevision: null,
      fromIdeaId: ws,
      toIdeaId: idea,
      fromAgentId: "sender",
      toAgentId: relay.target(idea)!.id,
      fromIdeaName: "root",
      toIdeaName: "child",
      text: "message",
      noReply: true,
      deliveryMode: "inbox_queued" as const,
      createdAt: 12,
    });
    const send = (idempotencyKey = "one") => mailbox.recordPassiveExchange({ ...input(), idempotencyKey }).exchange.id;
    const wake = () =>
      mailbox.reserveAutoWakeOrHold({ ...input(), idempotencyKey: randomUUID(), requestedExchangeId: null });
    const release = (id: string, rev: number) =>
      mailbox.releaseHeldExchangeOnce({
        exchangeOrRowId: id,
        expectedPausedRevision: rev,
        releasedBy: "user",
        now: 45,
        validateLive: () => ({ deliveryMode: "inbox_queued" }),
      });
    const snapshot = () => {
      const folder = path(randomUUID());
      mkdirSync(folder, { mode: 0o700 });
      const image = join(folder, "graph.gz");
      const bytes = gzipSync(db.serialize());
      writeFileSync(image, bytes, { mode: 0o600, flag: "wx" });
      return { image, sha256: digest(bytes) };
    };
    return { db, relay, mailbox, send, wake, release, input, snapshot };
  }
  return { open, move, path, store, hub, laptop, pane, ws, idea, owners, tree };
}

describe.skipIf(!DatabaseSync.prototype.deserialize || !DatabaseSync.prototype.serialize)("paired peer history", () => {
  it("preserves collided old IDs and new delivery through handback, pickup, restart and a new report generation", async () => {
    const w = await fixture(),
      a = w.open();
    const id = a.send();
    expect(a.relay.poll("hub", w.hub, [w.pane], []).messages.map((m) => m.id)).toEqual([id]);
    w.move(0, "hub", "laptop");
    expect(a.send()).toBe(id);
    const next = a.send("second");
    expect(a.relay.pickups("hub", w.hub, [id])).toEqual([id]);
    const time = a.db
      .prepare("SELECT read_at FROM messages WHERE id=(SELECT message FROM hub_relay_origins WHERE exchange=?)")
      .get(id)?.read_at;
    expect(time).toBeTypeOf("number");
    a.db.close();
    const b = w.open();
    expect(b.relay.pickups("hub", w.hub, [id])).toEqual([id]);
    expect(b.relay.poll("hub", w.hub, [w.pane], []).messages).toEqual([]);
    expect(b.relay.poll("laptop", w.laptop, [w.pane], []).messages.map((m) => m.id)).toEqual([next]);
    const snap = b.snapshot();
    expect(inspectGeneration(snap)).toMatchObject({ agents: 2 });
    w.store.poll(w.hub, [], [], () => true);
    const advanced = syncGeneration(snap, w.path("advanced"), w.store, "hub");
    expect(inspectGeneration(advanced).parent).toBe(snap.sha256);
    const copy = new DatabaseSync(":memory:");
    try {
      copy.deserialize(gunzipSync(readFileSync(advanced.image)));
      expect(copy.prepare("SELECT machine,original FROM hub_origin_messages ORDER BY machine").all()).toEqual([
        { machine: "hub", original: 1 },
        { machine: "laptop", original: 1 },
      ]);
      expect(
        copy
          .prepare(
            `SELECT recipient,sender_key,read_at FROM hub_relay_origins h
       JOIN messages m ON m.id=h.message ORDER BY m.id`,
          )
          .all(),
      ).toEqual([
        { recipient: "machine:hub:" + w.pane, sender_key: "machine:laptop:codex-app:same", read_at: time },
        { recipient: "machine:laptop:" + w.pane, sender_key: "machine:laptop:codex-app:same", read_at: null },
      ]);
    } finally {
      copy.close();
    }
  });

  it("refuses a pre-pairing held wake without assigning a new route or spending its approval", async () => {
    const w = await fixture(true),
      a = w.open();
    const old = a.db.prepare("SELECT id,exchange_id,paused_revision FROM peer_exchanges WHERE status='held'").get()!;
    const before = a.mailbox.getChain(String(old.exchange_id));
    const release = () => a.release(String(old.id), Number(old.paused_revision));
    expect(release).toThrow(RegistryError);
    expect(release).toThrow(expect.objectContaining({ status: 409, message: expect.stringMatching(/before pairing/) }));
    expect(a.mailbox.getChain(String(old.exchange_id))).toEqual(before);
    expect(a.mailbox.getExchange(String(old.id))).toMatchObject({ status: "held", message_id: null });
    expect(a.db.prepare("SELECT count(*) n FROM messages").get()?.n).toBe(8);
    expect(a.db.prepare("SELECT count(*) n FROM hub_relay_origins").get()?.n).toBe(0);
    a.db.close();
    const b = w.open();
    const snapshot = b.snapshot();
    inspectGeneration(snapshot);
    w.store.poll(w.hub, [], [], () => false);
    expect(syncGeneration(snapshot, w.path("resume"), w.store, "hub").generation).toBe(1);
  });

  it("keeps a held exchange message-free until approval, then preserves its actual release time", async () => {
    const w = await fixture(),
      a = w.open();
    for (let i = 0; i < 6; i++) expect(a.wake().held).toBe(false);
    const held = a.wake();
    expect(held.held).toBe(true);
    expect(
      a.db.prepare("SELECT message FROM hub_relay_origins WHERE exchange=?").get(held.exchange.id)?.message,
    ).toBeNull();
    inspectGeneration(a.snapshot());
    a.db.close();
    const b = w.open();
    const released = b.release(held.exchange.id, held.chain.paused_revision);
    expect(released.message?.sent_at).toBe(45);
    expect(b.db.prepare("SELECT message FROM hub_relay_origins WHERE exchange=?").get(held.exchange.id)?.message).toBe(
      released.message?.id,
    );
    inspectGeneration(b.snapshot());
    expect(() => b.release(held.exchange.id, held.chain.paused_revision)).toThrow();
  });

  it("refuses to continue an old approval after a round trip to the same native ID", async () => {
    const w = await fixture(),
      a = w.open();
    for (let i = 0; i < 6; i++) a.wake();
    const held = a.wake();
    w.move(0, "hub", "laptop");
    w.move(1, "laptop", "hub");
    expect(() => a.release(held.exchange.id, held.chain.paused_revision)).toThrow(
      expect.objectContaining({ status: 409, message: expect.stringMatching(/route/) }),
    );
    expect(a.mailbox.getExchange(held.exchange.id)?.status).toBe("held");
    expect(a.db.prepare("SELECT count(*) n FROM messages").get()?.n).toBe(8);
    inspectGeneration(a.snapshot());
  });

  it("rolls back the entire message, wake and delivery if recording the origin fails", async () => {
    const w = await fixture(),
      a = w.open();
    a.db.exec("CREATE TRIGGER blocked BEFORE INSERT ON hub_relay_origins BEGIN SELECT RAISE(IGNORE); END");
    expect(() => a.send()).toThrow(/origin/);
    expect(a.wake).toThrow(/origin/);
    for (const table of ["peer_exchanges", "relay_peer_delivery", "hub_relay_origins", "peer_wake_chains"])
      expect(a.db.prepare("SELECT count(*) n FROM " + table).get()?.n).toBe(0);
    expect(a.db.prepare("SELECT count(*) n FROM messages").get()?.n).toBe(2);
    a.db.exec("DROP TRIGGER blocked");
    a.send();
    inspectGeneration(a.snapshot());
  });

  it("does not infer a route for a missing sender, missing relay or an unbound chat", async () => {
    const w = await fixture(),
      a = w.open();
    expect(() => new PeerMailboxStore(a.db).recordPassiveExchange(a.input())).toThrow(/unavailable/);
    expect(() => a.mailbox.recordPassiveExchange({ ...a.input(), fromAgentId: "unknown" })).toThrow(/origin/);
    expect(() =>
      a.mailbox.recordPassiveExchange({ ...a.input(), toIdeaId: randomUUID(), toAgentId: "sender" }),
    ).toThrow(/machine route/);
    const id = a.send();
    const other = a.db.prepare("SELECT id FROM agents WHERE machine='hub'").get()?.id;
    expect(() =>
      a.mailbox.recordPassiveExchange({ ...a.input(), idempotencyKey: "one", fromAgentId: String(other) }),
    ).toThrow(/idempotency/);
    expect(a.send()).toBe(id);
    expect(a.db.prepare("SELECT count(*) n FROM messages").get()?.n).toBe(3);
  });

  it("checks the sender machine even when both native sessions and the local enrollment match", async () => {
    const w = await fixture(),
      a = w.open(),
      tree = randomUUID(),
      sourceIdea = randomUUID();
    const sender = "codex-app:same";
    relayOwnerCommand(w.owners, ["register", tree, sourceIdea, "hub"]);
    relayOwnerCommand(w.owners, ["bind", tree, "0", "hub", sender]);
    w.store.poll(
      w.hub,
      [{ provider: "codex-app", session: "same", pane: sender, revision: "r1", status: "recent" }],
      [],
      () => false,
    );
    const other = String(a.db.prepare("SELECT id FROM agents WHERE machine='hub'").get()?.id);
    const check = (id: string) => {
      a.db
        .prepare(
          "INSERT OR IGNORE INTO ideas(id,workstream_id,name,status,created_at,updated_at) VALUES(?,?,'source','active',1,1)",
        )
        .run(sourceIdea, w.ws);
      a.db
        .prepare("INSERT OR REPLACE INTO workstream_threads(agent_id,workstream_id,added_at) VALUES(?,?,0)")
        .run(id, w.ws);
      a.db.exec("DELETE FROM agent_ideas");
      a.db.prepare("INSERT INTO agent_ideas(agent_id,idea_id,by,at) VALUES(?,?,'user',0)").run(id, sourceIdea);
      a.db.exec("BEGIN IMMEDIATE");
      try {
        a.relay.checkSender(sourceIdea, id);
      } finally {
        a.db.exec("ROLLBACK");
      }
    };
    expect(() => check("sender")).toThrow(/sender/);
    expect(() => check(other)).not.toThrow();
  });

  it("keeps historical pickups when the device is revoked and fails undelivered mail without retargeting", async () => {
    const w = await fixture(),
      a = w.open();
    const id = a.send();
    a.relay.poll("hub", w.hub, [w.pane], []);
    a.relay.pickups("hub", w.hub, [id]);
    const queued = a.send("pending");
    w.store.revoke("hub");
    const replacement = w.store.enroll("hub");
    expect(a.relay.poll("hub", replacement, [w.pane], []).messages).toEqual([]);
    expect(a.db.prepare("SELECT state FROM relay_peer_delivery WHERE id=?").get(queued)?.state).toBe("failed");
    expect(a.db.prepare("SELECT state FROM relay_peer_delivery WHERE id=?").get(id)?.state).toBe("picked-up");
    inspectGeneration(a.snapshot());
  });

  it("cannot lose the only evidence of a held exchange by dropping both relay rows", async () => {
    const w = await fixture(),
      a = w.open();
    for (let i = 0; i < 6; i++) a.wake();
    const held = a.wake();
    a.db.prepare("DELETE FROM hub_relay_origins WHERE exchange=?").run(held.exchange.id);
    a.db.prepare("DELETE FROM relay_peer_delivery WHERE id=?").run(held.exchange.id);
    expect(() => inspectGeneration(a.snapshot())).toThrow(/missing route/i);
  });

  it("refuses an unrelated ownership ledger when reopening existing mail", async () => {
    const w = await fixture(),
      a = w.open();
    a.send();
    a.db.close();
    w.owners.exec("DELETE FROM relay_chat_links");
    expect(() => w.open()).toThrow(/history/);
  });

  it.each([
    "DELETE FROM hub_relay_origins",
    "DELETE FROM relay_peer_delivery",
    "UPDATE hub_relay_origins SET sender_key='machine:hub:codex-app:same'",
    "UPDATE relay_peer_delivery SET device_digest=lower(hex(randomblob(32)))",
    "UPDATE relay_peer_delivery SET state='picked-up'",
    "UPDATE peer_exchanges SET to_agent_id='machine:laptop:codex-app:receiver'",
    "UPDATE messages SET text='changed' WHERE via='peer-mailbox'",
    "UPDATE messages SET sent_at=0 WHERE via='peer-mailbox'",
    "INSERT INTO hub_origin_messages SELECT 'laptop',99,message FROM hub_relay_origins",
    "DELETE FROM hub_origin_messages WHERE machine='laptop'",
  ])("rejects invalid historical evidence: %s", async (sql) => {
    const a = (await fixture()).open();
    a.send();
    a.db.exec(sql);
    expect(() => inspectGeneration(a.snapshot())).toThrow(/mismatch|integrity|Missing route/);
  });
});
