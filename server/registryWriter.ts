// A single desktop service owns a local profile (including its token,
// dispatch queue and coordinator), even with another port or AM_REGISTRY.
// Keep the SQLite reservation alive until process exit. A process crash
// releases it, but never clears a committed cutover hold.
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";

export type WriterHold = { id: string; backup: string; state: string };

function check(file: string, directory = false) {
  const s = lstatSync(file);
  if ((directory ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
      s.uid !== process.getuid?.() || s.mode & 0o077) throw new Error("Unsafe registry writer path");
}

export function lockProfile(create = true) {
  const root = join(homedir(), ".config", "agent-manager", "writer");
  const fresh = create && mkdirSync(root, { recursive: true, mode: 0o700 }) !== undefined;
  check(root, true);
  const file = join(root, "authority.db");
  // Never recreate a lost or truncated authority as an unheld profile.
  if (fresh) closeSync(openSync(file, "wx", 0o600));
  check(file);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try { check(file + suffix); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
      throw new Error("Expected a local rollback journal");
    try { db.exec("BEGIN IMMEDIATE"); }
    catch { throw new Error("Agent Manager profile already active or unavailable"); }
    if (fresh) {
      db.exec(`CREATE TABLE writer(id INTEGER PRIMARY KEY CHECK(id=1), hold TEXT, backup TEXT, state TEXT) STRICT;
        INSERT INTO writer VALUES(1,NULL,NULL,NULL); COMMIT; BEGIN IMMEDIATE`);
    }
    const schema = db.prepare("SELECT type,name FROM sqlite_schema").all();
    if (schema.length !== 1 || schema[0]?.type !== "table" || schema[0].name !== "writer")
      throw new Error("Unexpected registry writer schema");
    const entries = db.prepare("SELECT * FROM writer").all();
    const record = entries[0];
    if (entries.length !== 1 || record?.id !== 1) throw new Error("Missing registry writer state");
    const { hold, backup, state } = record;
    if (hold === null && backup === null && state === null) return { db, held: null };
    if (typeof hold !== "string" || !uniqueId.test(hold) ||
        typeof backup !== "string" || !/^[a-f0-9]{64}$/.test(backup) ||
        typeof state !== "string" || !/^[a-f0-9]{64}$/.test(state)) throw new Error("Invalid registry writer hold");
    return { db, held: { id: hold, backup, state } };
  } catch (err) { db.close(); throw err; }
}

export function reserveServiceProfile() {
  const { db, held } = lockProfile();
  if (held) {
    db.close();
    throw new Error("Registry writer suspended for cutover");
  }
  return db;
}

// A copy or an alternate profile must not open a suspended source as a
// writable Registry. A machine-scoped generation cannot use legacy startup.
export function checkLocalStartup(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE lower(name) GLOB 'hub_*'").get() ||
      db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE lower(name)='machine'").get())
    throw new Error("Registry suspended or machine-scoped, refusing local startup");
}
