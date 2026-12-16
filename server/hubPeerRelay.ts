import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { machineName, parseAgent, uniqueId, type HubPeerMessage, type HubReceipt } from "../shared/hubProtocol.ts";
import { enrollmentKey } from "./machineRegistry.ts";
import { acceptedSender } from "./pairedSender.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { pausedChats, relayChatPane, relayEnrollmentFilter, setupRelayChats, type RelayChat } from "./hubRelayChats.ts";
import { installPairedHistory, rememberRoute, releaseRoute } from "./pairedPeerHistory.ts";
import { setupPeerRelayDelivery } from "./peerMailbox.ts";
import type { HubStore } from "./hubStore.ts";
import { RegistryError } from "./registry.ts";

export type PeerRelayTarget = { relay: true; id: string };
type Pending = { id: string; pane: string; text: string; from_idea_name: string; from_idea_id: string;
  exchange_id: string | null; wake: number; no_reply: number };

// Keep discovery, delivery and the optional idle check on the same queue.
// Include offered rows until acknowledged, even if the device missed a reply.
const eligible = (db: DatabaseSync) => `q.machine=? AND q.device_digest=? AND q.state IN ('queued','offered') AND e.message_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM (${pausedChats(db, "peer_owners")}) p WHERE p.machine=q.machine AND p.pane=q.pane)`;

// An ownership file alone does not enable delivery on a read-only hub.
export function connectPeerRelay(db: DatabaseSync, directory: string, store: HubStore | undefined) {
  if (!store) return;
  const relay = new HubPeerRelay(db, join(directory, "relay-owners.db"), join(directory, "devices.db"), process.env.AM_HUB_LOCAL_ENROLLMENT);
  store.peerRelay = relay;
  return relay;
}

export class HubPeerRelay {
  private readonly db: DatabaseSync;
  private readonly lastLookup = new Map<string, string>();

  private readonly paired: boolean;
  private readonly localEnrollment?: string;

  private readonly returnEnrollment?: string;
  constructor(db: DatabaseSync, ownersFile: string, devicesFile: string, localEnrollment?: string, returnEnrollment?: string) {
    this.returnEnrollment = returnEnrollment;
    this.localEnrollment = localEnrollment;
    this.db = db;
    db.prepare("ATTACH DATABASE ? AS peer_owners").run(ownersFile);
    db.prepare("ATTACH DATABASE ? AS peer_devices").run(devicesFile);
    setupRelayChats(db, "peer_owners");
    setupPeerRelayDelivery(db);
    this.paired = installPairedHistory(db);
  }

  private binding(idea: string) {
    return this.db.prepare("SELECT * FROM peer_owners.active_relay_chats WHERE idea=?").get(idea) as RelayChat | undefined;
  }

  target(idea: string): PeerRelayTarget | undefined {
    const row = this.binding(idea);
    if (row) return { relay: true, id: machineKey(row.machine, row.pane) };
  }

  localSender(pane: string) {
    if (!this.paired || !this.db.isTransaction) throw new Error("Expected paired writer");
    const rows = this.db.prepare("SELECT * FROM peer_owners.active_relay_chats WHERE machine='hub' AND pane=?")
      .all(pane) as RelayChat[];
    if (rows.length !== 1) throw new RegistryError(409,"Expected one active receiving idea");
    const chat = rows[0]!;
    return { idea: chat.idea, id: acceptedSender(this.db, chat, this.localEnrollment) };
  }

  returningSender(pane: string, transfer: string) {
    if (!this.paired || !this.db.isTransaction || !this.returnEnrollment) throw new RegistryError(409, "Return unavailable");
    const rows = this.db.prepare("SELECT * FROM peer_owners.active_relay_chats WHERE machine='laptop' AND pane=?")
      .all(pane) as RelayChat[];
    const chat=rows[0];
    if (rows.length!==1 || !chat || chat.binding!==transfer) throw new RegistryError(409,"Return chat changed");
    return { idea: chat.idea, tree: chat.worktree, id: acceptedSender(this.db,chat,this.returnEnrollment,"laptop") };
  }

