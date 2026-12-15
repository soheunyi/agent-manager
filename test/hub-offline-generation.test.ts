import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry, restoreRegistryCopy } from "../server/registryBackup.ts";
import { inspectGeneration, prepareGeneration, syncGeneration } from "../server/offlineMachineRegistry.ts";

const supported = !!DatabaseSync.prototype.serialize && !!DatabaseSync.prototype.deserialize;

it("reports a missing runtime feature before reading any input", () => {
  const original = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "serialize");
  try {
    if (original) Object.defineProperty(DatabaseSync.prototype, "serialize", { value: undefined });
    expect(() => inspectGeneration({ image: "absent", sha256: "" })).toThrow(/serialize/);
  } finally {
    if (original) Object.defineProperty(DatabaseSync.prototype, "serialize", original);
  }
});

describe.skipIf(!supported)("offline generations", () => {
  let root: string, source: string, hub: HubStore;
  const path = (leaf: string) => join(root, leaf);
  const pane = { provider: "codex", pane: "w1:p1", session: "a", revision: "r1", status: "idle" } as const;
  const desk = { ...pane, provider: "codex-app", pane: "codex-app:a", status: "recent" } as const;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "offline-machine-"));
    vi.stubEnv("HOME", root);
    vi.stubEnv("AM_REGISTRY", path("live.db"));
    source = path("source.db");
    hub = new HubStore(path("devices.db"));
  });
  afterEach(() => {
    hub.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function fixture(change = "") {
    const registry = new Registry(source, { cacheFile: ":memory:" });
    try {
      const db = registry.getDatabase();
      db.exec(`INSERT INTO agents(id,source,kind,product,agent_session,pane_id,external_id,created_at,last_seen_at) VALUES
        ('coord','herdr','codex','codex','a','w1:p1',NULL,1,2),
        ('chat','codex-app','codex','codex-app',NULL,NULL,'a',1,2);
        INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome) VALUES ('coord','chat','kept',3,'am','queued');`);
      registry.setCoordinator(registry.createWorkstream("team", "chat", 3).id, "coord");
      db.exec("PRAGMA journal_mode=DELETE;" + change);
    } finally { registry.close(); }
    chmodSync(source, 0o600);
    return backupRegistry(source, path("backup"));
  }

  const prepare = (backup: { sha256: string }) =>
    prepareGeneration(path("backup"), backup.sha256, "laptop", path("zero"));

  it("keeps colliding desktop and Herdr sessions separate after device and registry restarts", async () => {
    const backup = await fixture();
    const zero = prepare(backup);
    const old = readFileSync(zero.image);
    const home = hub.enroll("hub"), laptop = hub.enroll("laptop");
    hub.poll(home, [pane, { ...desk, summary: "do not export" }], [], () => false);
    hub.poll(laptop, [pane, desk], [], () => false);
    const one = syncGeneration(zero, path("one"), hub, "hub");
    expect(one.report.agents.map(a => a.key)).toEqual(["machine:hub:codex:a","machine:hub:codex-app:a"]);
    hub.close();
    hub = new HubStore(path("devices.db"));
    const two = syncGeneration(one, path("two"), hub, "laptop");
    expect(two.report.agents.map(a => a.id)).toEqual(["coord", "chat"]);
    const three = syncGeneration(two, path("three"), hub, "hub");
    expect(three.report).toEqual(one.report);
    expect(inspectGeneration(three)).toMatchObject({ agents: 4, local: "laptop", generation: 3,
      parent: two.sha256, backup: backup.sha256, reports: [{ machine: "hub" }, { machine: "laptop" }] });
    const db = new DatabaseSync(":memory:");
    try {
      const bytes = gunzipSync(readFileSync(three.image));
      for (const value of [home, laptop, "do not export"]) expect(bytes.includes(value)).toBe(false);
      db.deserialize(bytes);
      expect(db.prepare("SELECT coordinator_id,main_agent_id FROM workstreams").all())
        .toEqual([{ coordinator_id: "coord", main_agent_id: "chat" }]);
      expect(db.prepare("SELECT text,to_agent_id FROM messages").all()).toEqual([{ text: "kept", to_agent_id: "chat" }]);
      expect(db.prepare("SELECT count(*) n FROM status_events").get()?.n).toBe(4);
    } finally { db.close(); }
    expect(readFileSync(zero.image)).toEqual(old);
    expect(inspectGeneration(zero)).toMatchObject({ agents: 2, generation: 0, reports: [] });
    const restored = restoreRegistryCopy(backup.backupDir, path("rollback"), { expectedSha256: backup.sha256 });
    expect(readFileSync(restored.restoredFile)).toEqual(readFileSync(source));
  });

  it("reopens a private generation in another process and refuses stale or invalid receipts", async () => {
    const backup = await fixture();
    const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/hub-machine-registry.ts", ...args],
      { encoding: "utf8", timeout: 5000 });
    const result = run("prepare", backup.backupDir, "--sha256", backup.sha256, "laptop", path("first"));
    expect(result.status, result.stderr).toBe(0);
    const receipt = JSON.parse(result.stdout);
    expect(statSync(path("first")).mode & 0o777).toBe(0o700);
    expect(statSync(receipt.image).mode & 0o777).toBe(0o600);
    const args = ["inspect", receipt.image, "--sha256", receipt.sha256];
    expect(JSON.parse(run(...args).stdout)).toMatchObject({ generation: 0, agents: 2, backup: backup.sha256 });
    expect(run(...args, "extra").status).toBe(2);
    expect(() => inspectGeneration({ ...receipt, sha256: backup.sha256 })).toThrow(/checksum/);
    expect(() => syncGeneration(receipt, path("bad"), hub, "missing")).toThrow(/enrolled/);
    expect(existsSync(path("bad"))).toBe(false);
    writeFileSync(receipt.image, "changed");
    expect(() => inspectGeneration(receipt)).toThrow(/checksum/);
  });

  it("retains identities offline and rejects changed enrollments without losing prior observations", async () => {
    const zero = prepare(await fixture());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const token = hub.enroll("hub");
    hub.poll(token, [pane], [], () => false);
    const one = syncGeneration(zero, path("one"), hub, "hub");
    clock.mockReturnValue(now + 45000);
    const two = syncGeneration(one, path("two"), hub, "hub");
    expect(two.report).toMatchObject({ offline: true, agents: [] });
    hub.poll(token, [{ ...pane, status: "working" }], [], () => false);
    const next = syncGeneration(two, path("next"), hub, "hub");
    expect(next.report.agents[0]?.id).toBe(one.report.agents[0]?.id);
    hub.revoke("hub");
    hub.poll(hub.enroll("hub"), [pane], [], () => false);
    expect(() => syncGeneration(next, path("bad"), hub, "hub")).toThrow(/enrollment changed/);
    expect(existsSync(path("bad"))).toBe(false);
    expect(inspectGeneration(next).generation).toBe(3);
  });

  it("refuses live aliases, nested outputs, invalid digests and existing generations", async () => {
    const backup = await fixture();
    expect(() => prepare({ sha256: "0".repeat(64) })).toThrow();
    process.env.AM_REGISTRY = join(path("zero"), "machine-registry.sqlite.gz");
    expect(() => prepare(backup)).toThrow(/live registry/);
    expect(existsSync(path("zero"))).toBe(false);
    process.env.AM_REGISTRY = path("live.db");
    const zero = prepare(backup);
    expect(() => prepare(backup)).toThrow(/exists/);
    hub.poll(hub.enroll("hub"), [desk], [], () => false);
    expect(() => syncGeneration(zero, join(path("zero"), "nested"), hub, "hub")).toThrow(/outside/);
    expect(() => syncGeneration(zero, join(backup.backupDir, "nested"), hub, "hub")).toThrow(/outside/);
    process.env.AM_REGISTRY = zero.image;
    expect(() => inspectGeneration(zero)).toThrow(/live registry/);
  });

  it("keeps provisional links intact when a later observation cannot establish continuity", async () => {
    const zero = prepare(await fixture("UPDATE agents SET agent_session=NULL,session_unknown=1 WHERE id='coord'"));
    hub.poll(hub.enroll("laptop"), [desk, pane], [], () => false);
    expect(() => syncGeneration(zero, path("bad"), hub, "laptop")).toThrow(/identity/);
    expect(existsSync(path("bad"))).toBe(false);
    expect(inspectGeneration(zero).reports).toEqual([]);
  });

  it("never copies an uncommitted receipt", async () => {
    const zero = prepare(await fixture());
    hub.poll(hub.enroll("hub"), [desk], [], () => false);
    hub["db"].exec("BEGIN IMMEDIATE; UPDATE devices SET agents='[]'");
    try {
      expect(() => syncGeneration(zero, path("bad"), hub, "hub")).toThrow(/committed/);
      expect(existsSync(path("bad"))).toBe(false);
    } finally { hub["db"].exec("ROLLBACK"); }
  });

  it.each([
    "UPDATE workstreams SET coordinator_id='chat'",
    "UPDATE workstreams SET coordinator_id='missing'",
    "INSERT INTO workstreams(id,name,coordinator_id,created_at) VALUES ('b','other','coord',2)",
    "CREATE TRIGGER extra AFTER UPDATE ON agents BEGIN DELETE FROM messages; END",
    "INSERT INTO agents(id,source,pane_id,created_at,last_seen_at) VALUES ('x','herdr','w1:p1',1,1)",
  ])("does not publish an ambiguous source (%s)", async sql => {
    const backup = await fixture(sql);
    expect(() => prepare(backup)).toThrow();
    expect(existsSync(path("zero"))).toBe(false);
  });
});
