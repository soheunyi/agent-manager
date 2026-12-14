import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { machineName, uniqueId, type HubPeerMessage, type HubReceipt } from "../shared/hubProtocol.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { relayChatPane, setupRelayChats, type RelayChat } from "./hubRelayChats.ts";
import { RegistryError } from "./registry.ts";

export type PeerRelayTarget = { relay: true; id: string };
type Pending = { id: string; pane: string; text: string; from_idea_name: string; from_idea_id: string;
  exchange_id: string | null; wake: number; no_reply: number };

export class HubPeerRelay {
  private readonly db: DatabaseSync;
  private readonly lastLookup = new Map<string, string>();

  constructor(db: DatabaseSync, ownersFile: string, devicesFile: string) {
    this.db = db;
    db.prepare("ATTACH DATABASE ? AS peer_owners").run(ownersFile);
    db.prepare("ATTACH DATABASE ? AS peer_devices").run(devicesFile);
    setupRelayChats(db, "peer_owners");
    db.exec(`CREATE TABLE IF NOT EXISTS relay_peer_delivery (
      id TEXT PRIMARY KEY REFERENCES peer_exchanges(id) ON DELETE CASCADE, machine TEXT NOT NULL,
      pane TEXT NOT NULL, device_digest TEXT NOT NULL, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_peer_queue ON relay_peer_delivery(machine,device_digest,state);`);
  }

  private binding(idea: string) {
    return this.db.prepare("SELECT * FROM peer_owners.active_relay_chats WHERE idea=?").get(idea) as RelayChat | undefined;
  }

  target(idea: string): PeerRelayTarget | undefined {
    const row = this.binding(idea);
    if (row) return { relay: true, id: machineKey(row.machine, row.pane) };
  }

  // Called before commit in the exchange writer transaction, including for held rows.
  record(id: string, idea: string, targetId: string, held: boolean) {
    const row = this.binding(idea);
    if (!row && !targetId.startsWith("machine:")) return;
    if (!row || machineKey(row.machine, row.pane) !== targetId) throw new RegistryError(409, "Idea chat changed during send. Retry.");
    const device = this.db.prepare("SELECT digest FROM peer_devices.devices WHERE machine=?").get(row.machine);
    if (typeof device?.digest !== "string") throw new RegistryError(409, "Receiving machine needs enrollment.");
    this.db.prepare("INSERT INTO relay_peer_delivery VALUES(?,?,?,?,?)")
      .run(id, row.machine, row.pane, device.digest, held ? "held" : "queued");
  }

  release(id: string) {
    const changed = this.db.prepare(`UPDATE relay_peer_delivery SET state='queued' WHERE id=? AND state='held'
      AND device_digest=(SELECT digest FROM peer_devices.devices WHERE machine=relay_peer_delivery.machine)`).run(id);
    if (!changed.changes) throw new RegistryError(409, "Held relay recipient has changed. Inspect the exchange.");
  }

  // Match the credential stored when the exchange was addressed, including on retries.
  poll(machine: string, token: string, panes: string[], receipts: HubReceipt[]) {
    if (typeof machine !== "string" || !machineName.test(machine) || !/^amd_[a-f0-9]{64}$/.test(token) ||
        !Array.isArray(panes) || panes.length > 256 || panes.some(p => typeof p !== "string" || !relayChatPane.test(p)) ||
        !Array.isArray(receipts) || receipts.length > 256 ||
        receipts.some(r => !r || typeof r.id !== "string" || !uniqueId.test(r.id) || !["stale","failed","uncertain","buffered"].includes(r.result))) {
      throw new Error("Invalid peer mail poll.");
    }
    const digest = createHash("sha256").update(token).digest("hex");
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const registered = db.prepare("SELECT 1 FROM peer_devices.devices WHERE machine=? AND digest=?").get(machine, digest);
      if (!registered) throw new Error("Machine enrollment changed.");
      for (const item of receipts) {
        const ack = db.prepare(`UPDATE relay_peer_delivery SET state=? WHERE id=? AND machine=? AND device_digest=? AND state IN ('offered','uncertain')`)
          .run(item.result, item.id, machine, digest);
        if (!ack.changes) continue;
        db.prepare(`UPDATE peer_exchanges SET wake_outcome=?,wake_error=? WHERE id=? AND wake=1`)
          .run(item.result === "buffered" || item.result === "uncertain" ? "unconfirmed" : "failed",
            item.result === "buffered" ? "Buffered on the receiving machine. Wake confirmation is unavailable." : "Peer delivery " + item.result, item.id);
        db.prepare("UPDATE messages SET outcome=?,error=? WHERE id=(SELECT message_id FROM peer_exchanges WHERE id=?)")
          .run(item.result === "buffered" ? "queued" : "error", item.result === "buffered" ? null : "Relay delivery " + item.result, item.id);
      }
      const paneList = JSON.stringify(panes);
      const messages: HubPeerMessage[] = [];
      const rows = db.prepare(`SELECT q.id,q.pane,e.text,e.from_idea_name,e.from_idea_id,e.exchange_id,e.wake,e.no_reply
        FROM relay_peer_delivery q JOIN peer_exchanges e ON e.id=q.id
        WHERE q.machine=? AND q.device_digest=? AND q.state IN ('queued','offered') AND e.message_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM peer_owners.paused_relay_chats p WHERE p.machine=q.machine AND p.pane=q.pane)
          AND q.pane IN (SELECT value FROM json_each(?))
        ORDER BY e.created_at,e.rowid LIMIT 16`).all(machine, digest, paneList);
      for (const raw of rows) {
        const row = raw as Pending;
        messages.push({ id: row.id, pane: row.pane, text: row.text, sourceIdea: row.from_idea_id, sourceName: row.from_idea_name,
          chain: row.exchange_id, noReply: Boolean(row.no_reply), wake: Boolean(row.wake) });
      }
      for (const message of messages) db.prepare("UPDATE relay_peer_delivery SET state='offered' WHERE id=?").run(message.id);
      // Start after the last suggested pane, wrapping once in lexical order.
      // A permanently missing chat must not hide later recipients.
      const lookup = db.prepare(`SELECT DISTINCT q.pane FROM relay_peer_delivery q JOIN peer_exchanges e ON e.id=q.id
        WHERE q.machine=? AND q.device_digest=? AND q.state IN ('queued','offered') AND e.message_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM peer_owners.paused_relay_chats p WHERE p.machine=q.machine AND p.pane=q.pane)
          AND q.pane NOT IN (SELECT value FROM json_each(?))
        ORDER BY q.pane <= ?, q.pane LIMIT 128`).all(machine, digest, paneList, this.lastLookup.get(machine) ?? "")
        .map(row => String(row.pane));
      db.exec("COMMIT");
      const last = lookup.at(-1);
      if (last) this.lastLookup.set(machine, last);
      else this.lastLookup.delete(machine);
      return { machine, messages, lookup };
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
}
