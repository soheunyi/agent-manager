// A single desktop service owns a local profile (including its token,
// dispatch queue and review writer), even with another port or AM_REGISTRY.
// Keep the SQLite reservation alive until process exit. A process crash
// releases it, but never clears a committed cutover hold.
import { localFileIdentity, volumeIdentity } from "./localFileIdentity.ts";
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { uniqueId } from "../shared/hubProtocol.ts";
import { sameProject } from "./reviewProject.ts";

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
  return reserve(create, false);
}

function reserve(create: boolean, understandMode: boolean) {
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
    const local = schema.some(s => s.type === "table" && s.name === "local_dispatch_mode");
    const expanded = local && schema.some(s => s.type === "table" && s.name === "local_dispatch_members");
    const version = modeEpoch(db);
    if (local !== (version % 2 === 1) || (local && (!understandMode || bound || transfer)))
      throw new Error("Local dispatch pin requires its own writer");
    if ((bound && transfer) || schema.length !== (seatPin || expanded ? 3 : transfer || bound || local ? 2 : 1) || !schema.some(s => s.type === "table" && s.name === "writer"))
      throw new Error("Unexpected registry writer schema");
    const entries = db.prepare("SELECT * FROM writer").all();
    const record = entries[0];
    if (entries.length !== 1 || record?.id !== 1) throw new Error("Missing registry writer state");
    const { hold, backup, state } = record;
    if (local && (hold !== null || backup !== null || state !== null)) throw new Error("Conflicting authority");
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
  return startup(false);
}

function startup(understandMode: boolean) {
  const { db, held } = reserve(true, understandMode);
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

// The writer lock is machine-local. This pin never moves into an identity
// backup. Odd epochs require the pin, even epochs require legacy authority.
// Dropping it on rollback leaves the high-water mark intact.
function modeEpoch(db: DatabaseSync) {
  const value = db.prepare("PRAGMA main.user_version").get()?.user_version;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error("Invalid mode epoch");
  return value;
}

const MODE_TABLE = `CREATE TABLE local_dispatch_mode(
  id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL, workstream TEXT NOT NULL,
  generation INTEGER NOT NULL, project TEXT NOT NULL,
  registry TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('staged','active','draining'))
) STRICT`;

export interface ModeTarget { workstream: string }
const MEMBERS = `CREATE TABLE local_dispatch_members(
  workstream TEXT NOT NULL, project TEXT NOT NULL
) STRICT`;
export interface LocalMember { workstream:string; project:string }

export interface LocalMode extends LocalMember {
  members?: readonly Readonly<LocalMember>[];
  instance: string;
  generation: number;
  registry: string;
  phase: "staged" | "active" | "draining";
}

const exists = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const validText = (v: unknown) => typeof v === "string" && v.trim().length > 0 && !v.includes("\0");
function localIdentity(target: ModeTarget, expected?: string) {
  const base = join(homedir(), ".config", "agent-manager");
  const file = join(base, "registry.db");
  const decisions = join(base, "writer", "decisions.db");
  if (process.env.AM_REGISTRY !== undefined || process.env.AM_HUB_MODE === "1" ||
      process.env.AM_HUB_WORKSTREAMS_SHA256 !== undefined || exists(join(base, "hub", "workstreams")) ||
      !uniqueId.test(target.workstream)) throw Error("Local mode requires an unmounted original profile");
  // An incoming reservation can predate graph installation. A malformed,
  // retired or interrupted decision store requires operator reconciliation.
  if (["-journal","-wal","-shm"].some(s => exists(decisions + s))) throw Error("Pending incoming decision");
  if (exists(decisions)) {
    check(decisions);
    const incoming = new DatabaseSync(decisions, { readOnly: true });
    try {
      incoming.exec("PRAGMA trusted_schema=OFF");
      if (!incoming.prepare("SELECT 1 FROM sqlite_schema WHERE name='incoming' AND type='table'").get() ||
          incoming.prepare("SELECT 1 FROM incoming WHERE state IS NOT 'rejected'").get())
        throw Error("Pending incoming decision");
    } finally { incoming.close(); }
  }
  const st = lstatSync(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid!())) throw Error("Invalid registry identity");
  const registry = new DatabaseSync(file, { readOnly: true });
  try {
    registry.exec("PRAGMA trusted_schema=OFF");
    checkLocalStartup(registry);
    const row = registry.prepare("SELECT name FROM workstreams WHERE id=?").get(target.workstream);
    if (!row || typeof row.name !== "string" || !validText(row.name)) throw Error("Missing workstream identity");
    return {registry:localFileIdentity(st, expected), project:row.name};
  } finally { registry.close(); }
}

