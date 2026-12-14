// Rehearse on a new in-memory copy only. There is deliberately no live apply switch.
import { DatabaseSync } from "node:sqlite";
import { machineKey } from "../shared/machineIdentity.ts";
import { herdrProduct } from "../server/snapshot.ts";

interface Identity {
  id: string;
  source: string;
  kind: string | null;
  product: string | null;
  agent_session: string | null;
  external_id: string | null;
  pane_id: string | null;
  ended_at: number | null;
}

function localKey(row: Identity) {
  if (row.source !== "herdr") return row.external_id ? row.source + ":" + row.external_id : "agent:" + row.id;
  const product = row.product ?? herdrProduct(row.kind);
  if (product && row.agent_session) return product + ":" + row.agent_session;
  if (row.pane_id && row.ended_at === null) return "pane:" + row.pane_id;
  return "herdr-stopped:" + row.id;
}

function assertDisposable(db: DatabaseSync) {
  const dbs = db.prepare("PRAGMA database_list").all();
  if (dbs.some(row => row.file !== "" || !["main", "temp"].includes(String(row.name)))) {
    throw new Error("Machine migration is limited to disposable in-memory databases");
  }
}

export function migrateMemory(db: DatabaseSync, machine: string) {
  assertDisposable(db);
  machineKey(machine, "check");
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare(`SELECT id,source,kind,product,agent_session,external_id,pane_id,ended_at FROM agents
      ORDER BY ended_at IS NOT NULL, created_at DESC, id`).all() as unknown as Identity[];
    db.exec(`
      CREATE TABLE hub_agent_keys (
        agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        machine TEXT NOT NULL, local_key TEXT NOT NULL, global_key TEXT UNIQUE NOT NULL,
        UNIQUE(machine,local_key)
      );
      CREATE TABLE hub_identity_origin (machine TEXT PRIMARY KEY, count INTEGER NOT NULL);
    `);
    db.prepare("INSERT INTO hub_identity_origin VALUES(?,?)").run(machine, rows.length);
    const assign = db.prepare("INSERT INTO hub_agent_keys VALUES(?,?,?,?)");
    const seen = new Set<string>();
    for (const row of rows) {
      let key = localKey(row);
      if (seen.has(key)) {
        if (row.ended_at === null) throw new Error("Ambiguous live identity");
        key = "herdr-stopped:" + row.id;
      }
      seen.add(key);
      assign.run(row.id, machine, key, machineKey(machine, key));
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Broken registry link");
    db.exec("COMMIT");
    return rows.length;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function reverseMemory(db: DatabaseSync) {
  assertDisposable(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    const source = db.prepare("SELECT * FROM hub_identity_origin").get();
    const count = db.prepare("SELECT COUNT(*) AS n FROM hub_agent_keys").get()?.n;
    if (!source || count !== source.count || db.prepare("SELECT 1 FROM hub_agent_keys WHERE machine<>?").get(source.machine!)) {
      throw new Error("Machine mappings changed after migration");
    }
    db.exec("DROP TABLE hub_agent_keys; DROP TABLE hub_identity_origin; COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

if (import.meta.main) {
  const [machine, ...rest] = process.argv.slice(2);
  if (!machine || rest.length) throw new Error("Supply one machine name. This rehearsal uses synthetic data only.");
  const { Registry } = await import("../server/registry.ts");
  const registry = new Registry(":memory:");
  try {
    const db = registry["db"];
    db.exec(`INSERT INTO agents(id,source,kind,pane_id,agent_session,created_at,last_seen_at)
      VALUES ('a','herdr','codex','w1:p1','example',1,1)`);
    const count = migrateMemory(db, machine);
    reverseMemory(db);
    console.log("Rehearsed and reversed " + count + " synthetic agent mapping(s).");
  } finally { registry.close(); }
}
