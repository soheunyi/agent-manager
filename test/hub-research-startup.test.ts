import { build } from "vite";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl } from "../server/hubControl.ts";
import { composeHubControl } from "../server/hubResearchStartup.ts";
import { captureStoppedResearch, claimStoppedResearch, type ResearchHandover } from "../server/researchRestart.ts";
import { HubStore } from "../server/hubStore.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { Registry } from "../server/registry.ts";
import { ResearchGrants, researchOwner } from "../server/researchAccess.ts";
import type { ResearchReadSource } from "../server/researchEntry.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "hr-"));
const dist = join(root, "dist/phone-research");
const host = "hub.example.ts.net", user = "owner@example.org";
const env = hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user, true);
const config = loadPhoneProjectionConfig(env);
const project = randomUUID(), epoch = randomUUID();
const page = "/phone/research/";
const api = page + "api/projects/" + project;

// Package only the private reader. No launch agent, real release, registry or proxy.
beforeAll(async () => {
  await build({ configFile: "vite.phone-research.config.ts", cacheDir: join(root, "cache"), logLevel: "silent",
    build: { outDir: dist } });
  writeFileSync(join(root, "REVISION"), "a".repeat(40) + "\n", { mode: 0o600 });
  const files = ["index.html", ...["assets", "fonts"].flatMap(d => readdirSync(join(dist, d)).map(f => d + "/" + f))];
  writeFileSync(join(root, "SHA256SUMS"), files.map(name =>
    createHash("sha256").update(readFileSync(join(dist, name))).digest("hex") + "  dist/phone-research/" + name
  ).join("\n"), { mode: 0o600 });
}, 20000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.stubEnv("HOME", mkdtempSync(join(root, "h-")));
  vi.stubEnv("AM_REGISTRY", undefined);
  vi.stubEnv("AM_HUB_MODE", "1");
  vi.stubEnv("AM_HUB_CONTROL", "1");
  vi.stubEnv("AM_HUB_RESEARCH", "1");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// This slot lives outside all the synthetic files. No Hub backup can refill it.
function custody() {
  let held: ResearchHandover | null = null;
  return {
    retainWhileStopped: vi.fn((proof: ResearchHandover) => {
      if (held) return false;
      held = structuredClone(proof);
      return true;
    }),
    consume: vi.fn(() => {
      const result = held;
      held = null;
      return result;
    }),
  };
}

function stopped() {
  const dir = join(process.env.HOME!, ".config", "project-atlas-research");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "grants.db"), copies = join(dir, "copies.db");
  writeFileSync(copies, JSON.stringify({ project, epoch, optedOut: false }), { mode: 0o600 });
  const registryFile = join(process.env.HOME!, ".config/agent-manager/registry.db");
  const registry = new Registry(registryFile, { cacheFile: ":memory:" });
  const phones = registry.phoneCredentials;
  const reader = phones.issue({ label: "reader" }), controller = phones.issue({ label: "controller" });
  const prior = phones.issue({ label: "old" });
  phones.revoke(prior.credential.id);
  const initial = new ResearchGrants(file);
  researchOwner({ registry: registry.getDatabase(), grants: initial, projectEpoch: () => epoch })
    .grant(reader.credential.id, project, "read");
  initial.close();
  registry.close();
  const operator = custody();
  captureStoppedResearch(root, config, operator);
  return { operator, dir, file, copies, registryFile, reader, controller, prior };
}

function fixture(state = stopped()) {
  const { operator, file, copies, registryFile } = state;
  const restart = claimStoppedResearch(root, config, operator);
  const registry = new Registry(registryFile, { cacheFile: ":memory:" });
  cleanup.push(() => registry.close());
  const database = () => registry.getDatabase();
  const phones = registry.phoneCredentials;
  const grants = new ResearchGrants(file);
  cleanup.push(() => grants.close());
  const item = vi.fn(() => ({ epoch, version: "v1", json: '{"text":"tides"}' }));
  const source: ResearchReadSource = {
    projectEpoch: id => id === project ? epoch : null,
    overview: () => ({ epoch, version: "v1", json: '{"items":["current"]}' }),
    item,
  };
  const owner = researchOwner({ registry: database(), grants, projectEpoch: source.projectEpoch });
  const close = vi.fn();
  const openAuthorizedCopies = vi.fn((path: string) => path === copies ? { source, close } : null);
  const options = { releaseRoot: root, openAuthorizedCopies, database, restart };
  return { ...state, options, phones, owner, close, source, item };
}

async function listen(f: ReturnType<typeof fixture>, options: Parameters<typeof composeHubControl>[0], settings = config) {
  const store = new HubStore(":memory:");
  store.enroll("laptop");
  store.grant(f.controller.credential.id, "laptop");
  let server!: http.Server;
  const start = composeHubControl({ ...options, startControl(config, phones, entry) {
    server = createHubControl(config, phones, store, entry);
    server.listen(0, "127.0.0.1");
    return { store, stop() { server.close(); server.closeAllConnections(); store.close(); } };
  } });
  const control = start(settings, f.phones)!;
  cleanup.push(() => control.stop());
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return (path: string, headers: http.OutgoingHttpHeaders = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path, headers: { host: host + ":8443", "tailscale-user-login": user, ...headers } }, res => {
        let body = "";
        res.setEncoding("utf8").on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      }).on("error", reject);
    });
}