function validateLocal(mode: LocalMode) {
  const identity = localIdentity(mode, mode.registry);
  if (!sameProject(mode.project, identity.project)) throw Error("Workstream identity changed");
  return identity.registry;
}

export function matchesMember(db: DatabaseSync, member: LocalMember) {
  if (!uniqueId.test(member.workstream) || !validText(member.project)) return false;
  const row = db.prepare("SELECT name FROM workstreams WHERE id=?").get(member.workstream);
  return !!row && sameProject(member.project, row.name);
}

function pinned(db: DatabaseSync): Readonly<LocalMode> | null {
  const ddl = db.prepare("SELECT sql FROM main.sqlite_schema WHERE name='local_dispatch_mode'").get();
  if (!ddl) return null;
  if (ddl.sql === OLD_MODE) throw Error("Stop the server and run scripts/retire-coordinator.ts before startup");
  if (ddl.sql !== MODE_TABLE || !db.isTransaction) throw Error("Invalid local mode fence");
  const rows = db.prepare("SELECT instance,workstream,generation,project,registry,phase FROM local_dispatch_mode").all();
  const row = rows[0] as unknown as LocalMode;
  if (rows.length !== 1 || !uniqueId.test(row.instance) || !["active","staged","draining"].includes(row.phase) ||
      row.generation !== modeEpoch(db) || row.registry !== validateLocal(row)) throw Error("Invalid local mode pin");
  const extra = db.prepare("SELECT sql FROM sqlite_schema WHERE name='local_dispatch_members'").get();
  if (extra) {
    if (extra.sql !== MEMBERS || row.phase === "staged") throw Error("Invalid member fence");
    const members = db.prepare("SELECT * FROM local_dispatch_members ORDER BY rowid").all() as unknown as LocalMember[];
    if (!members.length || new Set([row.workstream,...members.map(m=>m.workstream)]).size !== members.length+1)
      throw Error("Invalid local workstream set");
    row.members = Object.freeze(members.map(m=>Object.freeze(m)));
  }
  return Object.freeze(row);
}

// Separate full-service entry point. Legacy callers, transfers and seat
// operators retain lockProfile's strict rejection of an installed pin.
export function reserveModeAwareService() {
  const db = startup(true);
  try {
    const mode = pinned(db);
    if (mode?.phase === "staged") throw Error("Local mode transition incomplete");
    return { db, mode };
  } catch (error) { db.close(); throw error; }
}

// Recover the exact staged identity if the operator lost its commit response.
// Inspection cannot acquire runtime authority or change the phase.
export function inspectStoppedMode() {
  return withStoppedProfileLock(false, state => state);
}

