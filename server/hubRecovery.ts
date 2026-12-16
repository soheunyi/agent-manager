// Same-host disaster recovery. These files share references but have
// independent SQLite journals. Reserve all writers before copying any file.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { hubRecoveryDestination, machineImageLimit, readOfflineImage, verifyRegistryCore } from "./registryBackup.ts";
import { checkLocalStartup, lockProfile } from "./registryWriter.ts";
import {
  checkDeviceBinding,
  checkGraph,
  checkGraphLinks,
  checkInstance,
  graphBinding,
  graphName,
  graphPath,
  matchBinding,
  standalone,
} from "./hubWorkstreams.ts";
import { assertCoordinatorStopped, verifySeats } from "./hubCoordinator.ts";
import { recordRetirement } from "./registryTransfer.ts";
import { heldDispatchStates } from "./dispatch/remoteAuthority.ts";
import { directoryPin } from "./machineDirectory.ts";

const original = ["registry.db", "devices.db", "relay-owners.db"] as const;
const extended = [...original, graphName] as const;
type Files = typeof original | typeof extended;
const manifest = "hub-checkpoint.json";
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const encode = (names: Files, digests: string[]) =>
  Buffer.from(
    JSON.stringify({
      version: names === original ? 1 : 2,
      files: names.map((name, i) => ({ name, sha256: digests[i] })),
    }) + "\n",
  );

function check(path: string, directory: boolean, expected?: Stats) {
  const st = lstatSync(path);
  if (
    (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
    st.mode & 0o077 ||
    st.uid !== process.getuid?.() ||
    (expected && (expected.ino !== st.ino || expected.dev !== st.dev))
  )
    throw new Error("Unsafe or changed hub recovery path");
  return st;
}

function sync(path: string, directory: boolean) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
  try {
    check(path, directory, fstatSync(fd));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function output(target: string, input: string) {
  const dir = hubRecoveryDestination(target, input);
  const parent = dirname(dir);
  const parentIdentity = check(parent, true);
  mkdirSync(dir, { mode: 0o700 });
  const identity = check(dir, true);
  return {
    dir,
    verify() {
      check(dir, true, identity);
      check(parent, true, parentIdentity);
    },
  };
}

function checkFiles(dir: string, names: Files) {
  const files = readdirSync(dir);
  if (files.length !== names.length + 1 || ![manifest, ...names].every((name) => files.includes(name)))
    throw new Error("Incomplete or unexpected hub checkpoint files");
}

function inspect(db: DatabaseSync, name: (typeof extended)[number], paired: boolean) {
  if (
    db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw new Error("Invalid hub recovery database");
  if (name === "registry.db") {
    checkLocalStartup(db);
    verifyRegistryCore(db);
    // A mounted graph owns the only delivery queue. A new local registry
    // may never have been a peer store. A missing queue on v1 still fails.
    if (paired) {
      standalone(db);
      if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='relay_peer_delivery'").get()) return;
    }
    db.prepare("SELECT id,device_digest FROM relay_peer_delivery LIMIT 0").all();
    if (
      db
        .prepare(
          `SELECT 1 FROM peer_exchanges e LEFT JOIN relay_peer_delivery d USING(id)
        WHERE e.to_agent_id LIKE 'machine:%' AND d.id IS NULL`,
        )
        .get()
    )
      throw new Error("Missing hub delivery");
    if (
      db
        .prepare(
          `SELECT 1 FROM relay_peer_delivery d LEFT JOIN peer_exchanges e ON e.id=d.id
      LEFT JOIN messages m ON m.id=e.message_id
      WHERE e.id IS NULL OR e.to_agent_id IS NOT ('machine:'||d.machine||':'||d.pane)
        OR d.state NOT IN ('queued','held','offered','uncertain','buffered','failed','stale','picked-up')
        OR (d.state='held')<>(e.status='held')
        OR (d.state='held' AND e.message_id IS NOT NULL)
        OR (d.state<>'held' AND (m.id IS NULL OR m.via IS NOT 'peer-mailbox' OR m.to_agent_id IS NOT e.to_agent_id))
        OR (d.state='picked-up' AND m.read_at IS NULL)`,
        )
        .get()
    )
      throw new Error("Unresolved hub delivery");
  } else if (name === "devices.db") {
    directoryPin(db);
    db.prepare("SELECT machine,digest,received FROM devices LIMIT 0").all();
    db.prepare("SELECT phone,machine FROM grants LIMIT 0").all();
    db.prepare("SELECT id,state FROM commands LIMIT 0").all();
    db.prepare("SELECT id,state FROM action_requests LIMIT 0").all();
    return checkDeviceBinding(db);
  } else if (name === graphName) {
    return checkGraph(db);
  } else {
    db.prepare("SELECT machine,pane FROM paused_relay_chats LIMIT 0").all();
    if (
      db
        .prepare(
          `SELECT 1 FROM active_relay_chats c LEFT JOIN owners o ON o.worktree=c.worktree
        WHERE o.idea IS NOT c.idea OR o.owner IS NOT c.machine`,
        )
        .get() ||
      db.prepare("SELECT 1 FROM active_relay_chats GROUP BY machine,pane HAVING count(*)>1").get() ||
      db
        .prepare(
          `SELECT 1 FROM transfers t LEFT JOIN owners o USING(worktree)
          WHERE t.state='pending' AND (t.source IS NOT o.owner OR t.generation IS NOT o.generation)`,
        )
        .get()
    )
      throw new Error("Conflicting relay ownership");
  }
}

function attachWriter(profile: DatabaseSync, file: string, schema: string, table: string) {
  if (check(file, false).dev !== check(profile.location()!, false).dev)
    throw new Error("Expected one retirement volume");
  profile.prepare("ATTACH DATABASE ? AS " + schema).run(pathToFileURL(file).href + "?mode=rw");
  if (
    profile.prepare("PRAGMA " + schema + ".journal_mode").get()?.journal_mode !== "delete" ||
    Number(profile.prepare("PRAGMA " + schema + ".synchronous").get()?.synchronous) < 2
  )
    throw new Error("Expected durable rollback journals");
  // ATTACH after BEGIN IMMEDIATE does not reserve the new file.
  profile.exec("DELETE FROM " + schema + "." + table + " WHERE 0");
}

function reserve(file: string, writer?: { profile: DatabaseSync; schema: string; table: string }) {
  const original = check(file, false);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) check(file + suffix, false);
  }
  // mode=rw refuses a missing file. SQLite may need to recover a hot
  // journal or rebuild its WAL index. Only retirement reserves writes via the profile.
  if (writer) attachWriter(writer.profile, file, writer.schema, writer.table);
  const db = new DatabaseSync(pathToFileURL(file).href + "?mode=rw");
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0");
    if (!writer) db.exec("BEGIN IMMEDIATE");
    db.exec("PRAGMA query_only=ON");
    const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count);
    const size = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    if (!(pages * size > 0 && pages * size <= machineImageLimit)) throw new Error("Hub database size out of range");
    check(file, false, original);
    return { db, verify: () => check(file, false, original) };
  } catch (e) {
    db.close();
    throw e;
  }
}

