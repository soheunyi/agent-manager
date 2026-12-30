// A legacy message ID is local to the original registry. A relay exchange
// created after pairing can cross that boundary, and a held wake has no
// message ID until release. Keep its own stable origin, keyed by exchange.
import type { DatabaseSync } from "node:sqlite";
import { machineKey } from "../shared/machineIdentity.ts";
import { relayChatPane, type RelayChat } from "./relayChatTypes.ts";

const table = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name);

export function installPairedHistory(db: DatabaseSync) {
  if (!table(db, "hub_pair")) return false;
  if (!table(db, "hub_relay_origins") && db.prepare("SELECT 1 FROM main.relay_peer_delivery").get())
    throw new Error("Cannot infer the original peer route from a later binding");
  createPairedHistory(db,"main");
  checkPairedMessages(db);
  checkPairedBindings(db);
  return true;
}

export function createPairedHistory(db: DatabaseSync, schema: "main" | "paired") {
  db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.hub_relay_origins(
    exchange TEXT PRIMARY KEY REFERENCES peer_exchanges(id),
    message INTEGER UNIQUE REFERENCES messages(id),
    sender TEXT NOT NULL REFERENCES agents(id), sender_key TEXT NOT NULL,
    idea TEXT NOT NULL, recipient TEXT NOT NULL, binding TEXT NOT NULL,
    enrollment TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ${schema}.hub_relay_senders(
    exchange TEXT PRIMARY KEY REFERENCES hub_relay_origins(exchange), binding TEXT NOT NULL,
    sender TEXT NOT NULL REFERENCES agents(id), enrollment TEXT NOT NULL
  ) STRICT`);
}

export function checkPairedBindings(db: DatabaseSync) {
  if (table(db,"hub_relay_senders") && db.prepare("SELECT 1 FROM main.hub_relay_senders").get() &&
      db.prepare(`SELECT 1 FROM main.hub_relay_senders s
        JOIN main.hub_relay_origins h ON h.exchange=s.exchange
        JOIN main.peer_exchanges e ON e.id=s.exchange
        LEFT JOIN peer_owners.relay_chat_links c ON c.binding=s.binding
        LEFT JOIN peer_owners.transfers t ON t.id=s.binding
        LEFT JOIN peer_owners.relay_confirmation_devices p ON p.transfer_id=s.binding
        LEFT JOIN peer_owners.relay_checkpoints r ON r.transfer_id=s.binding
        WHERE c.idea IS NOT e.from_idea_id OR c.machine NOT IN ('hub','laptop') OR h.sender_key IS NOT 'machine:'||c.machine||':'||c.pane
          OR t.state IS NOT 'accepted' OR t.worktree IS NOT c.worktree OR t.destination IS NOT c.machine
          OR p.enrollment IS NOT s.enrollment OR r.confirmed_at IS NULL OR r.challenge IS NULL`).get())
    throw new Error("Missing paired sender history");
  if (
    db
      .prepare(
        `SELECT 1 FROM main.hub_relay_origins h
      LEFT JOIN peer_owners.relay_chat_links c ON c.binding=h.binding
      WHERE c.idea IS NOT h.idea OR h.recipient IS NOT ('machine:'||c.machine||':'||c.pane)`,
      )
      .get()
  )
    throw new Error("Missing paired chat history");
}

export function rememberRoute(db: DatabaseSync, id: string, chat: RelayChat) {
  const recipient = machineKey(chat.machine, chat.pane);
  if (
    !db.isTransaction ||
    !relayChatPane.test(chat.pane) ||
    db
      .prepare(
        `INSERT INTO main.hub_relay_origins
       SELECT e.id,e.message_id,a.id,k.global_key,e.to_idea_id,e.to_agent_id,?,q.device_digest
       FROM main.peer_exchanges e JOIN main.relay_peer_delivery q ON q.id=e.id
       JOIN main.agents a ON a.id=e.from_agent_id JOIN main.hub_agent_keys k ON k.agent_id=a.id
       WHERE e.id=? AND e.to_idea_id=? AND e.to_agent_id=? AND a.machine=k.machine AND a.ended_at IS NULL
         AND k.global_key='machine:'||a.machine||':'||k.local_key
         AND ((e.status='held' AND e.message_id IS NULL) OR (e.status='delivered' AND e.message_id IS NOT NULL))`,
      )
      .run(chat.binding, id, chat.idea, recipient).changes !== 1
  )
    throw new Error("Cannot identify paired peer origin");
  if (table(db,"workstream_binding")) {
    const sender = db.prepare(`SELECT e.from_agent_id,c.binding FROM main.peer_exchanges e
      JOIN peer_owners.active_relay_chats c ON c.idea=e.from_idea_id
      WHERE e.id=? AND c.machine IN ('hub','laptop') AND c.binding NOT GLOB 'initial-*'`).get(id);
    if (sender && db.prepare(`INSERT INTO main.hub_relay_senders
       SELECT ?,transfer_id,?,enrollment FROM peer_owners.relay_confirmation_devices WHERE transfer_id=?`)
       .run(id,sender.from_agent_id!,sender.binding!).changes !== 1)
      throw new Error("Missing paired sender binding");
    if (!sender && db.prepare("SELECT 1 FROM main.hub_relay_origins WHERE exchange=? AND sender_key GLOB 'machine:hub:*'").get(id))
      throw new Error("Missing paired sender binding");
  }
}

export function releaseRoute(db: DatabaseSync, id: string) {
  // Same machine and same pane can be active again after a round trip.
  // A continued wake needs the original binding as well.
  return (
    db.isTransaction &&
    db
      .prepare(
        `UPDATE main.hub_relay_origins AS h SET message=(
        SELECT message_id FROM main.peer_exchanges WHERE id=h.exchange)
      WHERE h.exchange=? AND h.message IS NULL AND NOT EXISTS (
        SELECT 1 FROM main.hub_relay_senders s JOIN main.peer_exchanges e ON s.exchange=e.id
        LEFT JOIN peer_owners.active_relay_chats c ON c.idea=e.from_idea_id
        WHERE s.exchange=h.exchange AND c.binding IS NOT s.binding
      ) AND EXISTS (
        SELECT 1 FROM main.peer_exchanges e JOIN main.relay_peer_delivery q ON q.id=e.id
        JOIN peer_owners.active_relay_chats c ON c.idea=e.to_idea_id
        WHERE e.id=h.exchange AND e.status='released' AND e.message_id IS NOT NULL
        AND e.from_agent_id=h.sender AND e.to_agent_id=h.recipient AND e.to_idea_id=h.idea
        AND q.device_digest=h.enrollment AND c.binding=h.binding AND c.machine=q.machine AND c.pane=q.pane)`,
      )
      .run(id).changes === 1
  );
}

export function checkPairedMessages(db: DatabaseSync) {
  const relay = table(db, "hub_relay_origins");
  if (table(db, "hub_relay_senders") && db.prepare(`SELECT 1 FROM main.hub_relay_senders s
    LEFT JOIN main.hub_relay_origins h ON h.exchange=s.exchange
    WHERE h.sender IS NOT s.sender OR (h.sender_key NOT GLOB 'machine:hub:codex-app:*' AND h.sender_key NOT GLOB 'machine:laptop:codex-app:*')`).get())
    throw new Error("Invalid paired sender history");
  if (relay && table(db,"workstream_binding") && table(db,"hub_relay_senders") &&
      db.prepare(`SELECT 1 FROM main.hub_relay_origins h LEFT JOIN main.hub_relay_senders s ON s.exchange=h.exchange
        WHERE s.exchange IS NULL AND (h.sender_key GLOB 'machine:hub:*'
          OR NOT EXISTS (SELECT 1 FROM main.hub_origin_agents WHERE agent_id=h.sender))`).get())
    throw new Error("Missing paired sender history");
  // The legacy side keeps its original same-host constraints. Require exactly
  // one explanation for each message, even when numeric IDs collide.
  const legacy = db
    .prepare(
      `SELECT 1 FROM main.messages m
    LEFT JOIN main.hub_origin_messages x ON x.message_id=m.id
    LEFT JOIN main.hub_origin_agents f ON f.agent_id=m.from_agent_id
    LEFT JOIN main.hub_origin_agents t ON t.agent_id=m.to_agent_id
    ${relay ? "LEFT JOIN main.hub_relay_origins h ON h.message=m.id" : ""}
    WHERE ${relay ? "(x.machine IS NULL)=(h.exchange IS NULL) OR" : "x.machine IS NULL OR"}
    (x.machine IS NOT NULL AND (x.machine IS NOT t.machine OR
       (m.from_agent_id IS NOT NULL AND f.machine IS NOT x.machine)))`,
    )
    .get();
  if (legacy) throw new Error("Paired identity or message mismatch");
  // A held wake does not have a messages row. Its exchange still needs
  // an origin even if both queue and history entries were lost.
  if (
    db
      .prepare(
        `SELECT 1 FROM main.peer_exchanges e
      ${relay ? "LEFT JOIN main.hub_relay_origins h ON h.exchange=e.id" : ""}
      WHERE e.to_agent_id GLOB 'machine:*'
        AND NOT EXISTS (SELECT 1 FROM main.hub_origin_agents a WHERE a.agent_id=e.to_agent_id)
        ${relay ? "AND h.exchange IS NULL" : ""}`,
      )
      .get()
  )
    throw new Error("Missing route for paired peer exchange");
  if (!relay) {
    if (table(db, "relay_peer_delivery") && db.prepare("SELECT 1 FROM main.relay_peer_delivery").get())
      throw new Error("Unattributed peer deliveries");
    return;
  }
  // A read receipt is historical. Verify it against its pinned route, never
  // the current chat or current enrollment after handback or revocation.
  if (
    db
      .prepare(
        `SELECT 1 FROM main.relay_peer_delivery q LEFT JOIN main.hub_relay_origins h
      ON h.exchange=q.id WHERE h.exchange IS NULL`,
      )
      .get() ||
    db
      .prepare(
        `SELECT 1 FROM main.hub_relay_origins h
      LEFT JOIN main.relay_peer_delivery q ON q.id=h.exchange
      LEFT JOIN main.peer_exchanges e ON e.id=h.exchange
      LEFT JOIN main.agents a ON a.id=h.sender
      LEFT JOIN main.hub_agent_keys k ON k.agent_id=h.sender
      LEFT JOIN main.messages m ON m.id=h.message
      WHERE q.id IS NULL OR e.id IS NULL OR a.id IS NULL OR k.machine IS NOT a.machine
        OR k.global_key IS NOT h.sender_key OR h.sender IS NOT e.from_agent_id
        OR h.idea IS NOT e.to_idea_id OR h.recipient IS NOT e.to_agent_id
        OR h.recipient IS NOT ('machine:'||q.machine||':'||q.pane)
        OR h.enrollment IS NOT q.device_digest OR length(h.enrollment)<>64
        OR h.enrollment GLOB '*[^a-f0-9]*' OR h.binding=''
        OR q.state NOT IN ('held','queued','offered','buffered','uncertain','stale','failed','picked-up')
        OR h.message IS NOT e.message_id OR (h.message IS NULL)<>(q.state='held')
        OR (q.state='held')<>(e.status='held') OR (e.status='held' AND e.wake<>1)
        OR (h.message IS NOT NULL AND (m.id IS NULL OR m.via IS NOT 'peer-mailbox'
          OR m.to_agent_id IS NOT h.recipient OR m.from_agent_id IS NOT h.sender
          OR m.text IS NOT e.text OR m.sent_at IS NOT (CASE WHEN e.status='released' THEN e.released_at ELSE e.created_at END)
          OR (q.state='picked-up' AND m.read_at IS NULL)))`,
      )
      .get()
  )
    throw new Error("Paired peer origin mismatch");
}
