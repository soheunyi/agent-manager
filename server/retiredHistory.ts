// Only called for a signed, final workstream image while the original
// source and its authority are in the same transaction. The graph never
// grants local agent identity, dispatch, inbox or coordinator privileges.
import type { DatabaseSync } from "node:sqlite";
import { restoreMapEdits } from "./hubMap.ts";
import { readOfflineImage } from "./registryBackup.ts";

export function restoreHistory(
  db: DatabaseSync,
  image: string,
  sha256: string,
  id: string,
  challenge: string,
  seed: string,
  backup: string,
) {
  const bytes = readOfflineImage(image, sha256);
  db.exec("ATTACH DATABASE ':memory:' AS history");
  db.deserialize(bytes, { dbName: "history" });
  if (
    !db.isTransaction ||
    !db
      .prepare("SELECT 1 FROM history.workstream_binding WHERE transfer=? AND challenge=? AND seed=? AND backup=?")
      .get(id, challenge, seed, backup)
  )
    throw new Error("Wrong retirement image");
  // Replay only recorded desktop edits. Compare both directions afterward
  // to reject unrecorded changes, including membership and coordinator drift.
  restoreMapEdits(db);
  for (const table of ["workstreams", "ideas", "idea_links", "agent_ideas", "workstream_threads", "idea_findings"]) {
    for (const [a, b] of [
      ["source", "history"],
      ["history", "source"],
    ])
      if (db.prepare(`SELECT * FROM ${a}.${table} EXCEPT SELECT * FROM ${b}.${table} LIMIT 1`).get())
        throw new Error("Reconcile changed workstream graph before restoring");
  }
  if (
    db
      .prepare(
        "SELECT 1 FROM source.peer_wake_chains c LEFT JOIN history.peer_wake_chains h USING(exchange_id) WHERE h.workstream_id IS NOT c.workstream_id OR h.total_wakes<c.total_wakes OR h.wake_count<c.wake_count OR h.wake_limit<>c.wake_limit OR h.paused_revision<c.paused_revision",
      )
      .get()
  )
    throw new Error("Wake budget regressed");
  // Keep the original order for ties, and preserve idempotency keys. Numeric
  // message IDs from another store must never resolve to a local message.
  db.exec(`CREATE TABLE IF NOT EXISTS source.retired_peer_routes(
   exchange TEXT PRIMARY KEY REFERENCES peer_exchanges(id) ON DELETE CASCADE,
   transfer TEXT NOT NULL,graph TEXT NOT NULL,sender TEXT NOT NULL,recipient TEXT NOT NULL,
   binding TEXT NOT NULL,sender_binding TEXT,message INTEGER,read_at INTEGER,state TEXT NOT NULL
 ) STRICT;`);
  const inserted = db
    .prepare(
      `INSERT INTO source.peer_exchanges
 (id,workstream_id,edge_key,relationship,link_id,link_revision,from_idea_id,to_idea_id,from_agent_id,to_agent_id,
 from_idea_name,to_idea_name,text,no_reply,wake,delivery_mode,message_id,created_at,exchange_id,idempotency_key,
 status,paused_revision,wake_outcome,wake_error,released_at,released_by)
 SELECT e.id,e.workstream_id,e.edge_key,e.relationship,e.link_id,e.link_revision,e.from_idea_id,e.to_idea_id,
 'retired:'||?||':'||h.sender_key,'retired:'||?||':'||h.recipient,
 e.from_idea_name,e.to_idea_name,e.text,e.no_reply,e.wake,e.delivery_mode,NULL,e.created_at,e.exchange_id,e.idempotency_key,
 e.status,e.paused_revision,e.wake_outcome,e.wake_error,e.released_at,e.released_by
 FROM history.peer_exchanges e JOIN history.hub_relay_origins h ON h.exchange=e.id ORDER BY e.rowid`,
    )
    .run(id, id);
  const routes = db
    .prepare(
      `INSERT INTO source.retired_peer_routes
 SELECT h.exchange,?,?,h.sender_key,h.recipient,h.binding,s.binding,h.message,m.read_at,q.state
 FROM history.hub_relay_origins h JOIN history.relay_peer_delivery q ON q.id=h.exchange
 LEFT JOIN history.hub_relay_senders s ON s.exchange=h.exchange
 LEFT JOIN history.messages m ON m.id=h.message`,
    )
    .run(id, sha256);
  if (
    inserted.changes !== routes.changes ||
    db.prepare("SELECT id FROM history.peer_exchanges EXCEPT SELECT id FROM source.peer_exchanges").get()
  )
    throw new Error("Missing exchange history");
  db.exec(`DELETE FROM source.peer_wake_chains;
 INSERT INTO source.peer_wake_chains(exchange_id,workstream_id,wake_count,total_wakes,wake_limit,paused_revision,created_at,updated_at)
 SELECT exchange_id,workstream_id,wake_count,total_wakes,wake_limit,paused_revision,created_at,updated_at FROM history.peer_wake_chains;
 DELETE FROM source.peer_edge_cursors;
 INSERT INTO source.peer_edge_cursors(edge_key,workstream_id,last_read_at,last_exchange_id,updated_at)
 SELECT edge_key,workstream_id,last_read_at,last_exchange_id,updated_at FROM history.peer_edge_cursors;`);
  if (db.prepare("PRAGMA source.foreign_key_check").get()) throw new Error("Broken recovered references");
  const counts = db
    .prepare("SELECT state,count(*) AS count FROM source.retired_peer_routes WHERE transfer=? GROUP BY state")
    .all(id);
  return { graph: sha256, archived: inserted.changes, counts };
}
