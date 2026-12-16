// Operator-only handshake for one stopped pair. Transfer files must come over
// an authenticated route. The one-use signing key only binds a decision to a
// single reservation. No account, device or service credentials are exchanged.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { uniqueId } from "../shared/hubProtocol.ts";
import { restoreHistory } from "./retiredHistory.ts";
import { lockProfile, type WriterHold } from "./registryWriter.ts";
import { readDirectorySeed, type Generation } from "./offlineMachineRegistry.ts";
import { directoryPin, installDirectory } from "./machineDirectory.ts";
import { readOfflineImage, writeDirectoryImage } from "./registryBackup.ts";

// The source derives and pins the exact bytes twice, at export and at offer.
// The receiver needs neither the complete registry nor SQLite deserialization.
function project(pair: Generation) {
  const rows = readDirectorySeed(pair);
  if (rows.local !== "laptop" || rows.supplement?.machine !== "hub")
    throw new Error("Expected a paired laptop and hub generation");
  const bytes = Buffer.from(JSON.stringify({ version: 1, pair: pair.sha256, rows }));
  return { backup: rows.backup, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export function exportDirectory(pair: Generation, target: string) {
  const { bytes } = project(pair);
  return writeDirectoryImage(pair.image, pair.sha256, target, bytes);
}

function install(db: DatabaseSync, image: Generation, offer: Offer) {
  if (image.sha256 !== offer.seed) throw new Error("Wrong generation");
  const projection = JSON.parse(readOfflineImage(image.image, offer.seed).toString("utf8"));
  if (
    projection?.version !== 1 ||
    projection.rows?.backup !== offer.backup ||
    projection.rows.local !== "laptop" ||
    projection.rows.supplement?.machine !== "hub"
  )
    throw new Error("Expected the held laptop and hub generation");
  installDirectory(db, image, projection.rows);
}

export type SourceDecision =
  | { op: "offer"; pair: Generation }
  | { op: "seal" | "release"; receipt: unknown }
  | { op: "restore"; receipt: unknown; image: string };

function hex(value: unknown, length = 64) {
  if (typeof value !== "string" || value.length !== length || /[^a-f0-9]/.test(value))
    throw new Error("Invalid transfer field");
  return value;
}

function offerOf(input: unknown) {
  const r = input as Record<string, unknown>;
  if (!r || r.version !== 1 || typeof r.id !== "string" || !uniqueId.test(r.id))
    throw new Error("Invalid transfer offer");
  return { version: 1, id: r.id, backup: hex(r.backup), seed: hex(r.seed), key: hex(r.key, 88) };
}
type Offer = ReturnType<typeof offerOf>;
const hash = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
// A rejection releases an unchanged source. After activation only a signed
// final image may release it. Never disclose the secret on either v2 path.
// Existing reservations keep their original rejection-only behavior.
const legacy = (offer: Offer, nonce: string) => hash(["abort-v1", offer, hex(nonce)]);
function destinationKey(secret: string) {
  const key = createPrivateKey({ key: Buffer.from(hex(secret, 96), "hex"), type: "pkcs8", format: "der" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid destination key");
  return { key, pub: createPublicKey(key).export({ type: "spki", format: "der" }).toString("hex") };
}
const commitKey = (offer: Offer, pub: string) => hash(["destination-v2", offer, pub]);
const reservation = (offer: Offer, secret: string) =>
  secret.length === 64 ? legacy(offer, secret) : commitKey(offer, destinationKey(secret).pub);
const decisionBytes = (offer: Offer, graph: string | null) =>
  Buffer.from(JSON.stringify(["decision-v2", offer, graph]));
function proof(offer: Offer, secret: string, graph: string | null) {
  const { key, pub } = destinationKey(secret);
  return {
    ...offer,
    challenge: commitKey(offer, pub),
    stage: graph === null ? "rejected" : "retired",
    graph,
    pub,
    signature: sign(null, decisionBytes(offer, graph), key).toString("hex"),
  };
}
function verified(offer: Offer, challenge: string, r: Record<string, unknown>, graph: string | null) {
  if (typeof r.pub !== "string")
    return graph === null && typeof r.nonce === "string" && legacy(offer, r.nonce) === challenge;
  if (r.graph !== graph || commitKey(offer, hex(r.pub, 88)) !== challenge) return false;
  const key = createPublicKey({ key: Buffer.from(r.pub, "hex"), type: "spki", format: "der" });
  return (
    key.asymmetricKeyType === "ed25519" &&
    verify(null, decisionBytes(offer, graph), key, Buffer.from(hex(r.signature, 128), "hex"))
  );
}

// The caller owns the profile and ledger transaction. Store the proof
// privately there. Only read it out after the retirement commit.
export function recordRetirement(db: DatabaseSync, id: string, challenge: string, graph: string) {
  const row = db.prepare("SELECT offer,nonce FROM decisions.incoming WHERE id=? AND state='activated'").get(id);
  if (!row || typeof row.nonce !== "string" || row.nonce.length === 64)
    throw new Error("Expected a reversible activation");
  const receipt = proof(offerOf(JSON.parse(String(row.offer))), row.nonce, hex(graph));
  if (receipt.id !== id || receipt.challenge !== challenge) throw new Error("Changed activation");
  db.exec("ALTER TABLE decisions.incoming RENAME TO retired_incoming");
  db.exec("CREATE TABLE main.retired(transfer TEXT NOT NULL,receipt TEXT NOT NULL) STRICT");
  db.prepare("INSERT INTO main.retired VALUES(?,?)").run(id, JSON.stringify(receipt));
}
// Bind the trigger marker to the current authority state, including on a
// replay. Restoring just an older authority file cannot undo a seal.
export function sourceMarker(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT seed,signer,challenge FROM main.outgoing WHERE hold=?").get(id);
  if (!row || !(row.signer instanceof Uint8Array)) throw new Error("Missing source marker");
  return hash(["source-v1", id, hex(row.seed), hash([...row.signer]), row.challenge]);
}
const payload = (offer: Offer, challenge: string) =>
  Buffer.from(JSON.stringify(["activate-v1", offer, hex(challenge)]));

// Called only inside the profile + source transaction. Never expose a release
// signature before the caller has durably disabled ordinary cancellation.
export function decideSource(db: DatabaseSync, held: WriterHold, outgoing: boolean, request: SourceDecision) {
  const seed = request.op === "offer" ? project(request.pair) : undefined;
  if (seed && seed.backup !== held.backup) throw new Error("Paired generation has another primary backup");
  if (!outgoing) {
    if (request.op !== "offer") throw new Error("Missing source offer");
    const pair = generateKeyPairSync("ed25519");
    db.exec(`CREATE TABLE main.outgoing(hold TEXT NOT NULL,seed TEXT NOT NULL,
      signer BLOB NOT NULL,challenge TEXT) STRICT`);
    db.prepare("INSERT INTO main.outgoing VALUES(?,?,?,NULL)").run(
      held.id,
      hex(seed?.sha256),
      pair.privateKey.export({ type: "pkcs8", format: "der" }),
    );
  }
  const row = db.prepare("SELECT * FROM main.outgoing").get()!;
  if (row.hold !== held.id || !(row.signer instanceof Uint8Array)) throw new Error("Invalid source offer");
  const key = createPrivateKey({ key: Buffer.from(row.signer), type: "pkcs8", format: "der" });
  const offer = offerOf({
    version: 1,
    id: held.id,
    backup: held.backup,
    seed: row.seed,
    key: createPublicKey(key).export({ format: "der", type: "spki" }).toString("hex"),
  });
  if (request.op === "offer") {
    if (offer.seed !== seed?.sha256) throw new Error("Different source generation");
    return { ...offer, suspended: true, stage: "offered" };
  }
  if (JSON.stringify(offerOf(request.receipt)) !== JSON.stringify(offer)) throw new Error("Different source transfer");
  const receipt = request.receipt as Record<string, unknown>;
  const challenge = hex(receipt.challenge);
  if (row.challenge !== null && row.challenge !== challenge) throw new Error("Already sealed for another reservation");
  if (request.op === "seal" && receipt.stage === "reserved") {
    if (receipt.checksum !== hash([offer, challenge])) throw new Error("Damaged reservation");
    if (db.prepare("UPDATE main.outgoing SET challenge=?").run(challenge).changes !== 1)
      throw new Error("Missing source decision");
    const signature = sign(null, payload(offer, challenge), key).toString("hex");
    return { ...offer, challenge, signature, stage: "sealed", suspended: true };
  }
  if (request.op === "restore") {
    const graph = hex(receipt.graph);
    if (receipt.stage !== "retired" || row.challenge !== challenge || !verified(offer, challenge, receipt, graph))
      throw new Error("Missing matching retirement proof");
    const restored = restoreHistory(db, request.image, graph, offer.id, challenge, offer.seed, offer.backup);
    db.exec("DROP TABLE main.outgoing");
    return { ...restored, id: held.id, backup: held.backup, suspended: false };
  }
  if (
    request.op !== "release" ||
    receipt.stage !== "rejected" ||
    row.challenge !== challenge ||
    !verified(offer, challenge, receipt, null)
  )
    throw new Error("Missing matching hub rejection");
  db.exec("DROP TABLE main.outgoing");
  return { id: held.id, backup: held.backup, state: held.state, suspended: false };
}

function decideHub(db: DatabaseSync, op: "reserve" | "activate" | "reject", input: unknown, image?: Generation) {
  const offer = offerOf(input);
  const receipt = input as Record<string, unknown>;
  if (op === "reserve") {
    db.exec(`CREATE TABLE IF NOT EXISTS main.transfer_record(
      id TEXT PRIMARY KEY, seed TEXT NOT NULL, challenge TEXT NOT NULL, state TEXT NOT NULL
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS decisions.incoming(
      id TEXT PRIMARY KEY, offer TEXT NOT NULL, enrollment TEXT NOT NULL, nonce TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved','activated','rejected'))
    ) STRICT`);
  }
  const encoded = JSON.stringify(offer);
  let row = db.prepare("SELECT * FROM decisions.incoming WHERE id=?").get(offer.id);
  if (row && row.offer !== encoded) throw new Error("Conflicting generation or source");
  if (op === "reserve" && !row) {
    const pub = createPublicKey({ key: Buffer.from(offer.key, "hex"), format: "der", type: "spki" });
    if (pub.asymmetricKeyType !== "ed25519" || receipt.stage !== "offered") throw new Error("Invalid source offer");
    if (
      directoryPin(db) ||
      db.prepare("SELECT 1 FROM decisions.incoming WHERE state<>'rejected'").get() ||
      db.prepare("SELECT 1 FROM transfer_record WHERE state<>'rejected'").get()
    )
      throw new Error("Hub already reserved or activated");
    if (!image || offer.seed !== image.sha256) throw new Error("Wrong generation");
    const nonce = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("hex");
    // Prove installability without leaving a partial directory.
    db.exec("SAVEPOINT trial");
    db.prepare("INSERT INTO main.transfer_record VALUES(?,?,?,'activated')").run(
      offer.id,
      offer.seed,
      reservation(offer, nonce),
    );
    install(db, image, offer);
    db.exec("ROLLBACK TO trial; RELEASE trial");
    db.prepare("INSERT INTO main.transfer_record VALUES(?,?,?,'reserved')").run(
      offer.id,
      offer.seed,
      reservation(offer, nonce),
    );
    db.prepare("INSERT INTO decisions.incoming VALUES(?,?,?,?,'reserved')").run(
      offer.id,
      encoded,
      enrollments(db),
      nonce,
    );
    row = db.prepare("SELECT * FROM decisions.incoming WHERE id=?").get(offer.id);
  }
  if (!row) throw new Error("No such destination reservation");
  const nonce = String(row.nonce);
  const challenge = reservation(offer, nonce);
  const saved = db.prepare("SELECT * FROM main.transfer_record WHERE id=?").get(offer.id);
  if (!saved || saved.seed !== offer.seed || saved.challenge !== challenge || saved.state !== row.state)
    throw new Error("Inconsistent destination decision");
  if (op !== "reserve" && receipt.challenge !== challenge) throw new Error("Wrong destination reservation");
  const change = (state: string) => {
    for (const table of ["main.transfer_record", "decisions.incoming"]) {
      if (
        db.prepare("UPDATE " + table + " SET state=? WHERE id=? AND state='reserved'").run(state, offer.id).changes !==
        1
      )
        throw new Error("Missing hub decision");
    }
  };
  if (op === "reject") {
    if (row.state === "activated") throw new Error("Already activated, keep the source suspended");
    if (row.state !== "rejected") {
      if (directoryPin(db)) throw new Error("Unexpected directory");
      change("rejected");
    }
    return nonce.length === 64 ? { ...offer, challenge, nonce, stage: "rejected" } : proof(offer, nonce, null);
  }
  if (row.state === "rejected") throw new Error("Already rejected");
  if (!image || offer.seed !== image.sha256 || row.enrollment !== enrollments(db))
    throw new Error("Generation or enrollment changed");
  if (op === "reserve") {
    if (row.state !== "reserved") throw new Error("Already activated");
    return { ...offer, challenge, stage: "reserved", checksum: hash([offer, challenge]) };
  }
  const key = createPublicKey({ key: Buffer.from(offer.key, "hex"), format: "der", type: "spki" });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    receipt.stage !== "sealed" ||
    !verify(null, payload(offer, challenge), key, Buffer.from(hex(receipt.signature, 128), "hex"))
  )
    throw new Error("Invalid source seal");
  if (row.state === "activated") {
    if (directoryPin(db) !== offer.seed) throw new Error("Activated directory missing or replaced");
  } else {
    if (directoryPin(db)) throw new Error("Unexpected directory");
    change("activated");
    install(db, image, offer);
    if (directoryPin(db) !== offer.seed) throw new Error("Missing activated directory");
  }
  return { ...offer, challenge, stage: "activated" };
}

// The portable directory omits the rejection nonce. Check that the
// original profile retained the matching, final activation decision.
export function checkActiveDecision(
  db: DatabaseSync,
  b: { transfer: string; seed: string; backup: string; challenge: string },
) {
  const row = db.prepare("SELECT offer,nonce,state FROM incoming WHERE id=?").get(b.transfer);
  if (row?.state !== "activated") throw new Error("Missing workstream activation");
  const offer = offerOf(JSON.parse(String(row.offer)));
  if (
    offer.id !== b.transfer ||
    offer.seed !== b.seed ||
    offer.backup !== b.backup ||
    reservation(offer, String(row.nonce)) !== b.challenge
  )
    throw new Error("Changed workstream activation");
}

function enrollments(db: DatabaseSync) {
  const rows = db.prepare("SELECT machine,digest FROM devices ORDER BY machine").all();
  if (!["laptop", "hub"].every((m) => rows.some((r) => r.machine === m))) throw new Error("Missing machine");
  for (const row of rows) hex(row.digest);
  return hash(rows);
}

// The decision ledger stays with the profile, separate from portable
// checkpoints. SQLite commits it together with the directory via rollback
// journals on one filesystem. Always lock the stopped hub profile first.
export function hubDecision(home: string, op: "reserve" | "activate" | "reject", receipt: unknown, image?: Generation) {
  if (home !== homedir() || process.env.AM_REGISTRY !== undefined || !["reserve", "activate", "reject"].includes(op))
    throw new Error("Expected default hub profile and decision");
  const base = join(home, ".config", "agent-manager");
  const hub = join(base, "hub");
  const writer = join(base, "writer");
  const devices = join(hub, "devices.db");
  const decisions = join(writer, "decisions.db");
  const { db: guard, held } = lockProfile(false);
  try {
    if (held) throw new Error("Suspended profile");
    const check = (path: string, directory = false) => {
      const st = lstatSync(path);
      if (
        (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1) ||
        st.mode & 0o077 ||
        st.uid !== process.getuid?.()
      )
        throw new Error("Unsafe transfer path");
      return st;
    };
    check(base, true);
    check(hub, true);
    check(writer, true);
    const device = check(devices);
    if (op === "reserve" && !lstatSync(decisions, { throwIfNoEntry: false })) {
      closeSync(openSync(decisions, "wx", 0o600));
      const fd = openSync(writer, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    const ledger = check(decisions);
    if (device.dev !== ledger.dev) throw new Error("Expected one volume");
    for (const file of [devices, decisions]) {
      for (const suffix of ["-journal", "-wal", "-shm"]) {
        if (lstatSync(file + suffix, { throwIfNoEntry: false })) {
          if (suffix !== "-journal") throw new Error("Unexpected SQLite sidecar");
          check(file + suffix);
        }
      }
    }
    const db = new DatabaseSync(pathToFileURL(devices).href + "?mode=rw");
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA fullfsync=ON");
      db.prepare("ATTACH DATABASE ? AS decisions").run(pathToFileURL(decisions).href + "?mode=rw");
      db.exec("PRAGMA main.synchronous=FULL; PRAGMA decisions.synchronous=FULL; BEGIN IMMEDIATE");
      for (const name of ["main", "decisions"]) {
        if (db.prepare("PRAGMA " + name + ".journal_mode").get()?.journal_mode !== "delete")
          throw new Error("Expected rollback journals");
      }
      const result = decideHub(db, op, receipt, image);
      if (check(devices).ino !== device.ino || check(decisions).ino !== ledger.ino)
        throw new Error("Transfer path changed");
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  } finally {
    guard.close();
  }
}
