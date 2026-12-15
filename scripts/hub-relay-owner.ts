// Run by the local hub operator. Device tokens and phone clients cannot perform these transitions.
import { hasHeldDispatch } from "../server/dispatch/remoteAuthority.ts";
import { enrollmentKey } from "../server/machineRegistry.ts";
import { randomUUID } from "node:crypto";
import { checksum, privateJson, verifyCheckpoint } from "../server/relayCheckpoint.ts";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { machineName, uniqueId } from "../shared/hubProtocol.ts";

import { receivingChatBlockers, recordRelayChat, setupRelayChats, type RelayChat } from "../server/hubRelayChats.ts";

type Owner = { worktree: string; idea: string; owner: string; generation: number };
type Transfer = {
  id: string; worktree: string; generation: number; source: string; destination: string;
  revision: string; relayRef: string; state: "pending" | "accepted" | "cancelled";
};

function receipt(file: string, transferId?: string) {
  const raw = privateJson(file) as Record<string, unknown>;
  const { revision, relayRef, checkout, transferId: receivedId } = raw;
  if (typeof revision !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ||
      typeof relayRef !== "string" || !relayRef.startsWith("refs/relay/") || relayRef.length <= 11) {
    throw new Error("Expected a relay snapshot or checkout receipt.");
  }
  if (transferId !== undefined && (receivedId !== transferId || typeof checkout !== "string" || !checkout.startsWith("/"))) {
    throw new Error("Expected the receiving checkout receipt.");
  }
  const digest = transferId === undefined ? verifyCheckpoint(raw) : raw.checkpointSha256;
  if (digest !== undefined && (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)))
    throw new Error("Expected a checkpoint checksum");
  return { revision, relayRef, digest, location: typeof checkout === "string" ? checksum(checkout) : undefined };
}

// Low-level ledger operations for isolated callers. The CLI supplies the report
// check below for every new bound acceptance. A replay never reacquires ownership.
export function relayOwnerCommand(db: DatabaseSync, args: string[]) {
  return runCommand(db, args, undefined);
}

