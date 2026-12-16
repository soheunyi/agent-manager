// Only the local operator can suspend a quiescent source. Keep the service
// interlock and source write guards in one rollback-journal transaction.
import { decideSource, sourceMarker, type SourceDecision } from "./registryTransfer.ts";
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lockProfile } from "./registryWriter.ts";
import { logicalStateDigest, machineImageLimit, readOfflineImage, verifyBackup, verifyRegistryIntegrity, type BackupReceipt } from "./registryBackup.ts";

const prefix = "hub_cutover_";

function checkSource(file: string) {
  const s = lstatSync(file);
  if (!s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.() || s.mode & 0o077 ||
      s.size === 0 || s.size > machineImageLimit) throw new Error("Expected a private standalone registry");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      const side = lstatSync(file + suffix);
      // A crash can leave a cold journal with a zero header. Let SQLite
      // recover or reuse its own private journal. Never unlink it here.
      if (suffix === "-journal" && side.isFile() && side.nlink === 1 &&
          side.uid === process.getuid?.() && !(side.mode & 0o077)) continue;
    }
    catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; throw err; }
    throw new Error("Unsafe SQLite sidecar on source");
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(20);
    if (readSync(fd, header, 0, header.length, 0) !== header.length || header[18] !== 1 || header[19] !== 1)
      throw new Error("Expected offline rollback-journal registry");
  } finally { closeSync(fd); }
  return s;
}

// The portable backup digest sorts rows. Also compare the original order
// (ties in status history) and the bytes of SQLite text, including NULs.
function orderedRows(db: DatabaseSync, name: string) {
  const cols = db.prepare("SELECT name FROM pragma_table_xinfo(?)").all(name);
  const fields = cols.map(({ name }) => {
    if (typeof name !== "string" || !/^[a-z_0-9]+$/i.test(name) || /^(rowid|oid|_rowid_)$/i.test(name))
      throw new Error("Unexpected registry column");
    const c = '"' + name + '"';
    return `typeof(${c}),CASE WHEN typeof(${c})='text' THEN CAST(${c} AS BLOB) ELSE ${c} END`;
  });
  const rows = db.prepare(`SELECT ${fields} FROM "${name}" ORDER BY rowid`);
  rows.setReadBigInts(true);
  rows.setReturnArrays(true);
  return rows.iterate();
}

