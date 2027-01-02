import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captureAndSaveLaptopProjectIndex,
  captureBindingsFromLocalRegistry,
  laptopProjectIndexPath,
  loadLaptopProjectIndex,
  resolveTrustedProjectBindings,
  saveLaptopProjectIndex,
  type LaptopProjectBinding,
  type LaptopProjectIndexScope,
} from "../server/laptopProjectIndex.ts";
import { Registry } from "../server/registry.ts";
import { encodeMap, mapPath } from "../server/researchMap.ts";

// Synthetic disposable profiles only. No real user projects, credentials, Hub or live services.
const temps: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) {
    for (const rel of [
      "home/.config/agent-manager/registry.db",
      "home/.config/agent-manager/fallback/project-index.json",
      "home/.config/agent-manager/fallback/project-index.json.lock",
      "home/.config/agent-manager/fallback",
      "home/.config/agent-manager",
    ]) {
      try {
        const target = path.join(dir, rel);
        const st = fs.lstatSync(target);
        if (!st.isSymbolicLink()) fs.chmodSync(target, st.isDirectory() ? 0o700 : 0o600);
      } catch {
        // Ignore absent paths.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FileFingerprint {
  sha256: string;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  entries: string[];
}

function fingerprint(file: string): FileFingerprint {
  const st = fs.statSync(file, { bigint: true });
  const base = path.basename(file);
  return {
    sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    entries: fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(base)).sort(),
  };
}

function makeFixture() {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-proj-index-")));
  temps.push(scratch);
  const home = path.join(scratch, "home");
  const configDir = path.join(home, ".config");
  const baseDir = path.join(configDir, "agent-manager");
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(configDir, 0o700);
  fs.chmodSync(baseDir, 0o700);

  const projectA = path.join(home, "drains");
  const projectB = path.join(home, "glaciers");
  const notesOnly = path.join(home, "notes-only");
  fs.mkdirSync(path.join(projectA, "project-history"), { recursive: true });
  fs.mkdirSync(path.join(projectB, "project-history"), { recursive: true });
  fs.mkdirSync(notesOnly, { recursive: true });

  // Plant a synthetic note-text canary on disk; capture/reload must NEVER open or copy it.
  const mapFileA = mapPath(projectA, home);
  fs.mkdirSync(path.dirname(mapFileA), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    mapFileA,
    encodeMap({
      notes: [{ id: "n1", text: "PRIVATE-NOTE-CANARY-DO-NOT-INDEX", x: 1, y: 2, color: "", group: null, files: [], history: [] }],
      edges: [],
      view: { x: 0, y: 0, zoom: 1 },
    }),
  );

  const scope: LaptopProjectIndexScope = {
    machineId: "laptop-synthetic-01",
    profileDir: baseDir,
    profileGeneration: "epoch:0",
  };

  return { scratch, home, configDir, baseDir, projectA, projectB, notesOnly, mapFileA, scope };
}

function seedRegistry(
  registryFile: string,
  projects: Array<{ name: string; root: string }>,
  mode: "delete" | "wal" = "delete",
) {
  const reg = new Registry(registryFile, { cacheFile: ":memory:" });
  const ids: string[] = [];
  try {
    const db = reg.getDatabase();
    db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('a1','codex-app','codex','codex-app',NULL,NULL,'ext-secret-session',1,2);
      INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES
      ('a1','a1','SECRET-MESSAGE-CANARY',3,'am','queued');`);
    for (const item of projects) {
      const ws = reg.createWorkstream(item.name, "a1", 4);
      reg.atlas.choose(ws.id, item.root, 5);
      ids.push(ws.id);
    }
    if (mode === "delete") db.exec("PRAGMA journal_mode=DELETE");
  } finally {
    reg.close();
  }
  fs.chmodSync(registryFile, 0o600);
  return ids;
}

describe("laptop-local trusted project binding index", () => {
  const dirId = (dir: string) => {
    const st = fs.lstatSync(dir, { bigint: true });
    return { dev: st.dev.toString(), ino: st.ino.toString() };
  };

  it("captures read-only from pre-suspension registry without note text or home scan, and reloads offline without Hub or registry", async () => {
    const fx = makeFixture();
    const registryFile = path.join(fx.baseDir, "registry.db");
    const [wsA, wsNotesOnly] = seedRegistry(
      registryFile,
      [
        { name: "Drains Study", root: fx.projectA },
        { name: "Notes Only", root: fx.notesOnly },
      ],
      "delete",
    );

    // Enforce OS-level read-only on registry.db to prove zero writes.
    fs.chmodSync(registryFile, 0o400);
    const registryBefore = fingerprint(registryFile);

    // Spy on fs.open/readdir to prove map.md is never opened and home is never scanned.
    const readdirSpy = vi.spyOn(fsp, "readdir");
    const readdirSyncSpy = vi.spyOn(fs, "readdirSync");
    const openSpy = vi.spyOn(fsp, "open");

    const { index: saved, skipped, filePath } = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 0,
      sourceGeneration: 1,
      capturedAt: 1_700_000_000_000,
    });

    expect(skipped).toEqual([]);
    expect(filePath).toBe(laptopProjectIndexPath(fx.home));
    expect(saved.generation).toBe(1);
    expect(saved.sourceGeneration).toBe(1);
    expect(fingerprint(registryFile)).toEqual(registryBefore);

    // Closed WAL-mode registry also reads cleanly without creating -wal/-shm sidecars.
    const walRegFile = path.join(fx.scratch, "closed-wal.db");
    seedRegistry(walRegFile, [{ name: "Glaciers", root: fx.projectB }], "wal");
    fs.chmodSync(walRegFile, 0o400);
    const walBefore = fingerprint(walRegFile);
    const walCaptured = await captureBindingsFromLocalRegistry({ home: fx.home, registryPath: walRegFile });
    expect(walCaptured.entries).toHaveLength(1);
    expect(fingerprint(walRegFile)).toEqual(walBefore);

    // Persisted file is private (0o600), directory is private (0o700), and contains no note text or secrets.
    expect(fs.lstatSync(path.dirname(filePath)).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(filePath).mode & 0o777).toBe(0o600);
    const rawOnDisk = fs.readFileSync(filePath, "utf8");
    expect(rawOnDisk).not.toContain("PRIVATE-NOTE-CANARY-DO-NOT-INDEX");
    expect(rawOnDisk).not.toContain("SECRET-MESSAGE-CANARY");
    expect(rawOnDisk).not.toContain("ext-secret-session");

    // Simulate offline restart: remove registry.db completely and provide no Hub.
    fs.chmodSync(registryFile, 0o600);
    fs.rmSync(registryFile);
    expect(fs.existsSync(registryFile)).toBe(false);

    const reloaded = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 1 });
    expect(reloaded.generation).toBe(1);
    expect(reloaded.revision).toBe(saved.revision);

    // Structural compatibility check for Phase 5 fallback consumer ({ list(), get(id) }) including rootIdentity.
    const fallbackConsumer: {
      list(): readonly { projectId: string; name?: string; root: string; rootIdentity: { dev: string; ino: string }; notePath: string; historyPath: string | null }[];
      get(id: string): { projectId: string; name?: string; root: string; rootIdentity: { dev: string; ino: string }; notePath: string; historyPath: string | null } | null;
    } = reloaded;

    expect(fallbackConsumer.list()).toHaveLength(2);
    expect(fallbackConsumer.get(wsA!)).toEqual({
      projectId: wsA,
      name: "Drains Study",
      root: fx.projectA,
      rootIdentity: dirId(fx.projectA),
      notePath: mapPath(fx.projectA, fx.home),
      historyPath: path.join(fx.projectA, "project-history"),
    });
    expect(fallbackConsumer.get(wsNotesOnly!)).toEqual({
      projectId: wsNotesOnly,
      name: "Notes Only",
      root: fx.notesOnly,
      rootIdentity: dirId(fx.notesOnly),
      notePath: mapPath(fx.notesOnly, fx.home),
      historyPath: null,
    });
    expect(fallbackConsumer.get("missing-id")).toBeNull();

    // Prove home directory was never scanned and map.md was never opened.
    expect(readdirSpy.mock.calls.some(([dir]) => String(dir) === fx.home)).toBe(false);
    expect(readdirSyncSpy.mock.calls.some(([dir]) => String(dir) === fx.home)).toBe(false);
    expect(openSpy.mock.calls.some(([p]) => String(p).endsWith("map.md"))).toBe(false);
  });

  it("refuses pre-suspension capture from suspended or machine-scoped registries", async () => {
    const fx = makeFixture();
    const suspendedFile = path.join(fx.scratch, "suspended.db");
    seedRegistry(suspendedFile, [{ name: "Drains", root: fx.projectA }], "delete");
    const db = new DatabaseSync(suspendedFile);
    try {
      db.exec("CREATE TABLE hub_cutover_hold(id TEXT NOT NULL) STRICT; INSERT INTO hub_cutover_hold VALUES('hold-1')");
    } finally {
      db.close();
    }
    await expect(
      captureBindingsFromLocalRegistry({ home: fx.home, registryPath: suspendedFile }),
    ).rejects.toMatchObject({ code: "suspended_registry" });

    const machineScoped = path.join(fx.scratch, "machine.db");
    const mdb = new DatabaseSync(machineScoped);
    try {
      mdb.exec("PRAGMA journal_mode=DELETE; CREATE TABLE agents(machine TEXT)");
    } finally {
      mdb.close();
    }
    fs.chmodSync(machineScoped, 0o600);
    await expect(
      captureBindingsFromLocalRegistry({ home: fx.home, registryPath: machineScoped }),
    ).rejects.toMatchObject({ code: "suspended_registry" });
  });

  it("protects against stale captures, concurrent races, and supports clean rebinding and removal", async () => {
    const fx = makeFixture();

    const first = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: {
        kind: "bindings",
        bindings: [
          { projectId: "proj-a", name: "Drains", root: fx.projectA },
          { projectId: "proj-b", name: "Glaciers", root: fx.projectB },
        ],
      },
      expectedGeneration: 0,
      sourceGeneration: 10,
    });
    expect(first.index.generation).toBe(1);

    // Creating again with expectedGeneration 0 fails as stale_write.
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "bindings", bindings: [] },
        expectedGeneration: 0,
        sourceGeneration: 11,
      }),
    ).rejects.toMatchObject({ code: "stale_write" });

    // Wrong expectedRevision fails as stale_write.
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: first.index.list(),
        expectedGeneration: 1,
        expectedRevision: "0".repeat(64),
        sourceGeneration: 11,
      }),
    ).rejects.toMatchObject({ code: "stale_write" });

    // Regressing sourceGeneration fails as stale_write.
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: first.index.list(),
        expectedGeneration: 1,
        expectedRevision: first.index.revision,
        sourceGeneration: 9,
      }),
    ).rejects.toMatchObject({ code: "stale_write" });

    // Rebind proj-a -> projectB and remove proj-b in generation 2 (advancing profileGeneration too).
    const nextScope: LaptopProjectIndexScope = { ...fx.scope, profileGeneration: "cutover:hold-abc" };
    const second = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: nextScope,
      source: {
        kind: "bindings",
        bindings: [{ projectId: "proj-a", name: "Drains Rebound", root: fx.projectB }],
      },
      expectedGeneration: 1,
      expectedRevision: first.index.revision,
      sourceGeneration: 11,
    });
    expect(second.index.generation).toBe(2);
    expect(second.index.revision).not.toBe(first.index.revision);

    const reloaded = loadLaptopProjectIndex({ home: fx.home, expectedScope: nextScope, minGeneration: 2 });
    expect(reloaded.list()).toEqual([
      {
        projectId: "proj-a",
        name: "Drains Rebound",
        root: fx.projectB,
        rootIdentity: dirId(fx.projectB),
        notePath: mapPath(fx.projectB, fx.home),
        historyPath: path.join(fx.projectB, "project-history"),
      },
    ]);
    expect(reloaded.get("proj-b")).toBeNull();

    // Concurrent updates from generation 2: exactly one wins, others fail stale_write.
    const results = await Promise.allSettled(
      ["One", "Two", "Three"].map((label, idx) =>
        captureAndSaveLaptopProjectIndex({
          home: fx.home,
          scope: nextScope,
          source: { kind: "bindings", bindings: [{ projectId: "proj-a", name: label, root: fx.projectB }] },
          expectedGeneration: 2,
          expectedRevision: second.index.revision,
          sourceGeneration: 12 + idx,
        }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(2);
    for (const rej of rejected) expect(rej.reason).toMatchObject({ code: "stale_write" });
    expect(loadLaptopProjectIndex({ home: fx.home, expectedScope: nextScope }).generation).toBe(3);
  });

  it("keeps the committed index intact across interrupted writes and SIGKILL crashes leaving orphan temp files", async () => {
    const fx = makeFixture();
    const initial = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "bindings", bindings: [{ projectId: "proj-a", name: "Drains", root: fx.projectA }] },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    const fallbackDir = path.dirname(initial.filePath);

    // 1. In-process failure right before atomic rename cleans up temp file and preserves gen 1.
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "bindings", bindings: [{ projectId: "proj-b", name: "Glaciers", root: fx.projectB }] },
        expectedGeneration: 1,
        expectedRevision: initial.index.revision,
        sourceGeneration: 2,
        beforeRename: () => {
          throw new Error("simulated crash before rename");
        },
      }),
    ).rejects.toThrow(/simulated crash/);

    expect(fs.readdirSync(fallbackDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const afterAbort = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope });
    expect(afterAbort.generation).toBe(1);
    expect(afterAbort.get("proj-a")?.root).toBe(fx.projectA);
    expect(afterAbort.get("proj-b")).toBeNull();

    // 2. Real abrupt SIGKILL before rename leaves an orphan .tmp file; reload still succeeds cleanly.
    const killRun = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { captureAndSaveLaptopProjectIndex } from "./server/laptopProjectIndex.ts";
         await captureAndSaveLaptopProjectIndex({
           home: process.argv[1],
           scope: JSON.parse(process.argv[2]),
           source: { kind: "bindings", bindings: [{ projectId: "proj-b", name: "Glaciers", root: process.argv[3] }] },
           expectedGeneration: 1,
           sourceGeneration: 2,
           beforeRename: () => process.kill(process.pid, "SIGKILL"),
         });`,
        fx.home,
        JSON.stringify(fx.scope),
        fx.projectB,
      ],
      { cwd: process.cwd(), encoding: "utf8", timeout: 8000 },
    );
    expect(killRun.signal).toBe("SIGKILL");
    expect(fs.readdirSync(fallbackDir).some((f) => f.endsWith(".tmp"))).toBe(true);

    // Committed generation 1 reloads cleanly despite orphaned .tmp file, and gen 2 succeeds.
    const afterKill = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope });
    expect(afterKill.generation).toBe(1);
    expect(afterKill.revision).toBe(initial.index.revision);

    const recovered = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "bindings", bindings: [{ projectId: "proj-b", name: "Glaciers", root: fx.projectB }] },
      expectedGeneration: 1,
      expectedRevision: afterKill.revision,
      sourceGeneration: 2,
    });
    expect(recovered.index.generation).toBe(2);
    expect(loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope }).get("proj-b")?.root).toBe(fx.projectB);
  });

  it("refuses wrong owner, loose permissions, symlinks, hard links, scope mismatches, and tampered or extra fields", async () => {
    const fx = makeFixture();
    const saved = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "bindings", bindings: [{ projectId: "proj-a", name: "Drains", root: fx.projectA }] },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    const fallbackDir = path.dirname(saved.filePath);
    const wrongUid = (process.getuid?.() ?? 0) + 1;

    // Wrong owner on load & save.
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, expectedUid: wrongUid })).toThrow(/owner/);
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: saved.index.list(),
        expectedGeneration: 1,
        sourceGeneration: 2,
        expectedUid: wrongUid,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });

    // Loose permissions on index file, fallback dir, agent-manager dir, and lock file.
    fs.chmodSync(saved.filePath, 0o644);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/permissions/);
    fs.chmodSync(saved.filePath, 0o600);

    fs.chmodSync(fallbackDir, 0o755);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/permissions/);
    fs.chmodSync(fallbackDir, 0o700);

    const lockFile = `${saved.filePath}.lock`;
    fs.writeFileSync(lockFile, "", { mode: 0o600 });
    fs.chmodSync(lockFile, 0o644);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/permissions/);
    fs.rmSync(lockFile);

    // Hard link on index file fails closed.
    const hardLink = path.join(fx.scratch, "index-hardlink.json");
    fs.linkSync(saved.filePath, hardLink);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/link/);
    fs.rmSync(hardLink);

    // Symlinked index file fails closed on both load and save.
    const realTarget = path.join(fx.scratch, "elsewhere.json");
    fs.renameSync(saved.filePath, realTarget);
    fs.symlinkSync(realTarget, saved.filePath);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/link/);
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: saved.index.list(),
        expectedGeneration: 1,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    fs.unlinkSync(saved.filePath);
    fs.renameSync(realTarget, saved.filePath);

    // Symlinked lock file fails closed.
    fs.rmSync(lockFile, { force: true });
    const lockTarget = path.join(fx.scratch, "lock-target");
    fs.writeFileSync(lockTarget, "", { mode: 0o600 });
    fs.symlinkSync(lockTarget, lockFile);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/link/);
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: saved.index.list(),
        expectedGeneration: 1,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    fs.unlinkSync(lockFile);

    // Loose permissions or symlinked registry.db fails closed on capture.
    const looseReg = path.join(fx.scratch, "loose-reg.db");
    seedRegistry(looseReg, [{ name: "Drains", root: fx.projectA }], "delete");
    fs.chmodSync(looseReg, 0o644);
    await expect(captureBindingsFromLocalRegistry({ home: fx.home, registryPath: looseReg })).rejects.toMatchObject({
      code: "unsafe_path",
    });
    fs.chmodSync(looseReg, 0o600);
    const symReg = path.join(fx.scratch, "sym-reg.db");
    fs.symlinkSync(looseReg, symReg);
    await expect(captureBindingsFromLocalRegistry({ home: fx.home, registryPath: symReg })).rejects.toMatchObject({
      code: "unsafe_path",
    });

    // Symlinked fallback directory fails closed.
    const movedFallback = path.join(fx.scratch, "moved-fallback");
    fs.renameSync(fallbackDir, movedFallback);
    fs.symlinkSync(movedFallback, fallbackDir);
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/symbolic link/);
    fs.unlinkSync(fallbackDir);
    fs.renameSync(movedFallback, fallbackDir);

    // Scope checks: wrong machineId, wrong profileGeneration, rollback minGeneration, and copied to another home.
    expect(() =>
      loadLaptopProjectIndex({ home: fx.home, expectedScope: { ...fx.scope, machineId: "other-laptop" } }),
    ).toThrow(/scope/);
    expect(() =>
      loadLaptopProjectIndex({ home: fx.home, expectedScope: { ...fx.scope, profileGeneration: "epoch:99" } }),
    ).toThrow(/scope/);
    expect(() =>
      loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 2 }),
    ).toThrow(/older than required/);

    const otherFx = makeFixture();
    const otherFallback = path.join(otherFx.baseDir, "fallback");
    fs.mkdirSync(otherFallback, { mode: 0o700 });
    fs.copyFileSync(saved.filePath, path.join(otherFallback, "project-index.json"));
    fs.chmodSync(path.join(otherFallback, "project-index.json"), 0o600);
    expect(() => loadLaptopProjectIndex({ home: otherFx.home, expectedScope: otherFx.scope })).toThrow(/scope/);

    // Extra secret/authority field or tampered revision digest fails closed.
    const parsed = JSON.parse(fs.readFileSync(saved.filePath, "utf8"));
    fs.writeFileSync(saved.filePath, JSON.stringify({ ...parsed, token: "leak" }), { mode: 0o600 });
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/Unexpected or missing fields/);

    const extraProjectField = {
      ...parsed,
      projects: [{ ...parsed.projects[0], noteText: "secret" }],
    };
    fs.writeFileSync(saved.filePath, JSON.stringify(extraProjectField), { mode: 0o600 });
    expect(() => loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope })).toThrow(/Unexpected or missing fields/);

    // Passing extra field into saveLaptopProjectIndex is also rejected before writing.
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: [{ ...saved.index.list()[0]!, secret: "no" } as unknown as LaptopProjectBinding],
        expectedGeneration: 1,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "corrupt_index" });
  });

  it("handles renamed, missing, and symlink-replaced roots safely on both capture and offline reload", async () => {
    const fx = makeFixture();
    const symlinkedRoot = path.join(fx.home, "alias-root");
    fs.symlinkSync(fx.projectB, symlinkedRoot);
    const badHistoryRoot = path.join(fx.home, "bad-hist");
    fs.mkdirSync(badHistoryRoot);
    fs.symlinkSync(path.join(fx.projectB, "project-history"), path.join(badHistoryRoot, "project-history"));
    const skillHistoryRoot = path.join(fx.home, "skill-hist");
    fs.mkdirSync(path.join(skillHistoryRoot, "project-history"), { recursive: true });
    fs.writeFileSync(path.join(skillHistoryRoot, "project-history", "SKILL.md"), "# skill\n");

    const resolved = await resolveTrustedProjectBindings(
      [
        { projectId: "proj-good", name: "Drains", root: fx.projectA },
        { projectId: "proj-skill-hist", name: "SkillFolder", root: skillHistoryRoot },
        { projectId: "proj-missing", root: path.join(fx.home, "does-not-exist") },
        { projectId: "proj-symlink", root: symlinkedRoot },
        { projectId: "proj-home", root: fx.home },
        { projectId: "proj-relative", root: "relative/path" },
        { projectId: "proj-bad-hist", root: badHistoryRoot },
        { projectId: "proj-good", root: fx.projectB }, // duplicate ID
      ],
      fx.home,
    );

    expect(resolved.entries.map((e) => [e.projectId, e.historyPath !== null])).toEqual([
      ["proj-bad-hist", false],
      ["proj-good", true],
      ["proj-skill-hist", false],
    ]);
    expect(resolved.skipped).toEqual([
      { projectId: "proj-missing", reason: "missing-root", root: path.join(fx.home, "does-not-exist") },
      { projectId: "proj-symlink", reason: "replaced-root", root: symlinkedRoot },
      { projectId: "proj-home", reason: "invalid-root", root: fx.home },
      { projectId: "proj-relative", reason: "invalid-root" },
      { projectId: "proj-good", reason: "duplicate-id" },
    ]);

    // Persist two valid projects, then mutate their folders on disk before offline reload inspection.
    await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: {
        kind: "bindings",
        bindings: [
          { projectId: "proj-a", name: "Drains", root: fx.projectA },
          { projectId: "proj-b", name: "Glaciers", root: fx.projectB },
        ],
      },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });

    // Rename projectB away (missing) and replace projectA with a symlink (replaced).
    const renamedB = path.join(fx.home, "glaciers-renamed");
    fs.renameSync(fx.projectB, renamedB);
    const movedA = path.join(fx.home, "drains-moved");
    fs.renameSync(fx.projectA, movedA);
    fs.symlinkSync(movedA, fx.projectA);

    const reloaded = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope });
    expect(await reloaded.inspectRoot("proj-a")).toMatchObject({ status: "replaced", projectId: "proj-a" });
    expect(await reloaded.inspectRoot("proj-b")).toMatchObject({ status: "missing", projectId: "proj-b" });

    // Restore projectA, delete projectA's project-history -> stays ready with historyPath: null.
    fs.unlinkSync(fx.projectA);
    fs.renameSync(movedA, fx.projectA);
    fs.rmSync(path.join(fx.projectA, "project-history"), { recursive: true });
    expect(await reloaded.inspectRoot("proj-a")).toMatchObject({ status: "ready", historyPath: null });

    const verified = await reloaded.verifyAll();
    expect(verified.ready.map((p) => p.projectId)).toEqual(["proj-a"]);
    expect(verified.unavailable.map((u) => [u.projectId, u.status])).toEqual([["proj-b", "missing"]]);

    // Symlinked or reserved project-history on disk keeps safe Notes ready while disabling untrusted History.
    fs.symlinkSync(path.join(renamedB, "project-history"), path.join(fx.projectA, "project-history"));
    expect(await reloaded.inspectRoot("proj-a")).toMatchObject({
      status: "ready",
      historyPath: null,
      historyUnavailableReason: expect.stringMatching(/symbolic link/i),
    });
    const verifiedAfterLink = await reloaded.verifyAll();
    expect(verifiedAfterLink.ready).toEqual([
      {
        projectId: "proj-a",
        name: "Drains",
        root: fx.projectA,
        rootIdentity: dirId(fx.projectA),
        notePath: mapPath(fx.projectA, fx.home),
        historyPath: null,
      },
    ]);

    // Reserved SKILL.md history folder also keeps safe Notes ready with historyPath: null.
    fs.unlinkSync(path.join(fx.projectA, "project-history"));
    fs.mkdirSync(path.join(fx.projectA, "project-history"));
    fs.writeFileSync(path.join(fx.projectA, "project-history", "SKILL.md"), "# skill\n");
    expect(await reloaded.inspectRoot("proj-a")).toMatchObject({
      status: "ready",
      historyPath: null,
      historyUnavailableReason: expect.stringMatching(/reserved/i),
    });
  });

  it("preserves same-process SQLite POSIX locks across DELETE BEGIN IMMEDIATE and WAL mode in two-process contention", async () => {
    const fx = makeFixture();
    const cfgDir = path.join(fx.home, ".config", "agent-manager");
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });

    const tryChildWrite = (dbFile: string): string =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { DatabaseSync } from "node:sqlite";
          const d = new DatabaseSync(process.argv[1]);
          d.exec("PRAGMA busy_timeout=0");
          try { d.exec("BEGIN IMMEDIATE; INSERT INTO scratch VALUES(2); COMMIT;"); process.stdout.write("COMMIT"); }
          catch (e) { process.stdout.write("BUSY:" + (e instanceof Error ? e.message : String(e))); }
          finally { d.close(); }
          `,
          dbFile,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();

    const probeMainSharedLock = (dbFile: string): string =>
      execFileSync(
        "python3",
        [
          "-c",
          `
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR)
try:
    try:
        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 512, 0x40000000)
        print("LOST")
    except BlockingIOError:
        print("HELD")
