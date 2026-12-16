// A single desktop service owns a local profile (including its token,
// dispatch queue and coordinator), even with another port or AM_REGISTRY.
// Keep the SQLite reservation alive until process exit. A process crash
// releases it, but never clears a committed cutover hold.
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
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

function flush(dir: string) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Publish a complete directory. A crash before rename leaves only an
// unreferenced private staging directory. Concurrent creators use the winner.
function initialize(parent: string, root: string) {
  const temp = mkdtempSync(join(parent, ".writer-"));
  let published = false;
  try {
    const file = join(temp, "authority.db");
    closeSync(openSync(file, "wx", 0o600));
    const db = new DatabaseSync(file);
    try {
      db.exec(`PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; BEGIN IMMEDIATE;
        CREATE TABLE writer(id INTEGER PRIMARY KEY CHECK(id=1), hold TEXT, backup TEXT, state TEXT) STRICT;
        INSERT INTO writer VALUES(1,NULL,NULL,NULL); COMMIT`);
    } finally { db.close(); }
    flush(temp);
    try { renameSync(temp,root); published = true; }
    catch (err) {
      if (!["EEXIST","ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
    flush(parent);
  } finally { if (!published) rmSync(temp,{recursive:true,force:true}); }
}

export function lockProfile(create = true) {
  const parent = join(homedir(), ".config", "agent-manager");
  for (const dir of [join(homedir(), ".config"),parent]) {
    if (create) {
      try { mkdirSync(dir,{ mode:0o700 }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    }
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o022)
      throw new Error("Unsafe registry writer directory");
  }
  const root = join(parent,"writer");
  if (create && !lstatSync(root,{throwIfNoEntry:false})) initialize(parent,root);
  check(root, true);
  const file = join(root, "authority.db");
  // Never recreate a lost or truncated authority as an unheld profile.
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
    const schema = db.prepare("SELECT type,name FROM sqlite_schema").all();
    // The extra table also makes pre-transfer builds fail closed on downgrade.
    const transfer = schema.some(s => s.type === "table" && s.name === "outgoing");
    const bound = schema.some(s => s.type === "table" && s.name === "workstream_binding");
    const seatPin = bound && schema.some(s => s.type === "table" && s.name === "hub_seat_pin");
    if ((bound && transfer) || schema.length !== (seatPin ? 3 : transfer || bound ? 2 : 1) || !schema.some(s => s.type === "table" && s.name === "writer"))
      throw new Error("Unexpected registry writer schema");
    const entries = db.prepare("SELECT * FROM writer").all();
    const record = entries[0];
    if (entries.length !== 1 || record?.id !== 1) throw new Error("Missing registry writer state");
    const { hold, backup, state } = record;
    if (bound && (hold !== null || backup !== null || state !== null ||
        db.prepare("SELECT 1 FROM workstream_binding").all().length !== 1))
      throw new Error("Invalid workstream writer state");
    if (!transfer && hold === null && backup === null && state === null) return { db, held: null };
    if (typeof hold !== "string" || !uniqueId.test(hold) ||
        typeof backup !== "string" || !/^[a-f0-9]{64}$/.test(backup) ||
        typeof state !== "string" || !/^[a-f0-9]{64}$/.test(state)) throw new Error("Invalid registry writer hold");
    if (transfer) {
      const rows = db.prepare("SELECT hold,challenge FROM outgoing").all();
      if (rows.length !== 1 || rows[0]?.hold !== hold) throw new Error("Inconsistent outgoing transfer");
      return { db, held: { id: hold, backup, state, transfer: rows[0].challenge === null ? "offered" : "sealed" } };
    }
    return { db, held: { id: hold, backup, state } };
  } catch (err) { db.close(); throw err; }
}

export function reserveServiceProfile() {
  const { db, held } = lockProfile();
  if (held) {
    db.close();
    throw new Error("Registry writer suspended for cutover");
  }
  try {
    const bound = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='workstream_binding'").get();
    const mounted = lstatSync(join(homedir(),".config","agent-manager","hub","workstreams"), {throwIfNoEntry:false});
    if (bound || mounted || process.env.AM_HUB_WORKSTREAMS_SHA256 !== undefined) {
      if (!bound || !mounted || process.env.AM_HUB_MODE!=="1" || process.env.AM_HUB_CONTROL!=="1" ||
          process.env.AM_REGISTRY!==undefined || !process.env.AM_HUB_WORKSTREAMS_SHA256 ||
          db.prepare("SELECT pair FROM workstream_binding").get()?.pair!==process.env.AM_HUB_WORKSTREAMS_SHA256)
        throw new Error("Hub workstream profile requires its original configuration");
    }
    return db;
  } catch (error) {db.close(); throw error;}
}

// A copy or an alternate profile must not open a suspended source as a
// writable Registry. A machine-scoped generation cannot use legacy startup.
export function checkLocalStartup(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE lower(name) GLOB 'hub_*'").get() ||
      db.prepare("SELECT 1 FROM pragma_table_info('agents') WHERE lower(name)='machine'").get())
    throw new Error("Registry suspended or machine-scoped, refusing local startup");
}