it("serves the packaged page and pinned item under a grant, then refuses the same cookie after revocation", async () => {
  const f = fixture();
  const get = await listen(f, f.options);
  f.operator.consume.mockImplementation(() => { throw Error("operator is offline"); });
  const signed = await get(page, { authorization: "Bearer " + f.reader.token, "x-am-phone-sign-in": "1" });
  expect(signed.status).toBe(204);
  const cookie = signed.headers["set-cookie"]![0]!.split(";")[0]!;
  const html = await get(page, { cookie });
  expect(html.status).toBe(200);
  expect(html.body).toBe(readFileSync(join(dist, "index.html"), "utf8"));
  const js = html.body.match(/src="([^"]+\.js)"/)![1]!;
  expect((await get(js, { cookie })).status).toBe(200);
  const overview = await get(api, { cookie });
  expect(overview.headers.etag).toBe('"v1"');
  const read = () => get(api + "/items/current", { cookie, "if-match": overview.headers.etag });
  expect(await read()).toMatchObject({ status: 200, body: '{"text":"tides"}' });
  expect(f.owner.revoke(f.reader.credential.id, project)).toBe(1);
  expect((await read()).status).toBe(403);
  expect(f.item).toHaveBeenCalledOnce();
  expect((await get(js, { cookie })).status).toBe(403);
  expect(f.operator.consume).toHaveBeenCalledOnce();
});

it.each(["default", "two owners", "missing package", "no provider", "no proof", "no authorization", "unavailable", "invalid grants"])(
  "keeps control available without a research route for %s", async reason => {
    const f = fixture();
    const options: Parameters<typeof composeHubControl>[0] = { ...f.options };
    let settings = config;
    if (reason === "default") vi.stubEnv("AM_HUB_RESEARCH", undefined);
    if (reason === "two owners") settings = { ...config, trustedTailscaleUsers: [user, "second@example.org"] };
    if (reason === "missing package") options.releaseRoot = f.dir;
    if (reason === "no proof") delete options.restart;
    if (reason === "no provider") delete options.openAuthorizedCopies;
    if (reason === "no authorization") f.options.openAuthorizedCopies.mockReturnValue(null);
    if (reason === "unavailable") f.source.projectEpoch = () => { throw Error("offline"); };
    if (reason === "invalid grants") {
      renameSync(f.file, join(root, "original.db"));
      writeFileSync(f.file, "not a database", { mode: 0o600 });
    }
    const get = await listen(f, options, settings);
    expect((await get(page, { authorization: "Bearer " + f.reader.token })).status).toBe(404);
    const control = await get("/phone/control/", { cookie: "am_phone_token=" + f.controller.token });
    expect(control.status).toBe(200);
    expect(control.headers["content-type"]).toContain("text/html");
    if (reason === "unavailable") expect(f.close).toHaveBeenCalledOnce();
    else if (reason !== "no authorization") expect(f.options.openAuthorizedCopies).not.toHaveBeenCalled();
  });

it.each(["AM_HUB_MODE", "AM_HUB_CONTROL", "AM_HUB_RESEARCH", "AM_REGISTRY"])(
  "does not open pilot state with an incompatible %s", key => {
    const f = fixture();
    vi.stubEnv(key, key === "AM_REGISTRY" ? ":memory:" : "true");
    const startControl = vi.fn(() => undefined);
    composeHubControl({ ...f.options, startControl })(config, f.phones);
    expect(f.options.openAuthorizedCopies).not.toHaveBeenCalled();
    expect(startControl).toHaveBeenCalledWith(config, f.phones);
  });

it("does not provision, restore or open an incomplete pair", () => {
  const f = fixture();
  const startControl = vi.fn(() => undefined);
  const start = composeHubControl({ ...f.options, startControl });
  rmSync(f.copies);
  writeFileSync(f.copies + ".bak", "old");
  start(config, f.phones);
  expect(readdirSync(f.dir).sort()).toEqual(["copies.db.bak", "grants.db"]);
  renameSync(f.copies + ".bak", f.copies);
  renameSync(f.file, f.file + ".bak");
  start(config, f.phones);
  expect(readdirSync(f.dir).sort()).toEqual(["copies.db", "grants.db.bak"]);
  expect(f.options.openAuthorizedCopies).not.toHaveBeenCalled();
  expect(startControl).toHaveBeenCalledWith(config, f.phones);
});

it("closes both stores when control startup fails and burns the ticket", () => {
  const f = fixture();
  const closed = vi.spyOn(ResearchGrants.prototype, "close");
  composeHubControl({ ...f.options, startControl: () => undefined })(config, f.phones);
  expect(closed).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
  const retry = vi.fn(() => undefined);
  composeHubControl({ ...f.options, startControl: retry })(config, f.phones);
  expect(retry).toHaveBeenCalledWith(config, f.phones);
});

