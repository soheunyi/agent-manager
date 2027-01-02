import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { launcherPageTests } from "./laptop-launcher-page.ts";
import { openRetryTests } from "./laptop-open-retries.ts";
import { buildLaptopLauncher } from "../scripts/build-laptop-launcher.ts";
import type { LaptopLaunch, launchLaptop } from "../scripts/laptop-launcher.ts";
import { captureAndSaveLaptopProjectIndex } from "../server/laptopProjectIndex.ts";
import { Registry } from "../server/registry.ts";
import { logicalStateDigest } from "../server/registryBackup.ts";
import { sourceMarker } from "../server/registryTransfer.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";

const scratch = () => fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "launcher-synthetic-")));
const dist = scratch();
const page = path.join(dist, "laptop-fallback");
const project = "/api/fallback/atlas/tides";
const health = "/api/fallback/health";
const hex = () => randomBytes(32).toString("hex");
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
let launch: typeof launchLaptop;

beforeAll(async () => {
  // Compile the real page and the standalone entry outside the checkout. Neither the
  // ordinary page nor a previous developer build can make this test pass.
  await build({
    configFile: path.resolve("vite.fallback.config.ts"), envFile: false, logLevel: "error",
    build: { outDir: page },
  });
  const entry = await buildLaptopLauncher(dist);
  const source = fs.readFileSync(entry, "utf8");
  expect(source).not.toMatch(/reserveServiceProfile|checkLocalStartup|loadOrCreateToken|server\/(main|registry|registryWriter)\.ts/);
  expect(source).not.toMatch(/ProjectLinkClient|policyUploadClient|startPublisher|resumeSealedResearch|research-sync\.db|device\/research\/v1/);
  launch = (await import(/* @vite-ignore */ pathToFileURL(entry).href)).launchLaptop;
}, 30_000);
afterAll(() => fs.rmSync(dist, { recursive: true, force: true }));

// Create a disposable registry and the actual two-file seal checked by #404.
// No Hub, network transfer, real account, running writer or mock seal inspector.
function seal(profileDir: string, hold: string) {
  const file = path.join(profileDir, "registry.db");
  const registry = new Registry(file, { cacheFile: ":memory:" });
  const db = registry.getDatabase();
  const state = logicalStateDigest(db);
  db.exec("PRAGMA journal_mode=DELETE");
  registry.close();
  fs.chmodSync(file, 0o600);
  const authority = new DatabaseSync(path.join(profileDir, "writer", "authority.db"));
  let marker: string;
  try {
    const signer = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" });
    authority.prepare("UPDATE writer SET hold=?,backup=?,state=? WHERE id=1").run(hold, hash(file), state);
    authority.exec("CREATE TABLE outgoing(hold TEXT NOT NULL,seed TEXT NOT NULL,signer BLOB NOT NULL,challenge TEXT) STRICT");
    authority.prepare("INSERT INTO outgoing VALUES(?,?,?,?)").run(hold, hex(), signer, hex());
    marker = sourceMarker(authority, hold);
  } finally { authority.close(); }
  const guarded = new DatabaseSync(file);
  try {
    const tables = guarded.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all();
    guarded.exec("BEGIN; CREATE TABLE hub_cutover_hold(id TEXT NOT NULL) STRICT");
    guarded.prepare("INSERT INTO hub_cutover_hold VALUES(?)").run(marker);
    for (const { name } of tables) {
      for (const op of ["INSERT", "UPDATE", "DELETE"]) {
        guarded.exec(`CREATE TRIGGER hub_cutover_${op.toLowerCase()}_${name} BEFORE ${op} ON "${name}" BEGIN SELECT RAISE(ABORT,'Registry suspended'); END`);
      }
    }
    guarded.exec("COMMIT");
  } finally { guarded.close(); }
}

// Include sidecars, new files and metadata changes, including writes of identical bytes.
function fingerprint(home: string) {
  return fs.readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const file = path.join(home, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return [name, stat.ino, stat.mode, stat.ctimeNs, stat.mtimeNs, stat.isFile() ? hash(file) : null];
  });
}

let home: string;
let profileDir: string;
let root: string;
let normal: string;
let key: string;
let options: LaptopLaunch;
const open = vi.fn<(args: string[]) => Promise<unknown>>();
let running: Awaited<ReturnType<typeof launchLaptop>> | undefined;
const index = (generation: number) => captureAndSaveLaptopProjectIndex({
  home, scope: { machineId: "test-laptop", profileDir, profileGeneration: "epoch:0" },
  source: { kind: "bindings", bindings: [{ projectId: "tides", root, name: "Tides" }] },
  expectedGeneration: generation - 1, sourceGeneration: generation,
});

