// An activated directory does not itself grant access to the workstream graph.
// The operator separately presents the exact private generation and projection.
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  renameSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { uniqueId } from "../shared/hubProtocol.ts";
import { verifySeats, selectCoordinator, type Selection } from "./hubCoordinator.ts";
import { mountDispatch, type MountedDispatch } from "./dispatch/mountedPool.ts";
import { listAgents } from "./herdr.ts";
import { directoryPin } from "./machineDirectory.ts";
import { validateGeneration, type Generation } from "./offlineMachineRegistry.ts";
import { machineImageLimit, readOfflineImage } from "./registryBackup.ts";
import { checkActiveDecision } from "./registryTransfer.ts";
import { lockProfile } from "./registryWriter.ts";
import { PeerMailboxStore, setupPeerRelayDelivery } from "./peerMailbox.ts";
import { checkPairedBindings, createPairedHistory } from "./pairedPeerHistory.ts";
import { returnedPeer } from "./returnedPeer.ts";
import { HubPeerRelay } from "./hubPeerRelay.ts";
import type { HubStore } from "./hubStore.ts";

export const graphName = "workstreams.db";
type Binding = { instance: string; transfer: string; challenge: string; seed: string; pair: string; backup: string };
export function graphPath(hub: string) {
  return join(hub, "workstreams", graphName);
}
const fields = "instance,transfer,challenge,seed,pair,backup";
const marker = "workstream_binding";
const present = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=?").get(name);
const valid = (x: unknown) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const url = (file: string, mode: string) => pathToFileURL(file).href + "?" + mode;

export function graphBinding(db: DatabaseSync): Binding | undefined {
  if (!present(db, marker)) return;
  const rows = db.prepare("SELECT " + fields + " FROM main.workstream_binding").all();
  const b = rows[0] as unknown as Binding;
  if (
    rows.length !== 1 ||
    !uniqueId.test(b.instance) ||
    !uniqueId.test(b.transfer) ||
    ![b.challenge, b.seed, b.pair, b.backup].every(valid)
  )
    throw new Error("Invalid workstream binding");
  return { ...b };
}

export function matchBinding(expected: Binding | undefined, found: Binding | undefined) {
  if (JSON.stringify(expected) !== JSON.stringify(found)) throw new Error("Mismatched workstream stores");
}

export function checkDeviceBinding(db: DatabaseSync) {
  const b = graphBinding(db);
  if (b) {
    const active = db.prepare("SELECT id,seed,challenge FROM transfer_record WHERE state='activated'").all();
    if (
      active.length !== 1 ||
      active[0]?.id !== b.transfer ||
      active[0].seed !== b.seed ||
      active[0].challenge !== b.challenge ||
      directoryPin(db) !== b.seed
    )
      throw new Error("Workstream directory mismatch");
  }
  return b;
}

// Only the two machine guards created by installMachineIndexesMemory.
function checkTriggers(db: DatabaseSync) {
  const sql = db
    .prepare("SELECT sql FROM main.sqlite_schema WHERE type IN ('trigger','view') ORDER BY name")
    .all()
    .map((r) => String(r.sql).replace(/\s+/g, " "));
  const guard =
    " ON agents WHEN NEW.machine IS NULL OR NEW.machine = '' BEGIN SELECT RAISE(ABORT, 'Missing machine'); END";
  if (
    sql.length !== 2 ||
    sql[0] !== "CREATE TRIGGER require_machine_insert BEFORE INSERT" + guard ||
    sql[1] !== "CREATE TRIGGER require_machine_update BEFORE UPDATE OF machine" + guard
  )
    throw new Error("Unexpected workstream triggers");
}

export function checkGraph(db: DatabaseSync) {
  checkTriggers(db);
  const binding = graphBinding(db);
  const meta = validateGeneration(db);
  if (
    !binding ||
    !present(db, "hub_relay_origins") ||
    !present(db, "relay_peer_delivery") ||
    meta.local !== "laptop" ||
    meta.supplement?.machine !== "hub" ||
    binding.backup !== meta.backup ||
    db.prepare("SELECT 1 FROM phone_credentials").get()
  )
    throw new Error("Unexpected paired workstream graph");
  return binding;
}

export function checkGraphLinks(graph: DatabaseSync, owners: string) {
  graph.prepare("ATTACH DATABASE ? AS peer_owners").run(url(owners, "mode=ro&immutable=1"));
  try {
    checkPairedBindings(graph);
  } finally {
    graph.exec("DETACH DATABASE peer_owners");
  }
}

export function standalone(db: DatabaseSync) {
  if (
    db.prepare("SELECT 1 FROM workstreams").get() ||
    (present(db, "relay_peer_delivery") && db.prepare("SELECT 1 FROM relay_peer_delivery").get()) ||
    db.prepare("SELECT 1 FROM peer_exchanges").get()
  )
    throw new Error("Hub has independent workstream state");
}