it("closes both stores once on normal shutdown", () => {
  const f = fixture();
  const closed = vi.spyOn(ResearchGrants.prototype, "close");
  const store = new HubStore(":memory:");
  const stop = vi.fn(() => store.close());
  const control = composeHubControl({ ...f.options, startControl: () => ({ store, stop }) })(config, f.phones)!;
  control.stop();
  control.stop();
  expect(stop).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});

it("refuses uncertain custody and cannot restore a spent proof from Hub files", () => {
  const f = stopped();
  const held = f.operator.retainWhileStopped.mock.calls[0]![0];
  expect(Object.keys(held).sort()).toEqual(["digest", "id"]);
  const refuse = custody();
  refuse.retainWhileStopped.mockReturnValue(false);
  expect(() => captureStoppedResearch(root, config, refuse)).toThrow();
  expect(claimStoppedResearch(root, config, refuse)).toBeNull();
  refuse.consume.mockImplementation(() => { throw Error("unknown outcome"); });
  expect(claimStoppedResearch(root, config, refuse)).toBeNull();
  expect(claimStoppedResearch(root, config, f.operator)).not.toBeNull();
  writeFileSync(join(process.env.HOME!, "handover.json"), JSON.stringify(held));
  expect(claimStoppedResearch(root, config, f.operator)).toBeNull();
});

it.each(["grant copy", "swapped files", "ungranted opt-out", "pair WAL", "pair journal", "registry SHM",
  "registry swap", "release", "inventory", "other owner", "other host"])(
  "rejects stopped state drift and consumes even a failed attempt for %s", change => {
    const f = stopped();
    const settings = { ...config };
    const replace = (file: string) => {
      const bytes = readFileSync(file);
      renameSync(file, file + ".old");
      writeFileSync(file, bytes, { mode: 0o600 });
      rmSync(file + ".old");
    };
    if (change === "grant copy") replace(f.file);
    if (change === "registry swap") replace(f.registryFile);
    if (change === "swapped files") {
      renameSync(f.file, f.file + ".original");
      renameSync(f.copies, f.file);
      renameSync(f.file + ".original", f.copies);
    }
    if (change === "ungranted opt-out") writeFileSync(f.copies, JSON.stringify({ project, epoch, removed: randomUUID() }));
    if (change === "pair WAL") writeFileSync(f.copies + "-wal", "");
    if (change === "pair journal") writeFileSync(f.file + "-journal", "");
    if (change === "registry SHM") writeFileSync(f.registryFile + "-shm", "");
    if (change === "other owner") settings.trustedTailscaleUsers = ["second@example.org"];
    if (change === "other host") settings.allowedHosts = ["other.example.ts.net"];
    if (change === "release" || change === "inventory") {
      const path = join(root, change === "release" ? "REVISION" : "SHA256SUMS");
      const original = readFileSync(path);
      writeFileSync(path, "b".repeat(40) + "\n");
      cleanup.push(() => writeFileSync(path, original));
    }
    expect(claimStoppedResearch(root, settings, f.operator)).toBeNull();
    expect(f.operator.consume()).toBeNull();
  });

it.each(["phone revoked", "phone restored", "phone policy", "grant reissued", "grant scope", "epoch", "opt-out",
  "source changed at open", "copied ticket"])("refuses %s between a cold claim and exposure", change => {
  const f = fixture();
  expect(f.options.restart).not.toBeNull();
  const id = f.reader.credential.id;
  if (change === "phone revoked") f.phones.revoke(id);
  if (change === "phone restored") f.options.database().prepare("UPDATE phone_credentials SET revoked_at=NULL WHERE id=?").run(f.prior.credential.id);
  if (change === "phone policy") f.options.database().prepare("UPDATE phone_credentials SET allow_sensitive_details=1 WHERE id=?").run(id);
  if (change === "grant reissued") {
    const previous = f.owner.list()[0]!.id;
    f.owner.revoke(id);
    expect(f.owner.grant(id, project, "read").id).not.toBe(previous);
  }
  if (change === "grant scope") f.owner.grant(id, project, "assistant");
  if (change === "epoch") f.source.projectEpoch = () => randomUUID();
  if (change === "opt-out") f.source.projectEpoch = () => null;
  if (change === "source changed at open") f.options.openAuthorizedCopies.mockImplementation(file => {
    writeFileSync(file, "changed");
    return { source: f.source, close: f.close };
  });
  if (change === "copied ticket") f.options.restart = structuredClone(f.options.restart);
  const startControl = vi.fn(() => undefined);
  composeHubControl({ ...f.options, startControl })(config, f.phones);
  expect(startControl).toHaveBeenCalledWith(config, f.phones);
  expect(f.item).not.toHaveBeenCalled();
  if (change === "epoch" || change === "opt-out" || change === "source changed at open") expect(f.close).toHaveBeenCalledOnce();
});
