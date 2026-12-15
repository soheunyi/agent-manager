import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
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
import { HubStore } from "../server/hubStore.ts";
import {
  PersistentMachineRegistry,
  backupRegistry,
  preparePersistentMachineRegistry,
  restoreRegistryBackup,
  syncPersistentRegistryFromDevicesFile,
  verifyPersistentMachineRegistryFile,
} from "../server/persistentMachineRegistry.ts";
import { Registry } from "../server/registry.ts";
import type { HubAgent } from "../shared/hubProtocol.ts";

const START = 1_800_000_000_000;
const PANE: HubAgent = { provider: "codex", session: "sess-a", pane: "w1:p1", revision: "r0", status: "idle" };
const APP: HubAgent = { provider: "codex-app", session: "sess-a", pane: "codex-app:sess-a", revision: "r0", status: "recent" };
const OTHER_PANE: HubAgent = { provider: "claude", session: "sess-b", pane: "w1:p2", revision: "r0", status: "idle" };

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

function isolatedEnv() {
  const root = mkdtempSync(path.join(tmpdir(), "am5-"));
  const home = path.join(root, "home");
  const liveDir = path.join(home, ".config", "agent-manager");
  const offlineDir = path.join(root, "offline");
  mkdirSync(liveDir, { recursive: true, mode: 0o700 });
  mkdirSync(offlineDir, { recursive: true, mode: 0o700 });
  process.env.HOME = home;
  delete process.env.AM_REGISTRY;
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    home,
    liveFile: path.join(liveDir, "registry.db"),
    sourceFile: path.join(offlineDir, "source.db"),
    copyFile: path.join(offlineDir, "machine-registry.db"),
    backupFile: path.join(offlineDir, "source-backup.db"),
    devicesFile: path.join(offlineDir, "devices.db"),
    offlineDir,
  };
}