  // The normal registry reads local desktop sessions. A user link can survive
  // handoff as history and the same native ID can occur on two machines.
  // Verify the local reporter and active binding together under the writer lock.
  checkSender(idea: string, agent: string) {
    if (!this.db.isTransaction) throw new Error("Expected peer writer transaction");
    const row = this.binding(idea);
    if (!row) return;
    const denied = new RegistryError(409, "Active relay sender not verified. Check ownership, enrollment and chat.");
    if (this.paired && (row.machine === "hub" || row.machine === "laptop") && !row.binding.startsWith("initial-") &&
        this.db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='workstream_binding'").get()) {
      const sender = row.machine==="hub" ? this.localSender(row.pane) : this.returningSender(row.pane,row.binding);
      if (sender.id !== agent || sender.idea !== idea) throw denied;
      return;
    }
    const state = this.db.prepare(`SELECT d.digest,d.received,d.agents
      FROM peer_devices.devices d JOIN peer_owners.owners o ON o.owner=d.machine
      JOIN main.agents a ON a.id=? AND a.ended_at IS NULL
      JOIN main.agent_ideas l ON l.agent_id=a.id AND l.idea_id=o.idea AND l.by='user'
      JOIN main.ideas i ON i.id=l.idea_id AND i.pending IS NOT 'new'
      JOIN main.workstream_threads w ON w.agent_id=a.id AND w.workstream_id=i.workstream_id
      WHERE d.machine=? AND o.worktree=? AND o.idea=?
        ${this.paired ? "AND a.machine=d.machine" : ""}
        AND a.source||':'||a.external_id=? AND a.source IN ('codex-app','claude-app')
        AND a.session_unknown=0 AND a.pane_id IS NULL AND a.agent_session IS NULL
        AND NOT EXISTS (SELECT 1 FROM (${pausedChats(this.db, "peer_owners")}) p WHERE p.machine=d.machine AND p.pane=a.source||':'||a.external_id)
        AND NOT EXISTS (SELECT 1 FROM main.agent_ideas x WHERE x.idea_id=o.idea AND x.by='user' AND x.agent_id<>a.id)`)
      .get(agent, row.machine, row.worktree, idea, row.pane);
    if (!state || typeof state.digest !== "string" || typeof state.received !== "number" ||
        enrollmentKey(state.digest) !== this.localEnrollment ||
        !relayEnrollmentFilter(this.db, "peer_owners", state.digest, state.received)(row)) throw denied;
    const age = Date.now() - state.received;
    if (!Number.isSafeInteger(age) || age < 0 || age >= 45_000) throw denied;
    const agents = JSON.parse(String(state.agents));
    if (!Array.isArray(agents) || agents.length > 256) throw denied;
    const matches = agents.map(parseAgent).filter(a => a.pane === row.pane);
    if (matches.length !== 1 || !["recent", "active", "working"].includes(matches[0]!.status)) throw denied;
  }

  // Called before commit in the exchange writer transaction, including for held rows.
  record(id: string, idea: string, targetId: string, held: boolean) {
    const row = this.binding(idea);
    if (!row && !targetId.startsWith("machine:")) {
      if (this.paired) throw new RegistryError(409, "Paired mail requires an explicit machine route");
      return;
    }
    if (!row || machineKey(row.machine, row.pane) !== targetId) throw new RegistryError(409, "Idea chat changed during send. Retry.");
    const device = this.db.prepare("SELECT digest FROM peer_devices.devices WHERE machine=?").get(row.machine);
    if (typeof device?.digest !== "string") throw new RegistryError(409, "Receiving machine needs enrollment.");
    // Keep idempotent replays available. Only a new exchange reaches this
    // transaction, including a wake waiting for the user's approval.
    if (!relayEnrollmentFilter(this.db, "peer_owners", device.digest)(row))
      throw new RegistryError(409, "The accepting device changed or cannot be verified. Inspect the relay.");
    this.db.prepare("INSERT INTO relay_peer_delivery VALUES(?,?,?,?,?)")
      .run(id, row.machine, row.pane, device.digest, held ? "held" : "queued");
    if (this.paired) rememberRoute(this.db,id,row);
  }

  release(id: string) {
    const changed = this.db.prepare(`UPDATE relay_peer_delivery SET state='queued' WHERE id=? AND state='held'
      AND device_digest=(SELECT digest FROM peer_devices.devices WHERE machine=relay_peer_delivery.machine)`).run(id);
    if (!changed.changes) throw new RegistryError(409, "Held relay recipient has changed. Inspect the exchange.");
    if (this.paired && !releaseRoute(this.db, id))
      throw new RegistryError(409, "Held peer route changed. Inspect the exchange.");
  }

