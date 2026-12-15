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
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import {
  BACKUP_DB_FILENAME,
  BACKUP_MANIFEST_FILENAME,
  PERSISTENT_ENFORCEMENT_TRIGGERS,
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

/** Writes a synthetic backup directory + matching manifest for testing verifyBackup directly on mutated DBs. */
function packSyntheticBackupDir(
  dbFile: string,
  outDir: string,
  kind: "single-machine" | "persistent-machine",
  localMachine: string | null = null,
) {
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
        localMachine,
        createdAt: START,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  return { outDir, sha256: digest };
}

function buildSyntheticPersistentFixture(file: string) {
  seedSingleMachineRegistry(file);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    const sourceDigest = logicalStateDigest(db);
    db.exec(`
      CREATE TABLE hub_agent_keys (
        agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        machine TEXT NOT NULL,
        local_key TEXT NOT NULL,
        global_key TEXT UNIQUE NOT NULL,
        UNIQUE(machine, local_key)
      );
      CREATE TABLE hub_identity_origin (
        machine TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        digest TEXT NOT NULL
      );
      INSERT INTO hub_agent_keys VALUES
        ('main','laptop','claude-app:main-1','machine:laptop:claude-app:main-1'),
        ('coord','laptop','codex:sess-a','machine:laptop:codex:sess-a'),
        ('chat','laptop','codex-app:sess-a','machine:laptop:codex-app:sess-a'),
        ('worker','laptop','claude:worker-1','machine:laptop:claude:worker-1');
    `);
    const hash = createHash("sha256");
    for (const entry of db
      .prepare(
        `SELECT a.id,a.source,a.kind,a.product,a.agent_session,a.external_id,a.pane_id,a.ended_at,
          k.machine,k.local_key,k.global_key
         FROM agents a LEFT JOIN hub_agent_keys k ON k.agent_id=a.id ORDER BY a.id`,
      )
      .iterate()) {
      hash.update(JSON.stringify(entry));
    }
    db.prepare("INSERT INTO hub_identity_origin VALUES('laptop', 4, ?)").run(hash.digest("hex"));
    db.exec(`
      ALTER TABLE agents ADD COLUMN machine TEXT;
      UPDATE agents SET machine = 'laptop';
      DROP INDEX IF EXISTS agents_external;
      DROP INDEX IF EXISTS agents_product_session;
      DROP INDEX IF EXISTS agents_pane;
      CREATE INDEX agents_pane ON agents(machine, source, pane_id) WHERE ended_at IS NULL;
      CREATE UNIQUE INDEX agents_external ON agents(machine, source, external_id) WHERE external_id IS NOT NULL;
      CREATE UNIQUE INDEX agents_product_session ON agents(machine, product, agent_session)
        WHERE product IS NOT NULL AND agent_session IS NOT NULL;
      CREATE UNIQUE INDEX workstreams_single_coordinator ON workstreams(coordinator_id) WHERE coordinator_id IS NOT NULL;
      CREATE TABLE hub_report_cursors (
        machine TEXT PRIMARY KEY,
        enrollment TEXT NOT NULL,
        received INTEGER NOT NULL,
        fingerprint TEXT NOT NULL
      );
      CREATE TABLE hub_machine_registry (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        version INTEGER NOT NULL,
        local_machine TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        source_digest TEXT NOT NULL,
        backup_sha256 TEXT NOT NULL
      );
    `);
    for (const trigger of PERSISTENT_ENFORCEMENT_TRIGGERS) {
      db.exec(trigger.sql + ";");
    }
    db.prepare("INSERT INTO hub_machine_registry VALUES(1, 1, 'laptop', ?, ?, ?)").run(
      START,
      sourceDigest,
      "a".repeat(64),
    );
    db.exec("PRAGMA journal_mode = DELETE;");
  } finally {
    db.close();
  }
}