function checked(path: string, dir = false) {
  const st = lstatSync(path);
  if ((dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) || st.mode & 0o077 || st.uid !== process.getuid?.())
    throw new Error("Unsafe workstream path");
  return st;
}

function flush(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function privateFile(file: string) {
  const stat = checked(file);
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) checked(file + suffix);
  }
  return stat;
}

// Pin local files independently of the portable receipt. Copies may be
// inspected but must not silently take over a registered profile.
function identity(file: string) {
  const hub = dirname(dirname(file)),
    base = dirname(hub);
  checked(hub, true);
  checked(dirname(file), true);
  return [
    file,
    join(hub, "devices.db"),
    join(hub, "relay-owners.db"),
    join(base, "registry.db"),
    join(base, "writer", "decisions.db"),
  ]
    .map((path) => {
      const s = privateFile(path);
      return s.dev + "/" + s.ino;
    })
    .join(",");
}
export function checkInstance(profile: DatabaseSync, file: string) {
  if (profile.prepare("SELECT identity FROM main.workstream_binding").get()?.identity !== identity(file))
    throw new Error("Replaced workstream database or ledger");
}

// A hot rollback journal must be processed by SQLite on a writable handle.
// Run only under the profile reservation, after checking the file and its
// sidecars. Leave cold journals alone and keep validation itself read-only.
function recoverJournal(file: string) {
  if (!lstatSync(file + "-journal", { throwIfNoEntry: false })) return;
  const recovery = new DatabaseSync(url(file, "mode=rw"));
  try {
    recovery.exec("PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE; ROLLBACK");
  } finally {
    recovery.close();
  }
}

