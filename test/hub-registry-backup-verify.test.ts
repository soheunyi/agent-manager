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

it("backs up a SQLite VACUUM INTO rollback-journal copy with pending WAL commits and verifies read-only", async () => {
  const { dir } = workspace();
  const activeSrc = path.join(dir, "active.db");
  const { reg: activeReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  activeReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  activeReg!.createWorkstream("UncheckpointedWS", null, START + 10);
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
  const acquiredReceipt = await backupRegistry(acquiredSrc, acquiredOut, { now: START });
  expect(readdirSync(acquiredDir)).toEqual(["acquired.db"]);
  expect(sha256(acquiredSrc)).toBe(srcShaBefore);
  expect(statSync(acquiredSrc).mode & 0o777).toBe(0o644);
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
});

it("backs up an active WAL source via SQLite online backup API while tolerating concurrent writes after capture", async () => {
  const { dir } = workspace();
  const activeSrc = path.join(dir, "active.db");
  const { reg: activeReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  activeReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const ws2 = activeReg!.createWorkstream("UncheckpointedWS", null, START + 10);

  const activeOut = path.join(dir, "bak-active");
  const activeReceipt = await backupRegistry(activeSrc, activeOut, {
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
  const bareCopySha = sha256(bareMainCopy);
  const bareOut = path.join(dir, "bak-bare-wal");
  await expect(backupRegistry(bareMainCopy, bareOut)).rejects.toThrow(/bare WAL-mode source/i);
  expect(existsSync(bareOut)).toBe(false);
  expect(existsSync(bareMainCopy + "-wal")).toBe(false);
  expect(existsSync(bareMainCopy + "-shm")).toBe(false);
  expect(sha256(bareMainCopy)).toBe(bareCopySha);

  const closedBareWal = path.join(dir, "closed-bare-wal.db");
  seedSingleMachineRegistry(closedBareWal, { journalMode: "WAL" });
  await expect(backupRegistry(closedBareWal, path.join(dir, "bak-closed-bare"))).rejects.toThrow(/bare WAL-mode source/i);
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
});

it("rejects live paths, exact AM_REGISTRY trailing whitespace, symlinked parent traversal, hard links, sidecar names, and detached/hot journals", async () => {
  const { liveDir, liveFile, sourceFile, dir } = workspace();
  seedSingleMachineRegistry(liveFile);
  seedSingleMachineRegistry(sourceFile);

  await expect(backupRegistry(liveFile, path.join(dir, "b1"))).rejects.toThrow(/live registry/i);
  const caseLive = path.join(liveDir, "REGISTRY.DB");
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
  await expect(backupRegistry(path.join(dir, "EXACT-LIVE.DB "), path.join(dir, "b5"))).rejects.toThrow(/live registry/i);

  process.env.AM_REGISTRY = "file:/tmp/something.db";
  await expect(backupRegistry(sourceFile, path.join(dir, "b6"))).rejects.toThrow(/Ambiguous AM_REGISTRY/i);
  delete process.env.AM_REGISTRY;

  const savedHome = process.env.HOME;
  delete process.env.HOME;
  await expect(backupRegistry(sourceFile, path.join(dir, "b7"))).rejects.toThrow(/Cannot determine live registry path/i);
  process.env.HOME = savedHome;

  const activeSrc = path.join(dir, "hl-active.db");
  const { reg: hlReg } = seedSingleMachineRegistry(activeSrc, { keepOpen: true });
  hlReg!.getDatabase().exec("PRAGMA wal_checkpoint(TRUNCATE);");
  hlReg!.createWorkstream("UncheckpointedHL", null, START + 1);
  const aliasSrc = path.join(dir, "hl-alias.db");
  linkSync(activeSrc, aliasSrc);
  await expect(backupRegistry(aliasSrc, path.join(dir, "b8"))).rejects.toThrow(/hard-linked/i);
  await expect(backupRegistry(activeSrc, path.join(dir, "b9"))).rejects.toThrow(/hard-linked/i);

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
  writeFileSync(hotJournal + "-journal", Buffer.from("synthetic-hot-journal"), { mode: 0o600 });
  await expect(backupRegistry(hotJournal, path.join(dir, "b12"))).rejects.toThrow(/hot rollback journal/i);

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

it("rejects changed index predicate, wrong expectedSha256, and tampered backup", async () => {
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
