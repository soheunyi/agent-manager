import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { connectPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function binding() {
  const dir = mkdtempSync(join(tmpdir(), "am-relay-limits-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const relayFile = join(dir, "relay-owners.db"),
    devices = join(dir, "devices.db");
  const owners = new DatabaseSync(relayFile);
  cleanup.push(() => owners.close());
  const idea = randomUUID(),
    tree = randomUUID(),
    pane = "codex-app:waiting";
  relayOwnerCommand(owners, ["register", tree, idea, "laptop"]);
  relayOwnerCommand(owners, ["bind", tree, "0", "laptop", pane]);
  function openStore() {
    const store = new HubStore(devices, { relayFile });
    cleanup.push(() => store.close());
    return store;
  }
  return { dir, idea, pane, devices, openStore };
}

it("leaves an ownership-only hub on local delivery without adding registry tables or opening devices", () => {
  const { dir, devices, openStore } = binding();
  const registry = new Registry(":memory:");
  cleanup.push(() => registry.close());
  const db = registry.getDatabase();
  const table = () => db.prepare("SELECT 1 FROM sqlite_master WHERE name='relay_peer_delivery'").get();
  expect(connectPeerRelay(db, dir, undefined)).toBeUndefined();
  expect(existsSync(devices)).toBe(false);
  expect(table()).toBeUndefined();
  const store = openStore();
  const relay = connectPeerRelay(db, dir, store);
  expect(table()).toBeTruthy();
  expect(store.peerRelay).toBe(relay);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it.each(["poll", "sweep"])("retires queued and offered mail when enrollment changes at %s", (mode) => {
  const { dir, idea, pane, openStore } = binding();
  const store = openStore();
  const token = store.enroll("laptop");
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY,outcome TEXT,error TEXT);
    CREATE TABLE peer_exchanges(id TEXT PRIMARY KEY,message_id INTEGER,wake INTEGER,wake_outcome TEXT,wake_error TEXT,
      text TEXT,from_idea_name TEXT,from_idea_id TEXT,exchange_id TEXT,no_reply INTEGER,created_at INTEGER);`);
  const relay = connectPeerRelay(db, dir, store)!;
  const queue = (key: number) => {
    const id = randomUUID();
    db.prepare("INSERT INTO messages VALUES (?, 'queued', NULL)").run(key);
    db.prepare("INSERT INTO peer_exchanges VALUES (?, ?, 1, 'none',NULL,'fixture','source','idea',NULL,1,?)").run(
      id,
      key,
      key,
    );
    relay.record(id, idea, relay.target(idea)!.id, false);
    return id;
  };
  const first = queue(1);
  expect(relay.poll("laptop", token, [pane], []).messages.map((m) => m.id)).toEqual([first]);
  queue(2);
  store.revoke("laptop");
  if (mode === "sweep") relay.sweep();
  const replacement = store.enroll("laptop");
  if (mode === "poll") expect(relay.poll("laptop", replacement, [pane], []).messages).toEqual([]);
  expect(db.prepare("SELECT wake_outcome FROM peer_exchanges ORDER BY message_id").all()).toEqual([
    { wake_outcome: "unconfirmed" },
    { wake_outcome: "failed" },
  ]);
  const messages = db.prepare("SELECT outcome,error FROM messages ORDER BY id").all();
  expect(messages).toEqual([
    { outcome: "error", error: expect.stringContaining("uncertain") },
    { outcome: "error", error: expect.stringContaining("before delivery") },
  ]);
  expect(relay.poll("laptop", replacement, [pane], [{ id: first, result: "buffered" }]).messages).toEqual([]);
  expect(db.prepare("SELECT outcome,error FROM messages ORDER BY id").all()).toEqual(messages);
  const latest = queue(3);
  expect(relay.poll("laptop", replacement, [pane], []).messages.map((m) => m.id)).toEqual([latest]);
});

it("caps waiting idea mail per phone, accepts retries and clears expired text even without a reporter", () => {
  const { idea, devices, openStore } = binding();
  const store = openStore();
  store.enroll("laptop");
  const first = randomUUID(),
    second = randomUUID(),
    id = randomUUID();
  for (const phone of [first, second]) store.grant(phone, "laptop");
  const start = 1000,
    deadline = start + 7 * 86400000;
  store.queueIdea(first, idea, id, "first", start);
  for (let n = 1; n < 32; n++) store.queueIdea(first, idea, randomUUID(), "later", start);
  expect(store.queueIdea(first, idea, id, "first", deadline - 1)).toBe(id);
  expect(() => store.queueIdea(first, idea, randomUUID(), "over", deadline - 1)).toThrow("limit");
  store.queueIdea(second, idea, randomUUID(), "other", deadline - 1);
  expect(store.view(first, deadline)[0]!.recent.every((item) => item.state === "expired")).toBe(true);
  store.expire(deadline);
  const db = new DatabaseSync(devices, { readOnly: true });
  cleanup.push(() => db.close());
  expect(db.prepare("SELECT count(*) AS n FROM commands WHERE state='expired' AND text IS NULL").get()?.n).toBe(32);
  expect(db.prepare("SELECT text FROM commands WHERE state='waiting'").all()).toEqual([{ text: "other" }]);
  expect(store.queueIdea(first, idea, id, "first", deadline)).toBe(id);
  store.queueIdea(first, idea, randomUUID(), "new", deadline);
  expect(db.prepare("SELECT count(*) AS n FROM commands WHERE state='waiting'").get()?.n).toBe(2);
});
