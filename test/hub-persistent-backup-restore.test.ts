import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import {
  PersistentMachineRegistry,
  backupRegistry,
  preparePersistentMachineRegistry,
  restoreRegistryBackup,
  verifyRegistryBackup,
} from "../server/persistentMachineRegistry.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

const START = 1_800_000_000_000;
const PANE_A: HubAgent = { provider: "codex", session: "a", pane: "w1:p1", revision: "r1", status: "idle" };
const PANE_B: HubAgent = { provider: "claude", session: "b", pane: "w1:p2", revision: "r1", status: "working" };

const cleanups: (() => void)[] = [];
const originalHome = process.env.HOME;
const originalAmRegistry = process.env.AM_REGISTRY;

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalAmRegistry === undefined) delete process.env.AM_REGISTRY;
  else process.env.AM_REGISTRY = originalAmRegistry;
});

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), "am5b-"));
  const home = path.join(root, "home");
  const dir = path.join(root, "work");
  mkdirSync(path.join(home, ".config", "agent-manager"), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env.HOME = home;
  delete process.env.AM_REGISTRY;
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    dir,
    sourceFile: path.join(dir, "source.db"),
    copyFile: path.join(dir, "copy.db"),
    initBackup: path.join(dir, "init-backup.db"),
    snapBackup: path.join(dir, "snap-backup.db"),
    devicesFile: path.join(dir, "devices.db"),
  };
}