function read<T>(file: string, fn: (db: DatabaseSync) => T, reserved = false) {
  privateFile(file);
  // SQLite may leave a cold journal even after successful recovery.
  // Do not try to reserve a second writer for an already locked attachment.
  if (!reserved) recoverJournal(file);
  const db = new DatabaseSync(url(file, "mode=ro"), { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    return fn(db);
  } finally {
    db.close();
  }
}

// Recheck the independent, non-portable decision. A detached recovery
// package never carries the writer lock, secret nonce or this authorization.
export function openWorkstreams(profile: DatabaseSync, local: DatabaseSync, store: HubStore | undefined) {
  const expected = graphBinding(profile);
  if (!expected) return;
  if (
    !profile.isTransaction ||
    !store ||
    process.env.AM_HUB_MODE !== "1" ||
    process.env.AM_HUB_CONTROL !== "1" ||
    profile.location() !== realpathSync.native(join(homedir(), ".config", "agent-manager", "writer", "authority.db")) ||
    process.env.AM_HUB_DIRECTORY_SHA256 !== expected.seed ||
    process.env.AM_HUB_WORKSTREAMS_SHA256 !== expected.pair
  )
    throw new Error("Missing workstream configuration");
  const base = join(homedir(), ".config", "agent-manager"),
    hub = join(base, "hub");
  checked(hub, true);
  const file = graphPath(hub),
    devices = join(hub, "devices.db"),
    owners = join(hub, "relay-owners.db");
  checkInstance(profile, file);
  privateFile(owners);
  standalone(local);
  read(join(base, "writer", "decisions.db"), (db) => checkActiveDecision(db, expected));
  matchBinding(expected, read(devices, checkDeviceBinding));
  const graph = new DatabaseSync(url(file, "mode=rw"));
  try {
    graph.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
    matchBinding(expected, checkGraph(graph));
    verifySeats(profile, graph);

    // Never create an independent local graph while its peer writer is mounted.
    local.exec(
      "CREATE TEMP TRIGGER paired_only BEFORE INSERT ON main.workstreams BEGIN SELECT RAISE(ABORT,'Use the paired workstream registry'); END",
    );
    const pin = process.env.AM_HUB_RETURN_ENROLLMENT;
    const relay = new HubPeerRelay(graph, owners, devices, process.env.AM_HUB_LOCAL_ENROLLMENT, pin);
    checkInstance(profile, file);
    const mailbox = new PeerMailboxStore(graph);
    mailbox.relay = relay;
    if (pin !== undefined) store.returnedPeer = returnedPeer({ graph, mailbox, relay }, pin);
    store.peerRelay = relay;
    let dispatch: DatabaseSync | undefined;
    const pinLocal = process.env.AM_HUB_LOCAL_ENROLLMENT;
    function connectDispatch(options: MountedDispatch) {
      const check = () => {
        if (
          !profile.isTransaction ||
          !graph.isOpen ||
          !local.isOpen ||
          !pinLocal ||
          local.location() !== realpathSync.native(join(base, "registry.db"))
        )
          throw new Error("Expected active hub profile");
        checkInstance(profile, file);
      };
      if (dispatch || !store || store.dispatch || !pinLocal) throw new Error("Unavailable dispatch adapter");
      check();
      const ledger = new DatabaseSync(url(owners, "mode=rw"));
      try {
        ledger.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
        check();
        const pool = mountDispatch(profile, graph, local, ledger, pinLocal, check, options);
        check();
        dispatch = ledger;
        store.dispatch = { exchange: pool.exchange };
        return pool.operator;
      } catch (err) {
        ledger.close();
        throw err;
      }
    }
    return {
      graph,
      mailbox,
      relay,
      connectDispatch,
      close() {
        if (dispatch) {
          store.dispatch = undefined;
          dispatch.close();
        }
        store.peerRelay = undefined;
        store.returnedPeer = undefined;
        graph.close();
        local.exec("DROP TRIGGER temp.paired_only");
      },
    };
  } catch (e) {
    graph.close();
    local.exec("DROP TRIGGER IF EXISTS temp.paired_only");
    throw e;
  }
}

// Run only against the stopped destination. Publish the binding in three
// databases in one transaction. A crash can leave an unbound original file.
// Retrying may use it only if every byte still matches the approved pair.
export function installWorkstreams(home: string, index: Generation, pair: Generation) {
  if (home !== homedir() || process.env.AM_REGISTRY !== undefined) throw new Error("Expected default hub profile");
  const base = join(home, ".config", "agent-manager"),
    hub = join(base, "hub"),
    writer = join(base, "writer");
  const devices = join(hub, "devices.db"),
    file = graphPath(hub);
  const { db, held } = lockProfile(false);
  try {
    if (held) throw new Error("Cannot install onto suspended profile");
    checked(base, true);
    checked(hub, true);
    const device = privateFile(devices);
    const decision = join(writer, "decisions.db");
    const local = join(base, "registry.db");
    read(local, standalone);
    privateFile(join(hub, "relay-owners.db"));
    const current = graphBinding(db);
    if (current) {
      if (current.seed !== index.sha256 || current.pair !== pair.sha256)
        throw new Error("Another workstream generation installed");
      checkInstance(db, file);
      matchBinding(current, read(devices, checkDeviceBinding));
      matchBinding(current, read(file, checkGraph));
      read(decision, (d) => checkActiveDecision(d, current));
      return current;
    }
    const activation = read(devices, (d) => {
      if (graphBinding(d) || directoryPin(d) !== index.sha256) throw new Error("Expected original directory pin");
      const rows = d
        .prepare("SELECT id,challenge FROM transfer_record WHERE state='activated' AND seed=?")
        .all(index.sha256);
      if (rows.length !== 1 || !valid(rows[0]?.challenge)) throw new Error("Expected activated transfer");
      return rows[0]!;
    });
    const projection = JSON.parse(readOfflineImage(index.image, index.sha256).toString("utf8"));
    if (projection.version !== 1 || projection.pair !== pair.sha256 || !valid(projection.rows?.backup))
      throw new Error("Unexpected workstream generation");
    const binding: Binding = {
      instance: randomUUID(),
      transfer: String(activation.id),
      challenge: String(activation.challenge),
      seed: index.sha256,
      pair: pair.sha256,
      backup: projection.rows.backup,
    };
    read(decision, (d) => checkActiveDecision(d, binding));
    const bytes = gunzipSync(readOfflineImage(pair.image, pair.sha256), { maxOutputLength: machineImageLimit });
    if (bytes.subarray(0, 16).toString("latin1") !== "SQLite format 3\0" || bytes[18] !== 1 || bytes[19] !== 1)
      throw new Error("Expected a standalone workstream image");
    const directory = dirname(file);
    const publish = !lstatSync(directory, { throwIfNoEntry: false });
    const stage = publish ? mkdtempSync(join(hub, ".stage-workstreams-")) : directory;
    checked(stage, true);
    const staged = join(stage, graphName);
    if (publish) writeFileSync(staged, bytes, { flag: "wx", mode: 0o600, flush: true });
    const original = privateFile(staged);
    if (lstatSync(staged + "-wal", { throwIfNoEntry: false }) || lstatSync(staged + "-shm", { throwIfNoEntry: false }))
      throw new Error("Unexpected workstream journal");
    recoverJournal(staged);
    if (
      device.dev !== original.dev ||
      device.dev !== checked(writer, true).dev ||
      checked(staged).size !== bytes.length ||
      !readFileSync(staged).equals(bytes)
    )
      throw new Error("Refusing a different workstream file");
    read(staged, (d) => {
      checkTriggers(d);
      const meta = validateGeneration(d);
      if (
        meta.local !== "laptop" ||
        meta.supplement?.machine !== "hub" ||
        meta.generation !== 0 ||
        meta.backup !== binding.backup ||
        meta.reports.length ||
        graphBinding(d) ||
        present(d, "hub_relay_origins") ||
        present(d, "relay_peer_delivery") ||
        d.prepare("SELECT 1 FROM phone_credentials").get()
      )
        throw new Error("Expected a pristine paired generation");
    });
    if (publish) {
      flush(stage);
      if (lstatSync(directory, { throwIfNoEntry: false })) throw new Error("Workstream directory already exists");
      renameSync(stage, directory);
      flush(hub);
    }
    db.prepare("ATTACH DATABASE ? AS paired").run(url(file, "mode=rw"));
    db.prepare("ATTACH DATABASE ? AS devices").run(url(devices, "mode=rw"));
    for (const s of ["paired", "devices"]) {
      if (
        db.prepare("PRAGMA " + s + ".journal_mode").get()?.journal_mode !== "delete" ||
        Number(db.prepare("PRAGMA " + s + ".synchronous").get()?.synchronous) < 2
      )
        throw new Error("Expected durable rollback journals");
    }
    if (db.prepare("SELECT 1 FROM devices.directory_seed WHERE sha256=?").get(binding.seed) === undefined)
      throw new Error("Changed directory pin");
    const columns =
      "(instance TEXT NOT NULL,transfer TEXT NOT NULL,challenge TEXT NOT NULL,seed TEXT NOT NULL,pair TEXT NOT NULL,backup TEXT NOT NULL";
    for (const schema of ["main", "paired", "devices"]) {
      const profile = schema === "main";
      // No additional index in the one-row writer schema.
      const ddl = profile ? columns + ",identity TEXT NOT NULL" : columns;
      db.exec("CREATE TABLE " + schema + ".workstream_binding" + ddl + ") STRICT");
      const values = Object.values(binding);
      if (profile) values.push(identity(file));
      db.prepare("INSERT INTO " + schema + ".workstream_binding VALUES(" + values.map(() => "?").join(",") + ")").run(
        ...values,
      );
    }
    if (
      !db
        .prepare("SELECT 1 FROM devices.transfer_record WHERE state='activated' AND id=? AND seed=? AND challenge=?")
        .get(binding.transfer, binding.seed, binding.challenge)
    )
      throw new Error("Changed activation");
    setupPeerRelayDelivery(db, "paired");
    createPairedHistory(db, "paired");
    if (checked(file).ino !== original.ino || checked(devices).ino !== device.ino)
      throw new Error("Changed workstream path");
    db.exec("COMMIT");
    return binding;
  } finally {
    db.close();
  }
}

// The owner, directory, seat and profile cannot change under this
// transaction. Only the graph and authority file receive durable writes.
export async function operatorCoordinator(home: string, request: Selection) {
  if (home !== homedir() || process.env.AM_REGISTRY !== undefined) throw new Error("Expected default hub profile");
  const base = join(home, ".config", "agent-manager"),
    hub = join(base, "hub"),
    graph = graphPath(hub);
  const { db, held } = lockProfile(false);
  try {
    const b = graphBinding(db);
    if (held || !b) throw new Error("Expected stopped, mounted hub");
    checkInstance(db, graph);
    read(join(base, "writer", "decisions.db"), (d) => checkActiveDecision(d, b));
    read(join(base, "registry.db"), standalone);
    // Probe before reserving the other stores, so slow IPC cannot hold
    // a report or owner lock. The service itself remains stopped.
    const agents =
      request.op === "status" || (request.op === "release" && request.generation === 0)
        ? []
        : await listAgents(process.env.AM_HERDR_SOCKET);
    const files = [
      [graph, "paired", "workstream_binding"],
      [join(hub, "devices.db"), "peer_devices", "devices"],
      [join(hub, "relay-owners.db"), "peer_owners", "owners"],
    ] as const;
    checkInstance(db, graph);
    for (const [path, schema, table] of files) {
      if (privateFile(path).dev !== checked(db.location()!).dev) throw new Error("Expected one local volume");
      recoverJournal(path);
      db.prepare("ATTACH DATABASE ? AS " + schema).run(url(path, "mode=rw"));
      if (
        db.prepare("PRAGMA " + schema + ".journal_mode").get()?.journal_mode !== "delete" ||
        Number(db.prepare("PRAGMA " + schema + ".synchronous").get()?.synchronous) < 2
      )
        throw new Error("Expected durable rollback journals");
      db.exec("DELETE FROM " + schema + "." + table + " WHERE 0");
    }
    matchBinding(b, read(files[1][0], checkDeviceBinding, true));
    matchBinding(b, read(graph, checkGraph, true));
    const result = selectCoordinator(db, request, agents, process.env.AM_HUB_LOCAL_ENROLLMENT);
    checkInstance(db, graph);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
