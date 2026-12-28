// A random ID for the current link between a workstream and its Main chat. It is stored in registry.db, so the same
// link keeps its ID across a restart. Triggers give a new ID inside the transaction that changes the link, whichever
// connection writes it and also while no server runs. A switch away and back therefore never restores an old ID.
import type { DatabaseSync } from "node:sqlite";

const NEW_ID = "lower(hex(randomblob(16)))";
const changed = (...columns: string[]) => columns.map(c => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
const led = (agents: string) => `workstream IN (SELECT id FROM workstreams WHERE main_agent_id IN (${agents}))`;
const LINK = ["id", "main_agent_id"];
const CHAT = ["id", "source", "external_id", "kind", "ended_at", "role", "parent_id"];
const THREAD = ["agent_id", "workstream_id"];

const schema: [name: string, sql: string][] = [
  ["main_bindings", "CREATE TABLE main_bindings(workstream TEXT PRIMARY KEY, id TEXT NOT NULL) STRICT"],
  ...([
    ["workstreams", "INSERT", "workstream=NEW.id"],
    ["workstreams", "DELETE", "workstream=OLD.id"],
    ["workstreams", `UPDATE OF ${LINK}`, "workstream IN (OLD.id,NEW.id)", changed(...LINK)],
    ["agents", "INSERT", led("NEW.id")],
    ["agents", "DELETE", led("OLD.id")],
    ["agents", `UPDATE OF ${CHAT}`, led("OLD.id,NEW.id"), changed(...CHAT)],
    ["workstream_threads", "INSERT", led("NEW.agent_id")],
    ["workstream_threads", "DELETE", led("OLD.agent_id")],
    ["workstream_threads", `UPDATE OF ${THREAD}`, led("OLD.agent_id,NEW.agent_id"), changed(...THREAD)],
  ] as [table: string, event: string, filter: string, when?: string][]).map(([table, event, filter, when], i): [string, string] =>
    [`main_binding_${i}`, `CREATE TRIGGER main_binding_${i} AFTER ${event} ON ${table}${when ? " WHEN " + when : ""}
     BEGIN UPDATE main_bindings SET id=${NEW_ID} WHERE ${filter}; END`]),
];

/**
 * Starts or continues the record for one workstream. The returned function gives the current ID, or null when the
 * table or a trigger is missing or different, because an unchanged ID then proves nothing.
 */
export function mainBinding(db: DatabaseSync, workstream: string): () => string | null {
  const stored = (name: string) => db.prepare("SELECT sql FROM main.sqlite_master WHERE name=?").get(name)?.sql;
  const intact = () => schema.every(([name, sql]) => stored(name) === sql);
  if (!intact()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const [name, sql] of schema) if (stored(name) === undefined) db.exec(sql);
      // Changes were not recorded while a part was missing, so no earlier ID counts.
      db.exec(`UPDATE main_bindings SET id=${NEW_ID}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  db.prepare(`INSERT OR IGNORE INTO main_bindings VALUES(?,${NEW_ID})`).run(workstream);
  return () => {
    const id = intact() ? db.prepare("SELECT id FROM main_bindings WHERE workstream=?").get(workstream)?.id : null;
    return typeof id === "string" ? id : null;
  };
}
