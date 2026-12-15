import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import {
  BACKUP_DB_FILENAME,
  BACKUP_MANIFEST_FILENAME,
  backupRegistry,
  logicalStateDigest,
  verifyBackup,
} from "../server/registryBackup.ts";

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
  const root = mkdtempSync(path.join(tmpdir(), "am5bv-"));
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
    liveDir,
    liveFile: path.join(liveDir, "registry.db"),
    dir,
    sourceFile: path.join(dir, "src.db"),
  };
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function seedSingleMachineRegistry(
  file: string,
  options: { keepOpen?: boolean; journalMode?: "DELETE" | "WAL" } = {},
) {
  const keepOpen = options.keepOpen ?? false;
  const journalMode = options.journalMode ?? (keepOpen ? "WAL" : "DELETE");
  const reg = new Registry(file, { cacheFile: ":memory:" });
  const db = reg.getDatabase();
  db.exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('main','claude-app','claude','claude-app',NULL,NULL,'main-1',1,2),
      ('coord','herdr','codex','codex','sess-a','w1:p1',NULL,1,2),
      ('chat','codex-app','codex',NULL,NULL,NULL,'sess-a',1,2),
      ('worker','herdr','claude','claude','worker-1','w1:p3',NULL,1,2);
    UPDATE agents SET parent_id='coord' WHERE id='worker';
    INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome,error) VALUES
      ('main','chat','synthetic queued mail',3,'am','queued',NULL),
      ('coord','worker','synthetic dispatch',4,'am','submitted',NULL);
  `);
  const ws = reg.createWorkstream("Synthetic", "main", 3);
  reg.setCoordinator(ws.id, "coord");
  const idea = reg.addIdea(ws.id, "Backup", "", "user", false, 4);
  reg.setAgentIdea("chat", idea.id, "user", 5);
  reg.setAgentIdea("worker", idea.id, "coord", 6, "impl");
  reg.markDispatched("worker", ws.id, "synthetic task", "impl", 6);
  if (keepOpen) {
    cleanups.push(() => reg.close());
    return { reg, wsId: ws.id, ideaId: idea.id };
  }
  if (journalMode === "DELETE") {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
  }
  reg.close();
  return { reg: undefined, wsId: ws.id, ideaId: idea.id };
}

function closeAsRollbackJournal(reg: Registry) {
  reg.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
  reg.close();
}

/** Writes a synthetic backup directory + matching manifest for testing verifyBackup directly on mutated DBs. */
function packSyntheticBackupDir(dbFile: string, outDir: string, kind = "single-machine") {
  mkdirSync(outDir, { mode: 0o700 });
  const backupFile = path.join(outDir, BACKUP_DB_FILENAME);
  copyFileSync(dbFile, backupFile);
  chmodSync(backupFile, 0o600);
  const db = new DatabaseSync(backupFile, { readOnly: true });
  let stateDigest: string;
  try {
    stateDigest = logicalStateDigest(db);
  } finally {
    db.close();
  }
  const digest = sha256(backupFile);
  const size = statSync(backupFile).size;
  writeFileSync(
    path.join(outDir, BACKUP_MANIFEST_FILENAME),
    JSON.stringify(
      {
        version: 1,
        file: BACKUP_DB_FILENAME,
        kind,
        sha256: digest,
        stateDigest,
        size,
        createdAt: START,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  return { outDir, sha256: digest };
}

function acquireViaVacuumInto(umaskOctal: string, sourceDb: string, destDir: string, destDb: string) {
  const script = [
    'const { DatabaseSync } = require("node:sqlite");',
    "const db = new DatabaseSync(process.argv[1], { readOnly: true });",
    'try { db.exec("VACUUM INTO \'" + process.argv[2].replaceAll("\'", "\'\'") + "\'"); }',
    "finally { db.close(); }",
  ].join(" ");
  execFileSync(
    "sh",
    ["-c", 'umask "$1" && mkdir -m 0700 "$2" && exec "$3" -e "$4" "$5" "$6"', "_", umaskOctal, destDir, process.execPath, script, sourceDb, destDb],
    { stdio: "pipe" },
  );
}

it("backs up a private SQLite VACUUM INTO rollback-journal copy created under umask 077 and rejects non-private inputs", async () => {
  const { dir } = workspace();
  const activeSrc = path.join(dir, "active.db");
  const { reg: activeReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  activeReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  activeReg!.createWorkstream("UncheckpointedWS", null, START + 10);
  expect(existsSync(activeSrc + "-wal")).toBe(true);
  expect(existsSync(activeSrc + "-shm")).toBe(true);

  // Acquire through SQLite under umask 077 inside a new 0700 directory so the
  // intermediate copy is mode 0600 from creation (never 0644 even briefly).
  const acquiredDir = path.join(dir, "acquired-src");
  const acquiredSrc = path.join(acquiredDir, "acquired.db");
  acquireViaVacuumInto("077", activeSrc, acquiredDir, acquiredSrc);
  expect(statSync(acquiredDir).mode & 0o777).toBe(0o700);
  expect(statSync(acquiredSrc).mode & 0o777).toBe(0o600);
  expect(readdirSync(acquiredDir)).toEqual(["acquired.db"]);
  const srcShaBefore = sha256(acquiredSrc);

  const acquiredOut = path.join(dir, "bak-acquired");
  const acquiredReceipt = await backupRegistry(acquiredSrc, acquiredOut, { now: START });
  expect(readdirSync(acquiredDir)).toEqual(["acquired.db"]);
  expect(sha256(acquiredSrc)).toBe(srcShaBefore);
  expect(statSync(acquiredSrc).mode & 0o777).toBe(0o600);
  expect(statSync(acquiredOut).mode & 0o777).toBe(0o700);
  expect(statSync(acquiredReceipt.backupFile).mode & 0o777).toBe(0o600);
  expect(statSync(acquiredReceipt.manifestFile).mode & 0o777).toBe(0o600);
  expect(readdirSync(acquiredOut).sort()).toEqual([BACKUP_MANIFEST_FILENAME, BACKUP_DB_FILENAME]);

  const verified = verifyBackup(acquiredOut, { expectedSha256: acquiredReceipt.sha256 });
  expect(verified).toEqual(acquiredReceipt);
  expect(readdirSync(acquiredOut).sort()).toEqual([BACKUP_MANIFEST_FILENAME, BACKUP_DB_FILENAME]);
  expect(sha256(acquiredReceipt.backupFile)).toBe(acquiredReceipt.sha256);

  const checkAcquired = new DatabaseSync(acquiredReceipt.backupFile, { readOnly: true });
  try {
    const names = (checkAcquired.prepare("SELECT name FROM workstreams ORDER BY name").all() as { name: string }[]).map(
      (r) => r.name,
    );
    expect(names).toEqual(["Synthetic", "UncheckpointedWS"]);
  } finally {
    checkAcquired.close();
  }

  // Read-only private (0400) source is accepted and left unmodified.
  chmodSync(acquiredSrc, 0o400);
  const roOut = path.join(dir, "bak-ro");
  const roReceipt = await backupRegistry(acquiredSrc, roOut, { now: START + 1 });
  expect(statSync(acquiredSrc).mode & 0o777).toBe(0o400);
  expect(sha256(acquiredSrc)).toBe(srcShaBefore);
  expect(verifyBackup(roOut, { expectedSha256: roReceipt.sha256 })).toEqual(roReceipt);
  chmodSync(acquiredSrc, 0o600);

  // Acquiring under umask 022 produces a 0644 intermediate file, which backupRegistry must refuse.
  const leakyDir = path.join(dir, "leaky-acquire");
  const leakySrc = path.join(leakyDir, "leaky.db");
  acquireViaVacuumInto("022", activeSrc, leakyDir, leakySrc);
  expect(statSync(leakySrc).mode & 0o777).toBe(0o644);
  const leakyOut = path.join(dir, "bak-leaky");
  await expect(backupRegistry(leakySrc, leakyOut)).rejects.toThrow(/non-private source registry/i);
  expect(existsSync(leakyOut)).toBe(false);

  // Non-private parent directory (0755) is refused even when the file itself is 0600.
  const openDir = path.join(dir, "open-parent");
  mkdirSync(openDir, { mode: 0o755 });
  chmodSync(openDir, 0o755);
  const openParentSrc = path.join(openDir, "src.db");
  copyFileSync(acquiredSrc, openParentSrc);
  chmodSync(openParentSrc, 0o600);
  const openParentOut = path.join(dir, "bak-open-parent");
  await expect(backupRegistry(openParentSrc, openParentOut)).rejects.toThrow(
    /non-private source registry parent directory/i,
  );
  expect(existsSync(openParentOut)).toBe(false);

  // verifyBackup also refuses non-private backup files or directories.
  chmodSync(acquiredReceipt.backupFile, 0o644);
  expect(() => verifyBackup(acquiredOut, { expectedSha256: acquiredReceipt.sha256 })).toThrow(
    /non-private backup file/i,
  );
  chmodSync(acquiredReceipt.backupFile, 0o600);
  chmodSync(acquiredOut, 0o755);
  expect(() => verifyBackup(acquiredOut, { expectedSha256: acquiredReceipt.sha256 })).toThrow(
    /non-private backup directory/i,
  );
  chmodSync(acquiredOut, 0o700);
});

it("refuses all WAL-mode sources including active WAL and copied main files with empty or corrupt sidecars", async () => {
  const { dir } = workspace();
  const activeSrc = path.join(dir, "active-wal.db");
  const { reg: activeReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  activeReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  activeReg!.createWorkstream("UncheckpointedWS", null, START + 10);
  expect(existsSync(activeSrc + "-wal")).toBe(true);
  expect(existsSync(activeSrc + "-shm")).toBe(true);

  // Active WAL source with real -wal/-shm pair is refused.
  const activeOut = path.join(dir, "bak-active-wal");
  await expect(backupRegistry(activeSrc, activeOut)).rejects.toThrow(/SQLite sidecar|WAL-mode/i);
  expect(existsSync(activeOut)).toBe(false);

  // Copied main file from a two-workstream WAL database paired with empty regular -wal/-shm
  // sidecars must be refused rather than silently falling back to the checkpointed main file.
  const emptySidecarsDir = path.join(dir, "empty-sidecars");
  mkdirSync(emptySidecarsDir, { mode: 0o700 });
  const mainWithEmptySidecars = path.join(emptySidecarsDir, "copied-main.db");
  copyFileSync(activeSrc, mainWithEmptySidecars);
  chmodSync(mainWithEmptySidecars, 0o600);
  writeFileSync(mainWithEmptySidecars + "-wal", Buffer.alloc(0), { mode: 0o600 });
  writeFileSync(mainWithEmptySidecars + "-shm", Buffer.alloc(0), { mode: 0o600 });
  const mainShaBefore = sha256(mainWithEmptySidecars);
  const emptyOut = path.join(dir, "bak-empty-sidecars");
  await expect(backupRegistry(mainWithEmptySidecars, emptyOut)).rejects.toThrow(/SQLite sidecar|WAL-mode/i);
  expect(existsSync(emptyOut)).toBe(false);
  expect(sha256(mainWithEmptySidecars)).toBe(mainShaBefore);

  // Copied main file with unusable/corrupt -wal and -shm sidecars is also refused.
  const corruptSidecarsDir = path.join(dir, "corrupt-sidecars");
  mkdirSync(corruptSidecarsDir, { mode: 0o700 });
  const mainWithCorruptSidecars = path.join(corruptSidecarsDir, "copied-main.db");
  copyFileSync(activeSrc, mainWithCorruptSidecars);
  chmodSync(mainWithCorruptSidecars, 0o600);
  writeFileSync(mainWithCorruptSidecars + "-wal", Buffer.from("not-a-valid-wal-header"), { mode: 0o600 });
  writeFileSync(mainWithCorruptSidecars + "-shm", Buffer.from("not-a-valid-shm-index"), { mode: 0o600 });
  const corruptOut = path.join(dir, "bak-corrupt-sidecars");
  await expect(backupRegistry(mainWithCorruptSidecars, corruptOut)).rejects.toThrow(/SQLite sidecar|WAL-mode/i);
  expect(existsSync(corruptOut)).toBe(false);
});

it("pins source and backup fds so replacing the file or parent directory fails closed without reading attacker data", async () => {
  const { dir } = workspace();

  // Create a distinct replacement registry with a recognizable workstream name.
  const attackerDir = path.join(dir, "attacker-src");
  mkdirSync(attackerDir, { mode: 0o700 });
  const attackerFile = path.join(attackerDir, "attacker.db");
  seedSingleMachineRegistry(attackerFile);
  const attackerReg = new Registry(attackerFile, { cacheFile: ":memory:" });
  attackerReg.createWorkstream("AttackerReplacedWS", null, START + 99);
  closeAsRollbackJournal(attackerReg);

  // 1. Replace source file after validation/pinning and before SQLite opens.
  const swapFileDir = path.join(dir, "swap-file-src");
  mkdirSync(swapFileDir, { mode: 0o700 });
  const swapSource = path.join(swapFileDir, "src.db");
  seedSingleMachineRegistry(swapSource);
  const stagedReplacement = path.join(swapFileDir, "staged-replacement.db");
  copyFileSync(attackerFile, stagedReplacement);
  chmodSync(stagedReplacement, 0o600);

  const swapFileOut = path.join(dir, "bak-swap-file");
  await expect(
    backupRegistry(swapSource, swapFileOut, {
      now: START + 100,
      beforeSourceOpen() {
        renameSync(stagedReplacement, swapSource);
      },
    }),
  ).rejects.toThrow(/changed or was replaced/i);
  expect(existsSync(path.join(swapFileOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  // Even the partial backup file captured before the post-capture check must contain ONLY
  // the original pinned inode's data, never the replacement registry.
  const partialFileDb = new DatabaseSync(path.join(swapFileOut, BACKUP_DB_FILENAME), { readOnly: true });
  try {
    const names = (partialFileDb.prepare("SELECT name FROM workstreams ORDER BY name").all() as { name: string }[]).map(
      (r) => r.name,
    );
    expect(names).toEqual(["Synthetic"]);
  } finally {
    partialFileDb.close();
  }

  // 2. Replace the source's containing directory after validation/pinning and before SQLite opens.
  const swapParentDir = path.join(dir, "swap-parent-src");
  mkdirSync(swapParentDir, { mode: 0o700 });
  const swapParentSource = path.join(swapParentDir, "src.db");
  seedSingleMachineRegistry(swapParentSource);
  const replacementParentDir = path.join(dir, "replacement-parent-src");
  mkdirSync(replacementParentDir, { mode: 0o700 });
  copyFileSync(attackerFile, path.join(replacementParentDir, "src.db"));
  chmodSync(path.join(replacementParentDir, "src.db"), 0o600);

  const swapParentOut = path.join(dir, "bak-swap-parent");
  await expect(
    backupRegistry(swapParentSource, swapParentOut, {
      now: START + 101,
      beforeSourceOpen() {
        renameSync(swapParentDir, path.join(dir, "swap-parent-old"));
        renameSync(replacementParentDir, swapParentDir);
      },
    }),
  ).rejects.toThrow(/parent directory changed/i);
  expect(existsSync(path.join(swapParentOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  const partialParentDb = new DatabaseSync(path.join(swapParentOut, BACKUP_DB_FILENAME), { readOnly: true });
  try {
    const names = (
      partialParentDb.prepare("SELECT name FROM workstreams ORDER BY name").all() as { name: string }[]
    ).map((r) => r.name);
    expect(names).toEqual(["Synthetic"]);
  } finally {
    partialParentDb.close();
  }

  // 3. Replace registry.backup.db during verifyBackup after hashing and before SQLite opens.
  const verifySrc = path.join(dir, "verify-swap-src.db");
  seedSingleMachineRegistry(verifySrc);
  const verifyOut = path.join(dir, "bak-verify-swap");
  const receipt = await backupRegistry(verifySrc, verifyOut, { now: START + 102 });
  const verifySwappedStage = path.join(dir, "verify-staged.db");
  copyFileSync(attackerFile, verifySwappedStage);
  chmodSync(verifySwappedStage, 0o600);
  expect(() =>
    verifyBackup(verifyOut, {
      expectedSha256: receipt.sha256,
      beforeDbOpen() {
        renameSync(verifySwappedStage, receipt.backupFile);
      },
    }),
  ).toThrow(/changed or was replaced/i);
});

it("backs up a Registry-produced database where a coordinator links a workstream B thread to a workstream A idea", async () => {
  const { sourceFile, dir } = workspace();
  const { wsId: wsA, ideaId: ideaA } = seedSingleMachineRegistry(sourceFile);
  const reg = new Registry(sourceFile, { cacheFile: ":memory:" });
  reg.getDatabase().exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,created_at,last_seen_at)
      VALUES('thread-b','herdr','codex','codex','tb-s','w4:p1',1,2);
  `);
  const wsB = reg.createWorkstream("WorkstreamB", "thread-b", START + 1);
  expect(wsB.id).not.toBe(wsA);
  // Coordinator links a thread belonging to workstream B onto an idea in workstream A.
  reg.setAgentIdea("thread-b", ideaA, "coord", START + 2);
  closeAsRollbackJournal(reg);

  const outDir = path.join(dir, "bak-coord-cross-ws");
  const receipt = await backupRegistry(sourceFile, outDir, { now: START + 3 });
  expect(verifyBackup(outDir, { expectedSha256: receipt.sha256 })).toEqual(receipt);
});