function checkSnapshot(db: DatabaseSync, backup: BackupReceipt) {
  const snapshot = new DatabaseSync(":memory:");
  const expected = new DatabaseSync(":memory:");
  try {
    snapshot.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    snapshot.deserialize(db.serialize("source"));
    if (snapshot.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('view','trigger')").get())
      throw new Error("Unexpected source trigger or view");
    verifyRegistryIntegrity(snapshot);
    if (logicalStateDigest(snapshot) !== backup.stateDigest) throw new Error("Source differs from verified backup");
    expected.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY");
    expected.deserialize(readOfflineImage(backup.backupFile, backup.sha256));
    for (const { name } of snapshot.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
      if (typeof name !== "string" || !/^[a-z_]+$/.test(name)) throw new Error("Unexpected table");
      const rows = orderedRows(expected, name);
      for (const row of orderedRows(snapshot, name))
        if (!isDeepStrictEqual(row, rows.next().value)) throw new Error("Source order or bytes changed");
      if (!rows.next().done) throw new Error("Missing source records");
    }
  } finally { snapshot.close(); expected.close(); }
}

function writeGuards(db: DatabaseSync, id: string, remove: boolean) {
  const tables = db.prepare(`SELECT name FROM source.sqlite_schema
    WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name!='hub_cutover_hold' ORDER BY name`).all();
  const guards = new Map<string, string>();
  for (const { name } of tables) {
    if (typeof name !== "string" || !/^[a-z_]+$/.test(name)) throw new Error("Unexpected registry table");
    for (const op of ["INSERT","UPDATE","DELETE"]) {
      const key = prefix + op.toLowerCase() + "_" + name;
      guards.set(key, `CREATE TRIGGER ${key} BEFORE ${op} ON "${name}" BEGIN SELECT RAISE(ABORT,'Registry suspended'); END`);
    }
  }
  if (remove) {
    const rows = db.prepare("SELECT id FROM source.hub_cutover_hold").all();
    if (rows.length !== 1 || rows[0]?.id !== id) throw new Error("Stale source hold");
    const triggers = db.prepare("SELECT name,sql FROM source.sqlite_schema WHERE type='trigger'").all();
    if (triggers.length !== guards.size || triggers.some(t => typeof t.name !== "string" || guards.get(t.name) !== t.sql))
      throw new Error("Source guard mismatch");
    for (const key of guards.keys()) db.exec("DROP TRIGGER source." + key);
    db.exec("DROP TABLE source.hub_cutover_hold");
  } else {
    db.exec("CREATE TABLE source.hub_cutover_hold(id TEXT NOT NULL) STRICT");
    db.prepare("INSERT INTO source.hub_cutover_hold VALUES(?)").run(id);
    for (const sql of guards.values()) db.exec(sql.replace("CREATE TRIGGER ", "CREATE TRIGGER source."));
  }
}

// Cancellation only undoes a preparation. A destination must never start
// writing on the basis of a hold receipt.
export function sourceHold(home: string, backupDir: string, sha256: string, cancelId?: string) {
  return changeSource(home,backupDir,sha256,cancelId);
}

export function transferSource(home: string, backupDir: string, sha256: string, id: string, request: SourceDecision) {
  if (!id || !request) throw new Error("Expected exact source hold and decision");
  return changeSource(home,backupDir,sha256,id,request);
}

function changeSource(home: string, backupDir: string, sha256: string, cancelId?: string, request?: SourceDecision) {
  if (typeof DatabaseSync.prototype.serialize !== "function" || typeof DatabaseSync.prototype.deserialize !== "function")
    throw new Error("Requires SQLite serialization support");
  if (home !== homedir() || process.env.AM_REGISTRY !== undefined)
    throw new Error("Expected the exact local home and default registry");
  const dir = join(home, ".config", "agent-manager");
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new Error("Expected private registry directory");
  const file = join(realpathSync.native(dir), "registry.db");
  const backup = verifyBackup(backupDir, { expectedSha256: sha256 });
  const { db, held } = lockProfile(cancelId === undefined);
  try {
    if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='workstream_binding'").get())
      throw new Error("Cannot suspend the local registry of a paired hub");
    if (cancelId === undefined ? held !== null :
        !held || held.id !== cancelId || held.backup !== sha256 || held.state !== backup.stateDigest)
      throw new Error("Missing, stale or conflicting registry hold");
    const source = checkSource(file);
    if (source.dev !== stat.dev || source.dev !== lstatSync(join(dir, "writer")).dev)
      throw new Error("Expected one local volume");
    db.prepare("ATTACH DATABASE ? AS source").run(file);
    if (db.prepare("PRAGMA source.journal_mode").get()?.journal_mode !== "delete" ||
        Number(db.prepare("PRAGMA source.synchronous").get()?.synchronous) < 2)
      throw new Error("Expected synchronous rollback-journal source");
    const id = cancelId ?? randomUUID();
    let receipt;
    if (held) {
      // Re-validate the held source and all its triggers inside this transaction.
      // No other connection can observe the temporary removal of the guards.
      const outgoing = "transfer" in held;
      const marker=outgoing ? sourceMarker(db,id) : id;
      if (outgoing && !request) {
        if (held.transfer !== "offered") throw new Error("Sealed transfer. Use the hub rejection receipt");
        db.exec("DROP TABLE main.outgoing");
      }
      writeGuards(db, marker, true);
      checkSnapshot(db, backup);
      if (request) receipt = decideSource(db, held, outgoing, request);
      if (receipt?.suspended) writeGuards(db, sourceMarker(db,id), false);
      else db.exec("UPDATE main.writer SET hold=NULL,backup=NULL,state=NULL");
    } else {
      checkSnapshot(db, backup);
      writeGuards(db, id, false);
      db.prepare("UPDATE main.writer SET hold=?,backup=?,state=?").run(id, sha256, backup.stateDigest);
    }
    const current = lstatSync(file);
    if (current.ino !== source.ino || current.dev !== source.dev || current.nlink !== 1 || !current.isFile())
      throw new Error("Registry changed during cutover");
    db.exec("COMMIT");
    return receipt ?? { id, backup: sha256, state: backup.stateDigest, suspended: !held };
  } finally { db.close(); }
}