function seedSource(file: string, keepOpen = false) {
  const reg = new Registry(file, { cacheFile: ":memory:" });
  const db = reg.getDatabase();
  db.exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('main','claude-app','claude','claude-app',NULL,NULL,'main-1',1,2),
      ('coord','herdr','codex','codex','a','w1:p1',NULL,1,2);
    INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES
      ('main','coord','hello',3,'am','submitted');
  `);
  const ws = reg.createWorkstream("Work", "main", 3);
  reg.setCoordinator(ws.id, "coord");
  if (keepOpen) {
    cleanups.push(() => reg.close());
    return { reg, wsId: ws.id };
  }
  reg.close();
  return { reg: undefined, wsId: ws.id };
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function tempArtifacts(dir: string) {
  return readdirSync(dir).filter((name) => name.startsWith(".am-"));
}

it("backs up an open WAL registry atomically with 0600 permissions and refuses accidental overwrite", () => {
  const { sourceFile, initBackup, dir } = workspace();
  // Keep source Registry open in WAL mode with active uncommitted-to-main-file WAL frames.
  seedSource(sourceFile, true);
  expect(existsSync(sourceFile + "-wal")).toBe(true);

  const receipt = backupRegistry(sourceFile, initBackup, { expectedKind: "single-machine", now: START });
  expect(receipt.kind).toBe("single-machine");
  expect(receipt.localMachine).toBeNull();
  expect(statSync(receipt.backupFile).mode & 0o777).toBe(0o600);
  expect(statSync(receipt.metaFile).mode & 0o777).toBe(0o600);
  expect(existsSync(receipt.backupFile + "-wal")).toBe(false);
  expect(verifyRegistryBackup(initBackup, { expectedSha256: receipt.sha256 })).toEqual(receipt);
  expect(tempArtifacts(dir)).toEqual([]);

  // Refuses overwriting an existing backup by default.
  expect(() => backupRegistry(sourceFile, initBackup)).toThrow(/already exists/);
});

it("restores a persistent copy to an earlier verified backup across restart and clears stale WAL sidecars", () => {
  const { sourceFile, copyFile, initBackup, snapBackup, devicesFile, dir } = workspace();
  const { wsId } = seedSource(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });

  const hub = new HubStore(devicesFile);
  cleanups.push(() => hub.close());
  const hubToken = hub.enroll("hub");

  // Reconcile report 1 and take a verified backup while the persistent registry is open in WAL mode.
  const reg1 = PersistentMachineRegistry.open(copyFile, { optIn: true });
  hub.poll(hubToken, [PANE_A], [], () => false, START, "hub");
  const synced1 = hub.syncPersistentRegistry(reg1, "hub", START);
  const digestAtBackup = reg1.stateDigest();
  const backupReceipt = reg1.backup(snapBackup, { now: START + 1 });

  // Mutate the copy further (report 2) while leaving WAL frames in place.
  hub.poll(hubToken, [PANE_A, PANE_B], [], () => false, START + 1000, "hub");
  hub.syncPersistentRegistry(reg1, "hub", START + 1000);
  expect(reg1.listMachineAgents("hub")).toHaveLength(2);
  expect(reg1.stateDigest()).not.toBe(digestAtBackup);

  // Close without checkpointing by simulating stale WAL/SHM files left next to copyFile.
  reg1.close();
  writeFileSync(copyFile + "-wal", Buffer.from("stale-wal-garbage-that-must-never-apply"));
  writeFileSync(copyFile + "-shm", Buffer.from("stale-shm"));

  // Restore atomically from snapBackup; stale WAL/SHM must be removed and S1 restored cleanly.
  const restored = restoreRegistryBackup(snapBackup, copyFile, {
    expectedSha256: backupReceipt.sha256,
    expectedKind: "persistent-machine",
  });
  expect(restored.stateDigest).toBe(digestAtBackup);
  expect(existsSync(copyFile + "-wal")).toBe(false);
  expect(existsSync(copyFile + "-shm")).toBe(false);
  expect(tempArtifacts(dir)).toEqual([]);

  // Reopen after restart and confirm exact pre-mutation state and cursors.
  const reg2 = PersistentMachineRegistry.open(copyFile, { optIn: true });
  cleanups.push(() => reg2.close());
  expect(reg2.stateDigest()).toBe(digestAtBackup);
  expect(reg2.listMachineAgents("hub").map((a) => a.id)).toEqual([synced1.agents[0]!.id]);
  expect(reg2.getCursor("hub")?.received).toBe(START);
  expect(reg2.getWorkstream(wsId)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });
});

it("refuses tampered, truncated, metadata-missing, wrong-checksum and symlink backups without modifying target", () => {
  const { sourceFile, copyFile, initBackup, snapBackup, dir } = workspace();
  seedSource(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });

  const receipt = backupRegistry(copyFile, snapBackup, { expectedKind: "persistent-machine", now: START });
  const targetShaBefore = sha256(copyFile);

  // Wrong expectedSha256 or wrong expectedKind rejected before touching copyFile.
  expect(() => restoreRegistryBackup(snapBackup, copyFile, { expectedSha256: "0".repeat(64) })).toThrow(/checksum/i);
  expect(() => restoreRegistryBackup(snapBackup, copyFile, { expectedKind: "single-machine" })).toThrow(/kind mismatch/i);
  expect(sha256(copyFile)).toBe(targetShaBefore);

  // Symlink backup rejected.
  const linkBackup = path.join(dir, "link-backup.db");
  symlinkSync(snapBackup, linkBackup);
  expect(() => restoreRegistryBackup(linkBackup, copyFile)).toThrow(/symlink/i);

  // Tamper 1 byte in backup DB.
  const tampered = path.join(dir, "tampered.db");
  const tamperedReceipt = backupRegistry(copyFile, tampered, { now: START });
  const bytes = Buffer.from(readFileSync(tampered));
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
  writeFileSync(tampered, bytes);
  expect(() => restoreRegistryBackup(tampered, copyFile, { expectedSha256: tamperedReceipt.sha256 })).toThrow(/checksum/i);
  expect(sha256(copyFile)).toBe(targetShaBefore);

  // Truncated backup DB.
  const truncated = path.join(dir, "truncated.db");
  backupRegistry(copyFile, truncated, { now: START });
  truncateSync(truncated, 16);
  expect(() => restoreRegistryBackup(truncated, copyFile)).toThrow(/size mismatch/i);
  expect(sha256(copyFile)).toBe(targetShaBefore);

  // Corrupted metadata file.
  const badMeta = path.join(dir, "badmeta.db");
  const badMetaReceipt = backupRegistry(copyFile, badMeta, { now: START });
  writeFileSync(badMetaReceipt.metaFile, "{not-json");
  expect(() => restoreRegistryBackup(badMeta, copyFile)).toThrow(/Corrupted backup metadata/i);
  expect(sha256(copyFile)).toBe(targetShaBefore);

  // Missing metadata file.
  const noMeta = path.join(dir, "nometa.db");
  const noMetaReceipt = backupRegistry(copyFile, noMeta, { now: START });
  unlinkSync(noMetaReceipt.metaFile);
  expect(() => restoreRegistryBackup(noMeta, copyFile)).toThrow(/Missing backup metadata/i);
  expect(sha256(copyFile)).toBe(targetShaBefore);
  expect(receipt.sha256).toHaveLength(64);
});

it("refuses restoring over arbitrary regular files, non-registry SQLite databases, or live-registry aliases", () => {
  const { root, sourceFile, copyFile, initBackup, snapBackup, devicesFile, dir } = workspace();
  seedSource(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });
  const receipt = backupRegistry(copyFile, snapBackup, { expectedKind: "persistent-machine", now: START });

  // Arbitrary regular file (notes.txt) is refused and preserved intact.
  const notesFile = path.join(dir, "notes.txt");
  writeFileSync(notesFile, "important operator notes\n", { mode: 0o600 });
  expect(() => restoreRegistryBackup(snapBackup, notesFile, { expectedSha256: receipt.sha256 })).toThrow(
    /non-registry file/i,
  );
  expect(readFileSync(notesFile, "utf8")).toBe("important operator notes\n");

  // Non-registry SQLite database (HubStore devices.db) is refused and preserved intact.
  const hub = new HubStore(devicesFile);
  hub.enroll("laptop");
  hub.close();
  const devicesSha = sha256(devicesFile);
  expect(() => restoreRegistryBackup(snapBackup, devicesFile, { expectedSha256: receipt.sha256 })).toThrow(
    /non-registry database/i,
  );
  expect(sha256(devicesFile)).toBe(devicesSha);

  // Live registry aliases (case-variant, hard link, and -wal/-shm sidecars) are refused without touching liveFile.
  const liveFile = path.join(root, "home", ".config", "agent-manager", "registry.db");
  seedSource(liveFile);
  const liveSha = sha256(liveFile);
  const caseVariant = path.join(path.dirname(liveFile), "REGISTRY.DB");
  const hardLink = path.join(dir, "live-hardlink.db");
  linkSync(liveFile, hardLink);
  for (const alias of [caseVariant, hardLink, liveFile + "-wal", liveFile + "-shm"]) {
    expect(() => restoreRegistryBackup(snapBackup, alias, { expectedSha256: receipt.sha256 })).toThrow(
      /live registry/i,
    );
  }
  expect(sha256(liveFile)).toBe(liveSha);

  // Unrelated SQLite DB (closed WAL mode) that happens to have both agents and workstreams tables plus
  // an application data table is refused without modifying its bytes, data, mode, or sidecars.
  const decoyDb = path.join(dir, "decoy-wal.db");
  const decoy = new DatabaseSync(decoyDb);
  decoy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE agents(id TEXT PRIMARY KEY, label TEXT);
    CREATE TABLE workstreams(id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE app_data(k TEXT PRIMARY KEY, v TEXT NOT NULL);
    INSERT INTO app_data VALUES ('important', 'keep-this-value');
  `);
  decoy.close();
  chmodSync(decoyDb, 0o644);
  const decoySha = sha256(decoyDb);
  expect(() => restoreRegistryBackup(snapBackup, decoyDb, { expectedSha256: receipt.sha256 })).toThrow(
    /Refusing to overwrite/i,
  );
  expect(sha256(decoyDb)).toBe(decoySha);
  expect(statSync(decoyDb).mode & 0o777).toBe(0o644);
  expect(existsSync(decoyDb + "-wal")).toBe(false);
  expect(existsSync(decoyDb + "-shm")).toBe(false);
  const verifyDecoy = new DatabaseSync(decoyDb, { readOnly: true });
  try {
    expect(verifyDecoy.prepare("SELECT k, v FROM app_data").all()).toEqual([
      { k: "important", v: "keep-this-value" },
    ]);
  } finally {
    verifyDecoy.close();
  }
  expect(tempArtifacts(dir)).toEqual([]);
});