it("backs up a Registry-produced database where an agent linked to a workstream A idea is later added as a thread of workstream B", async () => {
  const { sourceFile, dir } = workspace();
  const { ideaId: ideaA } = seedSingleMachineRegistry(sourceFile);
  const reg = new Registry(sourceFile, { cacheFile: ":memory:" });
  reg.getDatabase().exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,created_at,last_seen_at)
      VALUES('linked-then-moved','herdr','claude','claude','ltm-s','w4:p2',1,2);
  `);
  reg.setAgentIdea("linked-then-moved", ideaA, "coord", START + 1);
  const wsB = reg.createWorkstream("WorkstreamB", null, START + 2);
  reg.addThread(wsB.id, "linked-then-moved", START + 3);
  closeAsRollbackJournal(reg);

  const outDir = path.join(dir, "bak-idea-then-thread");
  const receipt = await backupRegistry(sourceFile, outDir, { now: START + 4 });
  expect(verifyBackup(outDir, { expectedSha256: receipt.sha256 })).toEqual(receipt);
});

it("backs up a Registry-produced database where a workstream Main agent is marked dispatched", async () => {
  const { sourceFile, dir } = workspace();
  const { wsId } = seedSingleMachineRegistry(sourceFile);
  const reg = new Registry(sourceFile, { cacheFile: ":memory:" });
  // Registry.markDispatched has no membership guard against a workstream's Main agent.
  reg.markDispatched("main", wsId, "main-dispatched", "task on main", START + 1);
  closeAsRollbackJournal(reg);

  const outDir = path.join(dir, "bak-main-dispatched");
  const receipt = await backupRegistry(sourceFile, outDir, { now: START + 2 });
  expect(verifyBackup(outDir, { expectedSha256: receipt.sha256 })).toEqual(receipt);
});

it("backs up a Registry-produced database after deleteWorkstream leaves open/closed dispatch rows and markDispatched then setCoordinator", async () => {
  const { sourceFile, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);
  const histReg = new Registry(sourceFile, { cacheFile: ":memory:" });
  const openWs = histReg.createWorkstream("DeletedBeforeCloseWS", null, START + 30);
  const closedWs = histReg.createWorkstream("DeletedAfterCloseWS", null, START + 31);
  const promotedWs = histReg.createWorkstream("PromotedCoordWS", null, START + 32);
  histReg.getDatabase().exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,created_at,last_seen_at) VALUES
      ('w-open','herdr','codex','codex','open-s','w9:p8',1,2),
      ('w-hist','herdr','codex','codex','hist-s','w9:p9',1,2),
      ('w-coord','herdr','codex','codex','coord-s','w9:p7',1,2);
  `);
  histReg.markDispatched("w-open", openWs.id, "still running", "open", START + 33);
  histReg.deleteWorkstream(openWs.id);
  histReg.markDispatched("w-hist", closedWs.id, "done", "hist", START + 34);
  histReg.closeDispatched("w-hist", START + 35);
  histReg.deleteWorkstream(closedWs.id);
  histReg.markDispatched("w-coord", promotedWs.id, "worker-label", "worker task", START + 36);
  histReg.setCoordinator(promotedWs.id, "w-coord");
  closeAsRollbackJournal(histReg);

  const histOut = path.join(dir, "bak-hist");
  const histReceipt = await backupRegistry(sourceFile, histOut, { now: START + 40 });
  expect(verifyBackup(histOut, { expectedSha256: histReceipt.sha256 })).toEqual(histReceipt);
});

