// Offline generation-zero composition only. The first machine owns the
// workstream graph and its existing links. The second is a standalone hub.
// Never use INSERT OR REPLACE on either machine's IDs.
import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { machineName } from "../shared/hubProtocol.ts";

function textId(value: SQLOutputValue | undefined): string {
  if (typeof value !== "string" || !value) throw new Error("Missing origin identity");
  return value;
}

// Allocate every secondary ID in its own namespace, including IDs not
// currently present in agents. A deleted primary agent can still be named
// by historical links. The original ID remains available in the alias table.
function secondaryId(machine: string, original: string) {
  const bytes = createHash("sha256").update(JSON.stringify(["am-pair-v1", machine, original])).digest();
  bytes[6] = 0x80 | (bytes[6]! & 15);
  bytes[8] = 0x80 | (bytes[8]! & 63);
  const h = bytes.toString("hex");
  return [h.slice(0,8), h.slice(8,12), h.slice(12,16), h.slice(16,20), h.slice(20,32)].join("-");
}

function checkReferences(db: DatabaseSync) {
  // sqlite3_column_text readers can truncate embedded NULs. Refuse these
  // before evaluating an identity, even when its prefix is another real ID.
  for (const [table, columns] of [
    ["agents", ["id", "parent_id", "external_id", "agent_session", "pane_id", "source", "kind", "product"]],
    ["status_events", ["agent_id", "status"]],
    ["messages", ["from_agent_id", "to_agent_id", "text", "error", "via", "outcome"]],
  ] as const) {
    const invalid = columns.map(c => `(${c} IS NOT NULL AND (typeof(${c})!='text' OR instr(${c},char(0))>0))`);
    if (db.prepare("SELECT 1 FROM " + table + " WHERE " + invalid.join(" OR ")).get())
      throw new Error("Ambiguous origin text");
  }
  if (db.prepare(`SELECT 1 FROM messages m
    LEFT JOIN agents t ON t.id=m.to_agent_id LEFT JOIN agents f ON f.id=m.from_agent_id
    WHERE t.id IS NULL OR (m.from_agent_id IS NOT NULL AND f.id IS NULL)
    OR m.id<=0 OR m.id>9007199254740991`).get() ||
    db.prepare("SELECT 1 FROM status_events e LEFT JOIN agents a ON e.agent_id=a.id WHERE a.id IS NULL").get())
    throw new Error("Unresolved origin record");
}