function inspectImage(file: string, name: (typeof extended)[number], paired: boolean) {
  const db = new DatabaseSync(pathToFileURL(file).href + "?immutable=1", { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete")
      throw new Error("Expected a standalone recovery image");
    const binding = inspect(db, name, paired);
    if (name === graphName) checkGraphLinks(db, join(dirname(file), "relay-owners.db"));
    return binding;
  } finally {
    db.close();
  }
}

async function captureFile(source: string, dest: string) {
  const fd = openSync(dest, "wx+", 0o600);
  try {
    const st = fstatSync(fd);
    check(dest, false, st);
    const reader = new DatabaseSync(source, { readOnly: true });
    try {
      reader.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
      await backup(reader, dest);
    } finally {
      reader.close();
    }
    check(dest, false, st);
    const copy = new DatabaseSync(pathToFileURL(dest).href + "?mode=rw");
    try {
      copy.exec("PRAGMA trusted_schema=OFF");
      if (copy.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete")
        throw new Error("Cannot make standalone hub image");
    } finally {
      copy.close();
    }
    check(dest, false, st);
    fsyncSync(fd);
    const digest = hash(readFileSync(fd));
    check(dest, false, st);
    return digest;
  } finally {
    closeSync(fd);
  }
}

// All inputs come from one stopped hub. Never combine caller-chosen
// paths or grant write authority to a backup.
export function checkpointHub(home: string, destination: string) {
  return capture(home, destination);
}

export async function retireHub(home: string, destination: string, transfer: string) {
  if (!transfer) throw new Error("Expected explicit transfer");
  const checkpoint = await capture(home, destination, transfer);
  return { checkpoint, receipt: retirementReceipt(home, transfer) };
}

// The reply can be lost after COMMIT. Re-read only the public proof,
// without reopening a retired profile for service or signing a second image.
export function retirementReceipt(home: string, transfer: string) {
  if (home !== homedir() || process.env.AM_REGISTRY !== undefined) throw new Error("Expected default hub profile");
  const file = join(home, ".config", "agent-manager", "writer", "authority.db");
  check(dirname(file), true);
  check(file, false);
  const db = new DatabaseSync(pathToFileURL(file).href + "?mode=ro", { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    const row = db.prepare("SELECT receipt FROM retired WHERE transfer=?").get(transfer);
    if (!row) throw new Error("No such retirement");
    return JSON.parse(String(row.receipt));
  } finally {
    db.close();
  }
}

function quiescent(db: DatabaseSync) {
  if (
    db.prepare("SELECT 1 FROM ledger.owners WHERE owner IS NOT 'laptop'").get() ||
    db.prepare("SELECT 1 FROM ledger.transfers WHERE state='pending'").get() ||
    (db.prepare("SELECT 1 FROM ledger.sqlite_schema WHERE name='dispatch_operations'").get() &&
      db.prepare("SELECT 1 FROM ledger.dispatch_operations WHERE state IN " + heldDispatchStates).get())
  )
    throw new Error("Return all worktrees to laptop and reconcile transfers and dispatch first");
  if (
    db
      .prepare("SELECT 1 FROM devices.commands WHERE state NOT IN ('submitted','failed','revoked','expired','stale')")
      .get() ||
    db
      .prepare("SELECT 1 FROM devices.action_requests WHERE state NOT IN ('denied','completed','revoked','expired')")
      .get() ||
    db.prepare("SELECT 1 FROM paired.relay_peer_delivery WHERE state IN ('offered','buffered','uncertain')").get()
  )
    throw new Error("Reconcile in-flight deliveries, commands and actions first");
}

// Offline owner and delivery CLIs can operate independently of service
// startup. Fence those stores too, including previously prepared statements.
function fence(db: DatabaseSync) {
  for (const schema of ["paired", "ledger", "devices"]) {
    for (const { name } of db
      .prepare("SELECT name FROM " + schema + ".sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
      .all()) {
      if (typeof name !== "string" || !/^[a-z_0-9]+$/i.test(name)) throw new Error("Unexpected retirement table");
      for (const op of ["INSERT", "UPDATE", "DELETE"])
        db.exec(
          `CREATE TRIGGER ${schema}.retired_${op}_${name} BEFORE ${op} ON "${name}" BEGIN SELECT RAISE(ABORT,'Retired hub'); END`,
        );
    }
  }
}

async function capture(home: string, destination: string, transfer?: string) {
  if (home !== homedir() || process.env.AM_REGISTRY !== undefined)
    throw new Error("Expected exact home and default hub profile");
  const config = join(home, ".config", "agent-manager");
  const hub = join(config, "hub");
  const profile = check(config, true);
  const hubDir = check(hub, true);
  const { db, held } = lockProfile(false);
  const locks: ReturnType<typeof reserve>[] = [];
  try {
    if (held) throw new Error("Cannot capture a suspended source");
    const expected = graphBinding(db);
    const names = expected ? extended : original;
    const graph = graphPath(hub);
    if (expected) checkInstance(db, graph);
    else if (lstatSync(dirname(graph), { throwIfNoEntry: false })) throw new Error("Unbound workstream store");
    const paths = names.map((name) => (name === graphName ? graph : join(name === "registry.db" ? config : hub, name)));
    const writes = [
      null,
      ["devices", "transfer_record"],
      ["ledger", "owners"],
      ["paired", "workstream_binding"],
    ] as const;
    if (transfer && expected?.transfer !== transfer) throw new Error("Expected the exact mounted transfer");
    for (const [i, file] of paths.entries()) {
      const w = transfer && writes[i];
      locks.push(reserve(file, w ? { profile: db, schema: w[0], table: w[1] } : undefined));
    }
    if (transfer) {
      attachWriter(db, join(config, "writer", "decisions.db"), "decisions", "incoming");
      verifySeats(db, db, "paired");
      assertCoordinatorStopped(db);
      quiescent(db);
    }
    for (const [i, name] of names.entries()) {
      const actual = inspect(locks[i]!.db, name, !!expected);
      if (name === "devices.db" || name === graphName) matchBinding(expected, actual);
    }
    if (expected) {
      checkInstance(db, graph);
    }
    if (expected) verifySeats(db, locks[extended.indexOf(graphName)]!.db);
    const out = output(destination, config);
    const digests: string[] = [];
    for (const [i, name] of names.entries()) {
      out.verify();
      locks[i]!.verify();
      digests.push(await captureFile(paths[i]!, join(out.dir, name)));
    }
    for (const lock of locks) lock.verify();
    if (expected) checkInstance(db, graph);
    check(config, true, profile);
    check(hub, true, hubDir);
    out.verify();
    const bytes = encode(names, digests);
    writeFileSync(join(out.dir, manifest), bytes, { flag: "wx", mode: 0o600, flush: true });
    sync(out.dir, true);
    sync(dirname(out.dir), true);
    out.verify();
    const checkpoint = verifyHubCheckpoint(out.dir, hash(bytes));
    if (transfer && expected) {
      checkInstance(db, graph);
      const digest = digests[extended.indexOf(graphName)]!;
      recordRetirement(db, transfer, expected.challenge, digest);
      if (
        db.prepare("UPDATE devices.transfer_record SET state='retired' WHERE id=? AND state='activated'").run(transfer)
          .changes !== 1
      )
        throw new Error("Expected exact active directory");
      fence(db);
      checkInstance(db, graph);
      db.exec("COMMIT");
    }
    return checkpoint;
  } finally {
    for (const lock of locks.reverse()) lock.db.close();
    db.close();
  }
}

function checkedFiles(dir: string, sha256: string, copy?: (name: string, bytes: Buffer) => void) {
  // POSIX follows a final symlink before lstat when the path ends in a slash.
  // Leave parent traversal to the filesystem and compare the resolved identity.
  const leaf = dir.replace(/\/+$/, "");
  if (!leaf || [".", ".."].includes(basename(leaf))) throw new Error("Invalid checkpoint directory");
  const identity = check(leaf, true);
  dir = realpathSync.native(leaf);
  check(dir, true, identity);
  const names = readdirSync(dir).includes(graphName) ? extended : original;
  checkFiles(dir, names);
  const inputs = [manifest, ...names].map((name) => {
    const file = join(dir, name);
    return { file, before: check(file, false) };
  });
  if (inputs[0]!.before.size > 1024) throw new Error("Invalid hub checkpoint manifest");
  const bytes = readOfflineImage(join(dir, manifest), sha256);
  if (bytes.length > 1024) throw new Error("Invalid hub checkpoint manifest");
  const parsed = JSON.parse(bytes.toString());
  const pins = names.map((_, i) => parsed.files?.[i]?.sha256);
  if (pins.some((pin) => typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin)) || !encode(names, pins).equals(bytes))
    throw new Error("Invalid hub checkpoint manifest");
  let binding: ReturnType<typeof graphBinding>;
  for (const [i, name] of names.entries()) {
    const file = join(dir, name);
    const image = readOfflineImage(file, pins[i]);
    if (image[18] !== 1 || image[19] !== 1) throw new Error("Unsupported journal mode");
    const found = inspectImage(file, name, names === extended);
    if (name === "devices.db") {
      binding = found;
      if (Boolean(binding) !== (names === extended)) throw new Error("Incomplete workstream recovery set");
    }
    if (name === graphName) matchBinding(binding, found);
    copy?.(name, image);
  }
  check(dir, true, identity);
  checkFiles(dir, names);
  for (const { file, before } of inputs) {
    const after = check(file, false, before);
    if (after.ctimeMs !== before.ctimeMs || after.size !== before.size) throw new Error("Changed hub checkpoint file");
  }
  check(leaf, true, identity);
  return { directory: dir, sha256, files: names };
}

export function verifyHubCheckpoint(dir: string, sha256: string) {
  return checkedFiles(dir, sha256);
}

export function recoverHub(dir: string, sha256: string, destination: string) {
  dir = verifyHubCheckpoint(dir, sha256).directory;
  const out = output(destination, dir);
  checkedFiles(dir, sha256, (name, image) => {
    out.verify();
    writeFileSync(join(out.dir, name), image, { flag: "wx", mode: 0o600, flush: true });
  });
  out.verify();
  writeFileSync(join(out.dir, manifest), readOfflineImage(join(dir, manifest), sha256), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  sync(out.dir, true);
  sync(dirname(out.dir), true);
  out.verify();
  return verifyHubCheckpoint(out.dir, sha256);
}