it("preflights target sidecars before moving and rolls back only files moved or created by this restore", () => {
  const { sourceFile, copyFile, initBackup, snapBackup, devicesFile, dir } = workspace();
  seedSource(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });
  const backupReceipt = backupRegistry(copyFile, snapBackup, { expectedKind: "persistent-machine", now: START });

  // 1. Valid target with a symlink at TARGET-shm: refused before any move, preserving both TARGET and the symlink.
  const decoyTarget = path.join(dir, "symlink-destination.txt");
  writeFileSync(decoyTarget, "do-not-delete\n", { mode: 0o600 });
  const shmLink = copyFile + "-shm";
  symlinkSync(decoyTarget, shmLink);
  const copyShaBefore = sha256(copyFile);

  expect(() => restoreRegistryBackup(snapBackup, copyFile, { expectedSha256: backupReceipt.sha256 })).toThrow(
    /symlink/i,
  );
  expect(sha256(copyFile)).toBe(copyShaBefore);
  expect(lstatSync(shmLink).isSymbolicLink()).toBe(true);
  expect(readlinkSync(shmLink)).toBe(decoyTarget);
  expect(readFileSync(decoyTarget, "utf8")).toBe("do-not-delete\n");
  unlinkSync(shmLink);

  // 2. Active uncheckpointed WAL target: keep handle open so -wal and -shm contain real uncommitted-to-main frames,
  //    inject a failure after moving TARGET + sidecars, and verify exact byte restoration of main + -wal + -shm.
  const hub = new HubStore(devicesFile);
  cleanups.push(() => hub.close());
  const hubToken = hub.enroll("hub");
  const activeReg = PersistentMachineRegistry.open(copyFile, { optIn: true });
  let closedActive = false;
  cleanups.push(() => {
    if (!closedActive) activeReg.close();
  });
  hub.poll(hubToken, [PANE_A], [], () => false, START + 200, "hub");
  hub.syncPersistentRegistry(activeReg, "hub", START + 200);
  const activeDigest = activeReg.stateDigest();
  expect(existsSync(copyFile + "-wal")).toBe(true);
  expect(existsSync(copyFile + "-shm")).toBe(true);
  const walBytesBefore = readFileSync(copyFile + "-wal");
  const shmBytesBefore = readFileSync(copyFile + "-shm");
  const mainBytesBefore = readFileSync(copyFile);
  expect(walBytesBefore.length).toBeGreaterThan(0);

  expect(() =>
    restoreRegistryBackup(snapBackup, copyFile, {
      expectedSha256: backupReceipt.sha256,
      beforeCommit() {
        throw new Error("injected post-move failure");
      },
    }),
  ).toThrow("injected post-move failure");

  expect(readFileSync(copyFile).equals(mainBytesBefore)).toBe(true);
  expect(readFileSync(copyFile + "-wal").equals(walBytesBefore)).toBe(true);
  expect(readFileSync(copyFile + "-shm").equals(shmBytesBefore)).toBe(true);
  expect(tempArtifacts(dir)).toEqual([]);
  activeReg.close();
  closedActive = true;

  const reopened = PersistentMachineRegistry.open(copyFile, { optIn: true });
  cleanups.push(() => reopened.close());
  expect(reopened.stateDigest()).toBe(activeDigest);
  expect(reopened.listMachineAgents("hub")).toHaveLength(1);
  reopened.close();

  // 3. Fault after moving TARGET (with no pre-existing sidecars): rollback restores TARGET and never
  //    deletes an unmoved symlink appearing at TARGET-shm.
  const copyShaClosed = sha256(copyFile);
  expect(() =>
    restoreRegistryBackup(snapBackup, copyFile, {
      expectedSha256: backupReceipt.sha256,
      beforeCommit() {
        symlinkSync(decoyTarget, shmLink);
        throw new Error("post-move refusal");
      },
    }),
  ).toThrow("post-move refusal");
  expect(sha256(copyFile)).toBe(copyShaClosed);
  expect(lstatSync(shmLink).isSymbolicLink()).toBe(true);
  expect(readlinkSync(shmLink)).toBe(decoyTarget);
  unlinkSync(shmLink);
});

