import { execFileSync } from "node:child_process";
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
import {
  backupRegistry,
  logicalStateDigest,
  preparePersistentMachineRegistry,
  restoreRegistryBackup,
  verifyPersistentMachineRegistryFile,
  verifyRegistryBackup,
} from "../server/persistentMachineRegistry.ts";
import { Registry } from "../server/registry.ts";

const START = 1_800_000_000_000;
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
  const root = mkdtempSync(path.join(tmpdir(), "am5a-"));
  const home = path.join(root, "h");
  const liveDir = path.join(home, ".config", "agent-manager");
  const dir = path.join(root, "w");
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env.HOME = home;
  delete process.env.AM_REGISTRY;
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    home,
    liveFile: path.join(liveDir, "registry.db"),
    dir,
    sourceFile: path.join(dir, "src.db"),
    copyFile: path.join(dir, "copy.db"),
    initBackup: path.join(dir, "init-bak.db"),
    snapBackup: path.join(dir, "snap-bak.db"),
  };
}

function seedSingleMachineRegistry(file: string, keepOpen = false) {
  const reg = new Registry(file, { cacheFile: ":memory:" });
  const db = reg.getDatabase();
  db.exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('main','claude-app','claude','claude-app',NULL,NULL,'main-1',1,2),
      ('coord','herdr','codex','codex','sess-a','w1:p1',NULL,1,2),
      ('chat','codex-app','codex',NULL,NULL,NULL,'sess-a',1,2),
      ('worker','herdr','claude','claude','worker-1','w1:p3',NULL,1,2);
    UPDATE agents SET parent_id='coord' WHERE id='worker';
    INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES
      ('main','chat','synthetic queued mail',3,'am','queued'),
      ('coord','worker','synthetic dispatch',4,'am','submitted');
  `);
  const ws = reg.createWorkstream("Synthetic", "main", 3);
  reg.setCoordinator(ws.id, "coord");
  const idea = reg.addIdea(ws.id, "Phase 5A", "", "user", false, 4);
  reg.setAgentIdea("chat", idea.id, "user", 5);
  reg.setAgentIdea("worker", idea.id, "coord", 6, "impl");
  db.prepare(
    `INSERT INTO dispatch_workers(agent_id,workstream_id,task,label,started_at,last_task_at)
     VALUES ('worker',?,'synthetic task','impl',6,6)`,
  ).run(ws.id);
  if (keepOpen) {
    cleanups.push(() => reg.close());
    return { reg, wsId: ws.id, ideaId: idea.id };
  }
  reg.close();
  return { reg: undefined, wsId: ws.id, ideaId: idea.id };
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function tempArtifacts(dir: string) {
  return readdirSync(dir).filter((name) => name.startsWith(".am-"));
}

function snapshotFileIsolated(file: string) {
  const sha = sha256(file);
  const mode = statSync(file).mode & 0o777;
  const wal = existsSync(file + "-wal");
  const shm = existsSync(file + "-shm");
  const journal = existsSync(file + "-journal");
  const isoDir = mkdtempSync(path.join(tmpdir(), "am5a-snap-"));
  let schema: unknown = null;
  try {
    const isoDb = path.join(isoDir, "s.db");
    writeFileSync(isoDb, readFileSync(file));
    if (wal) writeFileSync(isoDb + "-wal", readFileSync(file + "-wal"));
    const db = new DatabaseSync(isoDb, { readOnly: true });
    try {
      schema = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
    } finally {
      db.close();
    }
  } catch {
    schema = null;
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
  return { sha, mode, wal, shm, journal, schema };
}

it("prepares a reversible offline copy, backs up active and closed WAL DBs, and recovers to new private destinations only", () => {
  const { sourceFile, copyFile, initBackup, snapBackup, dir } = workspace();
  const { wsId } = seedSingleMachineRegistry(sourceFile);
  chmodSync(sourceFile, 0o644);
  const srcBefore = snapshotFileIsolated(sourceFile);
  expect(srcBefore.wal).toBe(false);
  expect(srcBefore.shm).toBe(false);

  // Prepare offline persistent copy + verified single-machine backup; closed WAL source gets zero sidecars.
  const prepared = preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });
  expect(prepared.migratedAgents).toBe(4);
  expect(snapshotFileIsolated(sourceFile)).toEqual(srcBefore);
  expect(statSync(copyFile).mode & 0o777).toBe(0o600);
  expect(statSync(initBackup).mode & 0o777).toBe(0o600);
  expect(statSync(prepared.backup.metaFile).mode & 0o777).toBe(0o600);
  expect(existsSync(copyFile + "-wal")).toBe(false);
  expect(existsSync(initBackup + "-wal")).toBe(false);
  expect(tempArtifacts(dir)).toEqual([]);
  expect(verifyPersistentMachineRegistryFile(copyFile)).toMatchObject({
    kind: "persistent-machine",
    localMachine: "laptop",
    agents: 4,
    workstreams: 1,
    coordinators: 1,
    cursors: 0,
  });

  // Reversible recovery: restore the single-machine backup to a NEW private path.
  const recoveredSingle = path.join(dir, "recovered-single.db");
  const restoredSingle = restoreRegistryBackup(initBackup, recoveredSingle, {
    expectedSha256: prepared.backup.sha256,
    expectedKind: "single-machine",
  });
  expect(restoredSingle.kind).toBe("single-machine");
  expect(restoredSingle.stateDigest).toBe(prepared.backup.stateDigest);
  expect(statSync(recoveredSingle).mode & 0o777).toBe(0o600);
  const regSingle = new Registry(recoveredSingle, { cacheFile: ":memory:" });
  cleanups.push(() => regSingle.close());
  expect(regSingle.getWorkstream(wsId)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });

  // Backup the persistent copy and restore it to a NEW private destination.
  const copyBackup = backupRegistry(copyFile, snapBackup, { expectedKind: "persistent-machine", now: START + 1 });
  expect(verifyRegistryBackup(snapBackup, { expectedSha256: copyBackup.sha256 })).toEqual(copyBackup);
  const recoveredCopy = path.join(dir, "recovered-copy.db");
  const restoredCopy = restoreRegistryBackup(snapBackup, recoveredCopy, {
    expectedSha256: copyBackup.sha256,
    expectedKind: "persistent-machine",
  });
  expect(restoredCopy.stateDigest).toBe(prepared.stateDigest);
  expect(verifyPersistentMachineRegistryFile(recoveredCopy)).toMatchObject({
    kind: "persistent-machine",
    localMachine: "laptop",
    agents: 4,
    coordinators: 1,
  });

  // Active open WAL source backup captures uncommitted-to-main WAL frames consistently.
  const activeSource = path.join(dir, "active-src.db");
  seedSingleMachineRegistry(activeSource, true);
  expect(existsSync(activeSource + "-wal")).toBe(true);
  const activeBackup = path.join(dir, "active-bak.db");
  const activeReceipt = backupRegistry(activeSource, activeBackup, { expectedKind: "single-machine", now: START + 2 });
  expect(verifyRegistryBackup(activeBackup, { expectedSha256: activeReceipt.sha256 })).toEqual(activeReceipt);
  expect(existsSync(activeBackup + "-wal")).toBe(false);
  expect(tempArtifacts(dir)).toEqual([]);
});

it("refuses live registry.db, exact AM_REGISTRY with trailing whitespace, macOS case variants, hard links, symlinks and sidecars", () => {
  const { liveFile, sourceFile, copyFile, initBackup, dir } = workspace();
  seedSingleMachineRegistry(liveFile);
  chmodSync(liveFile, 0o644);
  const liveBefore = snapshotFileIsolated(liveFile);

  seedSingleMachineRegistry(sourceFile);
  const prepared = preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });

  // Live ~/.config/agent-manager/registry.db aliases: exact, case variant, hard link, symlink, sidecars.
  const caseVariantLive = path.join(path.dirname(liveFile), "REGISTRY.DB");
  const isCaseInsensitiveFs =
    existsSync(caseVariantLive) &&
    statSync(caseVariantLive).dev === statSync(liveFile).dev &&
    statSync(caseVariantLive).ino === statSync(liveFile).ino;
  const hardLinkLive = path.join(dir, "hl-live.db");
  linkSync(liveFile, hardLinkLive);
  const symLive = path.join(dir, "sym-live.db");
  symlinkSync(liveFile, symLive);

  const liveAliases = [
    liveFile,
    caseVariantLive,
    hardLinkLive,
    liveFile + "-wal",
    liveFile + "-shm",
    liveFile + "-journal",
    caseVariantLive + "-WAL",
  ];
  for (const [i, alias] of liveAliases.entries()) {
    expect(() => backupRegistry(sourceFile, alias)).toThrow(/live registry/i);
    expect(() =>
      preparePersistentMachineRegistry({
        sourceFile,
        targetFile: alias,
        backupFile: path.join(dir, `b-${i}.db`),
        localMachine: "laptop",
      }),
    ).toThrow(/live registry/i);
    expect(() =>
      preparePersistentMachineRegistry({
        sourceFile,
        targetFile: path.join(dir, `c-${i}.db`),
        backupFile: alias,
        localMachine: "laptop",
      }),
    ).toThrow(/live registry/i);
    expect(() => restoreRegistryBackup(initBackup, alias, { expectedSha256: prepared.backup.sha256 })).toThrow(
      /live registry/i,
    );
    expect(() => verifyPersistentMachineRegistryFile(alias)).toThrow(/live registry/i);
  }
  expect(() => backupRegistry(sourceFile, symLive)).toThrow(/symlink/i);
  expect(() => restoreRegistryBackup(initBackup, symLive)).toThrow(/symlink/i);
  if (isCaseInsensitiveFs) {
    expect(statSync(caseVariantLive).ino).toBe(statSync(liveFile).ino);
  }
  expect(snapshotFileIsolated(liveFile)).toEqual(liveBefore);

  // Exact AM_REGISTRY spelling including trailing whitespace.
  const envLiveWhitespace = path.join(dir, "env-live.db ");
  seedSingleMachineRegistry(envLiveWhitespace);
  chmodSync(envLiveWhitespace, 0o644);
  const envLiveBefore = snapshotFileIsolated(envLiveWhitespace);
  process.env.AM_REGISTRY = envLiveWhitespace;

  const envLiveCase = path.join(dir, "ENV-LIVE.DB ");
  const envLiveHardLink = path.join(dir, "hl-env-live.db");
  linkSync(envLiveWhitespace, envLiveHardLink);

  for (const alias of [envLiveWhitespace, envLiveCase, envLiveHardLink, envLiveWhitespace + "-wal"]) {
    expect(() => backupRegistry(sourceFile, alias)).toThrow(/live registry/i);
    expect(() => restoreRegistryBackup(initBackup, alias, { expectedSha256: prepared.backup.sha256 })).toThrow(
      /live registry/i,
    );
    expect(() => verifyPersistentMachineRegistryFile(alias)).toThrow(/live registry/i);
  }
  expect(snapshotFileIsolated(envLiveWhitespace)).toEqual(envLiveBefore);

  // A distinct filename without the trailing whitespace is NOT falsely conflated with AM_REGISTRY.
  const distinctNoSpace = path.join(dir, "env-live.db");
  const okRestore = restoreRegistryBackup(initBackup, distinctNoSpace, { expectedSha256: prepared.backup.sha256 });
  expect(okRestore.targetFile).toBe(distinctNoSpace);
  expect(snapshotFileIsolated(envLiveWhitespace)).toEqual(envLiveBefore);
  delete process.env.AM_REGISTRY;
});

it("refuses any existing destination overwrite, in-place restore, manifest/sidecar collisions, and cleans up only owned files", () => {
  const { sourceFile, copyFile, initBackup, snapBackup, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);
  const prepared = preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });
  const snap = backupRegistry(copyFile, snapBackup, { expectedKind: "persistent-machine", now: START + 1 });

  // No existing file overwrite or in-place restore (even over a valid registry or arbitrary file).
  const copyBefore = snapshotFileIsolated(copyFile);
  expect(() => restoreRegistryBackup(snapBackup, copyFile, { expectedSha256: snap.sha256 })).toThrow(/already exists/i);
  expect(snapshotFileIsolated(copyFile)).toEqual(copyBefore);

  const notesFile = path.join(dir, "notes.txt");
  writeFileSync(notesFile, "operator notes\n", { mode: 0o644 });
  chmodSync(notesFile, 0o644);
  expect(() => restoreRegistryBackup(snapBackup, notesFile, { expectedSha256: snap.sha256 })).toThrow(/already exists/i);
  expect(readFileSync(notesFile, "utf8")).toBe("operator notes\n");
  expect(statSync(notesFile).mode & 0o777).toBe(0o644);

  // Existing decoy SQLite DB (closed WAL, with agents/workstreams/app_data) is refused untouched.
  const decoyDb = path.join(dir, "decoy.db");
  const d = new DatabaseSync(decoyDb);
  d.exec("PRAGMA journal_mode=WAL; CREATE TABLE agents(id TEXT); CREATE TABLE workstreams(id TEXT); CREATE TABLE app_data(v TEXT); INSERT INTO app_data VALUES('keep');");
  d.close();
  chmodSync(decoyDb, 0o644);
  const decoyBefore = snapshotFileIsolated(decoyDb);
  expect(() => restoreRegistryBackup(snapBackup, decoyDb, { expectedSha256: snap.sha256 })).toThrow(/already exists/i);
  expect(snapshotFileIsolated(decoyDb)).toEqual(decoyBefore);

  // Existing backup or derived .meta.json refuses overwrite.
  expect(() => backupRegistry(sourceFile, initBackup)).toThrow(/already exists/i);
  const preMetaBackup = path.join(dir, "pre-meta.db");
  writeFileSync(preMetaBackup + ".meta.json", "keep-meta\n", { mode: 0o644 });
  expect(() => backupRegistry(sourceFile, preMetaBackup)).toThrow(/already exists/i);
  expect(existsSync(preMetaBackup)).toBe(false);
  expect(readFileSync(preMetaBackup + ".meta.json", "utf8")).toBe("keep-meta\n");

  // Derived manifest and sidecar collisions in prepare are rejected with zero leftover files.
  const colBackup = path.join(dir, "col-bak.db");
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile,
      targetFile: colBackup + ".meta.json",
      backupFile: colBackup,
      localMachine: "laptop",
    }),
  ).toThrow(/overlapping/i);
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile,
      targetFile: colBackup + ".META.JSON",
      backupFile: colBackup,
      localMachine: "laptop",
    }),
  ).toThrow(/overlapping/i);
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile,
      targetFile: colBackup + "-wal",
      backupFile: colBackup,
      localMachine: "laptop",
    }),
  ).toThrow(/overlapping/i);
  expect(existsSync(colBackup)).toBe(false);
  expect(existsSync(colBackup + ".meta.json")).toBe(false);

  // Pre-existing sidecar regular file or symlink at NEW_TARGET-shm is refused and NEVER deleted.
  const freshTarget = path.join(dir, "fresh-with-shm.db");
  const decoyLinkTarget = path.join(dir, "keep-link-target.txt");
  writeFileSync(decoyLinkTarget, "keep\n", { mode: 0o600 });
  symlinkSync(decoyLinkTarget, freshTarget + "-shm");
  expect(() => restoreRegistryBackup(snapBackup, freshTarget, { expectedSha256: snap.sha256 })).toThrow(/symlink/i);
  expect(existsSync(freshTarget)).toBe(false);
  expect(lstatSync(freshTarget + "-shm").isSymbolicLink()).toBe(true);
  expect(readlinkSync(freshTarget + "-shm")).toBe(decoyLinkTarget);
  unlinkSync(freshTarget + "-shm");

  writeFileSync(freshTarget + "-wal", "pre-existing-wal-owner\n", { mode: 0o644 });
  expect(() => restoreRegistryBackup(snapBackup, freshTarget, { expectedSha256: snap.sha256 })).toThrow(/already exists/i);
  expect(existsSync(freshTarget)).toBe(false);
  expect(readFileSync(freshTarget + "-wal", "utf8")).toBe("pre-existing-wal-owner\n");
  unlinkSync(freshTarget + "-wal");

  // Fault injection on prepare, backup, and restore cleans up ONLY owned files and leaves zero temp artifacts.
  const faultCopy = path.join(dir, "fault-copy.db");
  const faultBackup = path.join(dir, "fault-bak.db");
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile,
      targetFile: faultCopy,
      backupFile: faultBackup,
      localMachine: "laptop",
      beforePublish() {
        throw new Error("injected prepare publish fault");
      },
    }),
  ).toThrow("injected prepare publish fault");
  expect(existsSync(faultCopy)).toBe(false);
  expect(existsSync(faultBackup)).toBe(false);
  expect(existsSync(faultBackup + ".meta.json")).toBe(false);

  const faultSnap = path.join(dir, "fault-snap.db");
  expect(() =>
    backupRegistry(copyFile, faultSnap, {
      beforePublish() {
        throw new Error("injected backup publish fault");
      },
    }),
  ).toThrow("injected backup publish fault");
  expect(existsSync(faultSnap)).toBe(false);
  expect(existsSync(faultSnap + ".meta.json")).toBe(false);

  const faultRestore = path.join(dir, "fault-restore.db");
  expect(() =>
    restoreRegistryBackup(initBackup, faultRestore, {
      expectedSha256: prepared.backup.sha256,
      beforeCommit() {
        throw new Error("injected restore commit fault");
      },
    }),
  ).toThrow("injected restore commit fault");
  expect(existsSync(faultRestore)).toBe(false);
  expect(existsSync(faultRestore + "-wal")).toBe(false);
  expect(existsSync(faultRestore + "-shm")).toBe(false);
  expect(tempArtifacts(dir)).toEqual([]);
});

it("preserves isolated WAL preflight, rejects tampered backups, and verifies native keys including historical fallbacks", () => {
  const { sourceFile, copyFile, initBackup, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);

  // Add a stopped legacy Herdr row colliding on native session with live 'coord' so prepare
  // assigns the intentional historical fallback key herdr-stopped:legacy-stopped.
  const srcRaw = new DatabaseSync(sourceFile);
  try {
    srcRaw.exec(`
      INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at,ended_at)
        VALUES ('legacy-stopped','herdr','codex',NULL,'sess-a','w1:p1',NULL,1,2,2);
    `);
  } finally {
    srcRaw.close();
  }

  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });
  expect(verifyPersistentMachineRegistryFile(copyFile)).toMatchObject({ agents: 5, kind: "persistent-machine" });

  // Closed unrelated WAL-mode DB fails preflight without creating -wal/-shm sidecars or changing mode/hash.
  const closedWal = path.join(dir, "unrelated-wal.db");
  const uw = new DatabaseSync(closedWal);
  uw.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(id INT PRIMARY KEY, body TEXT); INSERT INTO notes VALUES(1,'x');");
  uw.close();
  chmodSync(closedWal, 0o644);
  const walBefore = snapshotFileIsolated(closedWal);
  expect(walBefore.wal).toBe(false);
  expect(walBefore.shm).toBe(false);

  expect(() => verifyPersistentMachineRegistryFile(closedWal)).toThrow(/Missing registry table agents/);
  expect(() => backupRegistry(closedWal, path.join(dir, "wal-bak.db"))).toThrow(/Missing registry table agents/);
  expect(() =>
    preparePersistentMachineRegistry({
      sourceFile: closedWal,
      targetFile: path.join(dir, "wal-copy.db"),
      backupFile: path.join(dir, "wal-p-bak.db"),
      localMachine: "laptop",
    }),
  ).toThrow(/Missing registry table agents/);
  expect(snapshotFileIsolated(closedWal)).toEqual(walBefore);

  // Tampered, truncated, missing-meta, wrong-checksum backups are refused without creating destination.
  const badBackup = path.join(dir, "tampered.db");
  const badReceipt = backupRegistry(copyFile, badBackup, { now: START });
  const bytes = Buffer.from(readFileSync(badBackup));
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
  writeFileSync(badBackup, bytes);
  const outBad = path.join(dir, "out-bad.db");
  expect(() => restoreRegistryBackup(badBackup, outBad, { expectedSha256: badReceipt.sha256 })).toThrow(/checksum/i);
  expect(existsSync(outBad)).toBe(false);

  const truncBackup = path.join(dir, "trunc.db");
  backupRegistry(copyFile, truncBackup, { now: START });
  truncateSync(truncBackup, 16);
  expect(() => restoreRegistryBackup(truncBackup, outBad)).toThrow(/size mismatch/i);
  expect(existsSync(outBad)).toBe(false);

  const noMetaBackup = path.join(dir, "nometa.db");
  const noMetaReceipt = backupRegistry(copyFile, noMetaBackup, { now: START });
  unlinkSync(noMetaReceipt.metaFile);
  expect(() => restoreRegistryBackup(noMetaBackup, outBad)).toThrow(/Missing backup metadata/i);
  expect(existsSync(outBad)).toBe(false);

  // Internally consistent mismatched native key pair fails closed while historical fallback passes.
  const tamper = new DatabaseSync(copyFile);
  try {
    tamper.exec(`
      UPDATE hub_agent_keys
         SET local_key = 'codex:wrong-session',
             global_key = 'machine:laptop:codex:wrong-session'
       WHERE agent_id = 'coord';
    `);
  } finally {
    tamper.close();
  }
  expect(() => verifyPersistentMachineRegistryFile(copyFile)).toThrow(/Damaged machine identity mapping/);

  // Live row rewritten to stopped fallback key also fails closed.
  const tamperFallback = new DatabaseSync(copyFile);
  try {
    tamperFallback.exec(`
      UPDATE hub_agent_keys
         SET local_key = 'herdr-stopped:coord',
             global_key = 'machine:laptop:herdr-stopped:coord'
       WHERE agent_id = 'coord';
    `);
  } finally {
    tamperFallback.close();
  }
  expect(() => verifyPersistentMachineRegistryFile(copyFile)).toThrow(/Damaged machine identity mapping/);
});

it("enforces single coordinator and relational link integrity during prepare and in schema triggers", () => {
  const { sourceFile, copyFile, initBackup, dir } = workspace();
  const { wsId, ideaId } = seedSingleMachineRegistry(sourceFile);

  // Replaced coordinator keeping legacy role='coordinator' prepares cleanly.
  const reg = new Registry(sourceFile, { cacheFile: ":memory:" });
  try {
    reg.getDatabase().exec(`
      INSERT INTO agents(id,source,kind,product,agent_session,pane_id,role,created_at,last_seen_at)
        VALUES('old-coord','herdr','codex','codex','old-s','w2:p1','coordinator',1,2);
    `);
    reg.setCoordinator(wsId, "old-coord");
    reg.setCoordinator(wsId, "coord");
  } finally {
    reg.close();
  }

  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });

  // Schema triggers block duplicate coordinator, role conflicts, immutable machine, and coordinator delete.
  const raw = new DatabaseSync(copyFile);
  try {
    expect(() =>
      raw.exec(`INSERT INTO workstreams(id,name,main_agent_id,coordinator_id,created_at) VALUES('ws2','Two',NULL,'coord',10)`),
    ).toThrow(/UNIQUE constraint failed: workstreams.coordinator_id/);
    expect(() =>
      raw.prepare("INSERT INTO workstream_threads(agent_id,workstream_id,added_at) VALUES('coord',?,10)").run(wsId),
    ).toThrow(/Coordinator conflicts with workstream thread/);
    expect(() =>
      raw.prepare("INSERT INTO agent_ideas(agent_id,idea_id,by,at) VALUES('coord',?,'user',10)").run(ideaId),
    ).toThrow(/Coordinator conflicts with idea link/);
    expect(() =>
      raw.prepare("INSERT INTO dispatch_workers(agent_id,workstream_id,started_at,last_task_at) VALUES('coord',?,10,10)").run(wsId),
    ).toThrow(/Coordinator conflicts with active dispatch worker/);
    expect(() => raw.exec("UPDATE agents SET machine='hub' WHERE id='coord'")).toThrow(/Immutable agent machine/);
    expect(() => raw.exec("DELETE FROM agents WHERE id='coord'")).toThrow(/Cannot delete bound coordinator/);
  } finally {
    raw.close();
  }

  // Corrupt source (parent cycle) refuses prepare and leaves zero output files.
  const badSrc = path.join(dir, "cycle-src.db");
  seedSingleMachineRegistry(badSrc);
  const badRaw = new DatabaseSync(badSrc);
  badRaw.exec("UPDATE agents SET parent_id='worker' WHERE id='coord'");
  badRaw.close();
  const badCopy = path.join(dir, "cycle-copy.db");
  const badBak = path.join(dir, "cycle-bak.db");
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile: badSrc, targetFile: badCopy, backupFile: badBak, localMachine: "laptop" }),
  ).toThrow(/Cycle detected in agents.parent_id/);
  expect(existsSync(badCopy)).toBe(false);
  expect(existsSync(badBak)).toBe(false);
  expect(existsSync(badBak + ".meta.json")).toBe(false);
});

it("exercises the Part A operator CLI end-to-end with isolated HOME and synthetic temp files", () => {
  const { home, sourceFile, copyFile, initBackup, snapBackup, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);
  const cli = path.resolve(import.meta.dirname, "..", "scripts", "hub-machine-registry.ts");
  const env = { ...process.env, HOME: home };
  const runCli = (args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" }));

  const prepared = runCli(["prepare", sourceFile, copyFile, initBackup, "laptop"]);
  expect(prepared.migratedAgents).toBe(4);

  const verifiedCopy = runCli(["verify", copyFile]);
  expect(verifiedCopy).toMatchObject({ kind: "persistent-machine", localMachine: "laptop", agents: 4, coordinators: 1 });

  const backed = runCli(["backup", copyFile, snapBackup]);
  expect(backed.kind).toBe("persistent-machine");
  expect(runCli(["verify", snapBackup, "--backup"]).sha256).toBe(backed.sha256);

  // Restore to a NEW destination succeeds; restoring over an existing destination is refused.
  const restoredFile = path.join(dir, "cli-restored.db");
  const restored = runCli(["restore", snapBackup, restoredFile, "--sha256", backed.sha256]);
  expect(restored.sha256).toBe(backed.sha256);
  expect(runCli(["verify", restoredFile])).toEqual(verifiedCopy);
  expect(() => execFileSync(process.execPath, [cli, "restore", snapBackup, restoredFile], { env, stdio: "pipe" })).toThrow();

  // Report sync is intentionally not part of Part A.
  expect(() => execFileSync(process.execPath, [cli, "sync", "--opt-in", initBackup, copyFile, "laptop"], { env, stdio: "pipe" })).toThrow();

  // Verify logicalStateDigest matches between prepared copy and restored copy.
  const db1 = new DatabaseSync(copyFile, { readOnly: true });
  const db2 = new DatabaseSync(restoredFile, { readOnly: true });
  try {
    expect(logicalStateDigest(db1)).toBe(logicalStateDigest(db2));
  } finally {
    db1.close();
    db2.close();
  }
});

it("refuses opening a persistent machine-scoped copy with legacy Registry without mutating it while preserving normal legacy DBs", () => {
  const { sourceFile, copyFile, initBackup, dir } = workspace();
  const { wsId } = seedSingleMachineRegistry(sourceFile);

  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile: initBackup,
    localMachine: "laptop",
    now: START,
  });

  // 1. Legacy Registry refuses the prepared persistent copy with zero writes, zero sidecars, and no transcripts.db.
  const copyBefore = snapshotFileIsolated(copyFile);
  expect(copyBefore.wal).toBe(false);
  expect(copyBefore.shm).toBe(false);
  expect(() => new Registry(copyFile)).toThrow(/Persistent machine-scoped registry/);
  expect(snapshotFileIsolated(copyFile)).toEqual(copyBefore);
  expect(existsSync(path.join(dir, "transcripts.db"))).toBe(false);

  // Also refuses via a symlink to the persistent copy without mutating the target.
  const copyLink = path.join(dir, "link-to-copy.db");
  symlinkSync(copyFile, copyLink);
  expect(() => new Registry(copyLink)).toThrow(/Persistent machine-scoped registry/);
  expect(snapshotFileIsolated(copyFile)).toEqual(copyBefore);

  // Also refuses a closed WAL-mode persistent copy without creating -wal/-shm sidecars.
  const walCopy = path.join(dir, "wal-copy.db");
  const walBak = path.join(dir, "wal-copy-bak.db");
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: walCopy,
    backupFile: walBak,
    localMachine: "laptop",
    now: START,
  });
  const switchWal = new DatabaseSync(walCopy);
  switchWal.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);");
  switchWal.close();
  const walCopyBefore = snapshotFileIsolated(walCopy);
  expect(walCopyBefore.wal).toBe(false);
  expect(walCopyBefore.shm).toBe(false);
  expect(() => new Registry(walCopy)).toThrow(/Persistent machine-scoped registry/);
  expect(snapshotFileIsolated(walCopy)).toEqual(walCopyBefore);

  // 2. Normal legacy single-machine DBs (existing on disk, brand-new path, and :memory:) continue to work normally.
  const legacyExisting = new Registry(sourceFile, { cacheFile: ":memory:" });
  try {
    expect(legacyExisting.getWorkstream(wsId)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });
    expect(legacyExisting.liveByPane("w1:p1")?.id).toBe("coord");
  } finally {
    legacyExisting.close();
  }

  const brandNewLegacy = path.join(dir, "brand-new-legacy.db");
  const legacyFresh = new Registry(brandNewLegacy, { cacheFile: ":memory:" });
  try {
    const ws = legacyFresh.createWorkstream("LegacyFresh", null, START);
    expect(legacyFresh.getWorkstream(ws.id)?.name).toBe("LegacyFresh");
  } finally {
    legacyFresh.close();
  }

  const legacyMem = new Registry(":memory:");
  try {
    const ws = legacyMem.createWorkstream("LegacyMem", null, START);
    expect(legacyMem.getWorkstream(ws.id)?.name).toBe("LegacyMem");
  } finally {
    legacyMem.close();
  }
});
