import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AtlasMap, AtlasNote } from "../shared/projectAtlas.ts";
import { handleAtlasRoute } from "../server/atlasRoutes.ts";
import { tokenMatches } from "../server/auth.ts";
import {
  createLaptopFallbackHandler,
  createLaptopFallbackProjectIndex,
  generateFallbackToken,
  inspectSealedLegacyProfile,
  loadLaptopFallbackConfig,
  readLocalAuthToken,
  startLaptopFallbackServer,
  type LaptopFallbackProjectEntry,
  type LaptopFallbackProjectIndex,
  type LaptopFallbackServer,
} from "../server/laptopFallback.ts";
import { Registry } from "../server/registry.ts";
import { logicalStateDigest } from "../server/registryBackup.ts";
import { sourceMarker } from "../server/registryTransfer.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";
import { decodeMap, loadMap, mapPath, saveMap } from "../server/researchMap.ts";

// Synthetic temporary profiles only. No real user projects, credentials or Hub processes.
const onMac = process.platform === "darwin";

const note = (id: string, text = id, more: Partial<AtlasNote> = {}): AtlasNote => ({
  id,
  text,
  x: 10,
  y: 20,
  color: "",
  group: null,
  files: [],
  history: [],
  ...more,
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
  return {
    sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    entries: fs.readdirSync(path.dirname(file)).sort(),
  };
}

function rawRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    hostHeader?: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        agent: false,
        method: options.method ?? "GET",
        path: options.path,
        headers: {
          ...(options.hostHeader !== undefined ? { host: options.hostHeader } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON body.
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json, text });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function installCutoverGuards(registryFile: string, marker: string): void {
  const db = new DatabaseSync(registryFile);
  try {
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name != 'hub_cutover_hold' ORDER BY name")
      .all() as { name: string }[];
    db.exec("CREATE TABLE hub_cutover_hold(id TEXT NOT NULL) STRICT");
    db.prepare("INSERT INTO hub_cutover_hold VALUES(?)").run(marker);
    for (const { name } of tables) {
      for (const op of ["INSERT", "UPDATE", "DELETE"]) {
        const trigger = `hub_cutover_${op.toLowerCase()}_${name}`;
        db.exec(`CREATE TRIGGER ${trigger} BEFORE ${op} ON "${name}" BEGIN SELECT RAISE(ABORT,'Registry suspended'); END`);
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

const temps: string[] = [];
const dirId = (dir: string) => {
  const st = fs.lstatSync(dir, { bigint: true });
  return { dev: st.dev.toString(), ino: st.ino.toString() };
};

const activeServers: LaptopFallbackServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const srv of activeServers.splice(0).reverse()) {
    await srv.close();
  }
  for (const dir of temps.splice(0)) {
    for (const walk of [
      path.join(dir, "home/.config/agent-manager/registry.db"),
      path.join(dir, "home/.config/agent-manager/writer/authority.db"),
      path.join(dir, "home/.config/agent-manager/token"),
    ]) {
      try {
        fs.chmodSync(walk, 0o600);
      } catch {
        // Ignore missing files.
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createSyntheticProfile(stage: "active" | "held" | "offered" | "sealed") {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-phase5-")));
  temps.push(scratch);
  const home = path.join(scratch, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const configDir = path.join(home, ".config", "agent-manager");
  const registryFile = path.join(configDir, "registry.db");
  const authorityFile = path.join(configDir, "writer", "authority.db");
  const tokenFile = path.join(configDir, "token");
  const token = randomBytes(32).toString("hex");
  const fallbackToken = generateFallbackToken();

  const projectRootA = path.join(home, "drains");
  const projectRootB = path.join(home, "glaciers");
  const noHistoryRoot = path.join(home, "no-history");
  fs.mkdirSync(path.join(projectRootA, "project-history"), { recursive: true });
  fs.mkdirSync(path.join(projectRootB, "project-history"), { recursive: true });
  fs.mkdirSync(path.join(noHistoryRoot, "project-history"), { recursive: true });

  fs.writeFileSync(
    path.join(projectRootA, "project-history", "2026-02-01_baseline.md"),
    "---\ndate: 2026-02-01\nsignificance: major\n---\n# Baseline decision\n\nKeep the legacy registry sealed.\n",
  );
  fs.writeFileSync(
    path.join(projectRootA, "project-history", "2026-01-10_[superseded]_draft.md"),
    "---\ndate: 2026-01-10\nsignificance: minor\n---\n# Older draft\n\nSuperseded.\n",
  );
  fs.writeFileSync(
    path.join(projectRootA, "project-history", "CURRENT.md"),
    "# Current\n\nFallback serves Notes and History offline.\n",
  );
  fs.writeFileSync(path.join(projectRootA, "notes.md"), "# Field notes\n\nDrainage observations.\n");
  fs.writeFileSync(path.join(projectRootA, "plot.png"), Buffer.from([137, 80, 78, 71]));
  fs.writeFileSync(path.join(projectRootA, "paper.pdf"), "%PDF-1.4\n");
  fs.writeFileSync(path.join(projectRootA, "analyze.py"), "print('synthetic')\n");
  fs.writeFileSync(path.join(projectRootA, "table.parquet"), "PAR1");
  fs.writeFileSync(path.join(projectRootA, ".env"), "SECRET=synthetic\n");
  fs.writeFileSync(path.join(projectRootA, "run.command"), "#!/bin/sh\necho no\n");
  fs.writeFileSync(path.join(projectRootA, "helper.sh"), "#!/bin/sh\necho no\n");
  fs.writeFileSync(path.join(home, "outside.md"), "# Outside project\n");
  fs.symlinkSync(path.join(home, "outside.md"), path.join(projectRootA, "escape.md"));
  fs.symlinkSync(path.join(projectRootA, "run.command"), path.join(projectRootA, "disguised.pdf"));

  fs.writeFileSync(
    path.join(projectRootB, "project-history", "2026-03-01_glacier.md"),
    "# Glacier note\n\nOther project.\n",
  );
  fs.writeFileSync(
    path.join(noHistoryRoot, "project-history", "2026-03-05_hidden.md"),
    "# Hidden\n\nUnbound history folder.\n",
  );

  vi.stubEnv("HOME", home);
  vi.stubEnv("AM_REGISTRY", undefined);
  reserveServiceProfile().close();
  fs.writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });

  let wsId = "";
  let stateDigest = "";
  const reg = new Registry(registryFile, { cacheFile: ":memory:" });
  try {
    const db = reg.getDatabase();
    db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
      ('thread','codex-app','codex','codex-app',NULL,NULL,'synthetic-1',1,2);`);
    wsId = reg.createWorkstream("Drains", "thread", 3).id;
    reg.atlas.choose(wsId, projectRootA, 4);
    stateDigest = logicalStateDigest(db);
    db.exec("PRAGMA journal_mode=DELETE");
  } finally {
    reg.close();
  }
  fs.chmodSync(registryFile, 0o600);
  const backupSha256 = createHash("sha256").update(fs.readFileSync(registryFile)).digest("hex");

  const entries: LaptopFallbackProjectEntry[] = [
    {
      projectId: "proj-drains-01",
      name: "Drains",
      root: projectRootA,
      rootIdentity: dirId(projectRootA),
      notePath: mapPath(projectRootA, home),
      historyPath: path.join(projectRootA, "project-history"),
    },
    {
      projectId: "proj-no-history",
      root: noHistoryRoot,
      rootIdentity: dirId(noHistoryRoot),
      notePath: mapPath(noHistoryRoot, home),
      historyPath: null,
    },
  ];

  if (stage === "active") {
    return { scratch, home, configDir, registryFile, authorityFile, tokenFile, token, fallbackToken, wsId, projectRootA, projectRootB, noHistoryRoot, entries, backupSha256, holdId: null };
  }

  // Build exact cutover authority + registry guard state matching registryCutover.ts / registryTransfer.ts.
  const holdId = randomUUID();
  const seedSha256 = randomBytes(32).toString("hex");
  const challenge = stage === "sealed" ? randomBytes(32).toString("hex") : null;
  const signer = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });

  let marker: string = holdId;
  const authDb = new DatabaseSync(authorityFile);
  try {
    authDb.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    authDb.prepare("UPDATE writer SET hold=?, backup=?, state=? WHERE id=1").run(holdId, backupSha256, stateDigest);
    if (stage === "offered" || stage === "sealed") {
      authDb.exec("CREATE TABLE outgoing(hold TEXT NOT NULL, seed TEXT NOT NULL, signer BLOB NOT NULL, challenge TEXT) STRICT");
      authDb.prepare("INSERT INTO outgoing VALUES(?,?,?,?)").run(holdId, seedSha256, signer, challenge);
      marker = sourceMarker(authDb, holdId);
    }
    authDb.exec("COMMIT");
  } finally {
    authDb.close();
  }
  installCutoverGuards(registryFile, marker);

  return {
    scratch,
    home,
    configDir,
    registryFile,
    authorityFile,
    tokenFile,
    token,
    fallbackToken,
    wsId,
    projectRootA,
    projectRootB,
    noHistoryRoot,
    entries,
    backupSha256,
    holdId,
  };
}

describe("Phase 5 laptop fallback configuration and startup gates", () => {
  it("stays disabled by default and rejects non-loopback or invalid ports", () => {
    expect(loadLaptopFallbackConfig({})).toEqual({
      enabled: false,
      ready: false,
      host: null,
      port: null,
      configError: null,
    });
    expect(loadLaptopFallbackConfig({ AM_LAPTOP_FALLBACK_ENABLED: "1" })).toEqual({
      enabled: true,
      ready: true,
      host: "127.0.0.1",
      port: 7777,
      configError: null,
    });
    expect(loadLaptopFallbackConfig({ AM_LAPTOP_FALLBACK_ENABLED: "1", AM_LAPTOP_FALLBACK_HOST: "0.0.0.0" }).ready).toBe(false);
    expect(loadLaptopFallbackConfig({ AM_LAPTOP_FALLBACK_ENABLED: "1", AM_LAPTOP_FALLBACK_PORT: "70000" }).ready).toBe(false);
    expect(loadLaptopFallbackConfig({ AM_LAPTOP_FALLBACK_ENABLED: "1", AM_LAPTOP_FALLBACK_PORT: "abc" }).ready).toBe(false);
  });

  it("refuses startup unless explicitly enabled, loopback-bound, strictly sealed, and given a fresh per-process secret", async () => {
    const active = createSyntheticProfile("active");
    expect(() => inspectSealedLegacyProfile(active.home)).toThrow(/not sealed/);
    await expect(startLaptopFallbackServer({ enabled: true, home: active.home, projectIndex: active.entries, token: active.fallbackToken })).rejects.toThrow(/not sealed/);

    const held = createSyntheticProfile("held");
    expect(() => inspectSealedLegacyProfile(held.home)).toThrow(/not sealed/);

    const offered = createSyntheticProfile("offered");
    expect(() => inspectSealedLegacyProfile(offered.home)).toThrow(/not sealed/);

    const sealed = createSyntheticProfile("sealed");
    // Sealed profile blocks both normal writer reservation and Registry startup.
    expect(() => reserveServiceProfile()).toThrow(/suspended/);
    expect(() => new Registry(sealed.registryFile)).toThrow(/suspended/);

    await expect(startLaptopFallbackServer({ enabled: false, home: sealed.home, projectIndex: sealed.entries, token: sealed.fallbackToken })).rejects.toThrow(/disabled/);
    await expect(startLaptopFallbackServer({ enabled: true, host: "0.0.0.0", home: sealed.home, projectIndex: sealed.entries, token: sealed.fallbackToken })).rejects.toThrow(/loopback/);
    await expect(startLaptopFallbackServer({ enabled: true, port: 70000, home: sealed.home, projectIndex: sealed.entries, token: sealed.fallbackToken })).rejects.toThrow(/port/);

    // Explicit fresh secret is required; never defaults to ~/.config/agent-manager/token or reuses the normal server token.
    await expect(
      startLaptopFallbackServer({ enabled: true, home: sealed.home, projectIndex: sealed.entries, token: "" }),
    ).rejects.toThrow(/token/);
    await expect(
      startLaptopFallbackServer({ enabled: true, home: sealed.home, projectIndex: sealed.entries, token: sealed.token }),
    ).rejects.toThrow(/distinct from the normal server token/);

    // Missing normal token file still fails readLocalAuthToken, while fallback can start with its own fresh secret without creating a token file.
    fs.rmSync(sealed.tokenFile);
    expect(() => readLocalAuthToken(sealed.home)).toThrow();
    const noNormalTokenSrv = await startLaptopFallbackServer({
      enabled: true,
      home: sealed.home,
      projectIndex: sealed.entries,
      token: generateFallbackToken(),
    });
    await noNormalTokenSrv.close();
    expect(fs.existsSync(sealed.tokenFile)).toBe(false);

    // Group-readable or symlinked token file fails closed (explicit chmodSync so CI umask 077 does not mask 0o644 to 0o600).
    fs.writeFileSync(sealed.tokenFile, `${sealed.token}\n`, { mode: 0o600 });
    fs.chmodSync(sealed.tokenFile, 0o644);
    expect(() => readLocalAuthToken(sealed.home)).toThrow(/Unsafe token/);
    await expect(
      startLaptopFallbackServer({ enabled: true, home: sealed.home, projectIndex: sealed.entries, token: sealed.fallbackToken }),
    ).rejects.toThrow(/Unsafe token/);
    fs.chmodSync(sealed.tokenFile, 0o600);

    const movedToken = path.join(sealed.scratch, "moved-token");
    fs.renameSync(sealed.tokenFile, movedToken);
    fs.symlinkSync(movedToken, sealed.tokenFile);
    expect(() => readLocalAuthToken(sealed.home)).toThrow(/Unsafe token/);
    await expect(
      startLaptopFallbackServer({ enabled: true, home: sealed.home, projectIndex: sealed.entries, token: sealed.fallbackToken }),
    ).rejects.toThrow(/Unsafe token/);
    fs.unlinkSync(sealed.tokenFile);
    fs.renameSync(movedToken, sealed.tokenFile);

    // Tampered write-guard trigger on registry.db fails closed.
    const raw = new DatabaseSync(sealed.registryFile);
    try {
      raw.exec("DROP TRIGGER hub_cutover_delete_agents");
    } finally {
      raw.close();
    }
    expect(() => inspectSealedLegacyProfile(sealed.home)).toThrow(/write-guard/);

    // Rejects WAL-mode registry, symlinked authority, mounted Hub binding, local_dispatch_mode, and core-table-less dummy DB.
    const walCase = createSyntheticProfile("sealed");
    const walDb = new DatabaseSync(walCase.registryFile);
    try { walDb.exec("PRAGMA journal_mode=WAL"); } finally { walDb.close(); }
    expect(() => inspectSealedLegacyProfile(walCase.home)).toThrow(/sidecar|rollback-journal/);

    const symCase = createSyntheticProfile("sealed");
    const movedAuth = path.join(symCase.scratch, "moved-authority.db");
    fs.renameSync(symCase.authorityFile, movedAuth);
    fs.symlinkSync(movedAuth, symCase.authorityFile);
    expect(() => inspectSealedLegacyProfile(symCase.home)).toThrow(/Unsafe authority/);

    const mountedCase = createSyntheticProfile("active");
    const mountedAuth = new DatabaseSync(mountedCase.authorityFile);
    try {
      mountedAuth.exec("CREATE TABLE workstream_binding(pair TEXT NOT NULL) STRICT; INSERT INTO workstream_binding VALUES('x')");
    } finally { mountedAuth.close(); }
    expect(() => inspectSealedLegacyProfile(mountedCase.home)).toThrow(/not sealed/);

    const localDispatchCase = createSyntheticProfile("active");
    const localAuth = new DatabaseSync(localDispatchCase.authorityFile);
    try { localAuth.exec("PRAGMA main.user_version=1"); } finally { localAuth.close(); }
    expect(() => inspectSealedLegacyProfile(localDispatchCase.home)).toThrow(/sealed cutover epoch/);

    const dummyCase = createSyntheticProfile("sealed");
    const dummySeal = inspectSealedLegacyProfile(dummyCase.home);
    fs.rmSync(dummyCase.registryFile);
    const dummyDb = new DatabaseSync(dummyCase.registryFile);
    try {
      dummyDb.exec("PRAGMA journal_mode=DELETE; CREATE TABLE hub_cutover_hold(id TEXT NOT NULL) STRICT");
      dummyDb.prepare("INSERT INTO hub_cutover_hold VALUES(?)").run(dummySeal.sourceMarker);
    } finally { dummyDb.close(); }
    fs.chmodSync(dummyCase.registryFile, 0o600);
    expect(() => inspectSealedLegacyProfile(dummyCase.home)).toThrow(/missing core tables/);
  });

  it("rejects non-loopback remoteAddress on direct handler calls", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-phase5-handler-")));
    temps.push(dir);
    const handler = createLaptopFallbackHandler({
      home: dir,
      token: "a".repeat(40),
      projectIndex: createLaptopFallbackProjectIndex([]),
      allowedHosts: new Set(["127.0.0.1:7777"]),
      syntheticSealForTests: () => ({
        kind: "sealed",
        holdId: "00000000-0000-0000-0000-000000000001",
        backupSha256: "b".repeat(64),
        stateDigest: "c".repeat(64),
        seedSha256: "d".repeat(64),
        challenge: "e".repeat(64),
        sourceMarker: "f".repeat(64),
      }),
    });

    const invoke = async (remoteAddress?: string) => {
      let status = 0;
      let body = "";
      const res = {
        writeHead(code: number) {
          status = code;
          return this;
        },
        end(chunk?: string) {
          body = chunk ?? "";
        },
      } as unknown as http.ServerResponse;
      const req = {
        method: "GET",
        url: "/api/fallback/health",
        headers: { host: "127.0.0.1:7777", authorization: `Bearer ${"a".repeat(40)}` },
        socket: { remoteAddress },
      } as unknown as http.IncomingMessage;
      await handler(req, res);
      return { status, json: JSON.parse(body) };
    };

    expect((await invoke("192.168.1.25")).status).toBe(403);
    expect((await invoke(undefined)).status).toBe(403);
    expect((await invoke("127.0.0.1")).status).toBe(200);
  });
});

describe.runIf(onMac)("Phase 5 sealed-registry laptop fallback end-to-end", () => {
  it("serves editable Notes, History, sources and health without Hub while keeping 0o400 legacy registry untouched", async () => {
    const env = createSyntheticProfile("sealed");
    // Enforce OS-level read-only permissions on both legacy SQLite files to prove zero write opens.
    fs.chmodSync(env.registryFile, 0o400);
    fs.chmodSync(env.authorityFile, 0o400);
    const registryBefore = fingerprint(env.registryFile);
    const authorityBefore = fingerprint(env.authorityFile);

    const opened: string[][] = [];
    const srv = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      projectIndex: env.entries,
      token: env.fallbackToken,
      open: async (args) => {
        opened.push(args);
      },
    });
    activeServers.push(srv);

    // Normal service reservation remains suspended (no second writer promoted).
    expect(() => reserveServiceProfile()).toThrow(/suspended/);

    const auth = { authorization: `Bearer ${env.fallbackToken}` };
    const get = (p: string, headers: Record<string, string> = {}) =>
      rawRequest(srv.port, { method: "GET", path: p, headers: { ...auth, ...headers } });
    const send = (method: "PUT" | "POST", p: string, body: unknown, headers: Record<string, string> = {}) =>
      rawRequest(srv.port, {
        method,
        path: p,
        headers: { ...auth, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    // 1. Health reports sealed fallback capabilities and zero write access to legacy registry.
    const health = await get("/api/fallback/health");
    expect(health.status).toBe(200);
    expect(health.headers["cache-control"]).toBe("no-store");
    expect(health.headers["x-frame-options"]).toBe("DENY");
    expect(health.json).toEqual({
      ok: true,
      mode: "laptop-fallback",
      authority: "hub-sealed",
      hubRequired: false,
      legacyRegistry: {
        sealed: true,
        writable: false,
        openedForWrite: false,
        holdId: env.holdId,
        backupSha256: env.backupSha256,
      },
      capabilities: {
        notesRead: true,
        notesWrite: true,
        historyRead: true,
        sourceRead: true,
        sourceOpen: true,
        sharedCoordination: false,
        agentMutations: false,
        dispatch: false,
      },
      projectCount: 2,
    });

    // 2. Trusted project list exposes stable IDs without opening maps.
    const projects = await get("/api/fallback/projects");
    expect(projects.status).toBe(200);
    expect(projects.json).toEqual({
      mode: "laptop-fallback",
      projects: [
        { projectId: "proj-drains-01", name: "Drains", root: env.projectRootA, historyBound: true },
        { projectId: "proj-no-history", name: "no-history", root: env.noHistoryRoot, historyBound: false },
      ],
    });

    // 3. Project view returns History records and empty new map without creating .local.
    const initial = await get("/api/fallback/atlas/proj-drains-01");
    expect(initial.status).toBe(200);
    expect(initial.json).toMatchObject({
      state: "ready",
      root: env.projectRootA,
      project: "Drains",
      revision: "new",
      map: { notes: [], edges: [] },
      links: [],
    });
    expect(initial.json.records.map((r: { name: string; superseded: boolean }) => [r.name, r.superseded])).toEqual([
      ["2026-02-01_baseline.md", false],
      ["2026-01-10_[superseded]_draft.md", true],
    ]);
    expect(fs.existsSync(path.join(env.home, ".local"))).toBe(false);

    // Project with historyPath: null never exposes unbound project-history files.
    const noHist = await get("/api/fallback/atlas/proj-no-history");
    expect(noHist.status).toBe(200);
    expect(noHist.json.records).toEqual([]);
    expect(
      (await get(`/api/fallback/atlas/proj-no-history/source?root=${encodeURIComponent(env.noHistoryRoot)}&path=2026-03-05_hidden.md&from=record`)).status,
    ).toBe(404);

    // 4. Edit and save Notes via Research Manager lock/revision writer.
    const mapV1: AtlasMap = {
      notes: [note("n1", "First offline thought", { files: ["notes.md"], history: ["2026-02-01_baseline.md"] })],
      edges: [],
    };
    const save1 = await send("PUT", "/api/fallback/atlas/proj-drains-01/map", {
      root: env.projectRootA,
      revision: "new",
      map: mapV1,
    });
    expect(save1.status).toBe(200);
    expect(typeof save1.json.revision).toBe("string");
    expect(save1.json.revision).not.toBe("new");

    const loaded = await get("/api/fallback/atlas/proj-drains-01");
    expect(loaded.json.revision).toBe(save1.json.revision);
    expect(loaded.json.map.notes[0].text).toBe("First offline thought");

    const file = mapPath(env.projectRootA, env.home);
    expect(decodeMap(fs.readFileSync(file)).view).toEqual({ x: 0, y: 0, zoom: 1 });

    // 5. Read local sources (project-relative and record-relative) and open allowed files safely.
    const srcText = await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=notes.md`);
    expect(srcText.status).toBe(200);
    expect(srcText.json).toMatchObject({ path: "notes.md", title: "Field notes", kind: "text" });

    const srcCurrent = await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=CURRENT.md&from=record`);
    expect(srcCurrent.status).toBe(200);
    expect(srcCurrent.json.text).toContain("Fallback serves Notes and History offline.");

    const srcFromRecordParent = await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=../notes.md&from=record`);
    expect(srcFromRecordParent.status).toBe(200);
    expect(srcFromRecordParent.json.path).toBe("notes.md");

    const srcImage = await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=plot.png`);
    expect(srcImage.status).toBe(200);
    expect(srcImage.json.kind).toBe("image");

    expect((await send("POST", "/api/fallback/atlas/proj-drains-01/source/open", { root: env.projectRootA, path: "paper.pdf" })).json).toEqual({
      result: "opened",
      path: path.join(env.projectRootA, "paper.pdf"),
    });
    expect((await send("POST", "/api/fallback/atlas/proj-drains-01/source/open", { root: env.projectRootA, path: "analyze.py" })).json).toEqual({
      result: "opened",
      path: path.join(env.projectRootA, "analyze.py"),
    });
    expect((await send("POST", "/api/fallback/atlas/proj-drains-01/source/open", { root: env.projectRootA, path: "table.parquet" })).json).toEqual({
      result: "revealed",
      path: path.join(env.projectRootA, "table.parquet"),
    });
    expect(opened).toEqual([
      [path.join(env.projectRootA, "paper.pdf")],
      ["-t", path.join(env.projectRootA, "analyze.py")],
      ["-R", path.join(env.projectRootA, "table.parquet")],
    ]);

    // 6. Legacy registry and authority files are byte-identical with zero new sidecars.
    expect(fingerprint(env.registryFile)).toEqual(registryBefore);
    expect(fingerprint(env.authorityFile)).toEqual(authorityBefore);
  });

  it("enforces revision conflicts, lock contention, stale roots, symlink drift and runtime unseal fail-closed", async () => {
    const env = createSyntheticProfile("sealed");
    let currentEntry: LaptopFallbackProjectEntry = env.entries[0]!;
    const mutableIndex: LaptopFallbackProjectIndex = {
      list: () => [currentEntry],
      get: (id) => (id === currentEntry.projectId ? currentEntry : null),
    };
    const opened: string[][] = [];
    const srv = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      projectIndex: mutableIndex,
      token: env.fallbackToken,
      lockWaitMs: 120,
      open: async (args) => {
        opened.push(args);
      },
    });
    activeServers.push(srv);

    const auth = { authorization: `Bearer ${env.fallbackToken}` };
    const get = (p: string) => rawRequest(srv.port, { method: "GET", path: p, headers: auth });
    const send = (method: "PUT" | "POST", p: string, body: unknown) =>
      rawRequest(srv.port, {
        method,
        path: p,
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // Concurrent first saves: exactly one wins, others fail 409.
    const race = await Promise.all(
      ["one", "two", "three"].map((text) =>
        send("PUT", "/api/fallback/atlas/proj-drains-01/map", {
          root: env.projectRootA,
          revision: "new",
          map: { notes: [note("n1", text)], edges: [] },
        }),
      ),
    );
    const winners = race.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    expect(race.filter((r) => r.status === 409)).toHaveLength(2);
    const rev1 = winners[0]!.json.revision as string;

    // Save v2, then attempt stale revision v1 -> 409 and v2 stays intact.
    const save2 = await send("PUT", "/api/fallback/atlas/proj-drains-01/map", {
      root: env.projectRootA,
      revision: rev1,
      map: { notes: [note("n1", "version-2")], edges: [] },
    });
    expect(save2.status).toBe(200);
    const rev2 = save2.json.revision as string;

    const staleRev = await send("PUT", "/api/fallback/atlas/proj-drains-01/map", {
      root: env.projectRootA,
      revision: rev1,
      map: { notes: [note("n1", "clobber")], edges: [] },
    });
    expect(staleRev.status).toBe(409);
    expect((await loadMap(mapPath(env.projectRootA, env.home))).map.notes[0]!.text).toBe("version-2");

    // Lock held by another process -> 503 without corrupting map.md.
    const lockFile = `${mapPath(env.projectRootA, env.home)}.lock`;
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs";
         const fd = fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_CREAT | 0x20, 0o600);
         process.stdout.write("held\\n");
         process.stdin.resume();
         process.stdin.on("end", () => { fs.closeSync(fd); process.exit(0); });`,
        lockFile,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    try {
      await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
      const lockedRes = await send("PUT", "/api/fallback/atlas/proj-drains-01/map", {
        root: env.projectRootA,
        revision: rev2,
        map: { notes: [note("n1", "blocked-by-lock")], edges: [] },
      });
      expect(lockedRes.status).toBe(503);
      expect((await loadMap(mapPath(env.projectRootA, env.home))).map.notes[0]!.text).toBe("version-2");
    } finally {
      holder.stdin.end();
      holder.kill();
    }

    // Stale root when trusted project index rebinds projectId to projectRootB -> 409 across all endpoints.
    currentEntry = {
      projectId: "proj-drains-01",
      name: "Glaciers",
      root: env.projectRootB,
      rootIdentity: dirId(env.projectRootB),
      notePath: mapPath(env.projectRootB, env.home),
      historyPath: path.join(env.projectRootB, "project-history"),
    };
    expect(
      (await send("PUT", "/api/fallback/atlas/proj-drains-01/map", { root: env.projectRootA, revision: rev2, map: { notes: [note("n1", "wrong-project")], edges: [] } })).status,
    ).toBe(409);
    expect((await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=notes.md`)).status).toBe(409);
    expect((await send("POST", "/api/fallback/atlas/proj-drains-01/source/open", { root: env.projectRootA, path: "paper.pdf" })).status).toBe(409);
    expect(fs.existsSync(mapPath(env.projectRootB, env.home))).toBe(false);
    expect(opened).toEqual([]);

    // Missing root -> 400.
    expect((await get("/api/fallback/atlas/proj-drains-01/source?path=notes.md")).status).toBe(400);

    // Mismatched notePath in trusted index -> unavailable on GET, 409 on PUT /map.
    currentEntry = { ...currentEntry, notePath: path.join(env.home, "wrong-map.md") };
    expect((await get("/api/fallback/atlas/proj-drains-01")).json).toMatchObject({ state: "unavailable" });
    expect((await send("PUT", "/api/fallback/atlas/proj-drains-01/map", { root: env.projectRootB, revision: "new", map: { notes: [], edges: [] } })).status).toBe(409);

    // On-disk root replaced by symlink -> unavailable on GET, 409 on PUT /map.
    currentEntry = env.entries[0]!;
    const moved = path.join(env.home, "drains-moved");
    fs.renameSync(env.projectRootA, moved);
    fs.symlinkSync(moved, env.projectRootA);
    expect((await get("/api/fallback/atlas/proj-drains-01")).json).toMatchObject({ state: "unavailable" });
    expect((await send("PUT", "/api/fallback/atlas/proj-drains-01/map", { root: env.projectRootA, revision: rev2, map: { notes: [], edges: [] } })).status).toBe(409);

    // Restore real folder, replace project-history with symlink AFTER binding ->
    // Notes stay ready and editable with empty records + visible reason, while direct/source/alias history routes stay denied.
    fs.unlinkSync(env.projectRootA);
    fs.renameSync(moved, env.projectRootA);
    const histMoved = path.join(env.home, "hist-moved");
    fs.renameSync(path.join(env.projectRootA, "project-history"), histMoved);
    fs.symlinkSync(histMoved, path.join(env.projectRootA, "project-history"));
    const linkedView = await get("/api/fallback/atlas/proj-drains-01");
    expect(linkedView.status).toBe(200);
    expect(linkedView.json).toMatchObject({
      state: "ready",
      root: env.projectRootA,
      revision: rev2,
      records: [],
    });
    expect(linkedView.json.map.notes[0].text).toBe("version-2");
    expect(linkedView.json.skipped).toHaveLength(1);
    expect(linkedView.json.skipped[0]).toMatch(/symbolic link/i);
    expect(linkedView.json.historyUnavailableReason).toBe(linkedView.json.skipped[0]);
    expect((await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=CURRENT.md&from=record`)).status).toBe(409);
    expect((await get(`/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=project-history/CURRENT.md`)).status).toBe(403);
    expect((await send("POST", "/api/fallback/atlas/proj-drains-01/source/open", { root: env.projectRootA, path: "project-history/CURRENT.md" })).status).toBe(403);

    // Restore project-history, verify symlinked map.md and home-root index bindings still hard-fail closed.
    fs.unlinkSync(path.join(env.projectRootA, "project-history"));
    fs.renameSync(histMoved, path.join(env.projectRootA, "project-history"));
    const mapFile = mapPath(env.projectRootA, env.home);
    const movedMap = path.join(env.scratch, "moved-map.md");
    fs.renameSync(mapFile, movedMap);
    fs.symlinkSync(movedMap, mapFile);
    expect((await get("/api/fallback/atlas/proj-drains-01")).json).toMatchObject({ state: "unavailable" });
    expect((await send("PUT", "/api/fallback/atlas/proj-drains-01/map", { root: env.projectRootA, revision: rev2, map: { notes: [], edges: [] } })).status).toBe(409);
    fs.unlinkSync(mapFile);
    fs.renameSync(movedMap, mapFile);

    currentEntry = { projectId: "proj-drains-01", root: env.home, rootIdentity: dirId(env.home), notePath: mapPath(env.home, env.home), historyPath: null };
    expect((await get("/api/fallback/atlas/proj-drains-01")).json).toMatchObject({ state: "unavailable" });
    expect((await send("PUT", "/api/fallback/atlas/proj-drains-01/map", { root: env.home, revision: "new", map: { notes: [], edges: [] } })).status).toBe(400);
    currentEntry = env.entries[0]!;

    // Unknown projectId -> 404.
    expect((await get("/api/fallback/atlas/proj-does-not-exist")).status).toBe(404);

    // Runtime seal break -> immediate 503 fail-closed on health and routes.
    const authDb = new DatabaseSync(env.authorityFile);
    try {
      authDb.exec("UPDATE outgoing SET challenge = NULL");
    } finally {
      authDb.close();
    }
    const brokenHealth = await get("/api/fallback/health");
    expect(brokenHealth.status).toBe(503);
    expect(brokenHealth.json).toMatchObject({ ok: false, legacyRegistry: { sealed: false } });
    expect((await get("/api/fallback/atlas/proj-drains-01")).status).toBe(503);
  });

  it("enforces local auth, Host/Origin checks, open-path restrictions, and denies coordination, mutations and dispatch", async () => {
    const env = createSyntheticProfile("sealed");
    const registryBefore = fingerprint(env.registryFile);
    const opened: string[][] = [];
    const srv = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      projectIndex: env.entries,
      token: env.fallbackToken,
      open: async (args) => {
        opened.push(args);
      },
    });
    activeServers.push(srv);

    const auth = { authorization: `Bearer ${env.fallbackToken}` };
    const goodOrigin = `http://127.0.0.1:${srv.port}`;

    // 1. Host header checks (DNS rebinding defense).
    expect((await rawRequest(srv.port, { path: "/api/fallback/health", hostHeader: "evil.example", headers: auth })).status).toBe(421);
    expect((await rawRequest(srv.port, { path: "/api/fallback/health", hostHeader: `127.0.0.1:${srv.port + 1}`, headers: auth })).status).toBe(421);

    // 2. Origin & Sec-Fetch-Site checks (CSRF / cross-origin defense).
    for (const badOrigin of [
      "https://evil.example",
      "null",
      "",
      `https://127.0.0.1:${srv.port}`,
      `http://127.0.0.1:${srv.port + 1}`,
      `http://localhost:${srv.port}`,
    ]) {
      const res = await rawRequest(srv.port, {
        path: "/api/fallback/health",
        hostHeader: `127.0.0.1:${srv.port}`,
        headers: { ...auth, origin: badOrigin },
      });
      expect(res.status, `origin=${badOrigin}`).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect(
      (await rawRequest(srv.port, {
        path: "/api/fallback/health",
        hostHeader: `127.0.0.1:${srv.port}`,
        headers: { ...auth, origin: goodOrigin, "sec-fetch-site": "same-origin" },
      })).status,
    ).toBe(200);
    expect(
      (await rawRequest(srv.port, {
        path: "/api/fallback/health",
        hostHeader: `localhost:${srv.port}`,
        headers: { ...auth, origin: `http://localhost:${srv.port}`, "sec-fetch-site": "same-origin" },
      })).status,
    ).toBe(200);
    for (const badSite of ["cross-site", "same-site"]) {
      expect((await rawRequest(srv.port, { path: "/api/fallback/health", headers: { ...auth, "sec-fetch-site": badSite } })).status).toBe(403);
    }
    const preflight = await rawRequest(srv.port, {
      method: "OPTIONS",
      path: "/api/fallback/atlas/proj-drains-01/map",
      hostHeader: `127.0.0.1:${srv.port}`,
      headers: { origin: "https://evil.example" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();

    // 3. Authentication checks (Bearer only; never query-string tokens or normal server token).
    expect((await rawRequest(srv.port, { path: "/api/fallback/health" })).status).toBe(401);
    expect((await rawRequest(srv.port, { path: "/api/fallback/health", headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await rawRequest(srv.port, { path: "/api/fallback/health", headers: { authorization: `Bearer ${env.token}` } })).status).toBe(401);
    expect((await rawRequest(srv.port, { path: `/api/fallback/health?token=${env.fallbackToken}` })).status).toBe(401);
    expect((await rawRequest(srv.port, { path: `/api/fallback/health?token=${env.fallbackToken}`, headers: auth })).status).toBe(401);
    expect((await rawRequest(srv.port, { path: `/api/fallback/health?access_token=${env.fallbackToken}`, headers: auth })).status).toBe(401);

    // 4. Open-path restrictions (including record-relative traversal).
    const rawOpen = await rawRequest(srv.port, {
      method: "POST",
      path: "/api/open-file",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ path: path.join(env.projectRootA, "paper.pdf") }),
    });
    expect(rawOpen.status).toBe(403);
    expect(rawOpen.json.code).toBe("fallback_open_restricted");

    // Sibling prefix collision folder (e.g. drains-sibling when root is drains) must be rejected with 403.
    const siblingDir = path.join(env.home, "drains-sibling");
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, "secret.md"), "# Sibling secret\n");

    for (const [badPath, expectedStatus, from] of [
      ["../outside.md", 403, undefined],
      ["../drains-sibling/secret.md", 403, undefined],
      ["../../outside.md", 403, "record"],
      ["escape.md", 403, undefined],
      [path.join(env.home, "outside.md"), 403, undefined],
      [path.join(siblingDir, "secret.md"), 403, undefined],
      ["~/outside.md", 403, undefined],
      ["file:///etc/passwd", 403, undefined],
      ["https://example.com/a.pdf", 403, undefined],
      ["//host/share/a.pdf", 403, undefined],
      [".env", 415, undefined],
      ["run.command", 415, undefined],
      ["helper.sh", 415, undefined],
      ["disguised.pdf", 415, undefined],
    ] as const) {
      const openRes = await rawRequest(srv.port, {
        method: "POST",
        path: "/api/fallback/atlas/proj-drains-01/source/open",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ root: env.projectRootA, path: badPath, ...(from ? { from } : {}) }),
      });
      expect(openRes.status, `open ${badPath}`).toBe(expectedStatus);
      const readRes = await rawRequest(srv.port, {
        method: "GET",
        path: `/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=${encodeURIComponent(badPath)}${from ? `&from=${from}` : ""}`,
        headers: auth,
      });
      expect(readRes.status, `read ${badPath}`).toBe(expectedStatus);
    }
    expect(opened).toEqual([]);

    // 5. Explicit fail-closed denial of ALL /api/atlas/* routes (no compatibility alias),
    // registry-backed fallback subroutes, shared coordination, agent mutations, and dispatch.
    const deniedRoutes: Array<[string, string, unknown?]> = [
      ["GET", "/api/atlas/proj-drains-01"],
      ["PUT", "/api/atlas/proj-drains-01/map", { root: env.projectRootA, revision: "new", map: { notes: [note("n1", "alias-denied")], edges: [] } }],
      ["GET", `/api/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=notes.md`],
      ["POST", "/api/atlas/proj-drains-01/source/open", { root: env.projectRootA, path: "paper.pdf" }],
      ["PUT", "/api/atlas/proj-drains-01/project", { root: env.projectRootB }],
      ["DELETE", "/api/atlas/proj-drains-01/project"],
      ["PUT", "/api/atlas/proj-drains-01/links", { root: env.projectRootA, noteId: "n1", place: env.wsId, on: true }],
      ["GET", "/api/atlas/proj-drains-01/choices"],
      ["PUT", "/api/fallback/atlas/proj-drains-01/project", { root: env.projectRootB }],
      ["DELETE", "/api/fallback/atlas/proj-drains-01/project"],
      ["PUT", "/api/fallback/atlas/proj-drains-01/links", { root: env.projectRootA, noteId: "n1", place: env.wsId, on: true }],
      ["GET", "/api/fallback/atlas/proj-drains-01/choices"],
      ["POST", "/api/act/send", { from: "a", to: "b", text: "hi" }],
      ["POST", "/api/act/task", { agent: "a", task: "x" }],
      ["POST", "/api/act/handoff", { from: "a", to: "b" }],
      ["POST", "/api/act/idea-worker", { thread: "t", raw: "{}" }],
      ["POST", "/api/act/hub-coordinator", { op: "list", workstream: env.wsId }],
      ["GET", "/api/act/inbox?agent=a"],
      ["GET", "/api/act/whoami?agent=a"],
      ["POST", "/api/workstreams", { name: "New" }],
      ["GET", `/api/workstreams/${env.wsId}/hub-map`],
      ["PUT", `/api/workstreams/${env.wsId}/canvas`, {}],
      ["POST", "/api/ideas", { parent: env.wsId, name: "New" }],
      ["PATCH", `/api/ideas/${env.wsId}`, { status: "done" }],
      ["DELETE", `/api/ideas/${env.wsId}`],
      ["PATCH", `/api/agents/${env.wsId}`, { role: "worker" }],
      ["POST", `/api/agents/${env.wsId}/prompt`, { text: "hi" }],
      ["POST", `/api/agents/${env.wsId}/open`, {}],
      ["GET", "/api/snapshot"],
      ["GET", "/api/events"],
      ["POST", "/api/router/send", {}],
      ["POST", "/api/peer-mailbox/send", {}],
      ["GET", "/api/hub-chats"],
      ["GET", "/api/phone/status"],
      ["GET", "/api/future-unknown-route"],
    ];
    for (const [method, route, body] of deniedRoutes) {
      const res = await rawRequest(srv.port, {
        method,
        path: route,
        headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${route}`).toBe(403);
      expect(res.json.code, `${method} ${route}`).toBe("fallback_disabled");
    }
    expect(fs.existsSync(mapPath(env.projectRootA, env.home))).toBe(false);
    expect(opened).toEqual([]);

    // Wrong methods on allowlisted routes -> 405; non-/api routes -> 404; non-JSON writes -> 415.
    expect((await rawRequest(srv.port, { method: "POST", path: "/api/fallback/health", headers: auth })).status).toBe(405);
    expect((await rawRequest(srv.port, { method: "POST", path: "/api/fallback/atlas/proj-drains-01/map", headers: auth })).status).toBe(405);
    expect((await rawRequest(srv.port, { method: "GET", path: "/api/fallback/atlas/proj-drains-01/source/open", headers: auth })).status).toBe(405);
    expect((await rawRequest(srv.port, { method: "GET", path: "/", headers: auth })).status).toBe(404);
    expect(
      (await rawRequest(srv.port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-drains-01/map",
        headers: { ...auth, "content-type": "text/plain" },
        body: "{}",
      })).status,
    ).toBe(415);

    // Off-macOS platform disables write & open capabilities cleanly (501).
    const linuxToken = generateFallbackToken();
    const linuxAuth = { authorization: `Bearer ${linuxToken}` };
    const linuxSrv = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      projectIndex: env.entries,
      token: linuxToken,
      platform: "linux",
    });
    activeServers.push(linuxSrv);
    const linuxHealth = await rawRequest(linuxSrv.port, { path: "/api/fallback/health", headers: linuxAuth });
    expect(linuxHealth.status).toBe(200);
    expect(linuxHealth.json.capabilities).toMatchObject({ notesRead: true, notesWrite: false, sourceOpen: false });
    expect(
      (await rawRequest(linuxSrv.port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-drains-01/map",
        headers: { ...linuxAuth, "content-type": "application/json" },
        body: JSON.stringify({ root: env.projectRootA, revision: "new", map: { notes: [], edges: [] } }),
      })).status,
    ).toBe(501);
    expect(
      (await rawRequest(linuxSrv.port, {
        method: "POST",
        path: "/api/fallback/atlas/proj-drains-01/source/open",
        headers: { ...linuxAuth, "content-type": "application/json" },
        body: JSON.stringify({ root: env.projectRootA, path: "paper.pdf" }),
      })).status,
    ).toBe(501);

    // Legacy registry stayed completely untouched across all probes.
    expect(fingerprint(env.registryFile)).toEqual(registryBefore);
  });

  it("blocks unbound project-history files for both record-relative and ordinary/alias reads and opens", async () => {
    const env = createSyntheticProfile("sealed");
    fs.writeFileSync(path.join(env.noHistoryRoot, "notes.md"), "# Public project note\n");
    fs.mkdirSync(path.join(env.noHistoryRoot, "sub"), { recursive: true });
    fs.symlinkSync(
      path.join(env.noHistoryRoot, "project-history", "2026-03-05_hidden.md"),
      path.join(env.noHistoryRoot, "alias-hidden.md"),
    );
    fs.symlinkSync(
      path.join(env.noHistoryRoot, "project-history"),
      path.join(env.noHistoryRoot, "dir-alias"),
    );

    // Second unbound project whose project-history is itself a symlink to an internal directory.
    const symHistRoot = path.join(env.home, "sym-hist-project");
    fs.mkdirSync(path.join(symHistRoot, "real-hist"), { recursive: true });
    fs.writeFileSync(path.join(symHistRoot, "real-hist", "2026-03-06_secret.md"), "# Secret history\n");
    fs.symlinkSync(path.join(symHistRoot, "real-hist"), path.join(symHistRoot, "project-history"));
    fs.symlinkSync(path.join(symHistRoot, "real-hist", "2026-03-06_secret.md"), path.join(symHistRoot, "alias-real.md"));

    const entries: LaptopFallbackProjectEntry[] = [
      ...env.entries,
      {
        projectId: "proj-sym-history",
        root: symHistRoot,
        rootIdentity: dirId(symHistRoot),
        notePath: mapPath(symHistRoot, env.home),
        historyPath: null,
      },
    ];
    const opened: string[][] = [];
    const srv = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      projectIndex: entries,
      token: env.fallbackToken,
      open: async (args) => { opened.push(args); },
    });
    activeServers.push(srv);
    const auth = { authorization: `Bearer ${env.fallbackToken}` };

    // Ordinary non-history file in the unbound project still reads and opens normally.
    const allowedRead = await rawRequest(srv.port, {
      path: `/api/fallback/atlas/proj-no-history/source?root=${encodeURIComponent(env.noHistoryRoot)}&path=notes.md`,
      headers: auth,
    });
    expect(allowedRead.status).toBe(200);
    expect(allowedRead.json.text).toContain("Public project note");
    const allowedOpen = await rawRequest(srv.port, {
      method: "POST",
      path: "/api/fallback/atlas/proj-no-history/source/open",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ root: env.noHistoryRoot, path: "notes.md" }),
    });
    expect(allowedOpen.status).toBe(200);

    // Record-relative spellings fail 404 for both read and open.
    for (const rel of ["2026-03-05_hidden.md", "../notes.md"]) {
      expect(
        (await rawRequest(srv.port, {
          path: `/api/fallback/atlas/proj-no-history/source?root=${encodeURIComponent(env.noHistoryRoot)}&path=${encodeURIComponent(rel)}&from=record`,
          headers: auth,
        })).status,
      ).toBe(404);
      expect(
        (await rawRequest(srv.port, {
          method: "POST",
          path: "/api/fallback/atlas/proj-no-history/source/open",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ root: env.noHistoryRoot, path: rel, from: "record" }),
        })).status,
      ).toBe(404);
    }

    // Ordinary project-relative paths, parent/dot spellings, case spelling, and symlink aliases all fail 403.
    const blockedNoHistory = [
      "project-history/2026-03-05_hidden.md",
      "./project-history/2026-03-05_hidden.md",
      "sub/../project-history/2026-03-05_hidden.md",
      "PROJECT-HISTORY/2026-03-05_hidden.md",
      "alias-hidden.md",
      "dir-alias/2026-03-05_hidden.md",
    ];
    for (const spelling of blockedNoHistory) {
      const readRes = await rawRequest(srv.port, {
        path: `/api/fallback/atlas/proj-no-history/source?root=${encodeURIComponent(env.noHistoryRoot)}&path=${encodeURIComponent(spelling)}`,
        headers: auth,
      });
      expect(readRes.status, `read ${spelling}`).toBe(403);
      const openRes = await rawRequest(srv.port, {
        method: "POST",
        path: "/api/fallback/atlas/proj-no-history/source/open",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ root: env.noHistoryRoot, path: spelling }),
      });
      expect(openRes.status, `open ${spelling}`).toBe(403);
    }

    // Symlinked project-history destination is also excluded whether reached directly or via alias.
    for (const spelling of ["project-history/2026-03-06_secret.md", "real-hist/2026-03-06_secret.md", "alias-real.md"]) {
      expect(
        (await rawRequest(srv.port, {
          path: `/api/fallback/atlas/proj-sym-history/source?root=${encodeURIComponent(symHistRoot)}&path=${encodeURIComponent(spelling)}`,
          headers: auth,
        })).status,
        `sym read ${spelling}`,
      ).toBe(403);
      expect(
        (await rawRequest(srv.port, {
          method: "POST",
          path: "/api/fallback/atlas/proj-sym-history/source/open",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ root: symHistRoot, path: spelling }),
        })).status,
        `sym open ${spelling}`,
      ).toBe(403);
    }
    expect(opened).toEqual([[path.join(env.noHistoryRoot, "notes.md")]]);
  });

  it("keeps Notes ready and editable when project-history is linked, reserved, or swapped after binding, while blocking history aliases and final-open swaps", async () => {
    const env = createSyntheticProfile("sealed");

    // 1. Linked history project (symlink to internal folder + normal-file alias into that target).
    const linkedRoot = path.join(env.home, "linked-hist-proj");
    fs.mkdirSync(path.join(linkedRoot, "real-hist"), { recursive: true });
    fs.writeFileSync(path.join(linkedRoot, "real-hist", "2026-04-01_secret.md"), "# Linked secret\n");
    fs.writeFileSync(path.join(linkedRoot, "notes.md"), "# Safe note\n");
    fs.symlinkSync(path.join(linkedRoot, "real-hist"), path.join(linkedRoot, "project-history"));
    fs.symlinkSync(path.join(linkedRoot, "real-hist", "2026-04-01_secret.md"), path.join(linkedRoot, "alias-linked.md"));

    // 2. Reserved history project (project-history contains SKILL.md + normal-file alias into it).
    const reservedRoot = path.join(env.home, "reserved-hist-proj");
    fs.mkdirSync(path.join(reservedRoot, "project-history"), { recursive: true });
    fs.writeFileSync(path.join(reservedRoot, "project-history", "SKILL.md"), "# Skill\n");
    fs.writeFileSync(path.join(reservedRoot, "project-history", "2026-04-02_skill.md"), "# Reserved record\n");
    fs.writeFileSync(path.join(reservedRoot, "notes.md"), "# Safe reserved note\n");
    fs.symlinkSync(path.join(reservedRoot, "project-history", "2026-04-02_skill.md"), path.join(reservedRoot, "alias-reserved.md"));

    // 3. Project whose valid real project-history is swapped to an internal symlink AFTER binding.
    const swappedRoot = path.join(env.home, "swapped-hist-proj");
    fs.mkdirSync(path.join(swappedRoot, "project-history"), { recursive: true });
    fs.writeFileSync(path.join(swappedRoot, "project-history", "2026-04-03_real.md"), "# Original\n");
    fs.writeFileSync(path.join(swappedRoot, "notes.md"), "# Safe swapped note\n");

    const entries: LaptopFallbackProjectEntry[] = [
      { projectId: "proj-linked-bound", name: "LinkedBound", root: linkedRoot, rootIdentity: dirId(linkedRoot), notePath: mapPath(linkedRoot, env.home), historyPath: path.join(linkedRoot, "project-history") },
      { projectId: "proj-linked-null", name: "LinkedNull", root: linkedRoot, rootIdentity: dirId(linkedRoot), notePath: mapPath(linkedRoot, env.home), historyPath: null },
      { projectId: "proj-reserved-bound", name: "ReservedBound", root: reservedRoot, rootIdentity: dirId(reservedRoot), notePath: mapPath(reservedRoot, env.home), historyPath: path.join(reservedRoot, "project-history") },
      { projectId: "proj-reserved-null", name: "ReservedNull", root: reservedRoot, rootIdentity: dirId(reservedRoot), notePath: mapPath(reservedRoot, env.home), historyPath: null },
      { projectId: "proj-swapped", name: "Swapped", root: swappedRoot, rootIdentity: dirId(swappedRoot), notePath: mapPath(swappedRoot, env.home), historyPath: path.join(swappedRoot, "project-history") },
    ];
    const opened: string[][] = [];
    const srv = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      projectIndex: entries,
      token: env.fallbackToken,
      open: async (args) => { opened.push(args); },
    });
    activeServers.push(srv);
    const auth = { authorization: `Bearer ${env.fallbackToken}` };
    const get = (p: string) => rawRequest(srv.port, { method: "GET", path: p, headers: auth });
    const send = (method: "PUT" | "POST", p: string, body: unknown) =>
      rawRequest(srv.port, { method, path: p, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });

    // Both linked and reserved layouts (whether bound or historyPath: null) return ready + editable Notes + visible explanation.
    for (const [id, root, reasonRe, blockedPaths] of [
      ["proj-linked-bound", linkedRoot, /symbolic link/i, ["project-history/2026-04-01_secret.md", "real-hist/2026-04-01_secret.md", "alias-linked.md"]],
      ["proj-linked-null", linkedRoot, /symbolic link/i, ["project-history/2026-04-01_secret.md", "real-hist/2026-04-01_secret.md", "alias-linked.md"]],
      ["proj-reserved-bound", reservedRoot, /reserved skill folder/i, ["project-history/2026-04-02_skill.md", "project-history/SKILL.md", "alias-reserved.md"]],
      ["proj-reserved-null", reservedRoot, /reserved skill folder/i, ["project-history/2026-04-02_skill.md", "project-history/SKILL.md", "alias-reserved.md"]],
    ] as const) {
      const view = await get(`/api/fallback/atlas/${id}`);
      expect(view.status, id).toBe(200);
      expect(view.json, id).toMatchObject({ state: "ready", root, records: [], links: [] });
      expect(view.json.skipped, id).toHaveLength(1);
      expect(view.json.skipped[0], id).toMatch(reasonRe);
      expect(view.json.historyUnavailableReason, id).toBe(view.json.skipped[0]);

      // Safe Notes save works (and stale revision still fails 409).
      const save = await send("PUT", `/api/fallback/atlas/${id}/map`, {
        root,
        revision: view.json.revision,
        map: { notes: [note("n1", `note-${id}`)], edges: [] },
      });
      expect(save.status, `save ${id}`).toBe(200);
      const stale = await send("PUT", `/api/fallback/atlas/${id}/map`, {
        root,
        revision: view.json.revision === "new" ? "0".repeat(64) : view.json.revision,
        map: { notes: [note("n1", "stale")], edges: [] },
      });
      expect(stale.status, `stale ${id}`).toBe(409);

      // Direct record route and ordinary/alias source & open routes stay denied.
      expect((await get(`/api/fallback/atlas/${id}/source?root=${encodeURIComponent(root)}&path=2026-04-01_secret.md&from=record`)).status, `record read ${id}`).toBe(409);
      expect((await send("POST", `/api/fallback/atlas/${id}/source/open`, { root, path: "2026-04-01_secret.md", from: "record" })).status, `record open ${id}`).toBe(409);
      for (const rel of blockedPaths) {
        expect((await get(`/api/fallback/atlas/${id}/source?root=${encodeURIComponent(root)}&path=${encodeURIComponent(rel)}`)).status, `read ${id} ${rel}`).toBe(403);
        expect((await send("POST", `/api/fallback/atlas/${id}/source/open`, { root, path: rel })).status, `open ${id} ${rel}`).toBe(403);
      }

      // Ordinary non-history source file in the same project still reads cleanly.
      expect((await get(`/api/fallback/atlas/${id}/source?root=${encodeURIComponent(root)}&path=notes.md`)).status, `safe note ${id}`).toBe(200);
    }

    // 3. History folder swapped AFTER binding: initially serves record, then after swap keeps Notes ready & editable while blocking history + aliases.
    expect((await get("/api/fallback/atlas/proj-swapped")).json.records).toHaveLength(1);
    const movedSwapped = path.join(swappedRoot, "internal-relocated");
    fs.renameSync(path.join(swappedRoot, "project-history"), movedSwapped);
    fs.symlinkSync(movedSwapped, path.join(swappedRoot, "project-history"));
    fs.symlinkSync(path.join(movedSwapped, "2026-04-03_real.md"), path.join(swappedRoot, "alias-swapped.md"));

    const afterSwap = await get("/api/fallback/atlas/proj-swapped");
    expect(afterSwap.status).toBe(200);
    expect(afterSwap.json).toMatchObject({ state: "ready", root: swappedRoot, records: [] });
    expect(afterSwap.json.skipped[0]).toMatch(/symbolic link/i);
    expect((await send("PUT", "/api/fallback/atlas/proj-swapped/map", {
      root: swappedRoot, revision: afterSwap.json.revision, map: { notes: [note("n1", "post-swap-note")], edges: [] },
    })).status).toBe(200);
    for (const rel of ["project-history/2026-04-03_real.md", "internal-relocated/2026-04-03_real.md", "alias-swapped.md"]) {
      expect((await get(`/api/fallback/atlas/proj-swapped/source?root=${encodeURIComponent(swappedRoot)}&path=${encodeURIComponent(rel)}`)).status, `swapped read ${rel}`).toBe(403);
      expect((await send("POST", "/api/fallback/atlas/proj-swapped/source/open", { root: swappedRoot, path: rel })).status, `swapped open ${rel}`).toBe(403);
    }
    expect(opened).toEqual([]);

    // 4. Final-open path recheck: swapping paper.pdf to a symlink to run.command right before scopedOpen fails 409 and never invokes open.
    const swapEnv = createSyntheticProfile("sealed");
    const seal = inspectSealedLegacyProfile(swapEnv.home);
    const swapOpened: string[][] = [];
    let inspectCalls = 0;
    const swapToken = generateFallbackToken();
    const pdfPath = path.join(swapEnv.projectRootA, "paper.pdf");
    const cmdPath = path.join(swapEnv.projectRootA, "run.command");
    const handler = createLaptopFallbackHandler({
      home: swapEnv.home,
      token: swapToken,
      projectIndex: createLaptopFallbackProjectIndex(swapEnv.entries),
      allowedHosts: new Set(["127.0.0.1:7777"]),
      pinnedSeal: seal,
      inspectSeal: () => {
        inspectCalls++;
        // Call 1: request start; Call 2: post-body; Call 3: post-resolve; Call 4: top of scopedOpen right before lstat/realpath check.
        if (inspectCalls === 4) {
          fs.unlinkSync(pdfPath);
          fs.symlinkSync(cmdPath, pdfPath);
        }
        return seal;
      },
      open: async (args) => { swapOpened.push(args); },
    });
    const swapSrv = http.createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolve) => swapSrv.listen(0, "127.0.0.1", () => resolve()));
    const swapPort = (swapSrv.address() as { port: number }).port;
    // Allow this ephemeral host header via Host override matching allowedHosts.
    try {
      const swapRes = await rawRequest(swapPort, {
        method: "POST",
        path: "/api/fallback/atlas/proj-drains-01/source/open",
        hostHeader: "127.0.0.1:7777",
        headers: { authorization: `Bearer ${swapToken}`, "content-type": "application/json" },
        body: JSON.stringify({ root: swapEnv.projectRootA, path: "paper.pdf" }),
      });
      expect(swapRes.status).toBe(409);
      expect(swapRes.json.error).toMatch(/changed before opening/i);
      expect(swapOpened).toEqual([]);
    } finally {
      swapSrv.closeIdleConnections?.();
      await new Promise<void>((resolve) => swapSrv.close(() => resolve()));
    }
  });

  it("revalidates the identical seal after body waits, inside map lock, and before opening on release or replacement", async () => {
    const replaceSealOnDisk = (authorityFile: string, registryFile: string) => {
      const nextHold = randomUUID();
      const nextSeed = randomBytes(32).toString("hex");
      const nextChallenge = randomBytes(32).toString("hex");
      const nextSigner = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });
      let nextMarker: string;
      const authDb = new DatabaseSync(authorityFile);
      try {
        authDb.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
        authDb.prepare("UPDATE writer SET hold=? WHERE id=1").run(nextHold);
        authDb.prepare("UPDATE outgoing SET hold=?, seed=?, signer=?, challenge=?").run(nextHold, nextSeed, nextSigner, nextChallenge);
        nextMarker = sourceMarker(authDb, nextHold);
        authDb.exec("COMMIT");
      } finally { authDb.close(); }
      const regDb = new DatabaseSync(registryFile);
      try {
        regDb.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
        regDb.prepare("UPDATE hub_cutover_hold SET id=?").run(nextMarker);
        regDb.exec("COMMIT");
      } finally { regDb.close(); }
    };

    const sendPausedBody = (
      port: number,
      opts: { method: "PUT" | "POST"; path: string; token: string; body: string },
      onPaused: () => void,
    ): Promise<{ status: number; json: any }> =>
      new Promise((resolve, reject) => {
        const split = Math.floor(opts.body.length / 2);
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            method: opts.method,
            path: opts.path,
            headers: {
              host: `127.0.0.1:${port}`,
              authorization: `Bearer ${opts.token}`,
              "content-type": "application/json",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const text = Buffer.concat(chunks).toString("utf8");
              resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
            });
          },
        );
        req.on("error", reject);
        req.write(opts.body.slice(0, split));
        setTimeout(() => {
          onPaused();
          req.end(opts.body.slice(split));
        }, 60);
      });

    const holdMapLock = async (lockFile: string) => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import fs from "node:fs";
           const fd = fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_CREAT | 0x20, 0o600);
           process.stdout.write("held\\n");
           process.stdin.resume();
           process.stdin.on("end", () => { fs.closeSync(fd); process.exit(0); });`,
          lockFile,
        ],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
      return () => {
        child.stdin.end();
        return new Promise<void>((resolve) => child.once("close", () => resolve()));
      };
    };

    // 1. Release while blocked reading request body (PUT /map and POST /source/open).
    for (const mode of ["release", "replace"] as const) {
      const env = createSyntheticProfile("sealed");
      const opened: string[][] = [];
      const srv = await startLaptopFallbackServer({
        enabled: true,
        home: env.home,
        projectIndex: env.entries,
        token: env.fallbackToken,
        open: async (args) => { opened.push(args); },
      });
      activeServers.push(srv);

      const mutateSeal = () => {
        if (mode === "release") {
          const authDb = new DatabaseSync(env.authorityFile);
          try { authDb.exec("UPDATE outgoing SET challenge = NULL"); } finally { authDb.close(); }
        } else {
          replaceSealOnDisk(env.authorityFile, env.registryFile);
        }
      };

      const mapRes = await sendPausedBody(
        srv.port,
        {
          method: "PUT",
          path: "/api/fallback/atlas/proj-drains-01/map",
          token: env.fallbackToken,
          body: JSON.stringify({ root: env.projectRootA, revision: "new", map: { notes: [note("n1", "blocked")], edges: [] } }),
        },
        mutateSeal,
      );
      expect(mapRes.status, `PUT body ${mode}`).toBe(503);
      expect(mapRes.json.code).toBe("legacy_registry_unsealed");
      expect(fs.existsSync(mapPath(env.projectRootA, env.home))).toBe(false);

      // Fresh profile for POST /source/open mid-body check.
      const env2 = createSyntheticProfile("sealed");
      const opened2: string[][] = [];
      const srv2 = await startLaptopFallbackServer({
        enabled: true,
        home: env2.home,
        projectIndex: env2.entries,
        token: env2.fallbackToken,
        open: async (args) => { opened2.push(args); },
      });
      activeServers.push(srv2);
      const openRes = await sendPausedBody(
        srv2.port,
        {
          method: "POST",
          path: "/api/fallback/atlas/proj-drains-01/source/open",
          token: env2.fallbackToken,
          body: JSON.stringify({ root: env2.projectRootA, path: "paper.pdf" }),
        },
        () => {
          if (mode === "release") {
            const authDb = new DatabaseSync(env2.authorityFile);
            try { authDb.exec("UPDATE outgoing SET challenge = NULL"); } finally { authDb.close(); }
          } else {
            replaceSealOnDisk(env2.authorityFile, env2.registryFile);
          }
        },
      );
      expect(openRes.status, `OPEN body ${mode}`).toBe(503);
      expect(openRes.json.code).toBe("legacy_registry_unsealed");
      expect(opened2).toEqual([]);
      expect((await rawRequest(srv2.port, { path: "/api/fallback/health", headers: { authorization: `Bearer ${env2.fallbackToken}` } })).status).toBe(503);
    }

    // 2. Release AND replacement while blocked waiting on map.md.lock (rechecked inside map lock before replace).
    for (const mode of ["release", "replace"] as const) {
      const env = createSyntheticProfile("sealed");
      const srv = await startLaptopFallbackServer({
        enabled: true,
        home: env.home,
        projectIndex: env.entries,
        token: env.fallbackToken,
        lockWaitMs: 3000,
      });
      activeServers.push(srv);
      const auth = { authorization: `Bearer ${env.fallbackToken}`, "content-type": "application/json" };

      const seed = await rawRequest(srv.port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-drains-01/map",
        headers: auth,
        body: JSON.stringify({ root: env.projectRootA, revision: "new", map: { notes: [note("n1", "keep-v1")], edges: [] } }),
      });
      expect(seed.status).toBe(200);
      const rev1 = seed.json.revision as string;
      const mapFile = mapPath(env.projectRootA, env.home);
      const beforeBytes = fs.readFileSync(mapFile);

      const releaseLock = await holdMapLock(`${mapFile}.lock`);
      const pendingSave = rawRequest(srv.port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-drains-01/map",
        headers: auth,
        body: JSON.stringify({ root: env.projectRootA, revision: rev1, map: { notes: [note("n1", "must-not-write")], edges: [] } }),
      });
      await new Promise((r) => setTimeout(r, 120));
      if (mode === "release") {
        const authDb = new DatabaseSync(env.authorityFile);
        try { authDb.exec("UPDATE outgoing SET challenge = NULL"); } finally { authDb.close(); }
      } else {
        replaceSealOnDisk(env.authorityFile, env.registryFile);
      }
      await releaseLock();

      const res = await pendingSave;
      expect(res.status, `PUT lock ${mode}`).toBe(503);
      expect(res.json.code).toBe("legacy_registry_unsealed");
      expect(fs.readFileSync(mapFile).equals(beforeBytes)).toBe(true);
      expect(fs.readdirSync(path.dirname(mapFile)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    }
  });

  it("prevents writes and opens across server switches on the same port", async () => {
    const sealed = createSyntheticProfile("sealed");
    const active = createSyntheticProfile("active");
    // Use the exact same UUID as both fallback projectId and live normal-server workstreamId
    // to prove separation holds by both URL namespace and per-process secret, not by ID syntax.
    const sharedId = active.wsId;
    const sharedEntries: LaptopFallbackProjectEntry[] = [
      {
        projectId: sharedId,
        name: "Drains",
        root: sealed.projectRootA,
        rootIdentity: dirId(sealed.projectRootA),
        notePath: mapPath(sealed.projectRootA, sealed.home),
        historyPath: path.join(sealed.projectRootA, "project-history"),
      },
    ];
    const token1 = generateFallbackToken();
    const token2 = generateFallbackToken();
    const openedFallback1: string[][] = [];
    const srv1 = await startLaptopFallbackServer({
      enabled: true,
      home: sealed.home,
      projectIndex: sharedEntries,
      token: token1,
      open: async (args) => { openedFallback1.push(args); },
    });
    activeServers.push(srv1);
    const sharedPort = srv1.port;

    // Seed an initial map via valid fallback request so we can assert byte-identical zero-write preservation.
    const seed = await rawRequest(sharedPort, {
      method: "PUT",
      path: `/api/fallback/atlas/${sharedId}/map`,
      headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
      body: JSON.stringify({ root: sealed.projectRootA, revision: "new", map: { notes: [note("n1", "initial-v1")], edges: [] } }),
    });
    expect(seed.status).toBe(200);
    const rev1 = seed.json.revision as string;
    const sealedMapFile = mapPath(sealed.projectRootA, sealed.home);
    const sealedMapBefore = fs.readFileSync(sealedMapFile);

    // (a) Normal-server requests reaching fallback cause zero writes and zero opens:
    // both with the normal server's token (401) and even with the fallback token on /api/atlas/* (403).
    for (const [method, p, body] of [
      ["PUT", `/api/atlas/${sharedId}/map`, { root: sealed.projectRootA, revision: rev1, map: { notes: [note("n1", "normal-clobber")], edges: [] } }],
      ["POST", `/api/atlas/${sharedId}/source/open`, { root: sealed.projectRootA, path: "paper.pdf" }],
      ["POST", "/api/open-file", { path: path.join(sealed.projectRootA, "paper.pdf") }],
      ["POST", "/api/act/send", { from: "a", to: "b", text: "hi" }],
      ["PUT", `/api/fallback/atlas/${sharedId}/map`, { root: sealed.projectRootA, revision: rev1, map: { notes: [note("n1", "wrong-secret")], edges: [] } }],
      ["POST", `/api/fallback/atlas/${sharedId}/source/open`, { root: sealed.projectRootA, path: "paper.pdf" }],
    ] as const) {
      const res = await rawRequest(sharedPort, {
        method,
        path: p,
        headers: { authorization: `Bearer ${sealed.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status, `normal token -> ${method} ${p}`).toBe(401);
    }
    expect(
      (await rawRequest(sharedPort, {
        method: "PUT",
        path: `/api/atlas/${sharedId}/map`,
        headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
        body: JSON.stringify({ root: sealed.projectRootA, revision: rev1, map: { notes: [note("n1", "alias-clobber")], edges: [] } }),
      })).status,
    ).toBe(403);
    expect(
      (await rawRequest(sharedPort, {
        method: "POST",
        path: `/api/atlas/${sharedId}/source/open`,
        headers: { authorization: `Bearer ${token1}`, "content-type": "application/json" },
        body: JSON.stringify({ root: sealed.projectRootA, path: "paper.pdf" }),
      })).status,
    ).toBe(403);
    expect(fs.readFileSync(sealedMapFile).equals(sealedMapBefore)).toBe(true);
    expect(openedFallback1).toEqual([]);

    // (b1) Close fallback #1 and start replacement fallback #2 on the EXACT same port with a fresh secret (token2).
    // Previous fallback client (token1) must fail 401 with zero writes and zero opens.
    await srv1.close();
    const openedFallback2: string[][] = [];
    const srv2 = await startLaptopFallbackServer({
      enabled: true,
      home: sealed.home,
      port: sharedPort,
      projectIndex: sharedEntries,
      token: token2,
      open: async (args) => { openedFallback2.push(args); },
    });
    activeServers.push(srv2);
    expect(srv2.port).toBe(sharedPort);

    for (const [method, p, body] of [
      ["GET", "/api/fallback/health", undefined],
      ["GET", "/api/fallback/projects", undefined],
      ["GET", `/api/fallback/atlas/${sharedId}`, undefined],
      ["PUT", `/api/fallback/atlas/${sharedId}/map`, { root: sealed.projectRootA, revision: rev1, map: { notes: [note("n1", "stale-fallback-client")], edges: [] } }],
      ["POST", `/api/fallback/atlas/${sharedId}/source/open`, { root: sealed.projectRootA, path: "paper.pdf" }],
    ] as const) {
      const res = await rawRequest(sharedPort, {
        method,
        path: p,
        headers: {
          authorization: `Bearer ${token1}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `stale token1 -> replacement fallback ${method} ${p}`).toBe(401);
    }
    expect(fs.readFileSync(sealedMapFile).equals(sealedMapBefore)).toBe(true);
    expect(openedFallback2).toEqual([]);
    // Sanity check: replacement fallback responds 200 to its own fresh token2.
    expect((await rawRequest(sharedPort, { path: "/api/fallback/health", headers: { authorization: `Bearer ${token2}` } })).status).toBe(200);

    // (b2) Close fallback #2 and bind a normal-server-shaped listener (tokenMatches(active.token) + real handleAtlasRoute)
    // on the EXACT same port. Previous fallback client (token1 -> /api/fallback/atlas/*) must fail with zero writes and zero opens,
    // and even with active.token, handleAtlasRoute must reject /api/fallback/atlas/* (404) with zero writes and zero opens.
    await srv2.close();
    const normalReg = new Registry(active.registryFile, { cacheFile: ":memory:" });
    const openedNormal: string[][] = [];
    const activeMapFile = mapPath(active.projectRootA, active.home);
    const normalServer = http.createServer(async (req, res) => {
      const rawAuth = req.headers.authorization;
      const bearer = typeof rawAuth === "string" ? (/^Bearer ([!-~]+)$/.exec(rawAuth.trim())?.[1] ?? null) : null;
      if (!tokenMatches(active.token, bearer)) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${sharedPort}`);
      const handled = await handleAtlasRoute(
        {
          store: normalReg.atlas,
          folders: () => [active.projectRootA],
          home: active.home,
          open: async (args) => { openedNormal.push(args); },
          sendJson: (r, status, body) => {
            r.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
          },
          readJson: (r) =>
            new Promise((resolve, reject) => {
              const chunks: Buffer[] = [];
              r.on("data", (c: Buffer) => chunks.push(c));
              r.on("end", () => {
                try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); }
              });
              r.on("error", reject);
            }),
        },
        req,
        res,
        url,
        (req.method ?? "GET").toUpperCase(),
      );
      if (!handled) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        normalServer.once("error", reject);
        normalServer.listen(sharedPort, "127.0.0.1", () => resolve());
      });

      // Previous fallback client (token2) hitting replacement normal server -> 401.
      for (const [method, p, body] of [
        ["GET", `/api/fallback/atlas/${sharedId}`, undefined],
        ["PUT", `/api/fallback/atlas/${sharedId}/map`, { root: active.projectRootA, revision: "new", map: { notes: [note("n1", "cross-switch")], edges: [] } }],
        ["POST", `/api/fallback/atlas/${sharedId}/source/open`, { root: active.projectRootA, path: "paper.pdf" }],
      ] as const) {
        const res = await rawRequest(sharedPort, {
          method,
          path: p,
          headers: {
            authorization: `Bearer ${token2}`,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        expect(res.status, `fallback token2 -> normal server ${method} ${p}`).toBe(401);
      }

      // Even if a request carries active.token, normal handleAtlasRoute does not match /api/fallback/atlas/* -> 404.
      for (const [method, p, body] of [
        ["PUT", `/api/fallback/atlas/${sharedId}/map`, { root: active.projectRootA, revision: "new", map: { notes: [note("n1", "fallback-path-on-normal")], edges: [] } }],
        ["POST", `/api/fallback/atlas/${sharedId}/source/open`, { root: active.projectRootA, path: "paper.pdf" }],
      ] as const) {
        const res = await rawRequest(sharedPort, {
          method,
          path: p,
          headers: { authorization: `Bearer ${active.token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status, `normal token -> fallback path on normal server ${method} ${p}`).toBe(404);
      }

      expect(fs.existsSync(activeMapFile)).toBe(false);
      expect(openedNormal).toEqual([]);

      // Sanity check: genuine normal-server Atlas request succeeds on that same listener and UUID.
      const normalOk = await rawRequest(sharedPort, {
        path: `/api/atlas/${sharedId}`,
        headers: { authorization: `Bearer ${active.token}` },
      });
      expect(normalOk.status).toBe(200);
      expect(normalOk.json).toMatchObject({ state: "ready", root: active.projectRootA });
    } finally {
      normalServer.closeIdleConnections?.();
      await new Promise<void>((resolve) => normalServer.close(() => resolve()));
      normalReg.close();
    }
  });

  it("serializes final synchronous map rename with cross-process SQLite seal read locks, blocks competing unseal writers, preserves same-process POSIX locks, and keeps 4-arg saveMap intact", async () => {
    const env = createSyntheticProfile("sealed");
    const authFile = env.authorityFile;
    const regFile = env.registryFile;

    const runCompetingSql = (dbFile: string, sql: string): string =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { DatabaseSync } from "node:sqlite";
          const d = new DatabaseSync(process.argv[1]);
          d.exec("PRAGMA busy_timeout=0");
          try { d.exec(process.argv[2]); process.stdout.write("COMMIT"); }
          catch (e) { process.stdout.write("BUSY:" + (e instanceof Error ? e.message : String(e))); }
          finally { d.close(); }
          `,
          dbFile,
          sql,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();

    const probeFcntl = (dbFile: string): string =>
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

    let authCompete = "";
    let regCompete = "";
    let authLock = "";
    let regLock = "";
    let runCompeteProbe = true;
    let swapSymlinkOnReplace = false;
    const decoyFile = path.join(env.home, "decoy-map.md");
    fs.writeFileSync(decoyFile, "DECOY-UNTOUCHED\n", { mode: 0o600 });

    const token = generateFallbackToken();
    const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const server = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      token,
      projectIndex: [
        {
          projectId: "proj-lock",
          name: "Locked Seal",
          root: env.projectRootA,
          rootIdentity: dirId(env.projectRootA),
          notePath: mapPath(env.projectRootA, env.home),
          historyPath: path.join(env.projectRootA, "project-history"),
        },
      ],
      onBeforeMapReplace: () => {
        if (swapSymlinkOnReplace) {
          fs.unlinkSync(mapPath(env.projectRootA, env.home));
          fs.symlinkSync(decoyFile, mapPath(env.projectRootA, env.home));
          return;
        }
        if (!runCompeteProbe) return;
        authCompete = runCompetingSql(authFile, "BEGIN IMMEDIATE; UPDATE outgoing SET challenge=NULL; COMMIT;");
        regCompete = runCompetingSql(regFile, "BEGIN IMMEDIATE; DELETE FROM hub_cutover_hold; COMMIT;");
        authLock = probeFcntl(authFile);
        regLock = probeFcntl(regFile);
      },
    });
    activeServers.push(server);

    const view1 = await rawRequest(server.port, { path: "/api/fallback/atlas/proj-lock", headers: { authorization: `Bearer ${token}` } });
    expect(view1.status).toBe(200);
    const rev1 = (view1.json as { revision: string }).revision;

    // 1. Cross-process serialization: competing unseal writers on BOTH DBs MUST block during final renameSync!
    const saved = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-lock/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev1, map: { notes: [note("n-ser", "serialized")], edges: [] } }),
    });
    expect(saved.status).toBe(200);
    expect(authCompete).toMatch(/^BUSY:/);
    expect(regCompete).toMatch(/^BUSY:/);
    expect(authLock).toBe("HELD");
    expect(regLock).toBe("HELD");
    const rev2 = (saved.json as { revision: string }).revision;
    expect((await loadMap(mapPath(env.projectRootA, env.home))).map.notes.map((n) => n.id)).toContain("n-ser");
    for (const f of [authFile, regFile]) {
      for (const s of ["-wal", "-shm", "-journal"]) expect(fs.existsSync(f + s)).toBe(false);
    }

    // 2. Stale revision still rejected with 409 without overwriting map.md.
    const staleRev = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-lock/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev1, map: { notes: [note("n-stale", "stale")], edges: [] } }),
    });
    expect(staleRev.status).toBe(409);

    // 3. 0o400 read-only authority.db + registry.db work identically with zero sidecars!
    runCompeteProbe = false;
    fs.chmodSync(authFile, 0o400);
    fs.chmodSync(regFile, 0o400);
    const savedRo = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-lock/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev2, map: { notes: [note("n-ro", "readonly-seal")], edges: [] } }),
    });
    expect(savedRo.status).toBe(200);
    const rev3 = (savedRo.json as { revision: string }).revision;
    expect((await loadMap(mapPath(env.projectRootA, env.home))).map.notes.map((n) => n.id)).toContain("n-ro");
    expect(fs.statSync(authFile).mode & 0o777).toBe(0o400);
    expect(fs.statSync(regFile).mode & 0o777).toBe(0o400);
    for (const f of [authFile, regFile]) {
      for (const s of ["-wal", "-shm", "-journal"]) expect(fs.existsSync(f + s)).toBe(false);
    }
    fs.chmodSync(authFile, 0o600);
    fs.chmodSync(regFile, 0o600);

    // 4. Failure inside replace (symlink swap) leaves decoy untouched, cleans temp files, and releases SQLite locks.
    swapSymlinkOnReplace = true;
    const symFail = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-lock/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev3, map: { notes: [note("n-sym", "should-not-write")], edges: [] } }),
    });
    swapSymlinkOnReplace = false;
    expect(symFail.status).toBe(409);
    expect(fs.readFileSync(decoyFile, "utf8")).toBe("DECOY-UNTOUCHED\n");
    const noteDir = path.dirname(mapPath(env.projectRootA, env.home));
    expect(fs.readdirSync(noteDir).filter((f) => f.startsWith(".map-"))).toEqual([]);
    fs.unlinkSync(mapPath(env.projectRootA, env.home));
    const direct = await saveMap(mapPath(env.projectRootA, env.home), "new", { notes: [note("n-direct", "ordinary saveMap")], edges: [] }, 2000);
    expect(direct.revision).toBeTruthy();

    // 5. Same-process SQLite POSIX lock preservation (no raw fd close on authority.db/registry.db).
    const sameProc = new DatabaseSync(authFile);
    try {
      sameProc.exec("BEGIN IMMEDIATE");
      expect(runCompetingSql(authFile, "BEGIN IMMEDIATE; UPDATE outgoing SET challenge=NULL; COMMIT;")).toMatch(/^BUSY:/);
      expect(probeFcntl(authFile)).toBe("HELD");
      expect(inspectSealedLegacyProfile(env.home).kind).toBe("sealed");
      expect(runCompetingSql(authFile, "BEGIN IMMEDIATE; UPDATE outgoing SET challenge=NULL; COMMIT;")).toMatch(/^BUSY:/);
      expect(probeFcntl(authFile)).toBe("HELD");
      sameProc.exec("ROLLBACK");
    } finally {
      sameProc.close();
    }

    // 6. Active cross-process EXCLUSIVE writer blocks PUT /map with 503 (zero overwrite), then commits unseal.
    const beforeMapText = fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8");
    const holder = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { DatabaseSync } from "node:sqlite";
         const db = new DatabaseSync(process.argv[1]);
         db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");
         process.stdout.write("LOCKED\\n");
         process.stdin.once("data", () => {
           db.exec("UPDATE outgoing SET challenge=NULL; COMMIT;");
           db.close();
           process.stdout.write("COMMITTED\\n");
           process.exit(0);
         });`,
        authFile,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        let out = "";
        holder.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("LOCKED")) resolve();
        });
        holder.once("exit", (code) => reject(new Error(`holder exited early: ${code}`)));
      });
      const duringWriter = await rawRequest(server.port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-lock/map",
        headers: authHdr,
        body: JSON.stringify({ root: env.projectRootA, revision: direct.revision, map: { notes: [note("n-during", "blocked")], edges: [] } }),
      });
      expect(duringWriter.status).toBe(503);
      expect(fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8")).toBe(beforeMapText);
      expect(fs.readdirSync(noteDir).filter((f) => f.startsWith(".map-"))).toEqual([]);

      await new Promise<void>((resolve, reject) => {
        let out = "";
        holder.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
          if (out.includes("COMMITTED")) resolve();
        });
        holder.once("exit", (code) => { if (code !== 0) reject(new Error(`holder commit failed: ${code}`)); });
        holder.stdin.write("go\n");
      });
    } finally {
      if (holder.exitCode === null) holder.kill("SIGKILL");
    }

    const healthAfter = await rawRequest(server.port, { path: "/api/fallback/health", headers: { authorization: `Bearer ${token}` } });
    expect(healthAfter.status).toBe(503);
    const writeAfter = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-lock/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: direct.revision, map: { notes: [note("n-after", "blocked")], edges: [] } }),
    });
    expect(writeAfter.status).toBe(503);
    expect(fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8")).toBe(beforeMapText);
    expect(fs.readdirSync(noteDir).filter((f) => f.startsWith(".map-"))).toEqual([]);
  });

  it("keeps both SQLite seal read locks across rename on the real launcher inspectSeal/verifySeal paths", async () => {
    const env = createSyntheticProfile("sealed");
    const authFile = path.join(env.home, ".config", "agent-manager", "writer", "authority.db");
    const regFile = path.join(env.home, ".config", "agent-manager", "registry.db");
    const indexRevFile = path.join(env.home, ".config", "agent-manager", "launcher-index.rev");
    fs.writeFileSync(indexRevFile, "rev-initial\n", { mode: 0o600 });

    const runCompetingSql = (dbFile: string, sql: string): string =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { DatabaseSync } from "node:sqlite";
           const db = new DatabaseSync(process.argv[1]);
           try { db.exec("PRAGMA busy_timeout=0; " + process.argv[2]); console.log("COMMIT"); }
           catch (err) { console.log("BUSY:" + String(err?.message ?? err)); }
           finally { db.close(); }`,
          dbFile,
          sql,
        ],
        { encoding: "utf8", timeout: 5000 },
      ).trim();

    const probeFcntl = (dbFile: string): string =>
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

    const pinnedSeal = inspectSealedLegacyProfile(env.home);
    const projectIndex = createLaptopFallbackProjectIndex([
      {
        projectId: "proj-launch",
        name: "Launcher Lock",
        root: env.projectRootA,
        rootIdentity: dirId(env.projectRootA),
        notePath: mapPath(env.projectRootA, env.home),
        historyPath: path.join(env.projectRootA, "project-history"),
      },
    ]);

    // 1. Exact launcher shape (1b543add scripts/laptop-launcher.ts:175-189):
    // passes pinnedSeal + inspectSeal() that calls inspectSealedLegacyProfile(home), checks pinnedSeal + index revision, and latches stopped.
    let stopped = false;
    let inspectCalls = 0;
    let driftOnCall = 0;
    let authCompete = "";
    let regCompete = "";
    let authLock = "";
    let regLock = "";
    const inspectSeal = () => {
      inspectCalls++;
      if (driftOnCall > 0 && inspectCalls === driftOnCall) {
        fs.writeFileSync(indexRevFile, "rev-drifted\n", { mode: 0o600 });
      }
      try {
        if (stopped) throw new Error("stopped");
        const current = inspectSealedLegacyProfile(env.home);
        const rev = fs.readFileSync(indexRevFile, "utf8").trim();
        if (
          current.holdId !== pinnedSeal.holdId ||
          current.backupSha256 !== pinnedSeal.backupSha256 ||
          current.stateDigest !== pinnedSeal.stateDigest ||
          current.seedSha256 !== pinnedSeal.seedSha256 ||
          current.challenge !== pinnedSeal.challenge ||
          current.sourceMarker !== pinnedSeal.sourceMarker ||
          rev !== "rev-initial"
        ) {
          throw new Error("seal or index changed");
        }
        return current;
      } catch {
        stopped = true;
        throw new Error("Laptop fallback no longer available");
      }
    };

    // Combining syntheticSealForTests with trusted checks must be rejected immediately.
    expect(() =>
      createLaptopFallbackHandler({
        home: env.home,
        token: generateFallbackToken(),
        projectIndex,
        allowedHosts: new Set(["127.0.0.1:7777"]),
        inspectSeal,
        syntheticSealForTests: () => pinnedSeal,
      }),
    ).toThrow(/Cannot combine syntheticSealForTests/i);

    const token = generateFallbackToken();
    const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const allowedHosts = new Set<string>();
    const handler = createLaptopFallbackHandler({
      home: env.home,
      token,
      allowedHosts,
      projectIndex,
      inspectSeal,
      pinnedSeal,
      onBeforeMapReplace: () => {
        authCompete = runCompetingSql(authFile, "BEGIN IMMEDIATE; UPDATE outgoing SET challenge=NULL; COMMIT;");
        regCompete = runCompetingSql(regFile, "BEGIN IMMEDIATE; DELETE FROM hub_cutover_hold; COMMIT;");
        authLock = probeFcntl(authFile);
        regLock = probeFcntl(regFile);
      },
    });
    const srv = http.createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    allowedHosts.add(`127.0.0.1:${port}`);
    try {
      const view = await rawRequest(port, { path: "/api/fallback/atlas/proj-launch", headers: { authorization: `Bearer ${token}` } });
      expect(view.status).toBe(200);
      const rev1 = (view.json as { revision: string }).revision;

      // Competing unseal transition at onBeforeMapReplace MUST be blocked by both SQLite SHARED locks even when inspectSeal is passed!
      const saved = await rawRequest(port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-launch/map",
        headers: authHdr,
        body: JSON.stringify({ root: env.projectRootA, revision: rev1, map: { notes: [note("n-launch", "launcher-locked")], edges: [] } }),
      });
      expect(saved.status).toBe(200);
      expect(authCompete).toMatch(/^BUSY:/);
      expect(regCompete).toMatch(/^BUSY:/);
      expect(authLock).toBe("HELD");
      expect(regLock).toBe("HELD");
      expect(stopped).toBe(false);
      const rev2 = (saved.json as { revision: string }).revision;
      expect((await loadMap(mapPath(env.projectRootA, env.home))).map.notes.map((n) => n.id)).toContain("n-launch");

      // Index revision drift right at the locked replace check fails closed with 503, keeps map.md intact, and latches stopped permanently.
      const beforeDrift = fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8");
      // Calls in PUT /map: +1 request start, +2 post-body, +3 post-verifyNote, +4 before(pre-lock), +5 before(in-lock), +6 inside locked replace.
      driftOnCall = inspectCalls + 6;
      const drifted = await rawRequest(port, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-launch/map",
        headers: authHdr,
        body: JSON.stringify({ root: env.projectRootA, revision: rev2, map: { notes: [note("n-drift", "should-block")], edges: [] } }),
      });
      expect(drifted.status).toBe(503);
      expect(stopped).toBe(true);
      expect(fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8")).toBe(beforeDrift);
      expect(fs.readdirSync(path.dirname(mapPath(env.projectRootA, env.home))).filter((f) => f.startsWith(".map-"))).toEqual([]);

      // Even if index file is restored, launcher stopped latch stays tripped.
      fs.writeFileSync(indexRevFile, "rev-initial\n", { mode: 0o600 });
      const afterRestore = await rawRequest(port, { path: "/api/fallback/health", headers: { authorization: `Bearer ${token}` } });
      expect(afterRestore.status).toBe(503);
    } finally {
      srv.closeIdleConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // 2. Optional zero-reopen verifySeal path also holds both SQLite locks across onBeforeMapReplace and enforces index checks.
    let vAuthCompete = "";
    let vRegCompete = "";
    let vChecks = 0;
    const vToken = generateFallbackToken();
    const vHosts = new Set<string>();
    const vHandler = createLaptopFallbackHandler({
      home: env.home,
      token: vToken,
      allowedHosts: vHosts,
      projectIndex,
      pinnedSeal,
      verifySeal: (current) => {
        vChecks++;
        if (current.holdId !== pinnedSeal.holdId || fs.readFileSync(indexRevFile, "utf8").trim() !== "rev-initial") {
          throw new Error("verifySeal failed");
        }
      },
      onBeforeMapReplace: () => {
        vAuthCompete = runCompetingSql(authFile, "BEGIN IMMEDIATE; UPDATE outgoing SET challenge=NULL; COMMIT;");
        vRegCompete = runCompetingSql(regFile, "BEGIN IMMEDIATE; DELETE FROM hub_cutover_hold; COMMIT;");
      },
    });
    const vSrv = http.createServer((req, res) => { void vHandler(req, res); });
    await new Promise<void>((resolve) => vSrv.listen(0, "127.0.0.1", () => resolve()));
    const vPort = (vSrv.address() as { port: number }).port;
    vHosts.add(`127.0.0.1:${vPort}`);
    try {
      const view = await rawRequest(vPort, { path: "/api/fallback/atlas/proj-launch", headers: { authorization: `Bearer ${vToken}` } });
      expect(view.status).toBe(200);
      const rev = (view.json as { revision: string }).revision;
      const saved = await rawRequest(vPort, {
        method: "PUT",
        path: "/api/fallback/atlas/proj-launch/map",
        headers: { authorization: `Bearer ${vToken}`, "content-type": "application/json" },
        body: JSON.stringify({ root: env.projectRootA, revision: rev, map: { notes: [note("n-verify", "verify-locked")], edges: [] } }),
      });
      expect(saved.status).toBe(200);
      expect(vAuthCompete).toMatch(/^BUSY:/);
      expect(vRegCompete).toMatch(/^BUSY:/);
      expect(vChecks).toBeGreaterThanOrEqual(6);
    } finally {
      vSrv.closeIdleConnections?.();
      await new Promise<void>((resolve) => vSrv.close(() => resolve()));
    }
  });

  it("refuses reads, writes, source reads, and opens when an ordinary different directory replaces a bound root at the same path", async () => {
    const env = createSyntheticProfile("sealed");
    const movedA = path.join(env.scratch, "drains-moved-aside");
    const replacementB = env.projectRootB;
    fs.writeFileSync(path.join(replacementB, "project-history", "2026-04-10_b-only.md"), "# Unrelated B History\n");
    fs.writeFileSync(path.join(replacementB, "notes.md"), "# Unrelated B Secret\n");
    fs.writeFileSync(path.join(replacementB, "paper.pdf"), "%PDF-1.4 unrelated B\n");

    let swapDirOnReplace = false;
    const opened: string[][] = [];
    const token = generateFallbackToken();
    const authHdr = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const server = await startLaptopFallbackServer({
      enabled: true,
      home: env.home,
      token,
      projectIndex: [env.entries[0]!],
      open: async (args) => { opened.push(args); },
      onBeforeMapReplace: () => {
        if (swapDirOnReplace) {
          fs.renameSync(env.projectRootA, movedA);
          fs.renameSync(replacementB, env.projectRootA);
        }
      },
    });
    activeServers.push(server);

    // Baseline read + write succeed against original directory A.
    const view1 = await rawRequest(server.port, { path: "/api/fallback/atlas/proj-drains-01", headers: { authorization: `Bearer ${token}` } });
    expect(view1.status).toBe(200);
    expect((view1.json as { state: string }).state).toBe("ready");
    const rev1 = (view1.json as { revision: string }).revision;

    const saved1 = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-drains-01/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev1, map: { notes: [note("n-orig", "belongs to A")], edges: [] } }),
    });
    expect(saved1.status).toBe(200);
    const rev2 = (saved1.json as { revision: string }).revision;
    const mapTextBeforeSwap = fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8");

    // 1. Mid-save ordinary folder replacement at onBeforeMapReplace MUST fail 409 and NOT overwrite map.md!
    swapDirOnReplace = true;
    const midSwap = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-drains-01/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev2, map: { notes: [note("n-mid", "should-not-write")], edges: [] } }),
    });
    swapDirOnReplace = false;
    expect(midSwap.status).toBe(409);
    expect(fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8")).toBe(mapTextBeforeSwap);
    expect(fs.readdirSync(path.dirname(mapPath(env.projectRootA, env.home))).filter((f) => f.startsWith(".map-"))).toEqual([]);

    // 2. With ordinary directory B now sitting at A's exact path: GET atlas, PUT map, GET source, and POST source/open ALL refuse!
    const viewReplaced = await rawRequest(server.port, { path: "/api/fallback/atlas/proj-drains-01", headers: { authorization: `Bearer ${token}` } });
    expect(viewReplaced.status).toBe(200);
    expect(viewReplaced.json).toMatchObject({ state: "unavailable", root: env.projectRootA });
    expect(JSON.stringify(viewReplaced.json)).not.toContain("Unrelated B History");

    const putReplaced = await rawRequest(server.port, {
      method: "PUT",
      path: "/api/fallback/atlas/proj-drains-01/map",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, revision: rev2, map: { notes: [note("n-b", "nope")], edges: [] } }),
    });
    expect(putReplaced.status).toBe(409);
    expect(fs.readFileSync(mapPath(env.projectRootA, env.home), "utf8")).toBe(mapTextBeforeSwap);

    const srcReplaced = await rawRequest(server.port, {
      path: `/api/fallback/atlas/proj-drains-01/source?root=${encodeURIComponent(env.projectRootA)}&path=notes.md`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(srcReplaced.status).toBe(409);
    expect(JSON.stringify(srcReplaced.json)).not.toContain("Unrelated B Secret");

    const openReplaced = await rawRequest(server.port, {
      method: "POST",
      path: "/api/fallback/atlas/proj-drains-01/source/open",
      headers: authHdr,
      body: JSON.stringify({ root: env.projectRootA, path: "paper.pdf" }),
    });
    expect(openReplaced.status).toBe(409);
    expect(opened).toEqual([]);

    // 3. Missing folder returns unavailable suggesting retry if the original returns, then succeeds once original returns.
    fs.renameSync(env.projectRootA, replacementB);
    const viewMissing = await rawRequest(server.port, { path: "/api/fallback/atlas/proj-drains-01", headers: { authorization: `Bearer ${token}` } });
    expect(viewMissing.status).toBe(200);
    expect(viewMissing.json).toMatchObject({
      state: "unavailable",
      reason: expect.stringMatching(/retry once the original folder returns/i),
    });
    fs.renameSync(movedA, env.projectRootA);
    const viewReturned = await rawRequest(server.port, { path: "/api/fallback/atlas/proj-drains-01", headers: { authorization: `Bearer ${token}` } });
    expect(viewReturned.status).toBe(200);
    expect(viewReturned.json).toMatchObject({ state: "ready", root: env.projectRootA });

    // 4. Index entries missing rootIdentity are rejected at index creation.
    expect(() =>
      createLaptopFallbackProjectIndex([
        {
          projectId: "proj-no-id",
          root: env.projectRootA,
          notePath: mapPath(env.projectRootA, env.home),
          historyPath: null,
        } as unknown as LaptopFallbackProjectEntry,
      ]),
    ).toThrow(/directory identity/i);
  });
});