finally:
    os.close(fd)
`,
          dbFile,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();

    const seed = (dbFile: string, mode: "DELETE" | "WAL") => {
      const db = new DatabaseSync(dbFile);
      try {
        db.exec(`PRAGMA journal_mode=${mode};
          CREATE TABLE scratch(v INTEGER);
          CREATE TABLE agents(id TEXT PRIMARY KEY, source TEXT, kind TEXT);
          CREATE TABLE messages(id INTEGER PRIMARY KEY, to_agent_id TEXT, text TEXT);
          CREATE TABLE workstreams(id TEXT PRIMARY KEY, name TEXT, main_agent_id TEXT, created_at INTEGER);
          CREATE TABLE workstream_threads(workstream_id TEXT, agent_id TEXT);
          CREATE TABLE atlas_projects(workstream_id TEXT PRIMARY KEY, root TEXT);`);
        db.prepare("INSERT INTO workstreams(id, name, main_agent_id, created_at) VALUES(?, ?, NULL, 1)").run("ws-lock", "Locked Project");
        db.prepare("INSERT INTO atlas_projects(workstream_id, root) VALUES(?, ?)").run("ws-lock", fx.projectA);
      } finally {
        db.close();
      }
      fs.chmodSync(dbFile, 0o600);
      for (const s of ["-wal", "-shm"]) {
        if (fs.existsSync(dbFile + s)) fs.chmodSync(dbFile + s, 0o600);
      }
    };

    // 1. DELETE mode + BEGIN IMMEDIATE before first write: parent RESERVED lock must NOT drop to child COMMIT.
    const delDb = path.join(cfgDir, "delete-lock.db");
    seed(delDb, "DELETE");
    const delParent = new DatabaseSync(delDb);
    try {
      delParent.exec("BEGIN IMMEDIATE");
      expect(tryChildWrite(delDb)).toMatch(/^BUSY:/);
      expect(probeMainSharedLock(delDb)).toBe("HELD");

      const captured = await captureBindingsFromLocalRegistry({ home: fx.home, registryPath: delDb });
      expect(captured.entries.map((e) => e.projectId)).toEqual(["ws-lock"]);

      expect(tryChildWrite(delDb)).toMatch(/^BUSY:/);
      expect(probeMainSharedLock(delDb)).toBe("HELD");

      delParent.exec("INSERT INTO scratch VALUES(1); COMMIT;");
      expect(delParent.prepare("SELECT v FROM scratch ORDER BY v").all()).toEqual([{ v: 1 }]);
    } finally {
      if (delParent.isTransaction) delParent.exec("ROLLBACK");
      delParent.close();
    }

    // 2. WAL mode: parent holds BOTH WAL writer lock and main DB shared lock across capture.
    const walDb = path.join(cfgDir, "wal-lock.db");
    seed(walDb, "WAL");
    const walParent = new DatabaseSync(walDb);
    try {
      walParent.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
      if (fs.existsSync(walDb + "-wal")) fs.chmodSync(walDb + "-wal", 0o600);
      if (fs.existsSync(walDb + "-shm")) fs.chmodSync(walDb + "-shm", 0o600);

      expect(tryChildWrite(walDb)).toMatch(/^BUSY:/);
      expect(probeMainSharedLock(walDb)).toBe("HELD");

      const captured = await captureBindingsFromLocalRegistry({ home: fx.home, registryPath: walDb });
      expect(captured.entries.map((e) => e.projectId)).toEqual(["ws-lock"]);

      // Both WAL writer lock and main DB shared lock stayed intact!
      expect(tryChildWrite(walDb)).toMatch(/^BUSY:/);
      expect(probeMainSharedLock(walDb)).toBe("HELD");

      walParent.exec("INSERT INTO scratch VALUES(10); COMMIT;");
      expect(walParent.prepare("SELECT v FROM scratch ORDER BY v").all()).toEqual([{ v: 10 }]);
    } finally {
      if (walParent.isTransaction) walParent.exec("ROLLBACK");
      walParent.close();
    }
  });

  it("distinguishes replacement by another ordinary directory at the same path, blocks silent registry recapture, and requires explicit reselection", async () => {
    const fx = makeFixture();
    const regFile = path.join(fx.baseDir, "registry.db");
    const [wsA] = seedRegistry(regFile, [{ name: "Drains", root: fx.projectA }], "delete");
    const idA = dirId(fx.projectA);
    const idB = dirId(fx.projectB);
    expect(idA).not.toEqual(idB);

    const saved = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    expect(saved.index.get(wsA!)?.rootIdentity).toEqual(idA);
    const beforeBytes = fs.readFileSync(saved.filePath);

    // Move A away and move unrelated ordinary directory B (with its own project-history) into A's exact path.
    // registry.db still holds the unchanged path string for wsA (the user did NOT reselect it).
    const movedA = path.join(fx.scratch, "drains-moved-away");
    fs.renameSync(fx.projectA, movedA);
    fs.renameSync(fx.projectB, fx.projectA);

    const reloaded = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope });
    expect(reloaded.get(wsA!)?.rootIdentity).toEqual(idA);
    expect(await reloaded.inspectRoot(wsA!)).toMatchObject({
      status: "replaced",
      projectId: wsA,
      root: fx.projectA,
      reason: expect.stringMatching(/different directory|explicit rebinding/i),
    });
    const verified = await reloaded.verifyAll();
    expect(verified.ready).toEqual([]);
    expect(verified.unavailable).toHaveLength(1);
    expect(verified.unavailable[0]).toMatchObject({ status: "replaced", projectId: wsA });

    // 1. Routine real registry recapture at the unchanged path MUST NOT silently treat B as a user rebind!
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry" },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);
    expect(await loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope }).inspectRoot(wsA!)).toMatchObject({
      status: "replaced",
    });

    // 2. Routine bindings capture without rebindProjectIds (or with an unrelated projectId) also refuses and keeps A's identity!
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "bindings", bindings: [{ projectId: wsA!, name: "Drains", root: fx.projectA }] },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
        rebindProjectIds: ["some-other-project"],
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);

    // 3. Explicit trusted user reselection listing wsA in rebindProjectIds updates identity to B and restores readiness.
    const rebound = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "bindings", bindings: [{ projectId: wsA!, name: "Drains Reselected", root: fx.projectA }] },
      expectedGeneration: 1,
      expectedRevision: saved.index.revision,
      sourceGeneration: 2,
      rebindProjectIds: [wsA!],
    });
    expect(rebound.index.get(wsA!)?.rootIdentity).toEqual(idB);
    expect(await rebound.index.inspectRoot(wsA!)).toMatchObject({
      status: "ready",
      projectId: wsA,
      root: fx.projectA,
      historyPath: path.join(fx.projectA, "project-history"),
    });

    // Missing or invalid rootIdentity in persisted index or save input fails closed.
    await expect(
      saveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        entries: [{ ...rebound.index.list()[0]!, rootIdentity: { dev: "bad", ino: "1" } }],
        expectedGeneration: 2,
        sourceGeneration: 3,
      }),
    ).rejects.toMatchObject({ code: "corrupt_index" });
  });

  it("preserves the earlier index byte-identically on wrong SQLite databases while allowing valid base registries without atlas_projects", async () => {
    const fx = makeFixture();
    const validReg = path.join(fx.baseDir, "registry.db");
    seedRegistry(validReg, [{ name: "Drains", root: fx.projectA }], "delete");

    const saved = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    const beforeBytes = fs.readFileSync(saved.filePath);

    // 1. Unrelated private SQLite database without workstreams/base tables must fail and NOT wipe the index.
    const wrongDb = path.join(fx.scratch, "unrelated.db");
    const udb = new DatabaseSync(wrongDb);
    try {
      udb.exec("PRAGMA journal_mode=DELETE; CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT);");
    } finally {
      udb.close();
    }
    fs.chmodSync(wrongDb, 0o600);
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry", registryPath: wrongDb },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "corrupt_index" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);

    // 2. Partial schema missing required workstreams columns also fails closed and preserves earlier index.
    const partialDb = path.join(fx.scratch, "partial.db");
    const pdb = new DatabaseSync(partialDb);
    try {
      pdb.exec("PRAGMA journal_mode=DELETE; CREATE TABLE workstreams(id TEXT); CREATE TABLE agents(id TEXT);");
    } finally {
      pdb.close();
    }
    fs.chmodSync(partialDb, 0o600);
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry", registryPath: partialDb },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "corrupt_index" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);

    // 3. Valid full base Registry that has never created optional atlas_projects still succeeds cleanly as 0 entries.
    const emptyBaseReg = path.join(fx.scratch, "base-no-atlas.db");
    const reg = new Registry(emptyBaseReg, { cacheFile: ":memory:" });
    reg.close();
    fs.chmodSync(emptyBaseReg, 0o600);
    const emptyCap = await captureBindingsFromLocalRegistry({ home: fx.home, registryPath: emptyBaseReg });
    expect(emptyCap.entries).toEqual([]);
  });

  it("holds one consistent SQLite snapshot across guards and join in WAL/DELETE modes and rejects unstable or replaced sources", async () => {
    const fx = makeFixture();

    // 1. WAL mode: commit adding hub_cutover_hold + a new atlas_projects row BETWEEN guard checks and join
    // must NOT leak into the active BEGIN snapshot, and the next capture refuses while preserving prior index!
    const walReg = path.join(fx.scratch, "snapshot-wal.db");
    const [wsBefore] = seedRegistry(walReg, [{ name: "Before", root: fx.projectA }], "wal");
    const saved = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry", registryPath: walReg },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    const beforeBytes = fs.readFileSync(saved.filePath);

    const walWriter = new DatabaseSync(walReg);
    try {
      walWriter.exec("PRAGMA journal_mode=WAL; SELECT 1 FROM workstreams;");
      if (fs.existsSync(walReg + "-wal")) fs.chmodSync(walReg + "-wal", 0o600);
      if (fs.existsSync(walReg + "-shm")) fs.chmodSync(walReg + "-shm", 0o600);
      const snap = await captureBindingsFromLocalRegistry({
        home: fx.home,
        registryPath: walReg,
        onAfterGuards: () => {
          // Commit both a new project AND suspension marker while child is inside BEGIN between guard checks and join.
          walWriter.exec("BEGIN IMMEDIATE");
          walWriter.prepare("INSERT INTO workstreams(id, name, main_agent_id, created_at) VALUES('ws-after', 'After', NULL, 2)").run();
          walWriter.prepare("INSERT INTO atlas_projects(workstream_id, root, chosen_at) VALUES('ws-after', ?, 2)").run(fx.projectB);
          walWriter.exec("CREATE TABLE hub_cutover_hold(id TEXT NOT NULL) STRICT; INSERT INTO hub_cutover_hold VALUES('hold-mid'); COMMIT;");
        },
      });
      expect(snap.entries.map((e) => e.projectId)).toEqual([wsBefore]);
    } finally {
      walWriter.close();
    }
    // Next capture sees the committed suspension and keeps previous index byte-identical.
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry", registryPath: walReg },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "suspended_registry" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);

    // 2. DELETE mode: real SQLite SHARED lock (NOT immutable=1) blocks a competing commit between guard checks and join!
    const delReg = path.join(fx.scratch, "snapshot-del.db");
    const [wsDel] = seedRegistry(delReg, [{ name: "DelProj", root: fx.projectA }], "delete");
    let competeResult = "";
    const delCap = await captureBindingsFromLocalRegistry({
      home: fx.home,
      registryPath: delReg,
      onAfterGuards: () => {
        competeResult = execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import { DatabaseSync } from "node:sqlite";
             const d = new DatabaseSync(process.argv[1]);
             d.exec("PRAGMA busy_timeout=0");
             try { d.exec("BEGIN IMMEDIATE; CREATE TABLE hub_cutover_hold(id TEXT); COMMIT;"); console.log("COMMIT"); }
             catch (e) { console.log("BUSY:" + (e instanceof Error ? e.message : String(e))); }
             finally { d.close(); }`,
            delReg,
          ],
          { encoding: "utf8", timeout: 5000 },
        ).trim();
      },
    });
    expect(competeResult).toMatch(/^BUSY:/);
    expect(delCap.entries.map((e) => e.projectId)).toEqual([wsDel]);
    for (const s of ["-wal", "-shm", "-journal"]) expect(fs.existsSync(delReg + s)).toBe(false);

    // 3. Quiescent closed WAL DB becoming active mid-read is rejected as unstable and preserves prior index.
    const closedWal = path.join(fx.scratch, "closed-wal-mutate.db");
    seedRegistry(closedWal, [{ name: "Quiescent", root: fx.projectA }], "wal");
    expect(fs.existsSync(closedWal + "-wal")).toBe(false);
    let intruder: DatabaseSync | undefined;
    try {
      await expect(
        captureAndSaveLaptopProjectIndex({
          home: fx.home,
          scope: fx.scope,
          source: {
            kind: "registry",
            registryPath: closedWal,
            onAfterGuards: () => {
              intruder = new DatabaseSync(closedWal);
              intruder.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; INSERT INTO workstreams(id, name, main_agent_id, created_at) VALUES('ws-intr', 'Intr', NULL, 3); COMMIT;");
              if (fs.existsSync(closedWal + "-wal")) fs.chmodSync(closedWal + "-wal", 0o600);
              if (fs.existsSync(closedWal + "-shm")) fs.chmodSync(closedWal + "-shm", 0o600);
            },
          },
          expectedGeneration: 1,
          expectedRevision: saved.index.revision,
          sourceGeneration: 2,
        }),
      ).rejects.toMatchObject({ code: "unsafe_path" });
    } finally {
      intruder?.close();
    }
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);

    // 4. Replacing registry.db inode mid-capture OR before publish rejects unsafe_path and keeps prior index byte-identical.
    const swapReg = path.join(fx.scratch, "swap-reg.db");
    const altReg1 = path.join(fx.scratch, "alt-reg-1.db");
    const altReg2 = path.join(fx.scratch, "alt-reg-2.db");
    seedRegistry(swapReg, [{ name: "Orig", root: fx.projectA }], "delete");
    seedRegistry(altReg1, [{ name: "Alt1", root: fx.projectB }], "delete");
    seedRegistry(altReg2, [{ name: "Alt2", root: fx.projectB }], "delete");
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: {
          kind: "registry",
          registryPath: swapReg,
          onAfterGuards: () => {
            fs.renameSync(altReg1, swapReg);
          },
        },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);

    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry", registryPath: swapReg },
        expectedGeneration: 1,
        expectedRevision: saved.index.revision,
        sourceGeneration: 2,
        beforeRename: () => {
          fs.renameSync(altReg2, swapReg);
        },
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    expect(fs.readFileSync(saved.filePath).equals(beforeBytes)).toBe(true);
  }, 15_000);

  it("preserves last known identity for still-selected skipped projects across repeated scans/restarts while allowing original return, true removal, and explicit rebind", async () => {
    const fx = makeFixture();
    const regFile = path.join(fx.baseDir, "registry.db");
    const healthyRoot = path.join(fx.home, "projects", "healthy");
    fs.mkdirSync(path.join(healthyRoot, "project-history"), { recursive: true });
    fs.writeFileSync(path.join(healthyRoot, "project-history", "2026-04-04_h.md"), "# Healthy\n");

    // Seed registry with project A and healthy project H; keep A's map.md canary untouched throughout.
    const [wsA, wsH] = seedRegistry(
      regFile,
      [
        { name: "Drains", root: fx.projectA },
        { name: "Healthy", root: healthyRoot },
      ],
      "delete",
    );
    const idA = dirId(fx.projectA);
    const idB = dirId(fx.projectB);
    const idH = dirId(healthyRoot);
    const mapFileA = mapPath(fx.projectA, fx.home);
    const mapBytesBefore = fs.readFileSync(mapFileA);
    const mapStatBefore = fs.lstatSync(mapFileA, { bigint: true });

    // Capture 1: both A and H are healthy and bound.
    const cap1 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    expect(cap1.skipped).toEqual([]);
    expect(cap1.index.get(wsA!)?.rootIdentity).toEqual(idA);
    expect(cap1.index.get(wsH!)?.rootIdentity).toEqual(idH);

    // Move A away (temporarily missing) while registry still selects A and H.
    const movedA = path.join(fx.scratch, "drains-temporarily-away");
    fs.renameSync(fx.projectA, movedA);

    // Capture 2 (first absence): skips A, succeeds for H, and PRESERVES A's last known identity!
    const cap2 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 1,
      expectedRevision: cap1.index.revision,
      sourceGeneration: 2,
    });
    expect(cap2.skipped).toEqual([{ projectId: wsA, reason: "missing-root", root: fx.projectA }]);
    const reload2 = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 2 });
    expect(reload2.get(wsA!)?.rootIdentity).toEqual(idA);
    expect(reload2.get(wsH!)?.rootIdentity).toEqual(idH);
    expect(await reload2.inspectRoot(wsA!)).toMatchObject({
      status: "missing",
      reason: expect.stringMatching(/retry if the original folder returns/i),
    });
    const ver2 = await reload2.verifyAll();
    expect(ver2.ready.map((p) => p.projectId)).toEqual([wsH]);
    expect(ver2.unavailable.map((u) => [u.projectId, u.status])).toEqual([[wsA, "missing"]]);

    // Capture 3 (repeated absence across another scan/restart, while H is still healthy): A's identity STILL preserved!
    const cap3 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 2,
      expectedRevision: cap2.index.revision,
      sourceGeneration: 3,
    });
    expect(cap3.skipped).toEqual([{ projectId: wsA, reason: "missing-root", root: fx.projectA }]);
    const reload3 = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 3 });
    expect(reload3.get(wsA!)?.rootIdentity).toEqual(idA);
    const bytesAfterAbsence = fs.readFileSync(cap3.filePath);

    // Place unrelated ordinary directory B (with its own project-history) at A's old path.
    // Capture 4 WITHOUT rebindProjectIds MUST reject replacement and keep index byte-identical (still pinned to A)!
    fs.renameSync(fx.projectB, fx.projectA);
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry" },
        expectedGeneration: 3,
        expectedRevision: cap3.index.revision,
        sourceGeneration: 4,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    expect(fs.readFileSync(cap3.filePath).equals(bytesAfterAbsence)).toBe(true);
    const reloadReplaced = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 3 });
    expect(await reloadReplaced.inspectRoot(wsA!)).toMatchObject({
      status: "replaced",
      reason: expect.stringMatching(/different directory|Notes persist/i),
    });
    const verReplaced = await reloadReplaced.verifyAll();
    expect(verReplaced.ready.map((p) => p.projectId)).toEqual([wsH]);
    expect(verReplaced.unavailable.map((u) => [u.projectId, u.status])).toEqual([[wsA, "replaced"]]);

    // Original A returns to its path (move B back out, restore movedA): recapture succeeds WITHOUT rebindProjectIds!
    fs.renameSync(fx.projectA, fx.projectB);
    fs.renameSync(movedA, fx.projectA);
    const capReturned = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 3,
      expectedRevision: cap3.index.revision,
      sourceGeneration: 4,
    });
    expect(capReturned.skipped).toEqual([]);
    expect(capReturned.index.get(wsA!)?.rootIdentity).toEqual(idA);
    expect(await capReturned.index.inspectRoot(wsA!)).toMatchObject({ status: "ready", projectId: wsA });

    // Move A away again and put B at A's path -> explicit trusted reselection with rebindProjectIds adopts B cleanly!
    fs.renameSync(fx.projectA, movedA);
    fs.renameSync(fx.projectB, fx.projectA);
    const capRebound = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 4,
      expectedRevision: capReturned.index.revision,
      sourceGeneration: 5,
      rebindProjectIds: [wsA!],
    });
    expect(capRebound.index.get(wsA!)?.rootIdentity).toEqual(idB);
    expect(await capRebound.index.inspectRoot(wsA!)).toMatchObject({ status: "ready", projectId: wsA });

    // True explicit removal in registry (DELETE from atlas_projects): A is genuinely removed while H remains!
    const db = new DatabaseSync(regFile);
    try {
      db.prepare("DELETE FROM atlas_projects WHERE workstream_id = ?").run(wsA!);
    } finally {
      db.close();
    }
    const capRemoved = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 5,
      expectedRevision: capRebound.index.revision,
      sourceGeneration: 6,
    });
    expect(capRemoved.skipped).toEqual([]);
    const reloadRemoved = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 6 });
    expect(reloadRemoved.get(wsA!)).toBeNull();
    expect(reloadRemoved.list().map((p) => p.projectId)).toEqual([wsH]);

    // Verify map.md stayed completely untouched across all captures, absences, rejections, rebinds, and removals.
    expect(fs.readFileSync(mapFileA).equals(mapBytesBefore)).toBe(true);
    const mapStatAfter = fs.lstatSync(mapFileA, { bigint: true });
    expect(mapStatAfter.ino).toBe(mapStatBefore.ino);
    expect(mapStatAfter.mtimeNs).toBe(mapStatBefore.mtimeNs);
  });

  it("drops old A when selection changes A->B with B unavailable across reloads and repeated skipped captures, while allowing B on return and preserving B's replacement checks", async () => {
    const fx = makeFixture();
    const regFile = path.join(fx.baseDir, "registry.db");
    const healthyRoot = path.join(fx.home, "projects", "healthy-changed");
    fs.mkdirSync(path.join(healthyRoot, "project-history"), { recursive: true });
    fs.writeFileSync(path.join(healthyRoot, "project-history", "2026-04-04_ok.md"), "# Healthy\n");

    const [wsP, wsH] = seedRegistry(
      regFile,
      [
        { name: "Study", root: fx.projectA },
        { name: "Healthy", root: healthyRoot },
      ],
      "delete",
    );
    const idA = dirId(fx.projectA);
    const idB = dirId(fx.projectB);
    const idH = dirId(healthyRoot);
    const mapFileA = mapPath(fx.projectA, fx.home);
    const mapBytesBeforeA = fs.readFileSync(mapFileA);

    // 1. Capture 1: P -> A and H -> Healthy are both ready.
    const cap1 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    expect(cap1.index.get(wsP!)?.root).toBe(fx.projectA);
    expect(cap1.index.get(wsP!)?.rootIdentity).toEqual(idA);
    expect(cap1.index.get(wsH!)?.rootIdentity).toEqual(idH);

    // 2. Change selection P from A -> B in registry, leave A intact on disk, and move B away (unavailable).
    const movedB = path.join(fx.scratch, "glaciers-away");
    fs.renameSync(fx.projectB, movedB);
    const db = new DatabaseSync(regFile);
    try {
      db.prepare("UPDATE atlas_projects SET root = ? WHERE workstream_id = ?").run(fx.projectB, wsP!);
    } finally {
      db.close();
    }

    // Capture 2: B is skipped; old A MUST NOT be carried into gen 2 or exposed as ready!
    const cap2 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 1,
      expectedRevision: cap1.index.revision,
      sourceGeneration: 2,
    });
    expect(cap2.skipped).toEqual([{ projectId: wsP, reason: "missing-root", root: fx.projectB }]);
    const reload2 = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 2 });
    expect(reload2.get(wsP!)).toBeNull();
    expect(reload2.list().map((p) => p.projectId)).toEqual([wsH]);
    await expect(reload2.inspectRoot(wsP!)).rejects.toMatchObject({ code: "not_found" });
    const ver2 = await reload2.verifyAll();
    expect(ver2.ready.map((p) => [p.projectId, p.root])).toEqual([[wsH, healthyRoot]]);
    expect(ver2.unavailable).toEqual([]);

    // 3. Repeated skipped capture (Capture 3) while B is still unavailable: A stays inaccessible, H stays ready.
    const cap3 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 2,
      expectedRevision: cap2.index.revision,
      sourceGeneration: 3,
    });
    expect(cap3.skipped).toEqual([{ projectId: wsP, reason: "missing-root", root: fx.projectB }]);
    const reload3 = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 3 });
    expect(reload3.get(wsP!)).toBeNull();
    expect((await reload3.verifyAll()).ready.map((p) => p.projectId)).toEqual([wsH]);

    // 4. B returns on disk BEFORE recapture: offline reload STILL does not expose A (and waits for recapture to verify B).
    fs.renameSync(movedB, fx.projectB);
    const reloadBeforeRecapture = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 3 });
    expect(reloadBeforeRecapture.get(wsP!)).toBeNull();
    expect((await reloadBeforeRecapture.verifyAll()).ready.map((p) => [p.projectId, p.root])).toEqual([[wsH, healthyRoot]]);

    // 5. Recapture AFTER B returns (Capture 4): P is now cleanly bound to B (idB), never A!
    const cap4 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 3,
      expectedRevision: cap3.index.revision,
      sourceGeneration: 4,
    });
    expect(cap4.skipped).toEqual([]);
    const reload4 = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 4 });
    expect(reload4.get(wsP!)).toEqual({
      projectId: wsP,
      name: "Study",
      root: fx.projectB,
      rootIdentity: idB,
      notePath: mapPath(fx.projectB, fx.home),
      historyPath: path.join(fx.projectB, "project-history"),
    });
    expect(await reload4.inspectRoot(wsP!)).toMatchObject({ status: "ready", projectId: wsP, root: fx.projectB });
    expect((await reload4.verifyAll()).ready.map((p) => [p.projectId, p.root])).toEqual([
      [wsP, fx.projectB],
      [wsH, healthyRoot],
    ].sort(([a], [b]) => (a! < b! ? -1 : 1)));

    // 6. Once B is bound, same-selection absence -> unrelated replacement at B's path is still rejected, while original B returning succeeds!
    fs.renameSync(fx.projectB, movedB);
    const cap5 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 4,
      expectedRevision: cap4.index.revision,
      sourceGeneration: 5,
    });
    expect(cap5.skipped).toEqual([{ projectId: wsP, reason: "missing-root", root: fx.projectB }]);
    expect(loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 5 }).get(wsP!)?.rootIdentity).toEqual(idB);

    const unrelatedAtB = path.join(fx.home, "unrelated-folder");
    fs.mkdirSync(path.join(unrelatedAtB, "project-history"), { recursive: true });
    fs.renameSync(unrelatedAtB, fx.projectB);
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry" },
        expectedGeneration: 5,
        expectedRevision: cap5.index.revision,
        sourceGeneration: 6,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });
    expect(await loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 5 }).inspectRoot(wsP!)).toMatchObject({
      status: "replaced",
      root: fx.projectB,
    });

    // Original B returning succeeds without rebindProjectIds.
    fs.rmSync(fx.projectB, { recursive: true, force: true });
    fs.renameSync(movedB, fx.projectB);
    const cap6 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 5,
      expectedRevision: cap5.index.revision,
      sourceGeneration: 6,
    });
    expect(cap6.index.get(wsP!)?.rootIdentity).toEqual(idB);
    expect(await cap6.index.inspectRoot(wsP!)).toMatchObject({ status: "ready", root: fx.projectB });

    // 7. Symlinked changed root pointing back to A, duplicate-id carrying old B, and direct save omitting skipped.root all fail closed!
    const linkToA = path.join(fx.home, "changed-symlink-to-a");
    fs.symlinkSync(fx.projectA, linkToA);
    const capSym = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: {
        kind: "bindings",
        bindings: [
          { projectId: wsP!, name: "Study", root: linkToA },
          { projectId: wsP!, name: "Study", root: fx.projectB }, // duplicate-id must not restore old B!
          { projectId: wsH!, name: "Healthy", root: healthyRoot },
        ],
      },
      expectedGeneration: 6,
      expectedRevision: cap6.index.revision,
      sourceGeneration: 7,
    });
    expect(capSym.index.get(wsP!)).toBeNull();
    expect(capSym.index.get(wsH!)?.root).toBe(healthyRoot);

    // Direct saveLaptopProjectIndex with skipped item omitting root must NOT restore prior binding (fail closed).
    const reAdded = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "bindings", bindings: [{ projectId: wsP!, name: "Study", root: fx.projectA }] },
      expectedGeneration: 7,
      expectedRevision: capSym.index.revision,
      sourceGeneration: 8,
    });
    expect(reAdded.index.get(wsP!)?.root).toBe(fx.projectA);
    const savedNoRoot = await saveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      entries: [],
      skipped: [{ projectId: wsP!, reason: "missing-root" }],
      expectedGeneration: 8,
      expectedRevision: reAdded.index.revision,
      sourceGeneration: 9,
    });
    expect(savedNoRoot.index.get(wsP!)).toBeNull();

    // A's map.md stayed completely untouched throughout.
    expect(fs.readFileSync(mapFileA).equals(mapBytesBeforeA)).toBe(true);
  });

  it("separates display label fallback from folder identity so tabbed or corrected Registry names never repin a replacement or revive a prior root", async () => {
    const fx = makeFixture();
    const regFile = path.join(fx.baseDir, "registry.db");
    const healthyRoot = path.join(fx.home, "projects", "healthy-label");
    fs.mkdirSync(path.join(healthyRoot, "project-history"), { recursive: true });

    const [wsP, wsH] = seedRegistry(
      regFile,
      [
        { name: "Study A", root: fx.projectA },
        { name: "Healthy", root: healthyRoot },
      ],
      "delete",
    );
    const idA = dirId(fx.projectA);
    const idH = dirId(healthyRoot);
    const mapFileA = mapPath(fx.projectA, fx.home);
    const mapBytesBefore = fs.readFileSync(mapFileA);

    // 1. Capture 1: P -> A with clean label "Study A".
    const cap1 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 0,
      sourceGeneration: 1,
    });
    expect(cap1.index.get(wsP!)?.name).toBe("Study A");
    expect(cap1.index.get(wsP!)?.rootIdentity).toEqual(idA);

    // 2. Rename P via real Registry.updateWorkstream to a literal tab ("Study\tA") accepted by Registry.workstreamName.
    const renameInRegistry = (nextName: string, nextRoot?: string) => {
      const reg = new Registry(regFile, { cacheFile: ":memory:" });
      try {
        reg.updateWorkstream(wsP!, { name: nextName });
        if (nextRoot !== undefined) reg.atlas.choose(wsP!, nextRoot, Date.now());
        reg.getDatabase().exec("PRAGMA journal_mode=DELETE");
      } finally {
        reg.close();
      }
      fs.chmodSync(regFile, 0o600);
    };
    renameInRegistry("Study\tA");

    // Capture 2 + reload: fallback label keeps P bound to A with idA (never dropped!).
    const cap2 = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 1,
      expectedRevision: cap1.index.revision,
      sourceGeneration: 2,
    });
    expect(cap2.skipped).toEqual([]);
    const reload2 = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 2 });
    expect(reload2.get(wsP!)).toMatchObject({
      projectId: wsP,
      name: "Study A",
      root: fx.projectA,
      rootIdentity: idA,
    });
    expect(await reload2.inspectRoot(wsP!)).toMatchObject({ status: "ready", root: fx.projectA });
    const bytesAtGen2 = fs.readFileSync(cap2.filePath);

    // 3. Replace directory at A with an unrelated folder (new inode) and test BOTH while tabbed AND after correcting the name (no rebindProjectIds)!
    const movedA = path.join(fx.scratch, "study-a-moved");
    fs.renameSync(fx.projectA, movedA);
    const replacement = path.join(fx.scratch, "unrelated-replacement");
    fs.mkdirSync(path.join(replacement, "project-history"), { recursive: true });
    fs.renameSync(replacement, fx.projectA);

    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry" },
        expectedGeneration: 2,
        expectedRevision: cap2.index.revision,
        sourceGeneration: 3,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });

    // Correct only the display name back to "Study A" -> Capture 3 STILL rejects unrelated replacement at A!
    renameInRegistry("Study A");
    await expect(
      captureAndSaveLaptopProjectIndex({
        home: fx.home,
        scope: fx.scope,
        source: { kind: "registry" },
        expectedGeneration: 2,
        expectedRevision: cap2.index.revision,
        sourceGeneration: 3,
      }),
    ).rejects.toMatchObject({ code: "unsafe_path" });

    expect(fs.readFileSync(cap2.filePath).equals(bytesAtGen2)).toBe(true);
    const reloadAfterReplace = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 2 });
    expect(reloadAfterReplace.get(wsP!)?.rootIdentity).toEqual(idA);
    expect(await reloadAfterReplace.inspectRoot(wsP!)).toMatchObject({ status: "replaced", root: fx.projectA });
    expect((await reloadAfterReplace.verifyAll()).ready.map((p) => p.projectId)).toEqual([wsH]);
    expect((await reloadAfterReplace.verifyAll()).unavailable.map((u) => [u.projectId, u.status])).toEqual([[wsP, "replaced"]]);

    // 4. Restore original A, then verify control-only name falls back to folder basename while preserving idA,
    //    and changed root A -> unavailable B with tabbed name NEVER revives A!
    fs.rmSync(fx.projectA, { recursive: true, force: true });
    fs.renameSync(movedA, fx.projectA);
    const capControl = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: {
        kind: "bindings",
        bindings: [
          { projectId: wsP!, name: "\x07\x08\t", root: fx.projectA },
          { projectId: wsH!, name: "Healthy", root: healthyRoot },
        ],
      },
      expectedGeneration: 2,
      expectedRevision: cap2.index.revision,
      sourceGeneration: 3,
    });
    expect(capControl.index.get(wsP!)?.name).toBe(path.basename(fx.projectA));
    expect(capControl.index.get(wsP!)?.rootIdentity).toEqual(idA);

    // Direct saveLaptopProjectIndex with skipped invalid-name: unchanged root preserves idA; changed root drops old A!
    const keptUnchanged = await saveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      entries: [capControl.index.get(wsH!)!],
      skipped: [{ projectId: wsP!, reason: "invalid-name", root: fx.projectA }],
      expectedGeneration: 3,
      expectedRevision: capControl.index.revision,
      sourceGeneration: 4,
    });
    expect(keptUnchanged.index.get(wsP!)?.rootIdentity).toEqual(idA);

    // Changed selection A -> missing B with tabbed name in Registry MUST drop A (never revive A).
    const movedB = path.join(fx.scratch, "glaciers-away-label");
    fs.renameSync(fx.projectB, movedB);
    renameInRegistry("Study\tB", fx.projectB);
    const capChangedMissing = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: { kind: "registry" },
      expectedGeneration: 4,
      expectedRevision: keptUnchanged.index.revision,
      sourceGeneration: 5,
    });
    expect(capChangedMissing.skipped).toEqual([{ projectId: wsP, reason: "missing-root", root: fx.projectB }]);
    const reloadChanged = loadLaptopProjectIndex({ home: fx.home, expectedScope: fx.scope, minGeneration: 5 });
    expect(reloadChanged.get(wsP!)).toBeNull();
    expect(reloadChanged.get(wsH!)?.rootIdentity).toEqual(idH);
    expect((await reloadChanged.verifyAll()).ready.map((p) => p.projectId)).toEqual([wsH]);

    // Direct saveLaptopProjectIndex with skipped invalid-name pointing to a DIFFERENT root also never revives A!
    const restoredA = await captureAndSaveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      source: {
        kind: "bindings",
        bindings: [
          { projectId: wsP!, name: "Study A", root: fx.projectA },
          { projectId: wsH!, name: "Healthy", root: healthyRoot },
        ],
      },
      expectedGeneration: 5,
      expectedRevision: capChangedMissing.index.revision,
      sourceGeneration: 6,
    });
    const droppedChanged = await saveLaptopProjectIndex({
      home: fx.home,
      scope: fx.scope,
      entries: [restoredA.index.get(wsH!)!],
      skipped: [{ projectId: wsP!, reason: "invalid-name", root: fx.projectB }],
      expectedGeneration: 6,
      expectedRevision: restoredA.index.revision,
      sourceGeneration: 7,
    });
    expect(droppedChanged.index.get(wsP!)).toBeNull();
    expect(fs.readFileSync(mapFileA).equals(mapBytesBefore)).toBe(true);
  });
});
