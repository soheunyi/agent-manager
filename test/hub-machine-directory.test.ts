import { once } from "node:events";
import http from "node:http";
import { hubEnvironment } from "../scripts/hub.ts";
import { createHubControl, startHubControl } from "../server/hubControl.ts";
import { loadPhoneProjectionConfig } from "../server/phoneServer.ts";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubStore } from "../server/hubStore.ts";
import { directoryPin } from "../server/machineDirectory.ts";
import { prepareGeneration, syncGeneration, type Generation } from "../server/offlineMachineRegistry.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";

const pane = { provider: "codex", session: "session", pane: "w1:p1", revision: "r1", status: "idle" } as const;
const chat = { ...pane, provider: "codex-app", pane: "codex-app:session", status: "recent" } as const;

it("does not create a directory or change poll behavior without explicit configuration", () => {
  const store = new HubStore(":memory:");
  try {
    store.configureDirectory();
    store.poll(store.enroll("laptop"), [chat], [], () => false);
    expect(store.currentAgent("laptop", chat.pane)).toBeUndefined();
    expect(directoryPin(store["db"])).toBeUndefined();
  } finally { store.close(); }
});

describe.skipIf(!DatabaseSync.prototype.deserialize || !DatabaseSync.prototype.serialize)("durable report directory", () => {
  let home: string, file: string, owners: string, source: string, seed: Generation;
  let hub: HubStore, laptop: string, remote: string;
  const open = () => new HubStore(file, { relayFile: owners });
  const inspect = (sql: string) => hub["db"].prepare(sql).all();
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "hub-directory-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("AM_REGISTRY", join(home, "live.db"));
    const dir = join(home, ".config", "agent-manager", "hub");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    file = join(dir, "devices.db");
    owners = join(dir, "relay-owners.db");
    hub = open();
    laptop = hub.enroll("laptop");
    remote = hub.enroll("hub");
    source = join(home, "test.db");
    const local = new Registry(source, { cacheFile: ":memory:" });
    try {
      local.getDatabase().exec(`PRAGMA journal_mode=DELETE;
        INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
        ('coord','herdr','codex','codex','session','w1:p1',NULL,1,2),
        ('thread','codex-app','codex','codex-app',NULL,NULL,'session',1,2);
        INSERT INTO status_events VALUES('coord','idle',1);
        UPDATE agents SET title='private-title', cwd='/private-folder';
        INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES ('coord','thread','private-mail',3,'am','queued');`);
      local.setCoordinator(local.createWorkstream("team", "thread", 4).id, "coord");
    } finally { local.close(); }
    chmodSync(source, 0o600);
    const verified = await backupRegistry(source, join(home, "backup"));
    seed = prepareGeneration(verified.backupDir, verified.sha256, "laptop", join(home, "zero"));
  });
  afterEach(() => {
    hub.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("retains local IDs and one coordinator through collisions, omitted reports, restart, offline and replay", () => {
    const before = readFileSync(source), archive = readFileSync(seed.image);
    const now = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    hub.configureDirectory(seed);
    for (const token of [laptop, remote]) hub.poll(token, [pane, chat], [], () => false);
    const ids = () => ["laptop", "hub"].flatMap(m => [pane, chat].map(a => hub.currentAgent(m, a.pane)));
    const first = ids();
    expect(first.slice(0, 2)).toEqual(["coord", "thread"]);
    expect(first).not.toContain(undefined);
    expect(new Set(first).size).toBe(4);
    hub.close();
    hub = open();
    expect(() => hub.configureDirectory()).toThrow(/seed pin/);
    expect(() => hub.configureDirectory({ ...seed, sha256: "f".repeat(64) })).toThrow(/changed/);
    expect(() => hub.poll(laptop, [], [], () => false)).toThrow(/configuration/);
    hub.configureDirectory(seed);
    hub.poll(remote, [pane, chat], [], () => false);
    expect(ids()).toEqual(first);
    expect(inspect("SELECT count(*) n FROM directory_status_events")).toEqual([{ n: 4 }]);
    time.mockReturnValue(now + 45_000);
    expect(ids().every(id => id === undefined)).toBe(true);
    hub.poll(remote, [], [], () => false);
    expect(hub.currentAgent("hub", pane.pane)).toBeUndefined();
    time.mockReturnValue(now + 45_001);
    hub.poll(remote, [pane, chat], [], () => false);
    expect(ids().slice(2)).toEqual(first.slice(2));
    expect(inspect("SELECT agent_id FROM directory_coordinators")).toEqual([{ agent_id: "coord" }]);
    for (const text of ["private-title", "/private-folder", "private-mail", laptop, remote])
      expect(readFileSync(file).includes(text)).toBe(false);
    expect(readFileSync(source)).toEqual(before);
    expect(readFileSync(seed.image)).toEqual(archive);
    expect(existsSync(join(home, "live.db"))).toBe(false);
  });

  it("commits the device row, cursor, receipts and command claims together or none of them", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
    hub.configureDirectory(seed);
    const phone = randomUUID();
    hub.grant(phone, "hub");
    hub.poll(remote, [pane], [], () => true);
    const id = randomUUID();
    hub.queue(phone, "hub", { ...pane, action: "send", text: "test", id });
    const before = () => ["devices","commands","directory_agents","directory_hub_report_cursors","directory_status_events"]
      .map(t => inspect("SELECT * FROM " + t));
    const first = before();
    expect(() => hub.poll(remote, [chat], [], () => true, 2000)).toThrow(/Conflicting/);
    expect(() => hub.poll(remote, [chat], [], () => true, 1999)).toThrow(/Out-of-order/);
    expect(() => hub.poll(remote, [chat], [], () => true, 2000, "laptop")).toThrow(/Invalid device/);
    clock.mockReturnValue(2001);
    expect(() => hub.poll(remote, [chat, pane], [], () => { throw Error("after projection"); })).toThrow(/after projection/);
    expect(before()).toEqual(first);
    expect(hub.poll(remote, [chat, pane], [], () => true).commands).toMatchObject([{ id }]);
    const claimed = before();
    clock.mockReturnValue(2002);
    expect(() => hub.poll(remote, [pane, { ...pane, pane: "w1:p2" }], [{ id, result: "submitted" }], () => true))
      .toThrow(/Ambiguous/);
    expect(before()).toEqual(claimed);
    expect(hub.poll(remote, [chat, pane], [{ id, result: "submitted" }], () => true).commands).toEqual([]);
    expect(inspect("SELECT state FROM commands")).toEqual([{ state: "submitted" }]);
  });

  it("prevents a second writer, revoked device or substituted enrollment from inheriting a route", () => {
    const other = open();
    try {
      hub.configureDirectory(seed);
      hub.poll(remote, [chat], [], () => false);
      expect(() => other.poll(remote, [], [], () => false)).toThrow(/configuration/);
      other.revoke("hub");
      expect(hub.currentAgent("hub", chat.pane)).toBeUndefined();
      expect(() => hub.poll(remote, [chat], [], () => false)).toThrow(/Invalid device/);
      expect(() => other.enroll("hub")).toThrow(/reserves/);
      const cpu = other.enroll("cpu");
      hub.poll(cpu, [chat], [], () => false);
      expect(hub.currentAgent("cpu", chat.pane)).toMatch(/^[0-9a-f-]{36}$/);
      other["db"].prepare("UPDATE devices SET machine='hub' WHERE machine='laptop'").run();
      expect(() => hub.poll(laptop, [chat], [], () => false)).toThrow(/enrollment changed/);
      expect(hub.currentAgent("hub", chat.pane)).toBeUndefined();
    } finally { other.close(); }
  });

  it("refuses a bad seed, a later generation, missing origin or partial directory", () => {
    expect(() => hub.configureDirectory({ ...seed, sha256: "0".repeat(64) })).toThrow(/checksum/);
    hub.poll(remote, [chat], [], () => false);
    const next = syncGeneration(seed, join(home,"one"), hub, "hub");
    expect(() => hub.configureDirectory(next)).toThrow(/generation zero/);
    hub.revoke("laptop");
    expect(() => hub.configureDirectory(seed)).toThrow(/not enrolled/);
    expect(directoryPin(hub["db"])).toBeUndefined();
    hub["db"].exec("CREATE TABLE directory_agents(id TEXT)");
    expect(() => hub.configureDirectory(seed)).toThrow(/Incomplete/);
    expect(() => hub.poll(remote, [chat], [], () => false)).toThrow(/Incomplete/);
  });

  it("requires the current directory entry at preview and final CLI acceptance", () => {
    const idea = randomUUID(), tree = randomUUID(), transfer = randomUUID();
    const proof = join(home, "receipt.json");
    writeFileSync(proof, JSON.stringify({ transferId: transfer, revision: "a".repeat(40),
      checkout: "/repo", relayRef: "refs/relay/test" }));
    const db = new DatabaseSync(owners);
    try {
      const own = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
      own("register", idea, "laptop");
      own("bind", "0", "laptop", chat.pane);
      own("begin", transfer, "0", "laptop", "hub", proof);
      const run = (script: string, ...args: string[]) => spawnSync(process.execPath,
        ["scripts/" + script + ".ts", ...args], { encoding: "utf8", env: { HOME: home }, timeout: 5000 });
      const accept = () => run("hub-relay-owner", "accept", tree, transfer, "hub", proof, chat.pane);
      const check = () => run("check-relay-chat", idea, "laptop", "hub", tree, transfer, chat.pane);
      hub.poll(remote, [chat], [], () => false);
      hub.configureDirectory(seed);
      expect(check().status).toBe(1);
      expect(accept().status).toBe(1);
      hub.poll(remote, [chat], [], () => false);
      expect(check().status).toBe(0);
      hub["db"].prepare("UPDATE devices SET agents=? WHERE machine='hub'").run(JSON.stringify([{ ...chat, revision: "stale" }]));
      expect(accept().status).toBe(1);
      expect(own("status").writableMachine).toBeNull();
      hub.poll(remote, [chat], [], () => false);
      expect(accept().status).toBe(0);
      expect(own("status")).toMatchObject({ generation: 1, writableMachine: "hub" });
    } finally { db.close(); }
  });

  it("uses only the authenticated poll route and preserves the last valid receipt on rejected requests", async () => {
    const reg = new Registry(":memory:");
    const host = "hub.test.ts.net", user = "test@example.org";
    const config = loadPhoneProjectionConfig({
      ...hubEnvironment({ BackendState: "Running", Self: { Online: true, DNSName: host } }, user), AM_PHONE_PORT: "0",
    });
    hub.configureDirectory(seed);
    const server = createHubControl(config, reg.phoneCredentials, hub);
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      const poll = (token: string, machine: string, login = user) => new Promise<number>((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port, path: "/device/poll", method: "POST", headers: {
          host: host + ":8443", "tailscale-user-login": login, authorization: "Bearer " + token,
          "content-type": "application/json",
        } }, res => {
          res.resume();
          res.on("end", () => resolve(res.statusCode!));
        });
        req.on("error", reject);
        req.end(JSON.stringify({ machine, agents: [chat], receipts: [], received: 0, agentId: "thread" }));
      });
      expect(await poll(remote, "hub")).toBe(200);
      const remoteId = hub.currentAgent("hub", chat.pane);
      expect(remoteId).toMatch(/^[0-9a-f-]{36}$/);
      expect(await poll(remote, "laptop")).toBe(403);
      expect(await poll(laptop, "laptop", "other@example.org")).toBe(403);
      expect(hub.currentAgent("laptop", chat.pane)).toBeUndefined();
      expect(await poll(laptop, "laptop")).toBe(200);
      expect(hub.currentAgent("laptop", chat.pane)).toBe("thread");
      expect(hub.currentAgent("hub", chat.pane)).toBe(remoteId);
    } finally { server.close(); server.closeAllConnections(); reg.close(); }
  });

  it("allows a retry after failed credential creation while preserving revoked machine names", () => {
    hub.configureDirectory(seed);
    const path = join(home, "existing"), fresh = join(home, "fresh");
    writeFileSync(path, "keep");
    const enroll = (target: string) => spawnSync(process.execPath,
      ["scripts/hub-access.ts", "enroll", "cpu", target], { env: { HOME: home }, encoding: "utf8", timeout: 5000 });
    for (const target of [path, join(home, "missing", "token")]) {
      expect(enroll(target).status).toBe(1);
      expect(inspect("SELECT machine FROM devices WHERE machine='cpu'")).toEqual([]);
      expect(inspect("SELECT machine FROM directory_machines WHERE machine='cpu'")).toEqual([]);
    }
    expect(readFileSync(path, "utf8")).toBe("keep");
    expect(enroll(fresh).status).toBe(0);
    const token = readFileSync(fresh, "utf8").trim();
    expect(hub.poll(token, [chat], [], () => false).machine).toBe("cpu");
    hub.revoke("cpu");
    expect(enroll(join(home,"retry")).status).toBe(1);
    expect(existsSync(join(home,"retry"))).toBe(false);
    expect(hub.currentAgent("cpu", chat.pane)).toBeUndefined();
  });

  it("rejects missing or invalid service settings before listening", () => {
    expect(homedir()).toBe(home);
    const reg = new Registry(":memory:");
    const config = loadPhoneProjectionConfig(hubEnvironment(
      { BackendState: "Running", Self: { Online: true, DNSName: "hub.test.ts.net" } }, "test@example.org", true));
    const listen = vi.spyOn(http.Server.prototype, "listen").mockImplementation(() => {
      throw new Error("Unexpected listener");
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("AM_HUB_MODE", "1");
    vi.stubEnv("AM_HUB_CONTROL", "1");
    try {
      for (const [image, digest] of [
        [seed.image, undefined], [undefined, seed.sha256], ["relative", seed.sha256],
        [seed.image, "A".repeat(64)], [seed.image, "bad"], [seed.image, "0".repeat(64)],
      ]) {
        vi.stubEnv("AM_HUB_DIRECTORY_IMAGE", image);
        vi.stubEnv("AM_HUB_DIRECTORY_SHA256", digest);
        expect(startHubControl(config, reg.phoneCredentials)).toBeUndefined();
        expect(directoryPin(hub["db"])).toBeUndefined();
      }
      hub.configureDirectory(seed);
      vi.stubEnv("AM_HUB_DIRECTORY_IMAGE", undefined);
      vi.stubEnv("AM_HUB_DIRECTORY_SHA256", undefined);
      expect(startHubControl(config, reg.phoneCredentials)).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(7);
      expect(listen).not.toHaveBeenCalled();
    } finally { reg.close(); }
  });
});