function seedSingleMachineRegistry(file: string) {
  const reg = new Registry(file, { cacheFile: ":memory:" });
  const db = reg.getDatabase();
  db.exec(`
    INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('main','claude-app','claude','claude-app',NULL,NULL,'main-chat',1,2),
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
  const idea = reg.addIdea(ws.id, "Phase 5", "", "user", false, 4);
  reg.setAgentIdea("chat", idea.id, "user", 5);
  reg.setAgentIdea("worker", idea.id, "coord", 6, "impl");
  db.prepare(
    `INSERT INTO dispatch_workers(agent_id,workstream_id,task,label,started_at,last_task_at)
     VALUES ('worker',?,'synthetic task','impl',6,6)`,
  ).run(ws.id);
  reg.close();
  return { wsId: ws.id, ideaId: idea.id };
}

function sha256(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

it("enforces opt-in default-off and refuses live registry.db, AM_REGISTRY, symlinks and in-place targets", () => {
  const { liveFile, sourceFile, copyFile, backupFile, devicesFile, offlineDir } = isolatedEnv();
  seedSingleMachineRegistry(liveFile);
  seedSingleMachineRegistry(sourceFile);
  const liveSha = sha256(liveFile);

  // Refuses writing copy or backup to live ~/.config/agent-manager/registry.db.
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile, targetFile: liveFile, backupFile, localMachine: "laptop" }),
  ).toThrow(/live registry/i);
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile, targetFile: copyFile, backupFile: liveFile, localMachine: "laptop" }),
  ).toThrow(/live registry/i);
  expect(() => backupRegistry(sourceFile, liveFile)).toThrow(/live registry/i);

  // Refuses in-place mutation where target === source.
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile, targetFile: sourceFile, backupFile, localMachine: "laptop" }),
  ).toThrow(/overlapping|already exists/i);

  // Refuses symlink pointing to live registry.db.
  const liveLink = path.join(offlineDir, "link-to-live.db");
  symlinkSync(liveFile, liveLink);
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile, targetFile: liveLink, backupFile, localMachine: "laptop" }),
  ).toThrow(/symlink/i);

  // Refuses AM_REGISTRY target as well.
  const envTarget = path.join(offlineDir, "env-live.db");
  process.env.AM_REGISTRY = envTarget;
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile, targetFile: envTarget, backupFile, localMachine: "laptop" }),
  ).toThrow(/live registry/i);
  delete process.env.AM_REGISTRY;

  // Valid separate copy preparation succeeds and leaves live & source untouched.
  const prepared = preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });
  expect(prepared.migratedAgents).toBe(4);
  expect(sha256(liveFile)).toBe(liveSha);

  // Refuses live registry path aliases (case-variant, hard link, and -wal/-shm sidecars)
  // across backup, prepare, restore and open without modifying liveFile.
  const caseVariantLive = path.join(path.dirname(liveFile), "REGISTRY.DB");
  const isCaseInsensitiveFs =
    existsSync(caseVariantLive) &&
    statSync(caseVariantLive).dev === statSync(liveFile).dev &&
    statSync(caseVariantLive).ino === statSync(liveFile).ino;
  const hardLinkLive = path.join(offlineDir, "hardlink-to-live.db");
  linkSync(liveFile, hardLinkLive);
  const sidecarWal = liveFile + "-wal";
  const sidecarShm = liveFile + "-shm";
  const caseVariantWal = caseVariantLive + "-WAL";

  const liveAliases = [caseVariantLive, hardLinkLive, sidecarWal, sidecarShm, caseVariantWal];
  for (const [index, alias] of liveAliases.entries()) {
    const tmpBackup = path.join(offlineDir, `alias-bak-${index}.db`);
    const tmpCopy = path.join(offlineDir, `alias-copy-${index}.db`);
    expect(() => backupRegistry(sourceFile, alias)).toThrow(/live registry/i);
    expect(() =>
      preparePersistentMachineRegistry({ sourceFile, targetFile: alias, backupFile: tmpBackup, localMachine: "laptop" }),
    ).toThrow(/live registry/i);
    expect(() =>
      preparePersistentMachineRegistry({ sourceFile, targetFile: tmpCopy, backupFile: alias, localMachine: "laptop" }),
    ).toThrow(/live registry/i);
    expect(() => restoreRegistryBackup(backupFile, alias)).toThrow(/live registry/i);
    expect(() => PersistentMachineRegistry.open(alias, { optIn: true })).toThrow(/live registry/i);
  }
  if (isCaseInsensitiveFs) {
    // Explicitly confirm the case-variant alias resolved to the exact same file on this filesystem.
    expect(statSync(caseVariantLive).ino).toBe(statSync(liveFile).ino);
  }
  expect(sha256(liveFile)).toBe(liveSha);

  // Default off: PersistentMachineRegistry.open refuses without optIn: true.
  expect(() => PersistentMachineRegistry.open(copyFile, { optIn: false })).toThrow(/opt-in/i);
  expect(() => PersistentMachineRegistry.open(liveFile, { optIn: true })).toThrow(/live registry/i);
  expect(() => restoreRegistryBackup(backupFile, liveFile)).toThrow(/live registry/i);

  // HubStore.syncPersistentRegistry refuses non-authentic or closed handles.
  const hub = new HubStore(devicesFile);
  cleanups.push(() => hub.close());
  const tok = hub.enroll("laptop");
  hub.poll(tok, [PANE], [], () => false, START, "laptop");
  expect(() => hub.syncPersistentRegistry({} as PersistentMachineRegistry, "laptop", START)).toThrow(/opt-in/i);
  const handle = PersistentMachineRegistry.open(copyFile, { optIn: true });
  handle.close();
  expect(() => hub.syncPersistentRegistry(handle, "laptop", START)).toThrow(/opt-in/i);
  expect(sha256(liveFile)).toBe(liveSha);
});

it("reconciles colliding multi-machine reports persistently across restarts while preserving coordinator and links", () => {
  const { sourceFile, copyFile, backupFile, devicesFile } = isolatedEnv();
  const { wsId } = seedSingleMachineRegistry(sourceFile);
  const sourceShaBefore = sha256(sourceFile);

  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });
  expect(sha256(sourceFile)).toBe(sourceShaBefore);

  // Process 1: enroll two machines, poll colliding pane & desktop session IDs, reconcile and persist.
  let laptopToken: string;
  let hubToken: string;
  let hubPaneId: string;
  let hubAppId: string;
  {
    const hub = new HubStore(devicesFile);
    const reg = PersistentMachineRegistry.open(copyFile, { optIn: true });
    try {
      laptopToken = hub.enroll("laptop");
      hubToken = hub.enroll("hub");
      hub.poll(
        laptopToken,
        [{ ...PANE, status: "blocked", summary: "private summary", approval: "private approval" }, APP],
        [],
        () => false,
        START,
        "laptop",
      );
      hub.poll(hubToken, [PANE, APP], [], () => false, START, "hub");

      const lapRes = hub.syncPersistentRegistry(reg, "laptop", START);
      const hubRes = hub.syncPersistentRegistry(reg, "hub", START);
      expect(lapRes.agents.map((a) => a.id)).toEqual(["coord", "chat"]);
      expect(hubRes.agents.map((a) => a.key)).toEqual(["machine:hub:codex:sess-a", "machine:hub:codex-app:sess-a"]);
      hubPaneId = hubRes.agents[0]!.id;
      hubAppId = hubRes.agents[1]!.id;
      expect(new Set(["coord", "chat", hubPaneId, hubAppId]).size).toBe(4);
    } finally {
      reg.close();
      hub.close();
    }
  }

  // Process 2 (after restart): verify persisted identities, idempotent replay, and cross-machine stop isolation.
  {
    const hub = new HubStore(devicesFile);
    const reg = PersistentMachineRegistry.open(copyFile, { optIn: true });
    try {
      expect(reg.verify()).toMatchObject({
        kind: "persistent-machine",
        localMachine: "laptop",
        agents: 6,
        workstreams: 1,
        coordinators: 1,
        cursors: 2,
      });
      expect(reg.matchReport("laptop", PANE)).toBe("coord");
      expect(reg.matchReport("hub", PANE)).toBe(hubPaneId);
      expect(reg.matchReport("laptop", APP)).toBe("chat");
      expect(reg.matchReport("hub", APP)).toBe(hubAppId);
      expect(reg.getWorkstream(wsId)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });

      // Idempotent re-sync of the same fresh report after restart adds no duplicate status events.
      const replay = hub.syncPersistentRegistry(reg, "laptop", START + 1000);
      expect(replay.agents.map((a) => a.id)).toEqual(["coord", "chat"]);
      expect(reg.statusHistory("coord")).toHaveLength(1);

      // Private summary/approval text is never retained in the persistent registry.
      const raw = readFileSync(copyFile).toString("latin1");
      expect(raw).not.toMatch(/private summary|private approval|amd_/);

      // Stop hub's w1:p1 and update laptop's coord to working; hub stop must never touch laptop's coord.
      hub.poll(hubToken!, [{ ...PANE, status: "stopped" }], [], () => false, START + 5000, "hub");
      hub.poll(laptopToken!, [{ ...PANE, status: "working" }], [], () => false, START + 5000, "laptop");
      hub.syncPersistentRegistry(reg, "hub", START + 5000);
      hub.syncPersistentRegistry(reg, "laptop", START + 5000);
    } finally {
      reg.close();
      hub.close();
    }
  }

  // Process 3 (second restart): resume hub's stopped worker in a new pane and confirm full history persisted.
  {
    const hub = new HubStore(devicesFile);
    const reg = PersistentMachineRegistry.open(copyFile, { optIn: true });
    try {
      expect(reg.getAgent(hubPaneId!)?.ended_at).toBe(START + 5000);
      expect(reg.getAgent("coord")?.ended_at).toBeNull();
      expect(reg.statusHistory("coord").map((s) => s.status)).toEqual(["blocked", "working"]);

      hub.poll(hubToken!, [{ ...PANE, pane: "w1:p9", status: "idle" }], [], () => false, START + 10000, "hub");
      const resumed = hub.syncPersistentRegistry(reg, "hub", START + 10000);
      expect(resumed.agents[0]?.id).toBe(hubPaneId!);
      expect(reg.getAgent(hubPaneId!)).toMatchObject({ ended_at: null, pane_id: "w1:p9", machine: "hub" });
      expect(reg.statusHistory(hubPaneId!).map((s) => s.status)).toEqual(["idle", "stopped", "idle"]);
      expect(reg.getWorkstream(wsId)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });
    } finally {
      reg.close();
      hub.close();
    }
  }
});

it("refuses stale, out-of-order, conflicting, revoked and replaced enrollment reports across restart", () => {
  const { sourceFile, copyFile, backupFile, devicesFile } = isolatedEnv();
  seedSingleMachineRegistry(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });

  // Process 1: initial fresh sync pins laptop and hub enrollments durably on disk.
  let laptopToken: string;
  let hubToken: string;
  {
    const hub = new HubStore(devicesFile);
    const reg = PersistentMachineRegistry.open(copyFile, { optIn: true });
    try {
      laptopToken = hub.enroll("laptop");
      hubToken = hub.enroll("hub");
      hub.poll(laptopToken, [PANE], [], () => false, START, "laptop");
      hub.poll(hubToken, [PANE], [], () => false, START, "hub");
      hub.syncPersistentRegistry(reg, "laptop", START);
      hub.syncPersistentRegistry(reg, "hub", START);
    } finally {
      reg.close();
      hub.close();
    }
  }

  // Process 2 (after restart): every stale/out-of-order/conflicting/replaced report is refused.
  {
    const hub = new HubStore(devicesFile);
    const reg = PersistentMachineRegistry.open(copyFile, { optIn: true });
    try {
      const digestBefore = reg.stateDigest();

      // Stale report (>= 45s old) is refused without mutating agents or cursors.
      expect(() => hub.syncPersistentRegistry(reg, "laptop", START + 45_000)).toThrow(/Stale device receipt/);
      expect(reg.stateDigest()).toBe(digestBefore);

      // Conflicting payload at the same timestamp is refused.
      hub.poll(laptopToken!, [OTHER_PANE], [], () => false, START, "laptop");
      expect(() => hub.syncPersistentRegistry(reg, "laptop", START + 1000)).toThrow(/Conflicting device receipt/);
      expect(reg.stateDigest()).toBe(digestBefore);

      // Out-of-order older timestamp is refused.
      hub.poll(laptopToken!, [OTHER_PANE], [], () => false, START - 1, "laptop");
      expect(() => hub.syncPersistentRegistry(reg, "laptop", START + 1000)).toThrow(/Out-of-order device receipt/);
      expect(reg.stateDigest()).toBe(digestBefore);

      // Future timestamp ahead of hub clock is refused.
      hub.poll(laptopToken!, [OTHER_PANE], [], () => false, START + 5000, "laptop");
      expect(() => hub.syncPersistentRegistry(reg, "laptop", START + 1000)).toThrow(/Out-of-order device receipt/);
      expect(reg.stateDigest()).toBe(digestBefore);

      // Revoked machine is refused.
      hub.revoke("laptop");
      expect(() => hub.syncPersistentRegistry(reg, "laptop", START + 10_000)).toThrow(/not enrolled/);

      // Re-enrolled machine with a replacement credential is permanently refused across restart.
      const replacementToken = hub.enroll("laptop");
      hub.poll(replacementToken, [PANE], [], () => false, START + 10_000, "laptop");
      expect(() => hub.syncPersistentRegistry(reg, "laptop", START + 10_000)).toThrow(/enrollment changed/);
      expect(reg.stateDigest()).toBe(digestBefore);

      // Meanwhile an unchanged enrollment (hub) recovers cleanly once a fresh report arrives after outage.
      hub.poll(hubToken!, [PANE, OTHER_PANE], [], () => false, START + 60_000, "hub");
      const recovered = hub.syncPersistentRegistry(reg, "hub", START + 60_000);
      expect(recovered.agents).toHaveLength(2);
      expect(reg.getCursor("hub")?.received).toBe(START + 60_000);
    } finally {
      reg.close();
      hub.close();
    }
  }
});

it("keeps local-only Registry readers safe when opening a persistent machine-scoped copy after restart", () => {
  const { sourceFile, copyFile, backupFile, devicesFile } = isolatedEnv();
  const { wsId } = seedSingleMachineRegistry(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });

  const hub = new HubStore(devicesFile);
  const persistent = PersistentMachineRegistry.open(copyFile, { optIn: true });
  try {
    const tHub = hub.enroll("hub");
    hub.poll(tHub, [PANE, APP], [], () => false, START, "hub");
    hub.syncPersistentRegistry(persistent, "hub", START);
  } finally {
    persistent.close();
    hub.close();
  }

  // Open the persisted offline copy with a local-only Registry instance after restart.
  const localReader = new Registry(copyFile, { cacheFile: ":memory:" });
  cleanups.push(() => localReader.close());

  expect(() => localReader.liveByPane("w1:p1")).toThrow(/machine-scoped/);
  expect(() => localReader.liveRowsInPane("w1:p1")).toThrow(/machine-scoped/);
  expect(() => localReader.recordPaneExit("coord", "w1:p1", START + 1)).toThrow(/machine-scoped/);
  expect(() => localReader.reconcile([], START + 1, true)).toThrow(/machine-scoped/);
  expect(() => localReader.recordStatuses([], START + 1)).toThrow(/machine-scoped/);
  expect(() => localReader.recentlyStoppedHerdr(0)).toThrow(/machine-scoped/);
  expect(() => localReader.retainedStoppedHerdr(0)).toThrow(/machine-scoped/);
  expect(() => localReader.threadExternalIds()).toThrow(/machine-scoped/);
  expect(() => localReader.moveAgentLinks("chat", "main")).toThrow(/machine-scoped/);

  // UUID-keyed read-only inspections remain safe and accurate.
  expect(localReader.get("coord")?.id).toBe("coord");
  expect(localReader.getWorkstream(wsId)).toMatchObject({ main_agent_id: "main", coordinator_id: "coord" });
  expect(localReader.workstreamOf("chat")).toBe(wsId);
  expect(localReader.inbox("chat")).toHaveLength(1);
});

it.each([
  [
    "duplicate coordinator across two workstreams",
    (db: DatabaseSync) => {
      db.exec(`INSERT INTO workstreams(id,name,main_agent_id,coordinator_id,created_at) VALUES('ws2','Two',NULL,'coord',9)`);
    },
    /Duplicate workstream coordinator/,
  ],
  [
    "dangling coordinator link",
    (db: DatabaseSync) => {
      db.exec(`INSERT INTO workstreams(id,name,main_agent_id,coordinator_id,created_at) VALUES('ws2','Two',NULL,'missing-agent',9)`);
    },
    /Broken workstream coordinator_id/,
  ],
  [
    "coordinator overlapping workstream thread",
    (db: DatabaseSync) => {
      const wsId = String((db.prepare("SELECT id FROM workstreams LIMIT 1").get() as { id: string }).id);
      db.prepare("INSERT INTO workstream_threads(agent_id,workstream_id,added_at) VALUES('coord',?,9)").run(wsId);
    },
    /Coordinator conflicts with workstream thread/,
  ],
  [
    "agent parent cycle",
    (db: DatabaseSync) => {
      db.exec(`UPDATE agents SET parent_id='worker' WHERE id='coord'`);
    },
    /Cycle detected in agents.parent_id/,
  ],
  [
    "broken message recipient link",
    (db: DatabaseSync) => {
      db.exec(`INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome)
        VALUES('coord','ghost','orphan',9,'am','queued')`);
    },
    /Broken messages recipient link/,
  ],
])("refuses to prepare a persistent copy when %s violates single coordinator or link integrity", (_, corrupt, pattern) => {
  const { sourceFile, copyFile, backupFile } = isolatedEnv();
  seedSingleMachineRegistry(sourceFile);
  const raw = new DatabaseSync(sourceFile);
  try {
    corrupt(raw);
  } finally {
    raw.close();
  }
  expect(() =>
    preparePersistentMachineRegistry({ sourceFile, targetFile: copyFile, backupFile, localMachine: "laptop" }),
  ).toThrow(pattern);
  expect(existsSync(copyFile)).toBe(false);
});

it("allows preparing a source whose replaced coordinator kept legacy role='coordinator' while enforcing single coordinator_id", () => {
  const { sourceFile, copyFile, backupFile } = isolatedEnv();
  const { wsId } = seedSingleMachineRegistry(sourceFile);
  const reg = new Registry(sourceFile, { cacheFile: ":memory:" });
  try {
    reg.getDatabase().exec(`
      INSERT INTO agents(id,source,kind,product,agent_session,pane_id,role,created_at,last_seen_at)
        VALUES('old-coord','herdr','codex','codex','old-coord-s','w2:p1','coordinator',1,2);
    `);
    // Simulate Registry.setCoordinator replacing old-coord with coord without demoting old-coord.role.
    reg.setCoordinator(wsId, "old-coord");
    reg.setCoordinator(wsId, "coord");
  } finally {
    reg.close();
  }

  const prepared = preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });
  expect(prepared.migratedAgents).toBe(5);
  const persistent = PersistentMachineRegistry.open(copyFile, { optIn: true });
  cleanups.push(() => persistent.close());
  expect(persistent.verify()).toMatchObject({ coordinators: 1, workstreams: 1, agents: 5 });
  expect(persistent.getWorkstream(wsId)?.coordinator_id).toBe("coord");
});

it("enforces schema-level single coordinator, immutable machine, and mapping verification on disk", () => {
  const { sourceFile, copyFile, backupFile } = isolatedEnv();
  const { wsId, ideaId } = seedSingleMachineRegistry(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });

  // Schema triggers and unique index block invalid mutations directly in SQLite.
  const raw = new DatabaseSync(copyFile);
  try {
    expect(() =>
      raw.exec(`INSERT INTO workstreams(id,name,main_agent_id,coordinator_id,created_at)
        VALUES('ws-dup','Dup',NULL,'coord',10)`),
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

  // Tampering with hub_agent_keys causes PersistentMachineRegistry.open to fail closed after restart.
    raw.exec("DELETE FROM hub_agent_keys WHERE agent_id='worker'");
  } finally {
    raw.close();
  }

  expect(() => PersistentMachineRegistry.open(copyFile, { optIn: true })).toThrow(/Damaged machine identity mapping/);
});

it("rejects internally consistent hub_agent_keys that disagree with the agent row while allowing historical fallbacks", () => {
  const { sourceFile, copyFile, backupFile } = isolatedEnv();
  seedSingleMachineRegistry(sourceFile);
  // Add a stopped legacy Herdr row that collides on native session with live 'coord' so prepare
  // assigns the intentional historical fallback key herdr-stopped:<id>.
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
    backupFile,
    localMachine: "laptop",
    now: START,
  });

  // Historical fallback herdr-stopped:legacy-stopped passes verification.
  expect(verifyPersistentMachineRegistryFile(copyFile)).toMatchObject({ agents: 5, kind: "persistent-machine" });
  const fallbackCheck = new DatabaseSync(copyFile, { readOnly: true });
  try {
    const keyRow = fallbackCheck
      .prepare("SELECT local_key, global_key FROM hub_agent_keys WHERE agent_id = 'legacy-stopped'")
      .get() as { local_key: string; global_key: string };
    expect(keyRow).toEqual({
      local_key: "herdr-stopped:legacy-stopped",
      global_key: "machine:laptop:herdr-stopped:legacy-stopped",
    });
  } finally {
    fallbackCheck.close();
  }

  // Consistently rewrite both local_key and global_key of live 'coord' to a wrong session while leaving
  // agents.agent_session='sess-a' intact -> verifier and open must both fail closed.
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
  expect(() => PersistentMachineRegistry.open(copyFile, { optIn: true })).toThrow(/Damaged machine identity mapping/);

  // Rewriting a live row's key to a stopped fallback key must also fail closed.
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

it("exercises the operator CLI end-to-end with isolated HOME and synthetic temp files", () => {
  const { home, sourceFile, copyFile, backupFile, devicesFile, offlineDir } = isolatedEnv();
  seedSingleMachineRegistry(sourceFile);
  const cli = path.resolve(import.meta.dirname, "..", "scripts", "hub-machine-registry.ts");
  const env = { ...process.env, HOME: home };
  const runCli = (args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [cli, ...args], { env, encoding: "utf8" }));

  const prepared = runCli(["prepare", sourceFile, copyFile, backupFile, "laptop"]);
  expect(prepared.migratedAgents).toBe(4);

  const hub = new HubStore(devicesFile);
  const token = hub.enroll("hub");
  hub.poll(token, [PANE, APP], [], () => false, Date.now(), "hub");
  hub.close();

  // sync refuses without explicit --opt-in.
  expect(() => execFileSync(process.execPath, [cli, "sync", devicesFile, copyFile, "hub"], { env, stdio: "pipe" })).toThrow();

  // sync with --opt-in succeeds and persists across CLI invocations.
  const synced = runCli(["sync", "--opt-in", devicesFile, copyFile, "hub"]);
  expect(synced.agents).toHaveLength(2);
  expect(synced.agents[0].key).toBe("machine:hub:codex:sess-a");

  const verified = runCli(["verify", copyFile]);
  expect(verified).toMatchObject({ kind: "persistent-machine", localMachine: "laptop", agents: 6, cursors: 1 });

  const snapFile = path.join(offlineDir, "post-sync-backup.db");
  const backed = runCli(["backup", copyFile, snapFile]);
  expect(backed.kind).toBe("persistent-machine");

  const restoredTarget = path.join(offlineDir, "restored-copy.db");
  const restored = runCli(["restore", snapFile, restoredTarget, "--sha256", backed.sha256]);
  expect(restored.sha256).toBe(backed.sha256);
  expect(runCli(["verify", restoredTarget])).toEqual(verified);
});

it("leaves wrong DEVICES_DB and COPY_DB files untouched (hash, schema, mode, sidecars) on sync and open failures", () => {
  const { home, liveFile, sourceFile, copyFile, backupFile, devicesFile, offlineDir } = isolatedEnv();
  seedSingleMachineRegistry(liveFile);
  chmodSync(liveFile, 0o644);
  seedSingleMachineRegistry(sourceFile);
  preparePersistentMachineRegistry({
    sourceFile,
    targetFile: copyFile,
    backupFile,
    localMachine: "laptop",
    now: START,
  });

  // Create a valid synthetic HubStore devices.db (mode 0644) with a fresh poll.
  const hub = new HubStore(devicesFile);
  const token = hub.enroll("laptop");
  hub.poll(token, [PANE], [], () => false, Date.now(), "laptop");
  hub.close();
  chmodSync(devicesFile, 0o644);

  const snapshotFile = (file: string) => {
    const sha = sha256(file);
    const mode = statSync(file).mode & 0o777;
    const wal = existsSync(file + "-wal");
    const shm = existsSync(file + "-shm");
    const schema = (() => {
      const isoDir = mkdtempSync(path.join(tmpdir(), "am5-snap-"));
      try {
        const isoDb = path.join(isoDir, "s.db");
        writeFileSync(isoDb, readFileSync(file));
        if (wal) writeFileSync(isoDb + "-wal", readFileSync(file + "-wal"));
        const db = new DatabaseSync(isoDb, { readOnly: true });
        try {
          return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
        } finally {
          db.close();
        }
      } catch {
        return null;
      } finally {
        rmSync(isoDir, { recursive: true, force: true });
      }
    })();
    return { sha, mode, wal, shm, schema };
  };

  const cli = path.resolve(import.meta.dirname, "..", "scripts", "hub-machine-registry.ts");
  const env = { ...process.env, HOME: home };
  const expectCliFail = (args: string[]) => {
    expect(() => execFileSync(process.execPath, [cli, ...args], { env, stdio: "pipe" })).toThrow();
  };

  // 1. Wrong DEVICES_DB = live registry.db (exact, case-variant REGISTRY.DB, hard link) with missing and valid COPY_DB.
  const liveBefore = snapshotFile(liveFile);
  const missingCopy = path.join(offlineDir, "missing-copy.db");
  const caseVariantLive = path.join(path.dirname(liveFile), "REGISTRY.DB");
  const hardLinkLive = path.join(offlineDir, "live-hl.db");
  linkSync(liveFile, hardLinkLive);

  expectCliFail(["sync", "--opt-in", liveFile, missingCopy, "laptop"]);
  expectCliFail(["sync", "--opt-in", caseVariantLive, missingCopy, "laptop"]);
  expectCliFail(["sync", "--opt-in", hardLinkLive, copyFile, "laptop"]);
  expect(() => syncPersistentRegistryFromDevicesFile(liveFile, copyFile, "laptop", { optIn: true })).toThrow(
    /live registry/i,
  );
  expect(() => syncPersistentRegistryFromDevicesFile(caseVariantLive, copyFile, "laptop", { optIn: true })).toThrow(
    /live registry/i,
  );
  expect(() => syncPersistentRegistryFromDevicesFile(hardLinkLive, copyFile, "laptop", { optIn: true })).toThrow(
    /live registry/i,
  );
  expect(snapshotFile(liveFile)).toEqual(liveBefore);
  expect(existsSync(missingCopy)).toBe(false);

  // 2. Wrong DEVICES_DB = non-live single-machine Registry (mode 0644) and unrelated SQLite DB (mode 0644).
  const nonLiveReg = path.join(offlineDir, "non-live-reg.db");
  seedSingleMachineRegistry(nonLiveReg);
  chmodSync(nonLiveReg, 0o644);
  const nonLiveRegBefore = snapshotFile(nonLiveReg);
  const copyBefore = snapshotFile(copyFile);

  expectCliFail(["sync", "--opt-in", nonLiveReg, copyFile, "laptop"]);
  expect(() => syncPersistentRegistryFromDevicesFile(nonLiveReg, copyFile, "laptop", { optIn: true })).toThrow(
    /Refusing registry database as devices database/,
  );
  expect(snapshotFile(nonLiveReg)).toEqual(nonLiveRegBefore);
  expect(snapshotFile(copyFile)).toEqual(copyBefore);

  // Overlapping DEVICES_DB and COPY_DB (exact and hard-link) refused without mutation.
  const copyHardLink = path.join(offlineDir, "copy-hl.db");
  linkSync(copyFile, copyHardLink);
  expect(() => syncPersistentRegistryFromDevicesFile(copyFile, copyFile, "laptop", { optIn: true })).toThrow(
    /overlapping/i,
  );
  expect(() => syncPersistentRegistryFromDevicesFile(copyHardLink, copyFile, "laptop", { optIn: true })).toThrow(
    /overlapping/i,
  );
  expect(snapshotFile(copyFile)).toEqual(copyBefore);

  // 3. Wrong COPY_DB = unrelated SQLite DB (mode 0644) with valid DEVICES_DB.
  const unrelatedDb = path.join(offlineDir, "unrelated.db");
  const u = new DatabaseSync(unrelatedDb);
  u.exec("CREATE TABLE items(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO items VALUES (1, 'keep');");
  u.close();
  chmodSync(unrelatedDb, 0o644);
  const unrelatedBefore = snapshotFile(unrelatedDb);
  const devicesBefore = snapshotFile(devicesFile);
  expect(unrelatedBefore.mode).toBe(0o644);
  expect(unrelatedBefore.wal).toBe(false);
  expect(unrelatedBefore.shm).toBe(false);

  expectCliFail(["sync", "--opt-in", devicesFile, unrelatedDb, "laptop"]);
  expect(() => syncPersistentRegistryFromDevicesFile(devicesFile, unrelatedDb, "laptop", { optIn: true })).toThrow(
    /Missing registry table agents/,
  );
  expect(() => PersistentMachineRegistry.open(unrelatedDb, { optIn: true })).toThrow(/Missing registry table agents/);
  expect(snapshotFile(unrelatedDb)).toEqual(unrelatedBefore);
  expect(snapshotFile(devicesFile)).toEqual(devicesBefore);

  // Also test unrelated SQLite DB as DEVICES_DB -> leaves it untouched.
  expect(() => syncPersistentRegistryFromDevicesFile(unrelatedDb, copyFile, "laptop", { optIn: true })).toThrow(
    /HubStore devices database/,
  );
  expect(snapshotFile(unrelatedDb)).toEqual(unrelatedBefore);

  // 4. Wrong COPY_DB = non-live single-machine Registry (mode 0644) and plain text file (mode 0644).
  expect(() => PersistentMachineRegistry.open(nonLiveReg, { optIn: true })).toThrow(/Not a persistent machine-scoped/);
  expect(snapshotFile(nonLiveReg)).toEqual(nonLiveRegBefore);

  const plainFile = path.join(offlineDir, "plain.txt");
  writeFileSync(plainFile, "not a sqlite db\n", { mode: 0o644 });
  chmodSync(plainFile, 0o644);
  const plainBefore = snapshotFile(plainFile);
  expect(() => PersistentMachineRegistry.open(plainFile, { optIn: true })).toThrow(/Expected a SQLite database/);
  expect(() => syncPersistentRegistryFromDevicesFile(plainFile, copyFile, "laptop", { optIn: true })).toThrow(
    /Expected a SQLite database/,
  );
  expect(snapshotFile(plainFile)).toEqual(plainBefore);

  // 5. Closed unrelated WAL-mode SQLite DB in each CLI position independently leaves main file AND
  //    sidecars (-wal/-shm absent) completely unchanged.
  const closedWalUnrelated = path.join(offlineDir, "unrelated-wal.db");
  const uw = new DatabaseSync(closedWalUnrelated);
  uw.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'wal');");
  uw.close();
  chmodSync(closedWalUnrelated, 0o644);
  const walBefore = snapshotFile(closedWalUnrelated);
  expect(walBefore.mode).toBe(0o644);
  expect(walBefore.wal).toBe(false);
  expect(walBefore.shm).toBe(false);

  // Position 1: closed WAL unrelated DB as DEVICES_DB (CLI + API).
  expectCliFail(["sync", "--opt-in", closedWalUnrelated, copyFile, "laptop"]);
  expect(() => syncPersistentRegistryFromDevicesFile(closedWalUnrelated, copyFile, "laptop", { optIn: true })).toThrow(
    /HubStore devices database/,
  );
  expect(snapshotFile(closedWalUnrelated)).toEqual(walBefore);
  expect(snapshotFile(copyFile)).toEqual(copyBefore);

  // Position 2: closed WAL unrelated DB as COPY_DB (CLI + API + verify).
  expectCliFail(["sync", "--opt-in", devicesFile, closedWalUnrelated, "laptop"]);
  expect(() => syncPersistentRegistryFromDevicesFile(devicesFile, closedWalUnrelated, "laptop", { optIn: true })).toThrow(
    /Missing registry table agents/,
  );
  expect(() => PersistentMachineRegistry.open(closedWalUnrelated, { optIn: true })).toThrow(
    /Missing registry table agents/,
  );
  expect(() => verifyPersistentMachineRegistryFile(closedWalUnrelated)).toThrow(/Missing registry table agents/);
  expect(snapshotFile(closedWalUnrelated)).toEqual(walBefore);
  expect(snapshotFile(devicesFile)).toEqual(devicesBefore);
});
