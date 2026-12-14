import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";

it("finds a waiting chat beyond 128 missing panes while offering a full message batch", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE peer_exchanges (
      id TEXT PRIMARY KEY, text TEXT, from_idea_name TEXT, from_idea_id TEXT, exchange_id TEXT,
      wake INTEGER, no_reply INTEGER, message_id INTEGER, created_at INTEGER
    )`);
    const relay = new HubPeerRelay(db, ":memory:", ":memory:");
    db.exec("CREATE TABLE peer_devices.devices (machine TEXT PRIMARY KEY, digest TEXT)");
    const token = "amd_" + "1".repeat(64);
    const digest = createHash("sha256").update(token).digest("hex");
    db.prepare("INSERT INTO peer_devices.devices VALUES (?,?)").run("laptop", digest);
    const exchange = db.prepare("INSERT INTO peer_exchanges VALUES (?, 'hello', 'source', 'idea', NULL, 0, 1, 1, ?)");
    const route = db.prepare("INSERT INTO relay_peer_delivery VALUES (?, 'laptop', ?, ?, 'queued')");
    const ready = "codex-app:ready";
    const waiting = Array.from({ length: 129 }, (_, n) => "codex-app:waiting-" + String(n).padStart(3, "0"));
    const panes = [...Array<string>(16).fill(ready), ...waiting];
    for (const [index, pane] of panes.entries()) {
      const id = "exchange-" + index;
      exchange.run(id, index);
      route.run(id, pane, digest);
    }
    const first = relay.poll("laptop", token, [ready], []);
    expect(first.messages.map(m => m.pane)).toEqual(Array(16).fill(ready));
    expect(first.lookup).toEqual(waiting.slice(0, 128));
    const second = relay.poll("laptop", token, [ready], []);
    expect(second.lookup[0]).toBe(waiting[128]);
    expect(second.messages).toEqual(first.messages);
    const located = waiting[128]!;
    expect(relay.poll("laptop", token, [located], []).messages.map(m => m.pane)).toEqual([located]);
  } finally {
    db.close();
  }
});
