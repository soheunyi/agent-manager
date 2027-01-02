// Only for a planned restart. Both cold steps require independent operator exclusion
// of all writers, from the last clean stop through the decision to start the listener.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PhoneProjectionConfig } from "./phoneServer.ts";

export interface ResearchHandover {
  readonly id: string;
  readonly digest: string;
}

// The operator holds exactly one pending handover OUTSIDE Hub recovery. Consume
// must retire it durably before returning it, including on a failed startup.
export interface ResearchOperator {
  // Accept only under a confirmed clean stop and uninterrupted maintenance hold.
  retainWhileStopped(record: ResearchHandover): boolean;
  consume(): ResearchHandover | null;
}

function requireState(ok: unknown): asserts ok {
  if (!ok) throw new Error("Uncertain research restart");
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function identity(file: string, privateFile = true) {
  const s = lstatSync(file, { bigint: true });
  requireState(s.isFile() && s.nlink === 1n && s.size > 0n && Number(s.uid) === process.getuid?.() &&
    !(Number(s.mode) & (privateFile ? 0o077 : 0o022)) && realpathSync.native(file) === file);
  return [file, String(s.dev), String(s.ino), String(s.birthtimeNs)];
}

function fingerprint(file: string, privateFile = true) {
  const before = identity(file, privateFile);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd, { bigint: true });
    requireState(String(s.dev) === before[1] && String(s.ino) === before[2]);
    const hash = createHash("sha256"), chunk = Buffer.alloc(65536);
    let size = 0;
    while (BigInt(size) < s.size) {
      const count = readSync(fd, chunk);
      requireState(count > 0);
      hash.update(chunk.subarray(0, count));
      size += count;
    }
    const end = lstatSync(file, { bigint: true });
    requireState(s.size === BigInt(size) && s.ctimeNs === end.ctimeNs && s.dev === end.dev && s.ino === end.ino);
    return [before, String(s.ctimeNs), hash.digest("hex")];
  } finally { closeSync(fd); }
}

function pilot(root: string, config: PhoneProjectionConfig) {
  const dir = join(homedir(), ".config", "project-atlas-research");
  const stat = lstatSync(dir);
  requireState(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) &&
    realpathSync.native(dir) === dir && readdirSync(dir).length === 2);
  const grants = join(dir, "grants.db"), copies = join(dir, "copies.db");
  // Pin the complete stores, including IDs, scopes, epochs and opt-out tombstones,
  // even for projects with no grants. No dependence on a particular copy schema.
  const pin = digest([config.allowedHosts, config.trustedTailscaleUsers, fingerprint(grants), fingerprint(copies),
    fingerprint(join(root, "REVISION"), false), fingerprint(join(root, "SHA256SUMS"), false)]);
  return { grants, copies, pin };
}

function registryPath() {
  const file = join(homedir(), ".config", "agent-manager", "registry.db");
  for (const suffix of ["-journal", "-wal", "-shm"]) requireState(!lstatSync(file + suffix, { throwIfNoEntry: false }));
  return file;
}

function phoneDigest(db: DatabaseSync) {
  requireState(!db.isTransaction);
  // Include revoked rows, token hashes, policy and issuance. Only a digest leaves this function.
  return digest(db.prepare("SELECT * FROM phone_credentials ORDER BY id").all());
}

function cold(root: string, config: PhoneProjectionConfig, id: string) {
  const file = registryPath();
  const { pin } = pilot(root, config);
  const registry = fingerprint(file);
  registryPath(); // A registry writer may have left a sidecar during the read.
  return { pin, digest: digest(["research-restart-v1", id, pin, registry]) };
}

// Operator-side only. Never call at automatic shutdown, recovery or ordinary startup.
export function captureStoppedResearch(root: string, config: PhoneProjectionConfig, operator: ResearchOperator): void {
  const id = randomUUID();
  requireState(operator.retainWhileStopped({ id, digest: cold(root, config, id).digest }) === true);
}

// An opaque, process-local continuation across normal registry opening. It cannot
// be serialized into a backup, manufactured from a handover, or spent twice.
export type ResearchStart = Readonly<{ kind: "planned-research-start" }>;
const pending = new WeakMap<ResearchStart, { pin: string; registry: string[]; credentials: string }>();

// Call before opening the profile or registry. A failed attempt burns the handover.
export function claimStoppedResearch(root: string, config: PhoneProjectionConfig, operator: ResearchOperator): ResearchStart | null {
  try {
    const proof = operator.consume();
    requireState(proof && typeof proof.id === "string" && proof.id.length === 36);
    const state = cold(root, config, proof.id);
    requireState(state.digest === proof.digest);
    const file = registryPath(), registry = identity(file);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const ticket = { kind: "planned-research-start" } as const;
      pending.set(ticket, { pin: state.pin, registry, credentials: phoneDigest(db) });
      return ticket;
    } finally { db.close(); }
  } catch { return null; }
}

export function takeResearchStart(ticket: ResearchStart) {
  const expected = pending.get(ticket);
  pending.delete(ticket);
  if (!expected) return;
  return (root: string, config: PhoneProjectionConfig, db: DatabaseSync) => {
    const files = pilot(root, config);
    const file = db.location();
    requireState(file && files.pin === expected.pin && digest(identity(file)) === digest(expected.registry) &&
      phoneDigest(db) === expected.credentials);
    return files;
  };
}
