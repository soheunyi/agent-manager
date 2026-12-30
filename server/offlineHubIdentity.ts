// The peer-enabled source stays read-only. Never serialize it or strip tables
// in place. Even deleted rows and unused SQLite pages can hold credentials.
import { DatabaseSync } from "node:sqlite";
import { setupPeerRelayDelivery } from "./peerMailbox.ts";
import { Registry } from "./registry.ts";
import { verifyRegistryIntegrity } from "./registryBackup.ts";

const legacy = new Set(["boards", "board_rounds", "board_requests", "board_messages", "board_outbox_receipts",
  "topics", "thoughts", "seats"]);
// The server adds these at startup, so a hub that never sent a notice has them empty. checkShape refuses any rows.
const notices = new Set(["codex_wakes", "unsent_notices", "unread_alerts", "claude_relays"]);
const localOnly = new Set(["schema_migrations", "human_read_cursors", "phone_credentials", "sqlite_sequence"]);

// SQLite retains the original spacing around columns added by ALTER TABLE.
// Compare tokens, preserving literals and quoted names exactly.
function definition(sql: unknown) {
  if (sql === null) return null;
  if (typeof sql !== "string" || /--|\/\*/.test(sql)) throw new Error("Unexpected hub definition");
  return sql.match(/'(?:''|[^'])*'|"(?:""|[^"])*"|[a-zA-Z_0-9]+|<>|!=|>=|<=|[^ \t\n\r\f]/g)
    ?.map(token => /^[a-zA-Z_]/.test(token) ? token.toLowerCase() : token).join(" ");
}

function checkShape(source: DatabaseSync, template: DatabaseSync) {
  const schema = (db: DatabaseSync) => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all();
  const required = new Map(schema(template).map(row => [row.name, row]));
  const empty: string[] = [];
  const present = schema(source);
  // A hub last opened before the free-form map has no canvas objects at all. Any that exist are checked below.
  if (!present.some(row => row.name === "idea_canvas" || row.tbl_name === "idea_canvas"))
    for (const name of ["idea_canvas", "sqlite_autoindex_idea_canvas_1"]) required.delete(name);
  for (const row of present) {
    const table = row.tbl_name;
    if (typeof table !== "string" || !/^[a-z_]+$/.test(table) ||
        (row.type !== "table" && row.type !== "index")) throw new Error("Unexpected hub object");
    const expected = required.get(row.name);
    if (expected) {
      const sql = definition(row.sql), current = definition(expected.sql);
      // The original M5b table has a narrower delivery_mode CHECK. Its
      // additive M5c upgrade keeps that constraint. Require an empty table.
      const older = table === "peer_exchanges" && row.type === "table" &&
        current?.replace("'pane_mailbox' , 'pane_prompt'", "'pane_mailbox'") === sql;
      if (expected.tbl_name !== table || expected.type !== row.type || (sql !== current && !older))
        throw new Error("Hub schema mismatch");
      required.delete(row.name);
    } else if ((!legacy.has(table) && !notices.has(table) && table !== "schema_migrations" && table !== "human_read_cursors") ||
        (row.type === "table" && (typeof row.sql !== "string" || !/^create table /i.test(row.sql)))) {
      throw new Error("Unexpected hub schema");
    }
    if (row.type === "table" && !localOnly.has(table) && table !== "agents" && table !== "status_events")
      empty.push(table);
  }
  if (required.size) throw new Error("Incomplete peer-enabled hub schema");
  if (source.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      source.prepare("PRAGMA foreign_key_check").get()) throw new Error("Hub integrity failure");
  for (const table of empty)
    if (source.prepare("SELECT 1 FROM " + table + " NOT INDEXED LIMIT 1").get())
      throw new Error("Hub has independent workflow or delivery state");
  if (source.prepare("SELECT 1 FROM agents WHERE role IS NOT 'unassigned' OR role_note IS NOT ''").get())
    throw new Error("Hub has assigned roles");
}

// Check storage classes and bytes before passing identifiers through the
// SQLite text decoder. In particular a NUL can turn two IDs into one.
function project(source: DatabaseSync, target: DatabaseSync, table: string, text: string[], numbers: string[]) {
  const columns = [...text, ...numbers];
  const add = target.prepare(`INSERT INTO ${table}(${columns}) VALUES(${columns.map(() => "?")})`);
  const fields = [...text.map(c => `CAST(${c} AS BLOB) AS ${c}`), ...numbers];
  const invalid = [...text.map(c => `typeof(${c}) NOT IN ('null','text')`),
    ...numbers.map(c => `typeof(${c}) NOT IN ('null','integer')`)];
  if (source.prepare(`SELECT 1 FROM ${table} WHERE ${invalid.join(" OR ")}`).get())
    throw new Error("Invalid hub storage class");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (const row of source.prepare(`SELECT ${fields} FROM ${table} ORDER BY rowid`).iterate()) {
    add.run(...columns.map(c => {
      const value = row[c];
      if (value === null || typeof value === "number") return value;
      if (!(value instanceof Uint8Array) || value.includes(0)) throw new Error("Invalid hub identity");
      return decoder.decode(value);
    }));
  }
}

export function projectHubIdentity(bytes: Buffer) {
  if (bytes.subarray(0,16).toString("latin1") !== "SQLite format 3\0" || bytes[18] !== 1 || bytes[19] !== 1)
    throw new Error("Expected offline rollback-journal SQLite hub image");
  const source = new DatabaseSync(":memory:");
  try {
    source.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    source.deserialize(bytes);
    source.exec("PRAGMA query_only=ON");
    if (source.prepare("PRAGMA encoding").get()?.encoding !== "UTF-8") throw new Error("Expected UTF-8 hub");
    const reference = new Registry(":memory:", { cacheFile: ":memory:" });
    try {
      setupPeerRelayDelivery(reference.getDatabase());
      checkShape(source, reference.getDatabase());
    } finally { reference.close(); }

    const fresh = new Registry(":memory:", { cacheFile: ":memory:" });
    try {
      const db = fresh.getDatabase();
      // A child may have been seen before its parent.
      db.exec("BEGIN; PRAGMA defer_foreign_keys=ON");
      project(source, db, "agents",
        ["id","source","external_id","agent_session","pane_id","kind","parent_id","product"],
        ["created_at","last_seen_at","ended_at","session_unknown"]);
      project(source, db, "status_events", ["agent_id","status"], ["at"]);
      db.exec("COMMIT");
      verifyRegistryIntegrity(db);
      return db.serialize();
    } finally { fresh.close(); }
  } finally { source.close(); }
}