it("rolls back cleanly on mid-restore failure and preserves the previous target and its WAL frames", () => {
  const { sourceFile, copyFile, initBackup, snapBackup, devicesFile, dir } = workspace();
  seedSource(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });

  const backupReceipt = backupRegistry(copyFile, snapBackup, { expectedKind: "persistent-machine", now: START });

  // Advance copyFile with a new agent in WAL mode and verify state before faulted restore.
  const hub = new HubStore(devicesFile);
  cleanups.push(() => hub.close());
  const hubToken = hub.enroll("hub");
  const reg = PersistentMachineRegistry.open(copyFile, { optIn: true });
  hub.poll(hubToken, [PANE_A], [], () => false, START + 100, "hub");
  hub.syncPersistentRegistry(reg, "hub", START + 100);
  const beforeFaultDigest = reg.stateDigest();
  reg.close();

  // Inject a fault AFTER existing target (+ WAL/SHM if any) has been moved to rescue, before rename commit.
  expect(() =>
    restoreRegistryBackup(snapBackup, copyFile, {
      expectedSha256: backupReceipt.sha256,
      beforeCommit() {
        throw new Error("injected power loss during restore swap");
      },
    }),
  ).toThrow("injected power loss during restore swap");

  // No stray temp or rescue files remain, and original copyFile is completely intact.
  expect(tempArtifacts(dir)).toEqual([]);
  const reopened = PersistentMachineRegistry.open(copyFile, { optIn: true });
  cleanups.push(() => reopened.close());
  expect(reopened.stateDigest()).toBe(beforeFaultDigest);
  expect(reopened.listMachineAgents("hub")).toHaveLength(1);
});

