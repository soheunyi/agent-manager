// Offline generations have no current pointer, live opens or automatic promotion.
// Only accept the out-of-band digest of a successful private backup or generation.
import { projectHubIdentity } from "./offlineHubIdentity.ts";
import { pairOrigins } from "./pairedRegistry.ts";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { installMachineIndexesMemory, migrateMemory } from "../scripts/check-machine-migration.ts";
import { machineKey } from "../shared/machineIdentity.ts";
import { machineName } from "../shared/hubProtocol.ts";
import type { HubStore } from "./hubStore.ts";
import { withReportScope } from "./machineRegistry.ts";
import { machineImageLimit, readOfflineImage, verifyBackup, writeMachineImage } from "./registryBackup.ts";

export type Generation = { image: string; sha256: string };

function inMemory<T>(run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(":memory:");
  try {
    if (typeof db.serialize !== "function" || typeof db.deserialize !== "function")
      throw new Error("Offline generations require node:sqlite serialize and deserialize support");
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON");
    return run(db);
  } finally { db.close(); }
}

function validate(db: DatabaseSync) {
  const meta = db.prepare("SELECT * FROM hub_generation").all();
  const row = meta[0];
  const origins = db.prepare("SELECT machine FROM hub_identity_origin").all();
  if (meta.length !== 1 || row?.version !== 1 || typeof row.local !== "string" || !machineName.test(row.local) ||
      origins.length !== 1 || origins[0]?.machine !== row.local ||
      typeof row.backup !== "string" || !/^[a-f0-9]{64}$/.test(row.backup) ||
      typeof row.parent !== "string" || !/^[a-f0-9]{64}$/.test(row.parent) ||
      typeof row.generation !== "number" || !Number.isSafeInteger(row.generation) || row.generation < 0 ||
      (row.generation === 0) !== (row.backup === row.parent)) throw new Error("Invalid generation");
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Registry integrity failure");

  // Keep every coordinator on its original host. Never nominate a replacement
  // when a device disappears or an unrelated host reports the same session.
  if (db.prepare(`SELECT 1 FROM workstreams w LEFT JOIN agents a ON a.id=w.coordinator_id
    WHERE w.coordinator_id IS NOT NULL AND (a.machine IS NOT ?
    OR EXISTS (SELECT 1 FROM workstreams WHERE main_agent_id=w.coordinator_id)
    OR EXISTS (SELECT 1 FROM workstream_threads WHERE agent_id=w.coordinator_id)
    OR EXISTS (SELECT 1 FROM dispatch_workers WHERE agent_id=w.coordinator_id AND closed_at IS NULL))`).get(row.local))
    throw new Error("Conflicting coordinator assignment");

  let agents = 0;
  for (const item of db.prepare(`SELECT a.machine,k.machine AS host,k.local_key,k.global_key
      FROM agents a LEFT JOIN hub_agent_keys k ON a.id=k.agent_id`).iterate()) {
    if (typeof item.machine !== "string" || item.machine !== item.host || typeof item.local_key !== "string" ||
        machineKey(item.machine, item.local_key) !== item.global_key) throw new Error("Invalid machine key");
    agents++;
  }
  const reports = db.prepare("SELECT machine,received FROM hub_report_cursors ORDER BY machine").all();
  const paired = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hub_pair'").get();
  let supplement: { machine: string; primary: string; secondary: string } | undefined;
  if (paired) {
    const entries = db.prepare("SELECT * FROM hub_pair").all();
    const extra = entries[0];
    if (entries.length !== 1 || typeof extra?.machine !== "string" || !machineName.test(extra.machine) ||
        extra.machine === row.local || typeof extra.primary_sha !== "string" || !/^[a-f0-9]{64}$/.test(extra.primary_sha) ||
        typeof extra.secondary_sha !== "string" || !/^[a-f0-9]{64}$/.test(extra.secondary_sha) ||
        extra.primary_sha === extra.secondary_sha) throw new Error("Invalid paired origin");
    supplement = { machine: extra.machine, primary: extra.primary_sha, secondary: extra.secondary_sha };
    if (db.prepare(`SELECT 1 FROM hub_origin_agents x JOIN agents a ON x.agent_id=a.id
        WHERE x.machine<>a.machine OR x.machine NOT IN (?,?)`).get(row.local,extra.machine) ||
        (row.generation === 0 && db.prepare(`SELECT 1 FROM agents a LEFT JOIN hub_origin_agents x ON x.agent_id=a.id
        WHERE x.agent_id IS NULL`).get()) ||
        db.prepare(`SELECT 1 FROM messages m LEFT JOIN hub_origin_messages x ON x.message_id=m.id
        LEFT JOIN hub_origin_agents f ON f.agent_id=m.from_agent_id
        LEFT JOIN hub_origin_agents t ON t.agent_id=m.to_agent_id
        WHERE x.machine IS NOT t.machine OR x.machine IS NULL OR
          (m.from_agent_id IS NOT NULL AND f.machine IS NOT x.machine)`).get())
      throw new Error("Paired identity or message mismatch");
  }
  return { local: row.local, backup: row.backup, generation: row.generation, parent: row.parent, agents, reports,
    ...(supplement && { supplement }) };
}

function load(db: DatabaseSync, input: Generation) {
  const bytes = readOfflineImage(input.image, input.sha256);
  db.deserialize(gunzipSync(bytes, { maxOutputLength: machineImageLimit }));
  return validate(db);
}

