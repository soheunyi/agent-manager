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

function fixture() {
  const dir = join(process.env.HOME!, ".config", "project-atlas-research");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "grants.db"), copies = join(dir, "copies.db");
  writeFileSync(copies, "synthetic source", { mode: 0o600 });
  const registry = new Registry(":memory:");
  cleanup.push(() => registry.close());
  const database = () => registry.getDatabase();
  const phones = registry.phoneCredentials;
  const reader = phones.issue({ label: "reader" }), controller = phones.issue({ label: "controller" });
  const grants = new ResearchGrants(file);
  cleanup.push(() => grants.close());
  const item = vi.fn(() => ({ epoch, version: "v1", json: '{"text":"tides"}' }));
  const source: ResearchReadSource = {
    projectEpoch: id => id === project ? epoch : null,
    overview: () => ({ epoch, version: "v1", json: '{"items":["current"]}' }),
    item,
  };
  const owner = researchOwner({ registry: database(), grants, projectEpoch: source.projectEpoch });
  owner.grant(reader.credential.id, project, "read");
  const close = vi.fn();
  const openAuthorizedCopies = vi.fn((path: string) => path === copies ? { source, close } : null);
  const options = { releaseRoot: root, openAuthorizedCopies, database };
  return { options, phones, owner, reader, controller, dir, file, copies, close, source, item };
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
});

it.each(["default", "two owners", "missing package", "no provider", "no authorization", "unavailable", "invalid grants"])(
  "keeps control available without a research route for %s", async reason => {
    const f = fixture();
    const options: Parameters<typeof composeHubControl>[0] = { ...f.options };
    let settings = config;
    if (reason === "default") vi.stubEnv("AM_HUB_RESEARCH", undefined);
    if (reason === "two owners") settings = { ...config, trustedTailscaleUsers: [user, "second@example.org"] };
    if (reason === "missing package") options.releaseRoot = f.dir;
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
    if (reason === "unavailable" || reason === "invalid grants") expect(f.close).toHaveBeenCalledOnce();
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

it("closes both stores on failed control startup and once on normal shutdown", () => {
  const f = fixture();
  const closed = vi.spyOn(ResearchGrants.prototype, "close");
  composeHubControl({ ...f.options, startControl: () => undefined })(config, f.phones);
  expect(closed).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
  const store = new HubStore(":memory:");
  const stop = vi.fn(() => store.close());
  const control = composeHubControl({ ...f.options, startControl: () => ({ store, stop }) })(config, f.phones)!;
  control.stop();
  control.stop();
  expect(stop).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledTimes(2);
  expect(f.close).toHaveBeenCalledTimes(2);
});