it("refuses bare WAL-mode copies with pending WAL commits and cleanly closed bare WAL files", async () => {
  const { dir } = workspace();
  const walLive = path.join(dir, "wal-pending.db");
  const { reg: walReg } = seedSingleMachineRegistry(walLive, { keepOpen: true });
  walReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  walReg!.createWorkstream("PendingInWalOnly", null, START + 1);
  const bareMainCopy = path.join(dir, "bare-main-copy.db");
  copyFileSync(walLive, bareMainCopy);
  chmodSync(bareMainCopy, 0o600);
  const bareCopySha = sha256(bareMainCopy);
  const bareOut = path.join(dir, "bak-bare-wal");
  await expect(backupRegistry(bareMainCopy, bareOut)).rejects.toThrow(/WAL-mode source/i);
  expect(existsSync(bareOut)).toBe(false);
  expect(existsSync(bareMainCopy + "-wal")).toBe(false);
  expect(existsSync(bareMainCopy + "-shm")).toBe(false);
  expect(sha256(bareMainCopy)).toBe(bareCopySha);

  const closedBareWal = path.join(dir, "closed-bare-wal.db");
  seedSingleMachineRegistry(closedBareWal, { journalMode: "WAL" });
  await expect(backupRegistry(closedBareWal, path.join(dir, "bak-closed-bare"))).rejects.toThrow(/WAL-mode source/i);
});