// Both inputs have already passed backup, mapping, generation and integrity
// validation. Only write inside the primary in-memory transaction.
export function pairOrigins(db: DatabaseSync, other: DatabaseSync, local: string, machine: string,
    first: string, second: string) {
  if (!db.isTransaction || !machineName.test(local) || !machineName.test(machine) || machine === local ||
      first === second || [db, other].some(x =>
        x.prepare("PRAGMA database_list").all().some(r => r.file !== "" || !["main","temp"].includes(String(r.name)))))
    throw new Error("Expected two distinct offline origins");
  for (const input of [db, other]) {
    checkReferences(input);
    if (input.prepare("SELECT 1 FROM sqlite_schema WHERE name='hub_pair'").get())
      throw new Error("Already paired");
  }
  if (db.prepare("SELECT 1 FROM phone_credentials").get())
    throw new Error("Keep phone authority outside the workstream source");
  // An independent graph or a prior delivery ledger needs explicit
  // reconciliation. Never relabel its peer messages as ordinary mail.
  for (const name of ["workstreams","workstream_threads","ideas","agent_ideas","idea_links","idea_findings",
    "peer_exchanges","peer_edge_cursors","peer_wake_chains","dispatch_workers","dispatch_profiles",
    "agent_tasks","parent_changes","todos","workspace_undo","idea_canvas","atlas_projects","atlas_note_links","idea_remote_chats","experiment_log_sources","notification_deliveries","router_sends",
    "seats","boards","board_rounds","board_requests","board_messages","board_outbox_receipts","topics","thoughts"]) {
    if (other.prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE").get(name) &&
        other.prepare("SELECT 1 FROM " + name).get()) throw new Error("Secondary registry has independent workflow state");
  }
  if (other.prepare("SELECT 1 FROM agents WHERE role IS NOT 'unassigned'").get() ||
      other.prepare("SELECT 1 FROM messages WHERE via NOT IN ('am','web')").get())
    throw new Error("Secondary registry has independent workflow state");

  db.exec(`
    PRAGMA defer_foreign_keys=ON;
    CREATE TABLE hub_pair(machine TEXT PRIMARY KEY, primary_sha TEXT NOT NULL, secondary_sha TEXT NOT NULL) STRICT;
    CREATE TABLE hub_origin_agents(machine TEXT, original TEXT, agent_id TEXT NOT NULL UNIQUE REFERENCES agents(id),
      PRIMARY KEY(machine,original)) STRICT;
    CREATE TABLE hub_origin_messages(machine TEXT, original INTEGER, message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id),
      PRIMARY KEY(machine,original)) STRICT;
    INSERT INTO hub_origin_agents SELECT machine,id,id FROM agents;
  `);
  db.prepare("INSERT INTO hub_pair VALUES(?,?,?)").run(machine, first, second);
  db.prepare("INSERT INTO hub_origin_messages SELECT ?,id,id FROM messages").run(local);
  const map = new Map<string,string>();
  // Scan each registry reference once. An old task or dispatch profile
  // must never be attached to a supplemental agent by a generated ID.
  const used = new Set<string>();
  const remember = (sql: string) => {
    for (const row of db.prepare(sql).iterate()) {
      for (const value of Object.values(row)) if (typeof value === "string") used.add(value);
    }
  };
  remember("SELECT id FROM agents");
  remember("SELECT main_agent_id,coordinator_id FROM workstreams");
  for (const table of ["workstream_threads","agent_ideas","agent_tasks","dispatch_workers","dispatch_profiles"])
    remember("SELECT agent_id FROM " + table);
  remember("SELECT from_agent_id,to_agent_id FROM peer_exchanges");
  remember("SELECT agent_id,old_parent_id,new_parent_id FROM parent_changes");
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='seats' COLLATE NOCASE").get())
    remember("SELECT agent_id FROM seats");
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='router_sends' COLLATE NOCASE").get())
    remember("SELECT target_agent_id FROM router_sends");
  for (const { id } of other.prepare("SELECT id FROM agents ORDER BY id").iterate()) {
    const key = textId(id);
    const mapped = secondaryId(machine, key);
    if (used.has(mapped)) throw new Error("Ambiguous secondary agent mapping");
    used.add(mapped);
    map.set(key, mapped);
  }
  const resolve = (id: SQLOutputValue | undefined) => {
    const found = map.get(textId(id));
    if (!found) throw new Error("Unresolved secondary agent");
    return found;
  };
  const agent = db.prepare(`INSERT INTO agents(id,machine,source,kind,product,external_id,agent_session,pane_id,
      parent_id,created_at,last_seen_at,ended_at,session_unknown) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const key = db.prepare("INSERT INTO hub_agent_keys(agent_id,machine,local_key,global_key) VALUES(?,?,?,?)");
  const alias = db.prepare("INSERT INTO hub_origin_agents VALUES(?,?,?)");
  for (const a of other.prepare(`SELECT a.id,a.source,a.kind,a.product,a.external_id,a.agent_session,a.pane_id,
      a.parent_id,a.created_at,a.last_seen_at,a.ended_at,a.session_unknown,k.local_key,k.global_key
      FROM agents a JOIN hub_agent_keys k ON a.id=k.agent_id ORDER BY a.id`).iterate()) {
    const id = resolve(a.id);
    agent.run(id,machine,a.source!,a.kind!,a.product!,a.external_id!,a.agent_session!,a.pane_id!,
      a.parent_id === null ? null : resolve(a.parent_id),a.created_at!,a.last_seen_at!,a.ended_at!,a.session_unknown!);
    key.run(id,machine,a.local_key!,a.global_key!);
    alias.run(machine,a.id!,id);
  }
  const status = db.prepare("INSERT INTO status_events(agent_id,status,at) VALUES(?,?,?)");
  for (const e of other.prepare("SELECT agent_id,status,at FROM status_events ORDER BY rowid").iterate())
    status.run(resolve(e.agent_id),e.status!,e.at!);
  // Do not let a new row silently satisfy a dangling delivery reference.
  for (const table of ["peer_exchanges", "parent_changes", "router_sends"]) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE").get(table) &&
        db.prepare(`SELECT 1 FROM ${table} x WHERE message_id IS NOT NULL AND
          NOT EXISTS (SELECT 1 FROM messages m WHERE m.id=x.message_id)`).get())
      throw new Error("Unresolved primary message reference");
  }
  const add = db.prepare(`INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome,error,read_at)
    VALUES(?,?,?,?,?,?,?,?)`);
  const reference = db.prepare("INSERT INTO hub_origin_messages VALUES(?,?,?)");
  for (const m of other.prepare("SELECT * FROM messages ORDER BY id").iterate()) {
    const result = add.run(m.from_agent_id === null ? null : resolve(m.from_agent_id),resolve(m.to_agent_id),
      m.text!,m.sent_at!,m.via!,m.outcome!,m.error!,m.read_at!);
    if (!Number.isSafeInteger(result.lastInsertRowid)) throw new Error("Unsafe message ID");
    reference.run(machine,m.id!,result.lastInsertRowid);
  }
}