function runCommand(db: DatabaseSync, args: string[], checkChat: ((machine: string, pane: string) => string) | undefined) {
  const [op, worktree, ...rest] = args;
  if (!worktree || !uniqueId.test(worktree)) throw new Error("Expected the stable worktree UUID.");
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
  `);
  setupRelayChats(db, "main");
  db.exec(`CREATE TABLE IF NOT EXISTS relay_checkpoints(
    transfer_id TEXT PRIMARY KEY REFERENCES transfers(id), digest TEXT NOT NULL,
    location TEXT, challenge TEXT UNIQUE, confirmed_at INTEGER
  )`);
  const checkpoint = (id: string) => db.prepare("SELECT * FROM relay_checkpoints WHERE transfer_id=?").get(id);
  const activeChat = (idea: string) => db.prepare("SELECT * FROM active_relay_chats WHERE idea=?").get(idea) as RelayChat | undefined;
  const getOwner = () => db.prepare("SELECT * FROM owners WHERE worktree=?").get(worktree) as Owner | undefined;
  const pending = () => db.prepare("SELECT * FROM transfers WHERE worktree=? AND state='pending'").get(worktree) as Transfer | undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    let owner = getOwner();
    let transfer: Transfer | undefined;
    const dispatchHeld = hasHeldDispatch(db, worktree);
    if (dispatchHeld && (op === "bind" || op === "confirm"))
      throw new Error("Reconcile remote dispatch before changing chat or transfer");
    if (op === "register") {
      const [idea, source] = rest;
      if (rest.length !== 2 || !idea || !uniqueId.test(idea) || !source || !machineName.test(source)) {
        throw new Error("Expected register WORKTREE IDEA SOURCE.");
      }
      if (!owner) db.prepare("INSERT INTO owners VALUES(?,?,?,0)").run(worktree, idea, source);
      else if (owner.idea !== idea || owner.owner !== source || owner.generation !== 0) throw new Error("Already registered.");
    } else if (!owner) {
      throw new Error("Unknown worktree.");
    } else if (op === "bind") {
      const [generation, machine, pane] = rest;
      if (rest.length !== 3 || !pane || machine !== owner.owner || generation !== String(owner.generation) || pending()) {
        throw new Error("Expected bind WORKTREE CURRENT_GENERATION CURRENT_MACHINE CHAT at a stable handoff.");
      }
      const current = activeChat(owner.idea);
      if (!current) recordRelayChat(db, { idea: owner.idea, worktree, machine, pane, binding: "initial-" + worktree });
      else if (current.worktree !== worktree || current.machine !== machine || current.pane !== pane) {
        throw new Error("Idea already has an active chat. Use an accepted transfer to change it.");
      }
    } else if (op === "begin") {
      const [id, generation, source, destination, report] = rest;
      if (rest.length !== 5 || !id || !uniqueId.test(id) || !generation || !/^(0|[1-9][0-9]*)$/.test(generation) ||
          !source || !machineName.test(source) || !destination || !machineName.test(destination) || source === destination || !report) {
        throw new Error("Expected begin WORKTREE TRANSFER GENERATION SOURCE DESTINATION REPORT.");
      }
      const { revision, relayRef, digest } = receipt(report);
      transfer = db.prepare("SELECT * FROM transfers WHERE id=?").get(id) as Transfer | undefined;
      if (transfer) {
        if (transfer.worktree !== worktree || transfer.source !== source || transfer.destination !== destination ||
            String(transfer.generation) !== generation || transfer.revision !== revision || transfer.relayRef !== relayRef ||
            checkpoint(id)?.digest !== digest) {
          throw new Error("Transfer ID already used for another handoff.");
        }
      } else {
        if (dispatchHeld) throw new Error("Reconcile remote dispatch before transfer");
        if (owner.owner !== source || String(owner.generation) !== generation || pending()) throw new Error("Stale or pending handoff.");
        db.prepare("INSERT INTO transfers VALUES(?,?,?,?,?,?,?,'pending')")
          .run(id, worktree, owner.generation, source, destination, revision, relayRef);
        if (digest) db.prepare("INSERT INTO relay_checkpoints(transfer_id,digest) VALUES(?,?)").run(id, digest);
      }
      transfer = db.prepare("SELECT * FROM transfers WHERE id=?").get(id) as Transfer;
    } else if (op === "accept" || op === "cancel") {
      const [id, machine, file, pane] = rest;
      if (!id || !machine || !uniqueId.test(id) || !machineName.test(machine) || (op === "accept" ? ![3, 4].includes(rest.length) : rest.length !== 2)) {
        throw new Error("Expected accept WORKTREE TRANSFER DESTINATION CHECKOUT_RECEIPT [CHAT] or cancel WORKTREE TRANSFER SOURCE.");
      }
      transfer = db.prepare("SELECT * FROM transfers WHERE worktree=? AND id=?").get(worktree, id) as Transfer | undefined;
      if (!transfer) throw new Error("Unknown handoff.");
      if (dispatchHeld && transfer.state === "pending") throw new Error("Reconcile remote dispatch before transfer");
      if (machine !== (op === "accept" ? transfer.destination : transfer.source)) throw new Error("Wrong machine for this handoff.");
      if (op === "accept") {
        if (!file) throw new Error("Expected the receiving checkout receipt.");
        const { revision, relayRef, digest, location } = receipt(file, id);
        const saved = checkpoint(id);
        if (revision !== transfer.revision || relayRef !== transfer.relayRef || digest !== saved?.digest ||
            (saved && transfer.state === "accepted" && saved.location !== location))
          throw new Error("Different checkout receipt.");
        if (saved && transfer.state === "pending")
          db.prepare("UPDATE relay_checkpoints SET location=?,challenge=? WHERE transfer_id=?")
            .run(location!, pane?.startsWith("codex-app:") ? randomUUID() : null, id);
      }
      if (op === "accept") {
        const current = activeChat(owner.idea);
        if (transfer.state === "accepted") {
          const prior = db.prepare("SELECT pane FROM relay_chat_links WHERE binding=?").get(id);
          if (prior?.pane !== pane) throw new Error("Acceptance was recorded with another chat.");
        } else if (transfer.state === "pending" && current?.worktree === worktree) {
          if (!pane || current.machine !== transfer.source) throw new Error("Expected receiving chat for the bound idea.");
          const enrollment = checkChat?.(machine, pane);
          if (enrollment && pane.startsWith("codex-app:") && checkpoint(id)) {
            // Pin the actual accepting device under both locks. A later
            // enrollment using the same display name cannot acknowledge it.
            db.exec(`CREATE TABLE IF NOT EXISTS relay_confirmation_devices(
              transfer_id TEXT PRIMARY KEY REFERENCES relay_checkpoints(transfer_id),
              enrollment TEXT NOT NULL
            ) STRICT`);
            db.prepare("INSERT INTO relay_confirmation_devices VALUES(?,?)").run(id, enrollment);
          }
          recordRelayChat(db, { idea: owner.idea, worktree, machine, pane, binding: id });
        } else if (pane) throw new Error("Bind the source chat before starting this handoff.");
      }
      const state = op === "accept" ? "accepted" : "cancelled";
      if (transfer.state === "pending") {
        if (owner.generation !== transfer.generation || owner.owner !== transfer.source) throw new Error("Stale ownership record.");
        db.prepare("UPDATE owners SET owner=?,generation=generation+1 WHERE worktree=?").run(machine, worktree);
        db.prepare("UPDATE transfers SET state=? WHERE id=?").run(state, id);
        transfer = { ...transfer, state };
      } else if (transfer.state !== state) throw new Error("Handoff already " + transfer.state + ".");
    } else if (op === "confirm") {
      const [id, machine, file] = rest;
      if (rest.length !== 3 || !id || !uniqueId.test(id) || !machine || !file || pending() || owner.owner !== machine)
        throw new Error("Expected confirm WORKTREE TRANSFER CURRENT_MACHINE ACK on a stable owner");
      const chat = activeChat(owner.idea);
      const saved = checkpoint(id);
      const accepted = db.prepare(`SELECT revision FROM transfers WHERE id=? AND worktree=? AND destination=?
        AND state='accepted' AND generation=?`).get(id, worktree, machine, owner.generation - 1);
      const ack = privateJson(file) as Record<string, unknown>;
      if (!accepted || !saved?.challenge || !chat || chat.binding !== id || chat.worktree !== worktree ||
          chat.machine !== machine || ack?.chat !== chat.pane || ack.transferId !== id ||
          ack.challenge !== saved.challenge || ack.revision !== accepted.revision ||
          ack.checkpointSha256 !== saved.digest || ack.checkoutSha256 !== saved.location)
        throw new Error("Acknowledgment does not match the current receiving chat and checkout");
      if (saved.confirmed_at === null) {
        if (!checkChat) throw new Error("Acknowledgment requires the operator CLI");
        const current = checkChat(machine, chat.pane);
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='relay_confirmation_devices'").get() ||
            !db.prepare("SELECT 1 FROM relay_confirmation_devices WHERE transfer_id=? AND enrollment=?").get(id, current))
          throw new Error("Receiving enrollment changed or was never verified. Keep the sender paused.");
        db.prepare("UPDATE relay_checkpoints SET confirmed_at=? WHERE transfer_id=?").run(Date.now(), id);
      }
    } else if (op !== "status" || rest.length) {
      throw new Error("Expected register, bind, status, begin, accept, confirm or cancel.");
    }
    owner = getOwner()!;
    const inFlight = pending();
    const chat = activeChat(owner.idea);
    const chatHistory = db.prepare("SELECT machine,pane,MAX(seq) AS last_link FROM relay_chat_links WHERE idea=? GROUP BY machine,pane ORDER BY last_link DESC")
      .all(owner.idea).map(({ machine, pane }) => ({ machine, pane }));
    // A cancellation also advances the generation. Never present an earlier
    // acknowledgment as evidence for a later generation or another worktree.
    const confirmation = !dispatchHeld && !inFlight && chat?.worktree === worktree && chat.machine === owner.owner
      ? db.prepare(`SELECT c.transfer_id AS transferId,c.digest AS checkpointSha256,c.challenge,
          c.confirmed_at AS confirmedAt FROM relay_checkpoints c JOIN transfers t ON t.id=c.transfer_id
          WHERE t.state='accepted' AND t.id=? AND t.worktree=? AND t.destination=? AND t.generation=?
            AND c.challenge IS NOT NULL`).get(chat.binding, worktree, owner.owner, owner.generation - 1)
      : undefined;
    // An older ledger may contain both writers. Do not grant departure
    // based on the chat until that operation has been reconciled.
    const conflict = dispatchHeld && chat?.worktree === worktree;
    const result = { ...owner, ...(dispatchHeld && { dispatchHeld }), ...(confirmation && { confirmation }),
      activeChat: chat ?? null, chatHistory, writableMachine: inFlight || conflict ? null : owner.owner,
      pending: inFlight ?? null, ...(transfer && { transfer }) };
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

if (import.meta.main) {
  try {
    const directory = join(homedir(), ".config", "agent-manager", "hub");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, "relay-owners.db"));
    let reports: DatabaseSync | undefined;
    try {
      const result = runCommand(db, process.argv.slice(2), (machine, pane) => {
        // HubStore takes the device lock first. We already hold the ledger lock,
        // so fail immediately on contention. Hold both until the ledger commits.
        const file = join(directory, "devices.db");
        if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing hub device store.");
        reports = new DatabaseSync(file);
        reports.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
        let blockers: string[];
        try {
          blockers = receivingChatBlockers(reports, machine, pane);
        } catch {
          // JSON errors can contain private portions of a device report.
          throw new Error("Cannot verify the destination report.");
        }
        if (blockers.length) throw new Error((process.argv[2] === "confirm" ? "Acknowledgment unverified. " : "Relay stays pending. ") + blockers.join(", "));
        return enrollmentKey(String(reports.prepare("SELECT digest FROM devices WHERE machine=?").get(machine)?.digest));
      });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      // Closing rolls back the read-only reservation, including on errors.
      try { reports?.close(); } finally { db.close(); }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Relay ownership command failed.");
    process.exitCode = 1;
  }
}