it("refuses existing destination paths, dangling symlinks, missing parent, and retains incomplete output on failure without manifest", async () => {
  const { sourceFile, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);

  const existingDir = path.join(dir, "existing-dir");
  mkdirSync(existingDir, { mode: 0o700 });
  await expect(backupRegistry(sourceFile, existingDir)).rejects.toThrow(/already exists/i);

  const existingFile = path.join(dir, "existing-file");
  writeFileSync(existingFile, "keep\n", { mode: 0o600 });
  await expect(backupRegistry(sourceFile, existingFile)).rejects.toThrow(/already exists/i);
  expect(readFileSync(existingFile, "utf8")).toBe("keep\n");

  const danglingLink = path.join(dir, "dangling-link");
  symlinkSync(path.join(dir, "nonexistent-target"), danglingLink);
  await expect(backupRegistry(sourceFile, danglingLink)).rejects.toThrow(/symlink/i);

  await expect(backupRegistry(sourceFile, path.join(dir, "missing-parent", "bak"))).rejects.toThrow(
    /Parent directory.*does not exist/i,
  );

  const incompleteOut = path.join(dir, "bak-incomplete");
  await expect(
    backupRegistry(sourceFile, incompleteOut, {
      afterCapture() {
        throw new Error("simulated failure after capture");
      },
    }),
  ).rejects.toThrow("simulated failure after capture");
  expect(existsSync(incompleteOut)).toBe(true);
  expect(existsSync(path.join(incompleteOut, BACKUP_DB_FILENAME))).toBe(true);
  expect(existsSync(path.join(incompleteOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  expect(() => verifyBackup(incompleteOut, { expectedSha256: "0".repeat(64) })).toThrow(/incomplete/i);

  // Partial write failure during manifest creation returns no receipt and leaves a truncated
  // manifest that verifyBackup rejects as corrupted (never silently treated as complete).
  const partialManifestOut = path.join(dir, "bak-partial-manifest");
  await expect(
    backupRegistry(sourceFile, partialManifestOut, {
      now: START + 5,
      writeManifest(fd, payload) {
        writeSync(fd, payload, 0, Math.min(24, payload.length));
        throw Object.assign(new Error("simulated ENOSPC during manifest write"), { code: "ENOSPC" });
      },
    }),
  ).rejects.toThrow("simulated ENOSPC during manifest write");
  const partialManifestPath = path.join(partialManifestOut, BACKUP_MANIFEST_FILENAME);
  expect(existsSync(partialManifestPath)).toBe(true);
  expect(statSync(partialManifestPath).mode & 0o777).toBe(0o600);
  const partialDbSha = sha256(path.join(partialManifestOut, BACKUP_DB_FILENAME));
  expect(() => verifyBackup(partialManifestOut, { expectedSha256: partialDbSha })).toThrow(/Corrupted backup manifest/i);

  // Sync failure after writing manifest bytes still fails backupRegistry without returning a receipt.
  const syncFailOut = path.join(dir, "bak-manifest-sync-fail");
  await expect(
    backupRegistry(sourceFile, syncFailOut, {
      now: START + 6,
      syncManifest() {
        throw Object.assign(new Error("simulated EIO during manifest fsync"), { code: "EIO" });
      },
    }),
  ).rejects.toThrow("simulated EIO during manifest fsync");
  expect(existsSync(path.join(syncFailOut, BACKUP_DB_FILENAME))).toBe(true);
  expect(existsSync(path.join(syncFailOut, BACKUP_MANIFEST_FILENAME))).toBe(true);
});

it("rejects live paths, exact AM_REGISTRY trailing whitespace, symlinked parent traversal, hard links, sidecar names, and detached/hot journals", async () => {
  const { liveDir, liveFile, sourceFile, dir } = workspace();
  seedSingleMachineRegistry(liveFile);
  seedSingleMachineRegistry(sourceFile);

  await expect(backupRegistry(liveFile, path.join(dir, "b1"))).rejects.toThrow(/live registry/i);
  // Exercise case-insensitive alias where supported, or create a distinct synthetic case-variant
  // file on case-sensitive filesystems so the live-path guard is tested on an existing file.
  const caseLive = path.join(liveDir, "REGISTRY.DB");
  if (!existsSync(caseLive)) seedSingleMachineRegistry(caseLive);
  await expect(backupRegistry(caseLive, path.join(dir, "b2"))).rejects.toThrow(/live registry/i);

  const subDir = path.join(liveDir, "sub");
  mkdirSync(subDir, { mode: 0o700 });
  const symToSub = path.join(dir, "sym-to-sub");
  symlinkSync(subDir, symToSub);
  const traversedLive = `${symToSub}/../registry.db`;
  await expect(backupRegistry(traversedLive, path.join(dir, "b3"))).rejects.toThrow(/live registry/i);
  await expect(backupRegistry(sourceFile, `${symToSub}/../registry.db`)).rejects.toThrow(/live registry/i);

  const wsLive = path.join(dir, "exact-live.db ");
  seedSingleMachineRegistry(wsLive);
  process.env.AM_REGISTRY = wsLive;
  await expect(backupRegistry(wsLive, path.join(dir, "b4"))).rejects.toThrow(/live registry/i);
  const wsLiveCase = path.join(dir, "EXACT-LIVE.DB ");
  if (!existsSync(wsLiveCase)) seedSingleMachineRegistry(wsLiveCase);
  await expect(backupRegistry(wsLiveCase, path.join(dir, "b5"))).rejects.toThrow(/live registry/i);

  // Also test an existing synthetic file whose path differs only in case from AM_REGISTRY
  // when AM_REGISTRY itself points to a non-existent case spelling (works identically on
  // both case-sensitive and case-insensitive volumes).
  const distinctCaseFile = path.join(dir, "case-guard-target.db");
  seedSingleMachineRegistry(distinctCaseFile);
  process.env.AM_REGISTRY = path.join(dir, "CASE-GUARD-TARGET.DB");
  await expect(backupRegistry(distinctCaseFile, path.join(dir, "b5b"))).rejects.toThrow(/live registry/i);

  process.env.AM_REGISTRY = "file:/tmp/something.db";
  await expect(backupRegistry(sourceFile, path.join(dir, "b6"))).rejects.toThrow(/Ambiguous AM_REGISTRY/i);
  delete process.env.AM_REGISTRY;

  const savedHome = process.env.HOME;
  delete process.env.HOME;
  await expect(backupRegistry(sourceFile, path.join(dir, "b7"))).rejects.toThrow(/Cannot determine live registry path/i);
  process.env.HOME = savedHome;

  const hlSrc = path.join(dir, "hl-rollback.db");
  seedSingleMachineRegistry(hlSrc);
  const aliasSrc = path.join(dir, "hl-alias.db");
  linkSync(hlSrc, aliasSrc);
  await expect(backupRegistry(aliasSrc, path.join(dir, "b8"))).rejects.toThrow(/hard-linked/i);
  await expect(backupRegistry(hlSrc, path.join(dir, "b9"))).rejects.toThrow(/hard-linked/i);

  const activeSrc = path.join(dir, "wal-sidecar-src.db");
  const { reg: walSidecarReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  walSidecarReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  walSidecarReg!.createWorkstream("UncheckpointedSidecar", null, START + 1);

  const detachedWal = path.join(dir, "detached-wal.db");
  copyFileSync(activeSrc, detachedWal);
  chmodSync(detachedWal, 0o600);
  copyFileSync(activeSrc + "-wal", detachedWal + "-wal");
  chmodSync(detachedWal + "-wal", 0o600);
  await expect(backupRegistry(detachedWal, path.join(dir, "b10"))).rejects.toThrow(/SQLite sidecar/i);
  expect(existsSync(detachedWal + "-shm")).toBe(false);

  const orphanShm = path.join(dir, "orphan-shm.db");
  copyFileSync(activeSrc, orphanShm);
  chmodSync(orphanShm, 0o600);
  copyFileSync(activeSrc + "-shm", orphanShm + "-shm");
  chmodSync(orphanShm + "-shm", 0o600);
  await expect(backupRegistry(orphanShm, path.join(dir, "b11"))).rejects.toThrow(/SQLite sidecar/i);

  const hotJournal = path.join(dir, "hot-journal.db");
  seedSingleMachineRegistry(hotJournal);
  writeFileSync(hotJournal + "-journal", Buffer.from("synthetic-hot-journal"), { mode: 0o600 });
  await expect(backupRegistry(hotJournal, path.join(dir, "b12"))).rejects.toThrow(/hot rollback journal/i);

  const rollbackWithWal = path.join(dir, "rollback-with-wal.db");
  seedSingleMachineRegistry(rollbackWithWal);
  writeFileSync(rollbackWithWal + "-wal", Buffer.alloc(0), { mode: 0o600 });
  await expect(backupRegistry(rollbackWithWal, path.join(dir, "b12a"))).rejects.toThrow(/SQLite sidecar/i);

  const brokenWalSrc = path.join(dir, "broken-sidecar.db");
  seedSingleMachineRegistry(brokenWalSrc);
  symlinkSync(path.join(dir, "missing-target"), brokenWalSrc + "-wal");
  await expect(backupRegistry(brokenWalSrc, path.join(dir, "b12b"))).rejects.toThrow(/symlink/i);

  await expect(backupRegistry(sourceFile, path.join(dir, "other.db-wal"))).rejects.toThrow(/sidecar filename/i);

  const okOut = path.join(dir, "ok-bak");
  const okReceipt = await backupRegistry(sourceFile, okOut, { now: START });
  process.env.AM_REGISTRY = okReceipt.backupFile;
  expect(() => verifyBackup(okOut, { expectedSha256: okReceipt.sha256 })).toThrow(/live registry/i);
  process.env.AM_REGISTRY = okReceipt.manifestFile;
  expect(() => verifyBackup(okOut, { expectedSha256: okReceipt.sha256 })).toThrow(/live registry/i);
  delete process.env.AM_REGISTRY;
});

it("rejects missing required column (messages.error) and dropped durable table (todos)", async () => {
  const { dir } = workspace();

  const missingColSrc = path.join(dir, "missing-col.db");
  seedSingleMachineRegistry(missingColSrc);
  const mc = new DatabaseSync(missingColSrc);
  mc.exec("ALTER TABLE messages DROP COLUMN error;");
  mc.close();
  const mcOut = path.join(dir, "bak-missing-col");
  await expect(backupRegistry(missingColSrc, mcOut)).rejects.toThrow(/Missing messages\.error column/);
  expect(existsSync(path.join(mcOut, BACKUP_MANIFEST_FILENAME))).toBe(false);

  const droppedTodosSrc = path.join(dir, "dropped-todos.db");
  seedSingleMachineRegistry(droppedTodosSrc);
  const dt = new DatabaseSync(droppedTodosSrc);
  dt.exec("DROP TABLE todos;");
  dt.close();
  await expect(backupRegistry(droppedTodosSrc, path.join(dir, "bak-dropped-todos"))).rejects.toThrow(
    /Missing registry table todos/,
  );
  const packedDroppedTodos = packSyntheticBackupDir(droppedTodosSrc, path.join(dir, "verify-dropped-todos"));
  expect(() => verifyBackup(packedDroppedTodos.outDir, { expectedSha256: packedDroppedTodos.sha256 })).toThrow(
    /Missing registry table todos/,
  );
});

it("rejects missing upsert primary key (agent_ideas) and wrong-type rowid primary key (messages.id TEXT PRIMARY KEY)", async () => {
  const { dir } = workspace();

  const noPkSrc = path.join(dir, "no-pk-agent-ideas.db");
  seedSingleMachineRegistry(noPkSrc);
  const npk = new DatabaseSync(noPkSrc);
  npk.exec(`
    CREATE TABLE agent_ideas_nopk (
      agent_id text,
      idea_id text not null,
      by text not null,
      at integer not null,
      label text
    );
    INSERT INTO agent_ideas_nopk SELECT agent_id, idea_id, by, at, label FROM agent_ideas;
    DROP TABLE agent_ideas;
    ALTER TABLE agent_ideas_nopk RENAME TO agent_ideas;
  `);
  expect(() =>
    npk.prepare(
      "INSERT INTO agent_ideas (agent_id, idea_id, by, at, label) VALUES ('chat', 'x', 'u', 1, NULL) ON CONFLICT(agent_id) DO UPDATE SET idea_id = excluded.idea_id",
    ),
  ).toThrow(/ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint/i);
  npk.close();
  await expect(backupRegistry(noPkSrc, path.join(dir, "bak-no-pk"))).rejects.toThrow(
    /Missing or mismatched primary key on agent_ideas/,
  );
  const packedNoPk = packSyntheticBackupDir(noPkSrc, path.join(dir, "verify-no-pk"));
  expect(() => verifyBackup(packedNoPk.outDir, { expectedSha256: packedNoPk.sha256 })).toThrow(
    /Missing or mismatched primary key on agent_ideas/,
  );

  const textMsgPkSrc = path.join(dir, "text-msg-pk.db");
  seedSingleMachineRegistry(textMsgPkSrc);
  const tmpk = new DatabaseSync(textMsgPkSrc);
  tmpk.exec(`
    CREATE TABLE messages_textpk (
      id text primary key,
      from_agent_id text,
      to_agent_id text not null,
      text text not null,
      sent_at integer not null,
      via text not null,
      outcome text not null,
      error text,
      read_at integer
    );
    INSERT INTO messages_textpk SELECT CAST(id AS TEXT), from_agent_id, to_agent_id, text, sent_at, via, outcome, error, read_at FROM messages;
    DROP TABLE messages;
    ALTER TABLE messages_textpk RENAME TO messages;
    CREATE INDEX messages_to ON messages(to_agent_id, sent_at);
  `);
  tmpk
    .prepare(
      "INSERT INTO messages (from_agent_id, to_agent_id, text, sent_at, via, outcome, error) VALUES (NULL, 'chat', 'x', 9, 'am', 'queued', NULL)",
    )
    .run();
  expect(tmpk.prepare("SELECT id FROM messages WHERE text = 'x'").get()).toEqual({ id: null });
  tmpk.exec("DELETE FROM messages WHERE text = 'x';");
  tmpk.close();
  const textMsgPkOut = path.join(dir, "bak-text-msg-pk");
  await expect(backupRegistry(textMsgPkSrc, textMsgPkOut)).rejects.toThrow(
    /Expected INTEGER PRIMARY KEY rowid alias on messages\.id/,
  );
  expect(existsSync(path.join(textMsgPkOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  const packedTextMsgPk = packSyntheticBackupDir(textMsgPkSrc, path.join(dir, "verify-text-msg-pk"));
  expect(() => verifyBackup(packedTextMsgPk.outDir, { expectedSha256: packedTextMsgPk.sha256 })).toThrow(
    /Expected INTEGER PRIMARY KEY rowid alias on messages\.id/,
  );
});

it("rejects changed index predicate, altered index collation/sort order, wrong expectedSha256, and tampered backup", async () => {
  const { dir } = workspace();

  const extraPredSrc = path.join(dir, "extra-pred-idx.db");
  seedSingleMachineRegistry(extraPredSrc);
  const ep = new DatabaseSync(extraPredSrc);
  ep.exec(`
    DROP INDEX agents_external;
    CREATE UNIQUE INDEX agents_external ON agents(source, external_id)
      WHERE external_id IS NOT NULL AND ended_at IS NULL;
  `);
  ep.close();
  await expect(backupRegistry(extraPredSrc, path.join(dir, "bak-extra-pred"))).rejects.toThrow(
    /Unexpected predicate on index agents_external/,
  );
  const packedExtraPred = packSyntheticBackupDir(extraPredSrc, path.join(dir, "verify-extra-pred"));
  expect(() => verifyBackup(packedExtraPred.outDir, { expectedSha256: packedExtraPred.sha256 })).toThrow(
    /Unexpected predicate on index agents_external/,
  );

  // Altered key collation (COLLATE NOCASE) breaks case-sensitive external_id uniqueness.
  const nocaseIdxSrc = path.join(dir, "nocase-idx.db");
  seedSingleMachineRegistry(nocaseIdxSrc);
  const nci = new DatabaseSync(nocaseIdxSrc);
  nci.exec(`
    DROP INDEX agents_external;
    CREATE UNIQUE INDEX agents_external ON agents(source, external_id COLLATE NOCASE)
      WHERE external_id IS NOT NULL;
  `);
  // Confirm the mutated index actually rejects a case-variant external_id ('MAIN-1' vs 'main-1').
  expect(() =>
    nci.exec(
      "INSERT INTO agents(id,source,kind,external_id,created_at,last_seen_at) VALUES ('main-upper','claude-app','claude','MAIN-1',1,2);",
    ),
  ).toThrow(/UNIQUE constraint failed/i);
  nci.close();
  const nocaseOut = path.join(dir, "bak-nocase-idx");
  await expect(backupRegistry(nocaseIdxSrc, nocaseOut)).rejects.toThrow(/Unexpected collation on index agents_external/);
  expect(existsSync(path.join(nocaseOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  const packedNocase = packSyntheticBackupDir(nocaseIdxSrc, path.join(dir, "verify-nocase-idx"));
  expect(() => verifyBackup(packedNocase.outDir, { expectedSha256: packedNocase.sha256 })).toThrow(
    /Unexpected collation on index agents_external/,
  );

  // Altered key sort order (DESC) on a validated index must also be rejected.
  const descIdxSrc = path.join(dir, "desc-idx.db");
  seedSingleMachineRegistry(descIdxSrc);
  const di = new DatabaseSync(descIdxSrc);
  di.exec(`
    DROP INDEX agents_external;
    CREATE UNIQUE INDEX agents_external ON agents(source, external_id DESC)
      WHERE external_id IS NOT NULL;
  `);
  di.close();
  await expect(backupRegistry(descIdxSrc, path.join(dir, "bak-desc-idx"))).rejects.toThrow(
    /Unexpected sort order on index agents_external/,
  );
  const packedDesc = packSyntheticBackupDir(descIdxSrc, path.join(dir, "verify-desc-idx"));
  expect(() => verifyBackup(packedDesc.outDir, { expectedSha256: packedDesc.sha256 })).toThrow(
    /Unexpected sort order on index agents_external/,
  );

  // Altered collation on a table UNIQUE constraint index is also rejected.
  const nocaseUniqueSrc = path.join(dir, "nocase-unique.db");
  seedSingleMachineRegistry(nocaseUniqueSrc);
  const ncu = new DatabaseSync(nocaseUniqueSrc);
  ncu.exec(`
    CREATE TABLE phone_credentials_nocase (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      last_used_at INTEGER,
      allow_sensitive_details INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO phone_credentials_nocase SELECT * FROM phone_credentials;
    DROP TABLE phone_credentials;
    ALTER TABLE phone_credentials_nocase RENAME TO phone_credentials;
  `);
  ncu.close();
  await expect(backupRegistry(nocaseUniqueSrc, path.join(dir, "bak-nocase-unique"))).rejects.toThrow(
    /Missing unique constraint \(token_hash\) on phone_credentials/,
  );
  const packedNocaseUnique = packSyntheticBackupDir(nocaseUniqueSrc, path.join(dir, "verify-nocase-unique"));
  expect(() => verifyBackup(packedNocaseUnique.outDir, { expectedSha256: packedNocaseUnique.sha256 })).toThrow(
    /Missing unique constraint \(token_hash\) on phone_credentials/,
  );

  const validSrc = path.join(dir, "valid-hash.db");
  seedSingleMachineRegistry(validSrc);
  const validOut = path.join(dir, "bak-valid-hash");
  const validReceipt = await backupRegistry(validSrc, validOut, { now: START });
  expect(() => verifyBackup(validOut, { expectedSha256: "0".repeat(64) })).toThrow(/does not match expected hash/i);
  const tamperedDir = path.join(dir, "tampered-dir");
  mkdirSync(tamperedDir, { mode: 0o700 });
  copyFileSync(validReceipt.backupFile, path.join(tamperedDir, BACKUP_DB_FILENAME));
  copyFileSync(validReceipt.manifestFile, path.join(tamperedDir, BACKUP_MANIFEST_FILENAME));
  const rawBytes = Buffer.from(readFileSync(path.join(tamperedDir, BACKUP_DB_FILENAME)));
  rawBytes[rawBytes.length - 1] = rawBytes[rawBytes.length - 1]! ^ 0xff;
  writeFileSync(path.join(tamperedDir, BACKUP_DB_FILENAME), rawBytes);
  expect(() => verifyBackup(tamperedDir, { expectedSha256: validReceipt.sha256 })).toThrow(/SHA-256 mismatch/i);
});

it("rejects machine-scoped column and table markers independently including mixed/uppercase identifiers and persistent manifests", async () => {
  const { dir } = workspace();

  const colOnlySrc = path.join(dir, "machine-col-only.db");
  seedSingleMachineRegistry(colOnlySrc);
  const mco = new DatabaseSync(colOnlySrc);
  mco.exec("ALTER TABLE agents ADD COLUMN Machine TEXT; UPDATE agents SET Machine = 'laptop';");
  mco.close();
  const colOnlyOut = path.join(dir, "bak-machine-col-only");
  await expect(backupRegistry(colOnlySrc, colOnlyOut)).rejects.toThrow(
    /Refusing persistent or machine-scoped registry/i,
  );
  expect(existsSync(path.join(colOnlyOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  const packedColOnly = packSyntheticBackupDir(colOnlySrc, path.join(dir, "verify-machine-col-only"));
  expect(() => verifyBackup(packedColOnly.outDir, { expectedSha256: packedColOnly.sha256 })).toThrow(
    /Refusing persistent or machine-scoped registry/i,
  );

  const tableOnlySrc = path.join(dir, "hub-table-only.db");
  seedSingleMachineRegistry(tableOnlySrc);
  const hto = new DatabaseSync(tableOnlySrc);
  hto.exec(`
    CREATE TABLE HUB_AGENT_KEYS (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      machine TEXT NOT NULL,
      local_key TEXT NOT NULL,
      global_key TEXT UNIQUE NOT NULL
    );
  `);
  hto.close();
  const tableOnlyOut = path.join(dir, "bak-hub-table-only");
  await expect(backupRegistry(tableOnlySrc, tableOnlyOut)).rejects.toThrow(
    /Refusing persistent or machine-scoped registry/i,
  );
  expect(existsSync(path.join(tableOnlyOut, BACKUP_MANIFEST_FILENAME))).toBe(false);
  const packedTableOnly = packSyntheticBackupDir(tableOnlySrc, path.join(dir, "verify-hub-table-only"));
  expect(() => verifyBackup(packedTableOnly.outDir, { expectedSha256: packedTableOnly.sha256 })).toThrow(
    /Refusing persistent or machine-scoped registry/i,
  );

  const validSrc = path.join(dir, "valid-for-manifest.db");
  seedSingleMachineRegistry(validSrc);
  const packedPersistentManifest = packSyntheticBackupDir(
    validSrc,
    path.join(dir, "verify-persistent-manifest"),
    "persistent-machine",
  );
  expect(() =>
    verifyBackup(packedPersistentManifest.outDir, { expectedSha256: packedPersistentManifest.sha256 }),
  ).toThrow(/Refusing persistent or machine-scoped backup/i);
});

it("exercises the minimal backup and verify CLI end-to-end with isolated HOME", () => {
  const { home, sourceFile, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);
  const cli = path.resolve(import.meta.dirname, "..", "scripts", "hub-registry-backup.ts");
  const env = { ...process.env, HOME: home };
  const runCli = (args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" }));

  const outDir = path.join(dir, "cli-bak");
  const receipt = runCli(["backup", sourceFile, outDir]);
  expect(receipt.kind).toBe("single-machine");
  expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);

  const verified = runCli(["verify", outDir, "--sha256", receipt.sha256]);
  expect(verified).toEqual(receipt);

  expect(() => execFileSync(process.execPath, [cli, "verify", outDir], { env, stdio: "pipe" })).toThrow();
  expect(() =>
    execFileSync(process.execPath, [cli, "verify", outDir, "--sha256", "0".repeat(64)], { env, stdio: "pipe" }),
  ).toThrow();
  expect(() => execFileSync(process.execPath, [cli, "backup", sourceFile, outDir], { env, stdio: "pipe" })).toThrow();
});