function commit(db: DatabaseSync, input: Generation, destination: string) {
  db.exec("COMMIT");
  const summary = validate(db);
  const bytes = db.serialize();
  if (bytes.length > machineImageLimit) throw new Error("Registry exceeds offline image limit");
  const receipt = writeMachineImage(input.image, input.sha256, destination, gzipSync(bytes));
  return { ...receipt, ...summary };
}

export function prepareGeneration(backupDir: string, expectedSha256: string, local: string, destination: string) {
  return inMemory(db => {
    const backup = verifyBackup(backupDir, { expectedSha256 });
    db.deserialize(readOfflineImage(backup.backupFile, expectedSha256));
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger')").get())
      throw new Error("Unexpected view or trigger on migration source");
    migrateMemory(db, local);
    db.exec("BEGIN IMMEDIATE");
    installMachineIndexesMemory(db);
    db.exec(`
      CREATE UNIQUE INDEX hub_coordinator ON workstreams(coordinator_id) WHERE coordinator_id IS NOT NULL;
      CREATE UNIQUE INDEX hub_live_pane ON agents(machine,pane_id)
        WHERE source='herdr' AND ended_at IS NULL AND pane_id IS NOT NULL;
      CREATE TABLE hub_generation(version INTEGER, local TEXT, backup TEXT, generation INTEGER, parent TEXT);
    `);
    db.prepare("INSERT INTO hub_generation VALUES(1,?,?,0,?)").run(local, expectedSha256, expectedSha256);
    return commit(db, { image: backup.backupFile, sha256: expectedSha256 }, destination);
  });
}

export function inspectGeneration(input: Generation) {
  return inMemory(db => load(db, input));
}

// Prepare a fresh generation zero. No existing image, access policy or
// device store is modified. Both inputs must be the original unsynced images.
export function pairGenerations(primary: Generation, secondary: Generation, destination: string) {
  return inMemory(db => inMemory(other => {
    const a = load(db, primary), b = load(other, secondary);
    if (a.generation || b.generation || a.reports.length || b.reports.length || a.supplement || b.supplement ||
        a.backup === b.backup ||
        db.prepare("SELECT 1 FROM agents WHERE machine<>?").get(a.local) ||
        other.prepare("SELECT 1 FROM agents WHERE machine<>?").get(b.local))
      throw new Error("Expected two distinct single-machine generation-zero inputs");
    db.exec("BEGIN IMMEDIATE");
    pairOrigins(db, other, a.local, b.local, primary.sha256, secondary.sha256);
    return commit(db, primary, destination);
  }));
}

// Pair an unsynced primary with an offline hub acquisition. The second pin
// identifies the original acquisition, never an intermediate sanitized file.
export function pairHub(primary: Generation, hub: Generation, machine: string, destination: string) {
  return inMemory(db => inMemory(other => {
    const a = load(db, primary);
    if (a.generation || a.reports.length || a.supplement || a.backup === hub.sha256 ||
        !machineName.test(machine) || a.local === machine ||
        db.prepare("SELECT 1 FROM agents WHERE machine<>?").get(a.local))
      throw new Error("Expected unsynced primary and distinct hub");
    other.deserialize(projectHubIdentity(readOfflineImage(hub.image, hub.sha256)));
    migrateMemory(other, machine);
    other.exec("BEGIN IMMEDIATE");
    installMachineIndexesMemory(other);
    other.exec("COMMIT");
    db.exec("BEGIN IMMEDIATE");
    pairOrigins(db, other, a.local, machine, primary.sha256, hub.sha256);
    return commit(db, primary, destination);
  }));
}

// Exactly one machine per generation. The caller supplies an already-open
// device store. Never accept arbitrary observations from a remote endpoint.
export function syncGeneration(input: Generation, destination: string, devices: HubStore, machine: string) {
  return inMemory(db => {
    load(db, input);
    db.exec("BEGIN IMMEDIATE");
    const report = withReportScope(db, () => devices.syncOfflineSnapshot(db, machine));
    db.prepare("UPDATE hub_generation SET generation=generation+1,parent=?").run(input.sha256);
    return { ...commit(db, input, destination), report };
  });
}

// Only copy identity columns, the last status per agent and coordinator IDs.
// In particular no project paths, titles, findings, mail or grants are seeds.
export function readDirectorySeed(input: Generation) {
  return inMemory(db => {
    const { local, generation, reports, supplement, backup } = load(db, input);
    if (generation !== 0 || reports.length) throw new Error("Expected an unsynced generation zero");
    const agents = db.prepare(`SELECT id,machine,source,kind,product,external_id,agent_session,pane_id,
        created_at,last_seen_at,ended_at,session_unknown FROM agents`).all();
    if (agents.some(a => a.machine !== local && a.machine !== supplement?.machine)) throw new Error("Unexpected origin");
    const keys = db.prepare("SELECT agent_id,machine,local_key,global_key FROM hub_agent_keys").all();
    const status = db.prepare(`SELECT e.agent_id,e.status,e.at FROM agents a JOIN status_events e
      ON e.rowid=(SELECT rowid FROM status_events WHERE agent_id=a.id ORDER BY at DESC,rowid DESC LIMIT 1)`).all();
    const seats = db.prepare(`SELECT id,coordinator_id FROM workstreams WHERE coordinator_id IS NOT NULL`).all();
    return { local, agents, keys, status, seats, supplement, backup };
  });
}