it("backs up SQLite-acquired rollback-journal and active WAL sources, verifies read-only, and allows deleted workstreams with open or closed dispatch rows", async () => {
  const { sourceFile, dir } = workspace();

  // 1. Acquire an offline copy through SQLite VACUUM INTO from an active WAL registry with pending WAL commits.
  const activeSrc = path.join(dir, "active.db");
  const { reg: activeReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  activeReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const ws2 = activeReg!.createWorkstream("UncheckpointedWS", null, START + 10);
  expect(existsSync(activeSrc + "-wal")).toBe(true);
  expect(existsSync(activeSrc + "-shm")).toBe(true);

  const acquiredDir = path.join(dir, "acquired-src");
  mkdirSync(acquiredDir, { mode: 0o700 });
  const acquiredSrc = path.join(acquiredDir, "acquired.db");
  activeReg!.getDatabase().exec(`VACUUM INTO '${acquiredSrc.replaceAll("'", "''")}'`);
  chmodSync(acquiredSrc, 0o644);
  const srcShaBefore = sha256(acquiredSrc);
  expect(readdirSync(acquiredDir)).toEqual(["acquired.db"]);

  const acquiredOut = path.join(dir, "bak-acquired");
  const acquiredReceipt = await backupRegistry(acquiredSrc, acquiredOut, { expectedKind: "single-machine", now: START });
  expect(readdirSync(acquiredDir)).toEqual(["acquired.db"]);
  expect(sha256(acquiredSrc)).toBe(srcShaBefore);
  expect(statSync(acquiredSrc).mode & 0o777).toBe(0o644);
  expect(statSync(acquiredOut).mode & 0o777).toBe(0o700);
  expect(statSync(acquiredReceipt.backupFile).mode & 0o777).toBe(0o600);
  expect(statSync(acquiredReceipt.manifestFile).mode & 0o777).toBe(0o600);
  expect(readdirSync(acquiredOut).sort()).toEqual([BACKUP_MANIFEST_FILENAME, BACKUP_DB_FILENAME]);

  // Verify read-only against separate expectedSha256 leaves directory and hash unchanged and preserves pending WAL commits.
  const verified = verifyBackup(acquiredOut, {
    expectedSha256: acquiredReceipt.sha256,
    expectedKind: "single-machine",
  });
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

  // 2. Direct online backup of active WAL source (both -wal and -shm present) + concurrent write after capture.
  const activeOut = path.join(dir, "bak-active");
  const activeReceipt = await backupRegistry(activeSrc, activeOut, {
    expectedKind: "single-machine",
    now: START + 20,
    afterCapture() {
      activeReg!.createWorkstream("ConcurrentAfterCaptureWS", null, START + 21);
    },
  });
  expect(verifyBackup(activeOut, { expectedSha256: activeReceipt.sha256 })).toEqual(activeReceipt);
  const checkActive = new DatabaseSync(activeReceipt.backupFile, { readOnly: true });
  try {
    const names = (checkActive.prepare("SELECT name FROM workstreams ORDER BY name").all() as { name: string }[]).map(
      (r) => r.name,
    );
    expect(names).toEqual(["Synthetic", "UncheckpointedWS"]);
    expect(ws2.name).toBe("UncheckpointedWS");
  } finally {
    checkActive.close();
  }

  // 3. Normal Registry.deleteWorkstream leaves both open (closed_at IS NULL) and closed dispatch_workers rows.
  seedSingleMachineRegistry(sourceFile);
  const histReg = new Registry(sourceFile, { cacheFile: ":memory:" });
  const openWs = histReg.createWorkstream("DeletedBeforeCloseWS", null, START + 30);
  const closedWs = histReg.createWorkstream("DeletedAfterCloseWS", null, START + 31);
  histReg.getDatabase().exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,created_at,last_seen_at) VALUES
      ('w-open','herdr','codex','codex','open-s','w9:p8',1,2),
      ('w-hist','herdr','codex','codex','hist-s','w9:p9',1,2);
  `);
  histReg.markDispatched("w-open", openWs.id, "still running", "open", START + 32);
  histReg.deleteWorkstream(openWs.id);
  histReg.markDispatched("w-hist", closedWs.id, "done", "hist", START + 33);
  histReg.closeDispatched("w-hist", START + 34);
  histReg.deleteWorkstream(closedWs.id);
  histReg.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;");
  histReg.close();

  const histOut = path.join(dir, "bak-hist");
  const histReceipt = await backupRegistry(sourceFile, histOut, { now: START + 40 });
  expect(verifyBackup(histOut, { expectedSha256: histReceipt.sha256 })).toEqual(histReceipt);
});

it("refuses bare WAL-mode copies with pending WAL commits, existing paths, and retains incomplete output on failure without manifest", async () => {
  const { sourceFile, dir } = workspace();
  seedSingleMachineRegistry(sourceFile);

  // Main-file-only copy of an active WAL database with pending WAL commits must fail closed without creating output.
  const walLive = path.join(dir, "wal-pending.db");
  const { reg: walReg } = seedSingleMachineRegistry(walLive, { keepOpen: true });
  walReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  walReg!.createWorkstream("PendingInWalOnly", null, START + 1);
  const bareMainCopy = path.join(dir, "bare-main-copy.db");
  copyFileSync(walLive, bareMainCopy);
  const bareCopySha = sha256(bareMainCopy);
  const bareOut = path.join(dir, "bak-bare-wal");
  await expect(backupRegistry(bareMainCopy, bareOut)).rejects.toThrow(/bare WAL-mode source/i);
  expect(existsSync(bareOut)).toBe(false);
  expect(existsSync(bareMainCopy + "-wal")).toBe(false);
  expect(existsSync(bareMainCopy + "-shm")).toBe(false);
  expect(sha256(bareMainCopy)).toBe(bareCopySha);

  // Even a cleanly closed bare WAL-mode file (not switched out of WAL or acquired via VACUUM INTO) is refused.
  const closedBareWal = path.join(dir, "closed-bare-wal.db");
  seedSingleMachineRegistry(closedBareWal, { journalMode: "WAL" });
  await expect(backupRegistry(closedBareWal, path.join(dir, "bak-closed-bare"))).rejects.toThrow(/bare WAL-mode source/i);

  // Existing directory, existing file, dangling symlink, and missing parent are all refused.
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

  // Failure during backup retains incomplete output directory without manifest.json (no destructive deletes).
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
});

it("rejects live paths including exact AM_REGISTRY trailing whitespace, symlinked parent traversal, hard links, sidecar names, and detached journals", async () => {
  const { liveDir, liveFile, sourceFile, dir } = workspace();
  seedSingleMachineRegistry(liveFile);
  seedSingleMachineRegistry(sourceFile);

  // Live ~/.config/agent-manager/registry.db, case variant, and symlinked parent traversal.
  await expect(backupRegistry(liveFile, path.join(dir, "b1"))).rejects.toThrow(/live registry/i);
  const caseLive = path.join(liveDir, "REGISTRY.DB");
  await expect(backupRegistry(caseLive, path.join(dir, "b2"))).rejects.toThrow(/live registry/i);

  // Parent traversal through symlinked directory pointing to liveDir (literal '..' without lexical collapse).
  const subDir = path.join(liveDir, "sub");
  mkdirSync(subDir, { mode: 0o700 });
  const symToSub = path.join(dir, "sym-to-sub");
  symlinkSync(subDir, symToSub);
  const traversedLive = `${symToSub}/../registry.db`;
  await expect(backupRegistry(traversedLive, path.join(dir, "b3"))).rejects.toThrow(/live registry/i);

  // Destination inside symlinked parent pointing to live path.
  await expect(backupRegistry(sourceFile, `${symToSub}/../registry.db`)).rejects.toThrow(/live registry/i);

  // Exact AM_REGISTRY including trailing whitespace.
  const wsLive = path.join(dir, "exact-live.db ");
  seedSingleMachineRegistry(wsLive);
  process.env.AM_REGISTRY = wsLive;
  await expect(backupRegistry(wsLive, path.join(dir, "b4"))).rejects.toThrow(/live registry/i);
  await expect(backupRegistry(path.join(dir, "EXACT-LIVE.DB "), path.join(dir, "b5"))).rejects.toThrow(/live registry/i);

  // Ambiguous AM_REGISTRY URI or missing HOME fails closed.
  process.env.AM_REGISTRY = "file:/tmp/something.db";
  await expect(backupRegistry(sourceFile, path.join(dir, "b6"))).rejects.toThrow(/Ambiguous AM_REGISTRY/i);
  delete process.env.AM_REGISTRY;

  const savedHome = process.env.HOME;
  delete process.env.HOME;
  await expect(backupRegistry(sourceFile, path.join(dir, "b7"))).rejects.toThrow(/Cannot determine live registry path/i);
  process.env.HOME = savedHome;

  // Hard-linked active WAL source (nlink > 1) rejected.
  const activeSrc = path.join(dir, "hl-active.db");
  const { reg: hlReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  hlReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  hlReg!.createWorkstream("UncheckpointedHL", null, START + 1);
  const aliasSrc = path.join(dir, "hl-alias.db");
  linkSync(activeSrc, aliasSrc);
  await expect(backupRegistry(aliasSrc, path.join(dir, "b8"))).rejects.toThrow(/hard-linked/i);
  await expect(backupRegistry(activeSrc, path.join(dir, "b9"))).rejects.toThrow(/hard-linked/i);

  // Unsafe detached journals: detached -wal without -shm, orphaned -shm without -wal, hot -journal.
  const detachedWal = path.join(dir, "detached-wal.db");
  copyFileSync(activeSrc, detachedWal);
  copyFileSync(activeSrc + "-wal", detachedWal + "-wal");
  await expect(backupRegistry(detachedWal, path.join(dir, "b10"))).rejects.toThrow(/detached WAL\/SHM/i);
  expect(existsSync(detachedWal + "-shm")).toBe(false);

  const orphanShm = path.join(dir, "orphan-shm.db");
  copyFileSync(activeSrc, orphanShm);
  copyFileSync(activeSrc + "-shm", orphanShm + "-shm");
  await expect(backupRegistry(orphanShm, path.join(dir, "b11"))).rejects.toThrow(/detached WAL\/SHM/i);

  const hotJournal = path.join(dir, "hot-journal.db");
  seedSingleMachineRegistry(hotJournal);
  const jDb = new DatabaseSync(hotJournal);
  jDb.exec("PRAGMA journal_mode = DELETE;");
  jDb.close();
  writeFileSync(hotJournal + "-journal", Buffer.from("synthetic-hot-journal"), { mode: 0o600 });
  await expect(backupRegistry(hotJournal, path.join(dir, "b12"))).rejects.toThrow(/hot rollback journal/i);

  // Broken symlink at a sidecar path is rejected without following.
  const brokenWalSrc = path.join(dir, "broken-sidecar.db");
  seedSingleMachineRegistry(brokenWalSrc);
  symlinkSync(path.join(dir, "missing-target"), brokenWalSrc + "-wal");
  await expect(backupRegistry(brokenWalSrc, path.join(dir, "b12b"))).rejects.toThrow(/symlink/i);

  // Sidecar basenames rejected for source and destination.
  await expect(backupRegistry(sourceFile, path.join(dir, "other.db-wal"))).rejects.toThrow(/sidecar filename/i);

  // Valid backup designated by AM_REGISTRY is refused by verifyBackup.
  const okOut = path.join(dir, "ok-bak");
  const okReceipt = await backupRegistry(sourceFile, okOut, { now: START });
  process.env.AM_REGISTRY = okReceipt.backupFile;
  expect(() => verifyBackup(okOut, { expectedSha256: okReceipt.sha256 })).toThrow(/live registry/i);
  process.env.AM_REGISTRY = okReceipt.manifestFile;
  expect(() => verifyBackup(okOut, { expectedSha256: okReceipt.sha256 })).toThrow(/live registry/i);
  delete process.env.AM_REGISTRY;
});

it("verifies durable stores, upsert/unique/FK constraints, exact index predicates, exact persistent triggers, origin digest with cursors, native keys, and expected hash", async () => {
  const { dir } = workspace();

  // 1. Missing messages.error column (which Registry.logMessage writes) fails backup without writing manifest.json.
  const missingColSrc = path.join(dir, "missing-col.db");
  seedSingleMachineRegistry(missingColSrc);
  const mc = new DatabaseSync(missingColSrc);
  mc.exec("ALTER TABLE messages DROP COLUMN error;");
  mc.close();
  const mcOut = path.join(dir, "bak-missing-col");
  await expect(backupRegistry(missingColSrc, mcOut)).rejects.toThrow(/Missing messages\.error column/);
  expect(existsSync(path.join(mcOut, BACKUP_MANIFEST_FILENAME))).toBe(false);

  // 2. Dropped durable store table (todos) fails both backup and verifyBackup.
  const droppedTodosSrc = path.join(dir, "dropped-todos.db");
  seedSingleMachineRegistry(droppedTodosSrc);
  const dt = new DatabaseSync(droppedTodosSrc);
  dt.exec("DROP TABLE todos;");
  dt.close();
  await expect(backupRegistry(droppedTodosSrc, path.join(dir, "bak-dropped-todos"))).rejects.toThrow(
    /Missing registry table todos/,
  );
  const packedDroppedTodos = packSyntheticBackupDir(
    droppedTodosSrc,
    path.join(dir, "verify-dropped-todos"),
    "single-machine",
  );
  expect(() =>
    verifyBackup(packedDroppedTodos.outDir, { expectedSha256: packedDroppedTodos.sha256 }),
  ).toThrow(/Missing registry table todos/);

  // 3. Missing upsert primary key constraint on agent_ideas (columns intact) fails both backup and verifyBackup.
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
  const packedNoPk = packSyntheticBackupDir(noPkSrc, path.join(dir, "verify-no-pk"), "single-machine");
  expect(() => verifyBackup(packedNoPk.outDir, { expectedSha256: packedNoPk.sha256 })).toThrow(
    /Missing or mismatched primary key on agent_ideas/,
  );

  // 4. Changed index predicate on agents_external (extra AND ended_at IS NULL) fails both backup and verifyBackup.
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
  const packedExtraPred = packSyntheticBackupDir(extraPredSrc, path.join(dir, "verify-extra-pred"), "single-machine");
  expect(() => verifyBackup(packedExtraPred.outDir, { expectedSha256: packedExtraPred.sha256 })).toThrow(
    /Unexpected predicate on index agents_external/,
  );

  // 5. Valid persistent-machine fixture with all 14 canonical v1 triggers passes backup and verifyBackup.
  const persSrc = path.join(dir, "pers.db");
  buildSyntheticPersistentFixture(persSrc);
  const persOut = path.join(dir, "bak-pers");
  const persReceipt = await backupRegistry(persSrc, persOut, { expectedKind: "persistent-machine", now: START });
  expect(verifyBackup(persOut, { expectedSha256: persReceipt.sha256, expectedKind: "persistent-machine" })).toEqual(
    persReceipt,
  );

  // Wrong expectedSha256 or tampered backup file fails verifyBackup.
  expect(() => verifyBackup(persOut, { expectedSha256: "0".repeat(64) })).toThrow(/does not match expected hash/i);
  const tamperedDir = path.join(dir, "tampered-dir");
  mkdirSync(tamperedDir, { mode: 0o700 });
  copyFileSync(persReceipt.backupFile, path.join(tamperedDir, BACKUP_DB_FILENAME));
  copyFileSync(persReceipt.manifestFile, path.join(tamperedDir, BACKUP_MANIFEST_FILENAME));
  const rawBytes = Buffer.from(readFileSync(path.join(tamperedDir, BACKUP_DB_FILENAME)));
  rawBytes[rawBytes.length - 1] = rawBytes[rawBytes.length - 1]! ^ 0xff;
  writeFileSync(path.join(tamperedDir, BACKUP_DB_FILENAME), rawBytes);
  expect(() => verifyBackup(tamperedDir, { expectedSha256: persReceipt.sha256 })).toThrow(/SHA-256 mismatch/i);

  // 6. Dropping an enforcement trigger fails backup before issuing manifest.json.
  const noTrigSrc = path.join(dir, "no-trig.db");
  buildSyntheticPersistentFixture(noTrigSrc);
  const nt = new DatabaseSync(noTrigSrc);
  nt.exec("DROP TRIGGER require_immutable_agent_machine;");
  nt.close();
  const ntOut = path.join(dir, "bak-no-trig");
  await expect(backupRegistry(noTrigSrc, ntOut)).rejects.toThrow(
    /Missing required enforcement trigger require_immutable_agent_machine/,
  );
  expect(existsSync(path.join(ntOut, BACKUP_MANIFEST_FILENAME))).toBe(false);

  // 7. Weakened trigger condition (keeps expected fragments but disables enforcement via AND 1 = 0) fails both backup and verifyBackup.
  const weakTrigSrc = path.join(dir, "weak-trig.db");
  buildSyntheticPersistentFixture(weakTrigSrc);
  const wt = new DatabaseSync(weakTrigSrc);
  wt.exec(`
    DROP TRIGGER require_machine_insert;
    CREATE TRIGGER require_machine_insert BEFORE INSERT ON agents
      WHEN (NEW.machine IS NULL OR NEW.machine = '') AND 1 = 0
      BEGIN SELECT RAISE(ABORT, 'Missing machine'); END;
  `);
  wt.close();
  await expect(backupRegistry(weakTrigSrc, path.join(dir, "bak-weak-trig"))).rejects.toThrow(
    /Invalid enforcement trigger definition for require_machine_insert/,
  );
  const packedWeakTrig = packSyntheticBackupDir(
    weakTrigSrc,
    path.join(dir, "verify-weak-trig"),
    "persistent-machine",
    "laptop",
  );
  expect(() => verifyBackup(packedWeakTrig.outDir, { expectedSha256: packedWeakTrig.sha256 })).toThrow(
    /Invalid enforcement trigger definition for require_machine_insert/,
  );

  // 8. Persistent fixture with an offline report cursor still enforces hub_identity_origin digest unconditionally.
  const cursorOkSrc = path.join(dir, "cursor-ok.db");
  buildSyntheticPersistentFixture(cursorOkSrc);
  const cok = new DatabaseSync(cursorOkSrc);
  cok.prepare("INSERT INTO hub_report_cursors(machine, enrollment, received, fingerprint) VALUES(?, ?, ?, ?)").run(
    "home",
    "b".repeat(64),
    START - 60_000,
    "c".repeat(64),
  );
  cok.close();
  const cursorOkOut = path.join(dir, "bak-cursor-ok");
  const cursorOkReceipt = await backupRegistry(cursorOkSrc, cursorOkOut, {
    expectedKind: "persistent-machine",
    now: START,
  });
  expect(verifyBackup(cursorOkOut, { expectedSha256: cursorOkReceipt.sha256 })).toEqual(cursorOkReceipt);

  const cursorBadDigestSrc = path.join(dir, "cursor-bad-digest.db");
  copyFileSync(cursorOkSrc, cursorBadDigestSrc);
  const cbd = new DatabaseSync(cursorBadDigestSrc);
  cbd.prepare("UPDATE hub_identity_origin SET digest = ? WHERE machine = 'laptop'").run("d".repeat(64));
  cbd.close();
  await expect(backupRegistry(cursorBadDigestSrc, path.join(dir, "bak-cursor-bad"))).rejects.toThrow(
    /Origin mapping count or digest mismatch/,
  );
  const packedCursorBad = packSyntheticBackupDir(
    cursorBadDigestSrc,
    path.join(dir, "verify-cursor-bad"),
    "persistent-machine",
    "laptop",
  );
  expect(() => verifyBackup(packedCursorBad.outDir, { expectedSha256: packedCursorBad.sha256 })).toThrow(
    /Origin mapping count or digest mismatch/,
  );

  // 9. Mismatched internally consistent native key fails closed.
  const badKeySrc = path.join(dir, "bad-key.db");
  buildSyntheticPersistentFixture(badKeySrc);
  const bk = new DatabaseSync(badKeySrc);
  bk.exec(`
    UPDATE hub_agent_keys
       SET local_key = 'codex:wrong-session',
           global_key = 'machine:laptop:codex:wrong-session'
     WHERE agent_id = 'coord';
  `);
  bk.close();
  await expect(backupRegistry(badKeySrc, path.join(dir, "bak-bad-key"))).rejects.toThrow(
    /Damaged machine identity mapping/,
  );

  // 10. Missing index predicate fails closed.
  const badIdxSrc = path.join(dir, "bad-idx.db");
  buildSyntheticPersistentFixture(badIdxSrc);
  const bi = new DatabaseSync(badIdxSrc);
  bi.exec(
    "DROP INDEX workstreams_single_coordinator; CREATE UNIQUE INDEX workstreams_single_coordinator ON workstreams(coordinator_id);",
  );
  bi.close();
  await expect(backupRegistry(badIdxSrc, path.join(dir, "bak-bad-idx"))).rejects.toThrow(
    /Unexpected partial index flag on workstreams_single_coordinator|Unexpected predicate on index workstreams_single_coordinator/,
  );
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

  const verified = runCli(["verify", outDir, "--sha256", receipt.sha256, "--kind", "single-machine"]);
  expect(verified).toEqual(receipt);

  // verify without --sha256 or with wrong hash fails; backup to existing dir fails.
  expect(() => execFileSync(process.execPath, [cli, "verify", outDir], { env, stdio: "pipe" })).toThrow();
  expect(() =>
    execFileSync(process.execPath, [cli, "verify", outDir, "--sha256", "0".repeat(64)], { env, stdio: "pipe" }),
  ).toThrow();
  expect(() => execFileSync(process.execPath, [cli, "backup", sourceFile, outDir], { env, stdio: "pipe" })).toThrow();
});
