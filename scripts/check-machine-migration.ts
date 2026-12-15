// Rehearse on a new in-memory copy only. There is deliberately no live apply switch.
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { machineKey } from "../shared/machineIdentity.ts";
import { withReportScope } from "../server/machineRegistry.ts";
import { matchReportIdentity } from "../server/machineLookup.ts";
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

// Bind the exact source identities and their assigned keys. Row counts alone
// miss a reassigned pane or a key changed to point at another machine.
function mappingDigest(db: DatabaseSync) {
  const hash = createHash("sha256");
  const entries = db.prepare(`SELECT a.id,a.source,a.kind,a.product,a.agent_session,a.external_id,a.pane_id,a.ended_at,
      k.machine,k.local_key,k.global_key FROM agents a LEFT JOIN hub_agent_keys k ON k.agent_id=a.id ORDER BY a.id`);
  for (const entry of entries.iterate()) hash.update(JSON.stringify(entry));
  return hash.digest("hex");
}

function verifiedOrigin(db: DatabaseSync) {
  const origins = db.prepare("SELECT * FROM hub_identity_origin").all();
  const origin = origins[0];
  if (origins.length !== 1 || typeof origin?.machine !== "string" ||
      db.prepare("SELECT count(*) AS n FROM hub_agent_keys").get()?.n !== origin.count ||
      db.prepare("SELECT 1 FROM hub_agent_keys WHERE machine<>?").get(origin.machine) ||
      mappingDigest(db) !== origin.digest) {
    throw new Error("Incomplete machine mapping or identities changed after migration");
  }
  return origin.machine;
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
      CREATE TABLE hub_identity_origin (machine TEXT PRIMARY KEY, count INTEGER NOT NULL, digest TEXT NOT NULL);
    `);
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
    db.prepare("INSERT INTO hub_identity_origin VALUES(?,?,?)").run(machine, rows.length, mappingDigest(db));
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Broken registry link");
    db.exec("COMMIT");
    return rows.length;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Shared by the rollback-only rehearsal and the offline generation writer.
// Both use a private memory database. Never install indexes on a live handle.
export function installMachineIndexesMemory(db: DatabaseSync) {
  assertDisposable(db);
  if (!db.isTransaction) throw new Error("Missing machine transaction");
  const local = verifiedOrigin(db);
  db.exec(`
    ALTER TABLE agents ADD COLUMN machine TEXT;
    UPDATE agents SET machine = (SELECT machine FROM hub_agent_keys WHERE agent_id = agents.id);
  `);
  if (db.prepare("SELECT 1 FROM agents WHERE machine IS NOT ?").get(local)) {
    throw new Error("Incomplete machine mapping");
  }
  db.exec(`
    DROP INDEX agents_external;
    DROP INDEX agents_product_session;
    DROP INDEX agents_pane;
    CREATE INDEX agents_pane ON agents(machine, source, pane_id) WHERE ended_at IS NULL;
    CREATE UNIQUE INDEX agents_external ON agents(machine, source, external_id)
      WHERE external_id IS NOT NULL;
    CREATE UNIQUE INDEX agents_product_session ON agents(machine, product, agent_session)
      WHERE product IS NOT NULL AND agent_session IS NOT NULL;
    CREATE TRIGGER require_machine_insert BEFORE INSERT ON agents
      WHEN NEW.machine IS NULL OR NEW.machine = '' BEGIN SELECT RAISE(ABORT, 'Missing machine'); END;
    CREATE TRIGGER require_machine_update BEFORE UPDATE OF machine ON agents
      WHEN NEW.machine IS NULL OR NEW.machine = '' BEGIN SELECT RAISE(ABORT, 'Missing machine'); END;
  `);
  db.exec(`CREATE TABLE hub_report_cursors (
    machine TEXT PRIMARY KEY, enrollment TEXT NOT NULL, received INTEGER NOT NULL, fingerprint TEXT NOT NULL
  )`);
  return local;
}

// A key map by itself cannot prove that the registry can store identical
// native IDs on separate hosts. Exercise the actual indexes, then roll back
// all schema and fixture writes before the caller can use the registry again.
export function withMachineRegistry<T>(db: DatabaseSync, run: (local: string) => T): T {
  assertDisposable(db);
  db.exec("SAVEPOINT scoped_indexes");
  try {
    const local = installMachineIndexesMemory(db);
    return withReportScope(db, () => run(local));
  } finally {
    db.exec("ROLLBACK TO scoped_indexes; RELEASE scoped_indexes");
  }
}

export function rehearseMachineIndexes(db: DatabaseSync) {
  return withMachineRegistry(db, local => {
    const other = local === "cpu" ? "laptop" : "cpu";
    const session = randomUUID();
    const pane = "w1:p" + session.replaceAll("-", "");
    const insert = db.prepare(`INSERT INTO agents
      (id, machine, source, external_id, product, agent_session, pane_id, kind, created_at, last_seen_at)
      VALUES (?,?,?,?,?,?,?,'codex',1,1)`);
    const key = db.prepare("INSERT INTO hub_agent_keys VALUES(?,?,?,?)");
    const lookup = db.prepare(`SELECT a.id, a.machine FROM agents a JOIN hub_agent_keys k ON k.agent_id = a.id
      WHERE k.global_key = ? AND k.machine = a.machine`);
    const checks: { machine: string; source: string; global: string; id: string }[] = [];
    for (const machine of [local, other]) {
      for (const desktop of [false, true]) {
        const native = desktop ? "codex-app:" + session : "codex:" + session;
        const source = desktop ? "codex-app" : "herdr";
        const values = desktop ? [source, session, null, null, null] : [source, null, "codex", session, pane];
        const id = randomUUID();
        insert.run(id, machine, ...values);
        const global = machineKey(machine, native);
        key.run(id, machine, native, global);
        const match = lookup.get(global);
        if (match?.id !== id || match.machine !== machine) throw new Error("Cross-machine alias");
        try {
          insert.run(randomUUID(), machine, ...values);
          throw new Error("Same-machine duplicate accepted");
        } catch (error) {
          // Only the intended unique-index violation proves this check.
          const columns = desktop ? "agents.source, agents.external_id" : "agents.product, agents.agent_session";
          if (!(error instanceof Error) ||
              error.message !== "UNIQUE constraint failed: agents.machine, " + columns) throw error;
        }
        checks.push({ machine, source, global, id });
      }
    }
    // Resolve real report shapes after both machines have the same native IDs.
    for (const check of checks) {
      const desktop = check.source === "codex-app";
      const match = matchReportIdentity(db, check.machine, {
        provider: desktop ? "codex-app" : "codex", pane: desktop ? "codex-app:" + session : pane,
        session, revision: "fixture", status: desktop ? "recent" : "idle",
      });
      if (match !== check.id) throw new Error("Ambiguous machine identity");
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Broken registry link");
    return checks;
  });
}

export function reverseMemory(db: DatabaseSync) {
  assertDisposable(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    verifiedOrigin(db);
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
    const checks = rehearseMachineIndexes(db);
    const { HubStore } = await import("../server/hubStore.ts");
    const devices = new HubStore(":memory:");
    try {
      withMachineRegistry(db, local => {
        const remote = local === "hub" ? "laptop" : "hub";
        const sample = { provider: "codex", pane: "w1:p1", session: "example", revision: "r1", status: "idle" } as const;
        for (const name of [local, remote]) {
          devices.poll(devices.enroll(name), [sample], [], () => false);
          const agent = devices.syncRegistry(db, name).agents[0];
          if (!agent || (agent.id === "a") !== (name === local)) throw new Error("Cross-machine identity");
        }
      });
    } finally { devices.close(); }
    reverseMemory(db);
    console.log("Verified " + checks.length + " scoped identities and rejected same-machine duplicates.");
    console.log("Verified two independent device reports and rolled back their registry writes.");
    console.log("Rehearsed and reversed " + count + " synthetic agent mapping(s).");
  } finally { registry.close(); }
}