it("leaves no partial target or stray temp files on prepare failure and rolls back failed sync batches durably", () => {
  const { sourceFile, copyFile, initBackup, devicesFile, dir } = workspace();
  seedSource(sourceFile);
  const sourceSha = sha256(sourceFile);

  // Fault injected before publish during prepare leaves targetFile absent and cleans up staging.
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile,
      targetFile: copyFile,
      backupFile: initBackup,
      localMachine: "laptop",
      now: START,
      beforePublish() {
        throw new Error("injected publish failure");
      },
    }),
  ).toThrow("injected publish failure");
  expect(existsSync(copyFile)).toBe(false);
  expect(tempArtifacts(dir)).toEqual([]);
  expect(sha256(sourceFile)).toBe(sourceSha);

  // Ambiguous live identity in source fails prepare cleanly.
  const dupSource = path.join(dir, "dup-source.db");
  seedSource(dupSource);
  const rawDup = new DatabaseSync(dupSource);
  rawDup.exec(`INSERT INTO agents(id,source,pane_id,created_at,last_seen_at) VALUES
    ('anon1','herdr','w9:p9',1,2),('anon2','herdr','w9:p9',3,4)`);
  rawDup.close();
  const dupCopy = path.join(dir, "dup-copy.db");
  const dupBackup = path.join(dir, "dup-backup.db");
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile: dupSource,
      targetFile: dupCopy,
      backupFile: dupBackup,
      localMachine: "laptop",
      now: START,
    }),
  ).toThrow(/Ambiguous live identity/);
  expect(existsSync(dupCopy)).toBe(false);
  expect(tempArtifacts(dir)).toEqual([]);

  // Prepare clean copy, sync valid batch, then verify failed batches roll back durably across restart.
  const backup2 = path.join(dir, "clean-backup.db");
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: backup2,
    localMachine: "laptop",
    now: START,
  });

  const hub = new HubStore(devicesFile);
  cleanups.push(() => hub.close());
  const tok = hub.enroll("hub");
  const reg1 = PersistentMachineRegistry.open(copyFile, { optIn: true });
  hub.poll(tok, [PANE_A, PANE_B], [], () => false, START, "hub");
  const first = hub.syncPersistentRegistry(reg1, "hub", START);
  const stableDigest = reg1.stateDigest();

  // Ambiguous agy / agy-cli collision in one report batch rolls back agents and cursor.
  hub.poll(
    tok,
    [
      { ...PANE_A, provider: "agy" },
      { ...PANE_B, session: PANE_A.session, provider: "agy-cli" },
    ],
    [],
    () => false,
    START + 1000,
    "hub",
  );
  expect(() => hub.syncPersistentRegistry(reg1, "hub", START + 1000)).toThrow(/Ambiguous device report/);
  expect(reg1.stateDigest()).toBe(stableDigest);

  // Displace PANE_A on w1:p1 with a new session, then reject a late stop for displaced PANE_A across restart.
  hub.poll(tok, [{ ...PANE_A, session: "replacement" }], [], () => false, START + 2000, "hub");
  const replacementId = hub.syncPersistentRegistry(reg1, "hub", START + 2000).agents[0]!.id;
  const afterDisplace = reg1.stateDigest();
  reg1.close();

  const reg2 = PersistentMachineRegistry.open(copyFile, { optIn: true });
  cleanups.push(() => reg2.close());
  expect(reg2.getAgent(first.agents[0]!.id)).toMatchObject({ pane_id: null, ended_at: null });
  hub.poll(tok, [{ ...PANE_A, status: "stopped" }], [], () => false, START + 3000, "hub");
  expect(() => hub.syncPersistentRegistry(reg2, "hub", START + 3000)).toThrow(/Unverified registry identity/);
  expect(reg2.stateDigest()).toBe(afterDisplace);
  expect(reg2.getAgent(replacementId)).toMatchObject({ pane_id: "w1:p1", ended_at: null });
  expect(reg2.getCursor("hub")?.received).toBe(START + 2000);
});