beforeEach(async () => {
  home = scratch();
  vi.stubEnv("HOME", home);
  vi.stubEnv("AM_REGISTRY", undefined);
  profileDir = path.join(home, ".config", "agent-manager");
  root = path.join(home, "tides");
  fs.mkdirSync(path.join(root, "project-history"), { recursive: true });
  fs.writeFileSync(path.join(root, "project-history/2030-04-05_tide.md"), "# Tide\nSynthetic evidence");
  fs.writeFileSync(path.join(root, "paper.md"), "# Paper");
  reserveServiceProfile().close();
  normal = hex();
  fs.writeFileSync(path.join(profileDir, "token"), normal, { mode: 0o600 });
  expect((await index(1)).skipped).toEqual([]);
  const holdId = randomUUID();
  seal(profileDir, holdId);
  key = "";
  open.mockReset().mockResolvedValue(undefined);
  options = { enabled: true, home, machineId: "test-laptop", profileGeneration: "epoch:0",
    minGeneration: 1, holdId, port: 0, open, giveKey(value) { key = value; } };
});

afterEach(async () => {
  await running?.close();
  running = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

async function start() {
  running = await launch(options);
  expect(running.port).toBeGreaterThan(0);
  expect(key.length).toBe(64);
}

// Use the raw request target, including dot segments, with no URL normalization.
function request(target: string, { token = "", host = "localhost:" + running!.port, origin = "http://" + host,
  site = "same-origin", body = "", method = "GET", contentType = "application/json" }: Partial<Record<"token" | "host" | "origin" | "site" | "body" | "method" | "contentType", string>> = {}) {
  return new Promise<{ status: number; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: running!.port, path: target, method, agent: false,
      headers: { host, ...(origin && { origin }), "sec-fetch-site": site, ...(token && { authorization: "Bearer " + token }),
        ...(target === "/api/fallback/open-app" && { "X-Atlas-Open-Id": randomUUID() }),
        ...(body && { "content-type": contentType }) } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", b => chunks.push(b));
      res.on("end", () => resolve({ status: res.statusCode!, text: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

it("serves the built page and the indexed project together, without unrelated writes or key disclosure", async () => {
  const before = fingerprint(home);
  await start();
  const html = await request("/");
  expect(html.status).toBe(200);
  expect(html.text).toBe(fs.readFileSync(path.join(page, "laptop-fallback.html"), "utf8"));
  const policy = fs.readFileSync("scripts/verify-laptop-fallback-browser.mjs", "utf8").match(/const POLICY = "([^"]+)"/)![1];
  expect(html.headers["content-security-policy"]).toBe(policy);
  expect(html.headers["cache-control"]).toBe("no-store");
  expect(JSON.stringify(html)).not.toContain(key);
  expect(JSON.stringify(running)).not.toContain(key);
  const files = [...html.text.matchAll(/(?:href|src)="([^"]+)"/g)];
  expect(files.length).toBeGreaterThanOrEqual(3);
  for (const [, name] of files) {
    const response = await request(name!);
    expect(response.status).toBe(200);
    expect(response.headers["content-security-policy"]).toBe(policy);
    expect(response.text).not.toContain(key);
  }
  expect((await request(health)).status).toBe(401);
  expect((await request(health, { token: normal })).status).toBe(401);
  const auth = { token: key };
  expect(JSON.parse((await request(health, auth)).text)).toMatchObject({ ok: true, mode: "laptop-fallback", projectCount: 1 });
  expect(JSON.parse((await request("/api/fallback/projects", auth)).text).projects[0].projectId).toBe("tides");
  expect((await request(project, auth)).text).toContain("Synthetic evidence");
  expect((await request(project + "/source?root=" + encodeURIComponent(root) + "&path=paper.md", auth)).text).toContain("Paper");
  await running!.close();
  running = undefined;
  expect(fingerprint(home)).toEqual(before);
});

it("rejects unrelated pages, raw traversal, wrong hosts, cross-origin traffic and query credentials", async () => {
  const before = fingerprint(home);
  await start();
  for (const target of ["/index.html", "/assets/../laptop-fallback.html", "/%2e%2e/server/main.ts",
      "/assets/%2e%2e%2flaptop-fallback.html", "//localhost/", "/assets/..\\index.html", "/?token=invalid",
      "/laptop-launcher.mjs", "/api/atlas/tides", "/api/snapshot", "/api/fallback/../fallback/health",
      "/api/fallback/health?token=invalid", "http://localhost/api/fallback/health"]) {
    expect((await request(target, { token: key })).status, target).toBeGreaterThanOrEqual(400);
  }
  for (const target of ["/", health]) {
    for (const host of ["localhost", "localhost:9", "arbitrary.invalid:" + running!.port]) {
      expect((await request(target, { host, token: key })).status).toBe(421);
    }
    expect((await request(target, { origin: "null", token: key })).status).toBe(403);
    expect((await request(target, { site: "same-site", token: key })).status).toBe(403);
    expect((await request(target, { origin: "http://127.0.0.1:" + running!.port, token: key })).status).toBe(403);
  }
  expect((await request("/", { method: "POST" })).status).toBe(405);
  expect(fingerprint(home)).toEqual(before);
});

it("rotates the secret on restart, keeps an intentional Notes save and rejects a stale edit", async () => {
  const before = fingerprint(home);
  await start();
  const previous = key;
  const view = JSON.parse((await request(project, { token: key })).text);
  const note = { id: "n", x: 0, y: 0, color: "", group: null, files: [], history: [], text: "Offline note" };
  const body = JSON.stringify({ root, revision: view.revision, map: { ...view.map, notes: [note] } });
  const put = (token: string) => request(project + "/map", { method: "PUT", token, body });
  const save = await put(key);
  expect(save.status).toBe(process.platform === "darwin" ? 200 : 501);
  await running!.close();
  await start();
  expect(key === previous).toBe(false);
  expect((await put(previous)).status).toBe(401);
  if (process.platform === "darwin") {
    expect((await request(project, { token: key })).text).toContain("Offline note");
    expect((await put(key)).status).toBe(409);
  }
  const files = fingerprint(home);
  expect(files.filter(([name]) => !String(name).startsWith(".local"))).toEqual(before);
  const changes = files.filter(([name]) => String(name).startsWith(".local") && typeof name === "string" &&
    fs.statSync(path.join(home, name)).isFile()).map(([name]) => path.basename(String(name))).sort();
  expect(changes).toEqual(process.platform === "darwin" ? ["map.md", "map.md.lock"] : []);
});

it("requires explicit opt-in, independent scope, current index floor, hold and seal before releasing a key", async () => {
  for (const changes of [{ enabled: false }, { machineId: "another" }, { profileGeneration: "old" },
    { minGeneration: 0 }, { minGeneration: undefined }, { minGeneration: 2 }, { holdId: randomUUID() }]) {
    await expect(launch({ ...options, ...changes } as LaptopLaunch)).rejects.toThrow();
  }
  const db = new DatabaseSync(path.join(profileDir, "registry.db"));
  db.exec("DROP TRIGGER hub_cutover_insert_agents");
  db.close();
  await expect(launch(options)).rejects.toThrow();
  expect(key).toBe("");
});

it("latches a lost seal across API and asset requests even when the old file reappears", async () => {
  await start();
  const authority = path.join(profileDir, "writer/authority.db");
  fs.renameSync(authority, authority + ".away");
  expect((await request(health, { token: key })).status).toBe(503);
  fs.renameSync(authority + ".away", authority);
  expect((await request("/")).status).toBe(503);
  expect((await request(project, { token: key })).status).toBe(503);
});

it("fails closed if the persisted project bindings change under a running listener", async () => {
  await start();
  await index(2);
  expect((await request("/")).status).toBe(503);
  expect((await request(health, { token: key })).status).toBe(503);
});

it("rejects a linked entry before listening", async () => {
  const file = path.join(page, "laptop-fallback.html");
  const other = path.join(dist, "other.html");
  fs.renameSync(file, other);
  try {
    fs.symlinkSync(other, file);
    await expect(launch(options)).rejects.toThrow(/asset/);
    expect(key).toBe("");
  } finally {
    fs.unlinkSync(file);
    fs.renameSync(other, file);
  }
});

it("never falls back to another port or publishes a key after a bind failure", async () => {
  const before = fingerprint(home);
  const listen = vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server) {
    queueMicrotask(() => this.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" })));
    return this;
  });
  await expect(launch(options)).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect(listen).toHaveBeenCalledTimes(1);
  expect(listen.mock.calls[0]![0]).toMatchObject({ host: "127.0.0.1", port: 0 });
  expect(key).toBe("");
  expect(fingerprint(home)).toEqual(before);
});

const shortcut = "/api/fallback/open-app";

it("opens only the selected Mac bundle once per authenticated click through the injected opener", async () => {
  const before = fingerprint(home);
  await start();
  await request("/");
  await request(health, { token: key });
  expect(open).not.toHaveBeenCalled();
  for (const app of ["codex", "claude", "agy"]) {
    const r = await request(shortcut, { method: "POST", token: key, body: JSON.stringify({ app }) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text)).toEqual({ ok: true });
  }
  expect(open.mock.calls).toEqual([
    [["-b", "com.openai.codex"]],
    [["-b", "com.anthropic.claudefordesktop"]],
    [["-b", "com.google.antigravity"]],
  ]);
  open.mockRejectedValueOnce(new Error("private diagnostic"));
  const error = await request(shortcut, { method: "POST", token: key, body: '{"app":"codex"}' });
  expect(error.status).toBe(503);
  expect(JSON.parse(error.text)).toEqual({ error: "Check whether the application opened before trying again", code: "app_open_uncertain" });
  expect(open).toHaveBeenCalledTimes(4);
  expect(fingerprint(home)).toEqual(before);
});

it("refuses shortcuts with wrong credentials, cross-origin or nonliteral requests without any app calls", async () => {
  const before = fingerprint(home);
  await start();
  const old = key;
  await running!.close();
  await start();
  const post = { token: key, method: "POST", body: '{"app":"codex"}' };
  for (const token of ["", normal, old]) expect((await request(shortcut, { ...post, token })).status).toBe(401);
  for (const origin of ["", "null", "http://other.invalid", "http://127.0.0.1:" + running!.port]) {
    expect((await request(shortcut, { ...post, origin })).status).toBe(403);
  }
  expect((await request(shortcut, { ...post, host: "external.invalid" })).status).toBe(421);
  expect((await request(shortcut, { ...post, method: "PUT" })).status).toBe(405);
  expect((await request(shortcut, { token: key })).status).toBe(405);
  expect((await request(shortcut + "?app=agy", post)).status).toBe(403);
  expect((await request(shortcut, { ...post, contentType: "text/plain" })).status).toBe(415);
  expect((await request(shortcut, { ...post, body: " ".repeat(128) + post.body })).status).toBe(413);
  for (const body of ['{}', 'null', '["codex"]', '{"app":"codex","app":"agy"}', '{"app":"claude","message":"hello"}',
    '{"app":"agy","url":"https://example.org"}', '{"app":"codex","resume":true}', '{"app":"/Applications/App"}',
    '{"app":"toString"}', '{"app":123}', '{"app": "codex"', '{"app":"other"}']) {
    expect((await request(shortcut, { ...post, body })).status).toBe(400);
  }
  expect(open).not.toHaveBeenCalled();
  expect(fingerprint(home)).toEqual(before);
});

it("checks the seal again after the shortcut body arrives and caps streamed bodies", async () => {
  await start();
  function delayed(parts: string[], afterHeaders: () => void) {
    const host = "localhost:" + running!.port;
    return new Promise<number>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1", port: running!.port, method: "POST", path: shortcut, agent: false,
        headers: { host, origin: "http://" + host, expect: "100-continue", authorization: "Bearer " + key,
          "content-type": "application/json", "transfer-encoding": "chunked", "X-Atlas-Open-Id": randomUUID() },
      }, res => { res.resume(); resolve(res.statusCode!); });
      req.on("error", reject);
      req.on("continue", () => {
        afterHeaders();
        for (const part of parts) req.write(part);
        req.end();
      });
      req.flushHeaders();
    });
  }
  expect(await delayed([" ".repeat(64), " ".repeat(64), '{"app":"agy"}'], () => {})).toBe(413);
  const authority = path.join(profileDir, "writer/authority.db");
  expect(await delayed(['{"app":"agy"}'], () => fs.renameSync(authority, authority + ".away"))).toBe(503);
  expect(open).not.toHaveBeenCalled();
});

openRetryTests(async () => {
  await start();
  return { port: running!.port, token: key, close: running!.close, open };
});

launcherPageTests(async () => {
  await start();
  return { token: key, authority: path.join(profileDir, "writer/authority.db"), open };
});