  // Never retarget mail after key rotation. An offer may already be in the
  // original device's inbox, so distinguish it from a known failed send.
  private retireOldEnrollments() {
    const rows = this.db.prepare(`UPDATE relay_peer_delivery AS q
      SET state=CASE WHEN state='offered' THEN 'uncertain' ELSE 'failed' END
      WHERE state IN ('queued','offered') AND NOT EXISTS
        (SELECT 1 FROM peer_devices.devices d WHERE d.machine=q.machine AND d.digest=q.device_digest)
      RETURNING id,state`).all();
    for (const row of rows) {
      const offered = row.state === "uncertain";
      const reason = offered ? "Enrollment changed after offer. Delivery is uncertain." : "Enrollment changed before delivery.";
      this.db.prepare(`UPDATE peer_exchanges SET wake_error=?,wake_outcome=CASE WHEN wake=1 THEN ? ELSE wake_outcome END
        WHERE id=?`).run(reason, offered ? "unconfirmed" : "failed", row.id!);
      this.db.prepare(`UPDATE messages SET outcome='error',error=?
        WHERE id=(SELECT message_id FROM peer_exchanges WHERE id=?)`).run(reason, row.id!);
    }
  }

  sweep() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.retireOldEnrollments();
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  // The hook consumed an offered message. This says nothing about human
  // attention, a successful wake or task completion. Check the original
  // delivery, never the idea's current owner (which may have moved again).
  pickups(machine: string, token: string, ids: unknown): string[] {
    if (typeof machine !== "string" || !machineName.test(machine) ||
        typeof token !== "string" || !/^amd_[a-f0-9]{64}$/.test(token) ||
        !Array.isArray(ids) || ids.length > 64 || ids.some(id => typeof id !== "string" || !uniqueId.test(id)))
      throw new Error("Invalid peer pickup report");
    const digest = createHash("sha256").update(token).digest("hex");
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM peer_devices.devices WHERE machine=? AND digest=?").get(machine, digest))
        throw new Error("Machine enrollment changed");
      const find = db.prepare(`SELECT q.state,m.id AS message FROM relay_peer_delivery q
        JOIN peer_exchanges e ON e.id=q.id JOIN messages m ON m.id=e.message_id
        WHERE q.id=? AND q.machine=? AND q.device_digest=?
          AND q.state IN ('offered','uncertain','buffered','picked-up')
          AND m.via='peer-mailbox' AND m.to_agent_id=e.to_agent_id
          AND e.to_agent_id='machine:'||q.machine||':'||q.pane`);
      const mark = db.prepare(`UPDATE messages SET read_at=coalesce(read_at,?),outcome='queued',error=NULL WHERE id=?`);
      const finish = db.prepare("UPDATE relay_peer_delivery SET state='picked-up' WHERE id=?");
      const wake = db.prepare(`UPDATE peer_exchanges SET wake_outcome='unconfirmed',
        wake_error='Collected by the receiving hook. Wake confirmation is unavailable.' WHERE id=? AND wake=1`);
      const confirmed: string[] = [];
      const now = Date.now();
      for (const id of new Set(ids)) {
        const row = find.get(id, machine, digest);
        if (!row) continue;
        if (row.state !== "picked-up") {
          mark.run(now, row.message!);
          finish.run(id);
          wake.run(id);
        }
        confirmed.push(id);
      }
      db.exec("COMMIT");
      return confirmed;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  // Called after the authenticated normal poll. An unknown result keeps
  // the separate peer poll. This read cannot offer a message or confirm it.
  idle(machine: string, token: string): boolean {
    if (typeof machine !== "string" || !machineName.test(machine) || typeof token !== "string" ||
        !/^amd_[a-f0-9]{64}$/.test(token) || this.db.isTransaction) return false;
    const digest = createHash("sha256").update(token).digest("hex");
    const row = this.db.prepare(`SELECT 1 FROM peer_devices.devices d
      WHERE d.machine=? AND d.digest=? AND NOT EXISTS (
        SELECT 1 FROM relay_peer_delivery q JOIN peer_exchanges e ON e.id=q.id
        WHERE ${eligible(this.db)})`).get(machine, digest, machine, digest);
    return Boolean(row);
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
      this.retireOldEnrollments();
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
      const available = eligible(db);
      const paneList = JSON.stringify(panes);
      const messages: HubPeerMessage[] = [];
      const rows = db.prepare(`SELECT q.id,q.pane,e.text,e.from_idea_name,e.from_idea_id,e.exchange_id,e.wake,e.no_reply
        FROM relay_peer_delivery q JOIN peer_exchanges e ON e.id=q.id
        WHERE ${available}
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
        WHERE ${available}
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