// Hold the stopped-profile writer lock while validating and writing local operator config.
export function withStoppedProfileLock<T>(
  create: boolean,
  fn: (state: { mode: Readonly<LocalMode> | null; epoch: number }) => T,
): T {
  const { db, held } = reserve(create, true);
  try {
    if (held || db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('workstream_binding','hub_seat_pin','outgoing')").get())
      throw Error("Profile already held or mounted");
    return fn({ mode: pinned(db), epoch: modeEpoch(db) });
  } finally { db.close(); }
}

type Change = { op: "stage"; target: ModeTarget; expectedEpoch: number } |
  { op: "extend"; expected: LocalMode; member: LocalMember } |
  { op: "activate"; expected: LocalMode } |
  { op: "drain" | "rollback" | "enroll"; expected: LocalMode };

// Internal stopped-profile operation only. An operator must verify the actual
// previous queue, durable jobs, review writer and backup before
// each boundary. There is no environment switch and no HTTP entry point.
export function changeLocalMode(change: Change, reconciled: (next: Readonly<LocalMode>, op: Change["op"]) => boolean) {
  const { db, held } = reserve(false, true);
  try {
    if (held || db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('workstream_binding','hub_seat_pin','outgoing')").get())
      throw Error("Profile already held or mounted");
    const epoch = modeEpoch(db);
    const current = pinned(db);
    let next: Readonly<LocalMode>;
    if (change.op === "stage") {
      if (current || change.expectedEpoch !== epoch || epoch >= 2147483646) throw Error("Unexpected local epoch");
      const { workstream } = change.target;
      next = Object.freeze({ workstream, instance: randomUUID(), generation: epoch + 1,
        ...localIdentity(change.target), phase: "staged" });
      db.exec(MODE_TABLE);
      db.prepare("INSERT INTO local_dispatch_mode VALUES(1,?,?,?,?,?,?)").run(
        next.instance, workstream, next.generation, next.project, next.registry, next.phase);
      db.exec("PRAGMA main.user_version=" + next.generation);
    } else {
      if (!current || JSON.stringify(current.members) !== JSON.stringify(change.expected.members) ||
          Object.keys(current).some(k => k !== "members" && current[k as keyof LocalMode] !== change.expected[k as keyof LocalMode]))
        throw Error("Stale local mode operation");
      if (change.op === "enroll") {
        if (current.phase !== "active") throw Error("Only an active profile can enroll Ideas");
        next = current;
      } else if (change.op === "extend") {
        if (current.phase !== "active") throw Error("Only an active local profile can expand");
        const {workstream,project} = change.member;
        if (!current.members) db.exec(MEMBERS);
        db.prepare("INSERT INTO local_dispatch_members VALUES(?,?)").run(workstream,project);
        next = pinned(db)!;
      } else if (change.op === "rollback" && (current.phase === "staged" || current.phase === "draining")) {
        next = current;
        if (current.members) db.exec("DROP TABLE local_dispatch_members");
        db.exec("DROP TABLE local_dispatch_mode; PRAGMA main.user_version=" + (epoch + 1));
      } else {
        if (!(change.op === "activate" && current.phase === "staged") &&
            !(change.op === "drain" && current.phase === "active")) throw Error("Invalid local transition");
        next = Object.freeze({ ...current, phase: change.op === "activate" ? "active" : "draining" });
        db.prepare("UPDATE local_dispatch_mode SET phase=? WHERE id=1").run(next.phase);
      }
    }
    if (reconciled(next, change.op) !== true || next.registry !== validateLocal(next))
      throw Error("Local transition requires reconciliation");
    db.exec("COMMIT");
    return change.op === "rollback" ? null : next;
  } finally { db.close(); }
}

// Exact schemas accepted only by the offline migration.
const OLD_MODE = `CREATE TABLE local_dispatch_mode(
  id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL, workstream TEXT NOT NULL,
  generation INTEGER NOT NULL, coordinator TEXT NOT NULL, session TEXT NOT NULL, pane TEXT NOT NULL,
  registry TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('staged','active','draining'))
) STRICT`;

const OLD_MEMBERS = `CREATE TABLE local_dispatch_members(
  workstream TEXT NOT NULL, project TEXT NOT NULL, coordinator TEXT,
  session TEXT, pane TEXT, ended INTEGER
) STRICT`;

// Only the stopped-profile tool writes this transition. A registry receipt
// makes a crash between the WAL commit and the authority commit resumable.
// Old services reject the cleared seat; new services reject the old DDL.
export async function retireLocalSeats() {
  const { trialBackup } = await import("./trialBackup.ts");
  const { trialStore, trialStoreIdentity } = await import("./localTrial.ts");
  const { db, held } = reserve(false,true);
  try {
    if (held || db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('workstream_binding','outgoing','hub_seat_pin')").get())
      throw Error("Cannot change a held or mounted profile");
    const schema = (name:string) => db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(name)?.sql;
    const ddl = schema("local_dispatch_mode");
    if (!ddl) {
      // A profile predating direct dispatch has no execution store or pinned owners.
      // Clearing old local registrations never enrolls any chat or changes authority.
      const path=join(homedir(),".config","agent-manager","registry.db");
      check(path);
      const registry=new DatabaseSync(path);
      try {
        registry.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
        const seats=registry.prepare("SELECT id,coordinator_id FROM workstreams WHERE coordinator_id IS NOT NULL").all();
        if (!seats.length) return "Already migrated";
        const workstream=String(seats[0]!.id);
        const identity=localIdentity({workstream});
        for (const seat of seats) {
          const row=registry.prepare("SELECT ended_at FROM agents WHERE id=? AND source='herdr'").get(seat.coordinator_id!);
          if (!row?.ended_at) throw Error("Verify stopped registration before migration");
        }
        const mode:LocalMode={instance:randomUUID(),generation:modeEpoch(db),workstream,...identity,phase:"staged"};
        const backup=trialBackup(mode,identity.project,"retire");
        for (const seat of seats) {
          registry.prepare("UPDATE workstreams SET coordinator_id=NULL WHERE id=?").run(seat.id!);
          registry.prepare("UPDATE agents SET role='unassigned' WHERE id=? AND role='coordinator'").run(seat.coordinator_id!);
        }
        registry.exec("COMMIT");
        return backup;
      } finally {registry.close();}
    }
    if (ddl === MODE_TABLE) {
      pinned(db);
      return "Already migrated";
    }
    if (ddl !== OLD_MODE || (schema("local_dispatch_members") && schema("local_dispatch_members") !== OLD_MEMBERS))
      throw Error("Expected the original local dispatch profile");
    const old = db.prepare("SELECT * FROM local_dispatch_mode").get();
    if (!old || typeof old.instance !== "string" || !uniqueId.test(old.instance) ||
        typeof old.workstream !== "string" || old.phase !== "active" || old.generation !== modeEpoch(db))
      throw Error("Expected active local authority");
    const {workstream,instance}=old;
    const identity=localIdentity({workstream});
    if (identity.registry !== old.registry) throw Error("Registry identity mismatch");
    const mode:LocalMode={workstream,instance,generation:modeEpoch(db),...identity,phase:"active"};
    const extras=schema("local_dispatch_members") ? db.prepare("SELECT * FROM local_dispatch_members ORDER BY rowid").all():[];
    if ((schema("local_dispatch_members") && !extras.length) ||
        new Set([workstream,...extras.map(x=>x.workstream)]).size!==extras.length+1)
      throw Error("Invalid local workstream set");
    const registry=new DatabaseSync(join(homedir(),".config","agent-manager","registry.db"));
    try {
      registry.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      const receipt=registry.prepare("SELECT * FROM local_trial WHERE instance=?").get(instance);
      if (!receipt || receipt.store!==trialStoreIdentity(trialStore(instance)) || receipt.generation!==mode.generation ||
          receipt.project!==mode.project || receipt.workstream!==workstream) throw Error("Invalid execution binding");
      const store=new DatabaseSync(trialStore(instance),{readOnly:true});
      try {
        if (store.prepare("SELECT 1 FROM attempts WHERE state IN ('starting','running','unknown') LIMIT 1").get())
          throw Error("Reconcile worker execution before migration");
      } finally {store.close();}
      registry.exec("CREATE TABLE IF NOT EXISTS retired_seats(instance TEXT PRIMARY KEY, generation INTEGER, backup TEXT) STRICT");
      const prior=registry.prepare("SELECT * FROM retired_seats WHERE instance=?").get(instance);
      if (prior && prior.generation!==mode.generation) throw Error("Invalid migration receipt");
      for (const seat of [old,...extras]) {
        const w=registry.prepare("SELECT name,coordinator_id FROM workstreams WHERE id=?").get(seat.workstream!);
        if (!w || (seat!==old && !matchesMember(registry,seat as unknown as LocalMember)) ||
            w.coordinator_id!==(prior ? null:seat.coordinator)) throw Error("Workstream binding changed");
        if (seat.coordinator===null && seat!==old && seat.session===null && seat.pane===null && seat.ended===null) continue;
        const row=registry.prepare("SELECT * FROM agents WHERE id=? AND source='herdr'").get(seat.coordinator!);
        if (!row || row.agent_session!==seat.session || row.pane_id!==seat.pane || !row.ended_at ||
            (seat!==old && row.ended_at!==seat.ended)) throw Error("Verify stopped registration before migration");
      }
      const backup=prior?.backup ?? trialBackup(mode,mode.project,"retire");
      if (!prior) {
        const before=JSON.stringify(registry.prepare("SELECT * FROM idea_owner_pins ORDER BY generation").all());
        for (const seat of [old,...extras]) {
          if (!seat.coordinator) continue;
          registry.prepare("UPDATE workstreams SET coordinator_id=NULL WHERE id=?").run(seat.workstream!);
          registry.prepare("UPDATE agents SET role='unassigned' WHERE id=? AND role='coordinator'").run(seat.coordinator);
        }
        if (before!==JSON.stringify(registry.prepare("SELECT * FROM idea_owner_pins ORDER BY generation").all()))
          throw Error("Migration would invalidate an Idea owner");
        registry.prepare("INSERT INTO retired_seats VALUES(?,?,?)").run(instance,mode.generation,backup);
      }
      db.exec("DROP TABLE local_dispatch_mode;"+MODE_TABLE);
      db.prepare("INSERT INTO local_dispatch_mode VALUES(1,?,?,?,?,?,?)").run(instance,workstream,mode.generation,mode.project,mode.registry,mode.phase);
      if (extras.length) {
        db.exec("DROP TABLE local_dispatch_members;"+MEMBERS);
        for (const x of extras) db.prepare("INSERT INTO local_dispatch_members VALUES(?,?)").run(x.workstream!,x.project!);
      }
      if (!pinned(db) || registry.prepare("PRAGMA quick_check").get()?.quick_check!=="ok")
        throw Error("Unverified migration");
      registry.exec("COMMIT");
      db.exec("COMMIT");
      return backup;
    } finally {registry.close();}
  } finally {db.close();}
}

// Convert only a valid, stopped local profile. Each pin is independently
// readable in either format, so a crash between commits can be retried.
export async function pinLocalDataVolume() {
  const { trialBackup } = await import("./trialBackup.ts");
  const { trialStore, trialStoreIdentity } = await import("./localTrial.ts");
  const { db, held } = reserve(false, true);
  try {
    if (held) throw Error("Cannot change a held profile");
    const m = pinned(db);
    if (m?.phase !== "active") throw Error("Expected active local mode");
    const file = join(homedir(), ".config", "agent-manager", "registry.db");
    const store = trialStore(m.instance);
    check(file);
    check(store);
    const registry = new DatabaseSync(file);
    try {
      registry.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      const receipt = registry.prepare("SELECT store FROM local_trial WHERE instance=? AND generation=? AND workstream=? AND project=?")
        .get(m.instance, m.generation, m.workstream, m.project);
      if (!receipt || receipt.store !== trialStoreIdentity(store, receipt.store) ||
          ![m,...(m.members ?? [])].every(member => matchesMember(registry, member)))
        throw Error("Mismatched local profile");
      const regKey = volumeIdentity(lstatSync(file, { bigint: true }));
      const storeKey = volumeIdentity(lstatSync(store, { bigint: true }));
      if (m.registry === regKey && receipt.store === storeKey) return { changed: false };
      const backup = trialBackup(m, m.project, "volume");
      if (validateLocal(m) !== m.registry || trialStoreIdentity(store, receipt.store) !== receipt.store ||
          trialStoreIdentity(store, storeKey) !== storeKey || localIdentity(m, regKey).registry !== regKey)
        throw Error("Profile changed during backup");
      if (registry.prepare("UPDATE local_trial SET store=? WHERE instance=? AND store=?")
          .run(storeKey,m.instance,receipt.store).changes !== 1 ||
          db.prepare("UPDATE local_dispatch_mode SET registry=? WHERE instance=? AND registry=?")
          .run(regKey,m.instance,m.registry).changes !== 1) throw Error("Changed local pin");
      registry.exec("COMMIT");
      db.exec("COMMIT");
      return { changed: true, backup };
    } finally { registry.close(); }
  } finally { db.close(); }
}
