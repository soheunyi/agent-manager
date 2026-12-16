import type { DatabaseSync } from "node:sqlite";
import { machineName, parseAgent, type HubAgent } from "../shared/hubProtocol.ts";
import { matchReportIdentity } from "./machineLookup.ts";
import { enrollmentKey, reportFingerprint } from "./machineRegistry.ts";
import { readDirectorySeed, type Generation } from "./offlineMachineRegistry.ts";

// A durable identity index beside devices, not a second writable workstream
// graph. Only an operator can seed it. Each poll's device row, command claims,
// cursor and identities commit together in the same SQLite file.
const tables = [
  "directory_seed", "directory_machines", "directory_agents", "directory_hub_agent_keys",
  "directory_status_events", "directory_hub_report_cursors", "directory_coordinators",
];

export function directoryPin(db: DatabaseSync): string | undefined {
  const found = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name GLOB 'directory_*'").all();
  if (!found.length) return;
  if (found.length !== tables.length || tables.some(name => !found.some(row => row.name === name)))
    throw new Error("Incomplete machine directory");
  const meta = db.prepare("SELECT version,sha256 FROM main.directory_seed").all();
  const seed = meta[0];
  if (meta.length !== 1 || seed?.version !== 1 || typeof seed.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(seed.sha256))
    throw new Error("Invalid machine directory");
  return seed.sha256;
}

export function installDirectory(db: DatabaseSync, input: Generation,
    projected?: ReturnType<typeof readDirectorySeed>) {
  if (!db.isTransaction) throw new Error("Expected device transaction");
  const existing = directoryPin(db);
  if (existing) {
    if (existing !== input.sha256) throw new Error("Machine directory seed changed");
    return existing;
  }
  // A reserved profile requires activation in the dual-ledger transaction.
  // The ordinary startup path can still reopen an already installed index.
  const managed = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='transfer_record'").get();
  if (managed || projected) {
    if (!managed || !projected || !db.prepare("SELECT 1 FROM main.transfer_record WHERE state='activated' AND seed=?").get(input.sha256))
      throw new Error("Expected transfer activation");
  }
  const seed = projected ?? readDirectorySeed(input);
  const devices = db.prepare("SELECT machine,digest FROM main.devices").all();
  if (!devices.some(row => row.machine === seed.local) ||
      (seed.supplement && !devices.some(row => row.machine === seed.supplement!.machine)))
    throw new Error("Original machine is not enrolled");
  db.exec(`
    CREATE TABLE directory_seed(version INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, origin TEXT NOT NULL);
    CREATE TABLE directory_machines(machine TEXT PRIMARY KEY, enrollment TEXT NOT NULL UNIQUE);
    CREATE TABLE directory_agents(
      id TEXT PRIMARY KEY NOT NULL, machine TEXT NOT NULL REFERENCES directory_machines(machine),
      source TEXT NOT NULL, kind TEXT, product TEXT, external_id TEXT, agent_session TEXT, pane_id TEXT,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, ended_at INTEGER,
      session_unknown INTEGER NOT NULL DEFAULT 0,
      UNIQUE(machine,id), UNIQUE(machine,source,external_id), UNIQUE(machine,product,agent_session)
    );
    CREATE UNIQUE INDEX directory_live_panes ON directory_agents(machine,pane_id)
      WHERE source='herdr' AND ended_at IS NULL AND pane_id IS NOT NULL;
    CREATE INDEX directory_session ON directory_agents(agent_session);
    CREATE INDEX directory_pane ON directory_agents(pane_id);
    CREATE INDEX directory_external ON directory_agents(source,external_id);
    CREATE TABLE directory_hub_agent_keys(
      agent_id TEXT PRIMARY KEY NOT NULL, machine TEXT NOT NULL, local_key TEXT NOT NULL,
      global_key TEXT UNIQUE NOT NULL, UNIQUE(machine,local_key),
      FOREIGN KEY(machine,agent_id) REFERENCES directory_agents(machine,id)
    );
    CREATE TABLE directory_status_events(
      agent_id TEXT NOT NULL REFERENCES directory_agents(id), status TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX directory_history ON directory_status_events(agent_id,at);
    CREATE TABLE directory_hub_report_cursors(
      machine TEXT PRIMARY KEY REFERENCES directory_machines(machine),
      enrollment TEXT NOT NULL, received INTEGER NOT NULL, fingerprint TEXT NOT NULL
    );
    CREATE TABLE directory_coordinators(
      workstream_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL UNIQUE REFERENCES directory_agents(id)
    );
  `);
  db.prepare("INSERT INTO directory_seed VALUES(1,?,?)").run(input.sha256, seed.local);
  const pin = db.prepare("INSERT INTO directory_machines VALUES(?,?)");
  for (const { machine, digest } of devices) {
    if (typeof machine !== "string" || !machineName.test(machine) || typeof digest !== "string")
      throw new Error("Invalid device enrollment");
    pin.run(machine, enrollmentKey(digest));
  }
  const add = db.prepare("INSERT INTO directory_agents VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const agent of seed.agents) add.run(...Object.values(agent));
  const key = db.prepare("INSERT INTO directory_hub_agent_keys VALUES(?,?,?,?)");
  for (const entry of seed.keys) key.run(...Object.values(entry));
  const event = db.prepare("INSERT INTO directory_status_events VALUES(?,?,?)");
  for (const last of seed.status) event.run(...Object.values(last));
  const seat = db.prepare("INSERT INTO directory_coordinators VALUES(?,?)");
  for (const row of seed.seats) seat.run(...Object.values(row));
  return input.sha256;
}

// Reading a historical ID never proves presence. Check the current receipt,
// enrollment and every identity field under the caller's device-store lock.
export function currentDirectoryAgent(db: DatabaseSync, machine: string, pane: string, schema: "main" | "peer_devices" = "main") {
  if (!db.isTransaction) throw new Error("Expected device transaction");
  const source = schema === "main" ? "main" : "peer_devices";
  const row = db.prepare(`SELECT d.digest,d.agents,d.received,m.enrollment,c.fingerprint
    FROM ${source}.devices d JOIN ${source}.directory_machines m USING(machine)
    JOIN ${source}.directory_hub_report_cursors c ON c.machine=d.machine
      AND c.enrollment=m.enrollment AND c.received=d.received WHERE d.machine=?`).get(machine);
  if (typeof row?.digest !== "string" || enrollmentKey(row.digest) !== row.enrollment ||
      typeof row.agents !== "string" || typeof row.received !== "number") return;
  const age = Date.now() - row.received;
  if (!Number.isSafeInteger(age) || age < 0 || age >= 45_000) return;
  const raw = JSON.parse(row.agents);
  if (!Array.isArray(raw) || raw.length > 256) return;
  const agents: HubAgent[] = raw.map(parseAgent);
  if (reportFingerprint(agents) !== row.fingerprint) return;
  const matches = agents.filter(agent => agent.pane === pane);
  if (matches.length !== 1) return;
  return matchReportIdentity(db, machine, matches[0]!, true, schema);
}
