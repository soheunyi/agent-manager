import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { checkpointHub, recoverHub, verifyHubCheckpoint } from "../server/hubRecovery.ts";
import { HubStore } from "../server/hubStore.ts";
import { peerSendAction, peerSendWithWakeAction } from "../server/peerMailboxActions.ts";
import { Registry } from "../server/registry.ts";
import { reserveServiceProfile } from "../server/registryWriter.ts";
import { view } from "./helpers.ts";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "am-recovery-"));
  roots.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("AM_REGISTRY", undefined);
  const dir = join(home, ".config", "agent-manager");
  const hub = join(dir, "hub");
  const registry = join(dir, "registry.db"),
    devices = join(hub, "devices.db"),
    owners = join(hub, "relay-owners.db");
  const guard = reserveServiceProfile();
  mkdirSync(hub, { mode: 0o700 });
  const reg = new Registry(registry, { cacheFile: ":memory:" });
  const store = new HubStore(devices, { relayFile: owners });
  const files = [registry, devices, owners];
  for (const f of files) chmodSync(f, 0o600);
  try {
    reg.peerMailbox.relay = new HubPeerRelay(reg.getDatabase(), owners, devices);
    store.enroll("laptop");
  } finally {
    reg.close();
    store.close();
    guard.close();
  }
  return {
    home,
    dir,
    hub,
    registry,
    devices,
    owners,
    files,
    target: join(home, "checkpoint"),
    dest: join(home, "detached"),
  };
}

async function handoff(w: ReturnType<typeof fixture>) {
  const guard = reserveServiceProfile();
  const reg = new Registry(w.registry, { cacheFile: ":memory:" });
  const store = new HubStore(w.devices, { relayFile: w.owners });
  const db = new DatabaseSync(w.owners);
  try {
    const relay = (reg.peerMailbox.relay = new HubPeerRelay(reg.getDatabase(), w.owners, w.devices));
    const token = store.enroll("hub");
    const main = view({ key: "codex-app:main", source: "codex-app", app: { id: "main", model: null } });
    const old = view({ key: "codex-app:old", source: "codex-app", app: { id: "old", model: null } });
    const rows = reg.reconcile([main, old], 1, true);
    main.id = rows.get(main.key)!.id;
    old.id = rows.get(old.key)!.id;
    const ws = reg.createWorkstream("fixture", main.id, 1);
    const idea = reg.addIdea(ws.id, "bound idea", "", "user", false).id;
    old.ideaId = idea;
    reg.setAgentIdea(old.id, idea, "user");
    const ctx = {
      registry: reg,
      agents: [main, old],
      parentOf: new Map(),
      prompt: vi.fn(async () => {}),
      now: Date.now,
      workstreams: [{ id: ws.id, name: ws.name, mainId: main.id, threadIds: [main.id, old.id], coordinatorId: null }],
    };
    const tree = randomUUID(),
      pane = "codex-app:receiver";
    const own = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
    own("register", idea, "laptop");
    own("bind", "0", "laptop", old.key);
    const transfer = randomUUID(),
      report = join(w.home, "report"),
      check = join(w.home, "receipt");
    const snapshot = { revision: "a".repeat(40), relayRef: "refs/relay/topic" };
    writeFileSync(report, JSON.stringify(snapshot), { mode: 0o600 });
    writeFileSync(check, JSON.stringify({ ...snapshot, transferId: transfer, checkout: "/receive" }), { mode: 0o600 });
    own("begin", transfer, "0", "laptop", "hub", report);
    own("accept", transfer, "hub", check, pane);
    const finding = reg.addFinding(idea, "Private finding after departure", main.id);
    const send = { actor: main.key, toIdea: idea, text: "Private message", noReply: true };
    const id = peerSendAction(ctx, { ...send, idempotencyKey: "one" }).exchange.id;
    expect(relay.poll("hub", token, [pane], []).messages[0]?.id).toBe(id);
    expect(relay.pickups("hub", token, [id])).toEqual([id]);
    const wake = () => peerSendWithWakeAction(ctx, { ...send, wake: true, idempotencyKey: randomUUID() });
    for (let i = 0; i < 6; i++) expect((await wake()).held).toBe(false);
    const held = await wake();
    expect(held.held).toBe(true);
    const phone = reg.phoneCredentials.issue({ label: "synthetic" });
    const revoked = reg.phoneCredentials.issue({ label: "expired" });
    store.grant(phone.credential.id, "hub");
    store.grant(revoked.credential.id, "hub");
    store.revoke("hub", revoked.credential.id);
    reg.phoneCredentials.revoke(revoked.credential.id);
    const agent = { provider: "codex-app", session: "receiver", pane, revision: "v1", status: "recent" } as const;
    store.poll(token, [agent], [], () => true);
    const command = store.queue(phone.credential.id, "hub", {
      ...agent,
      action: "send",
      id: randomUUID(),
      text: "fixture",
    });
    expect(store.poll(token, [agent], [], () => true).commands[0]?.id).toBe(command);
    store.poll(token, [agent], [{ id: command, result: "submitted" }], () => true);
    const pending = randomUUID();
    own("begin", pending, "1", "hub", "laptop", report);
    expect(ctx.prompt).not.toHaveBeenCalled();
    return { finding, phone, revoked, token, id, tree, pane, held: held.exchange.id, agent, command, pending, idea };
  } finally {
    db.close();
    reg.close();
    store.close();
    guard.close();
  }
}

it("recovers a paused return, history, pickups, held wakes, enrollment, revocation and command receipts", async () => {
  const w = fixture(),
    data = await handoff(w);
  const run = (...args: string[]) =>
    execFileSync(process.execPath, ["scripts/hub-registry-backup.ts", ...args], {
      env: { HOME: w.home },
      encoding: "utf8",
    });
  const result = run("checkpoint-hub", w.home, w.target);
  const { sha256 } = JSON.parse(result);
  const verified = run("verify-hub", w.target, "--sha256", sha256);
  const recovered = run("recover-hub", w.target, "--sha256", sha256, w.dest);
  const receipt = readFileSync(join(w.target, "hub-checkpoint.json"), "utf8");
  for (const value of [data.token, data.phone.token, data.revoked.token, data.finding.text, data.id])
    expect(result + verified + recovered + receipt).not.toContain(value);
  expect(JSON.parse(recovered).sha256).toBe(sha256);
  expect(readdirSync(w.dest).sort()).toEqual(["devices.db", "hub-checkpoint.json", "registry.db", "relay-owners.db"]);
  for (const name of readdirSync(w.dest)) {
    expect(statSync(join(w.dest, name)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(w.dest, name)).equals(readFileSync(join(w.target, name)))).toBe(true);
  }
  const ownerFile = join(w.dest, "relay-owners.db"),
    deviceFile = join(w.dest, "devices.db");
  const db = new DatabaseSync(ownerFile);
  const reg = new Registry(join(w.dest, "registry.db"), { cacheFile: ":memory:" });
  const store = new HubStore(deviceFile, { relayFile: ownerFile });
  try {
    const relay = (reg.peerMailbox.relay = new HubPeerRelay(reg.getDatabase(), ownerFile, deviceFile));
    const own = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, data.tree, ...args]);
    expect(own("status")).toMatchObject({
      writableMachine: null,
      generation: 1,
      pending: { id: data.pending },
      chatHistory: [
        { machine: "hub", pane: data.pane },
        { machine: "laptop", pane: "codex-app:old" },
      ],
    });
    expect(reg.findings(data.idea)).toEqual([data.finding]);
    expect(reg.phoneCredentials.verify(data.revoked.token)).toBeNull();
    expect(reg.phoneCredentials.verify(data.phone.token)?.id).toBe(data.phone.credential.id);
    expect(() => store.view(data.revoked.credential.id)).toThrow("No access");
    expect(store.view(data.phone.credential.id)[0]?.recent).toMatchObject([{ id: data.command, state: "submitted" }]);
    expect(store.poll(data.token, [data.agent], [], () => true).commands).toEqual([]);
    expect(relay.poll("hub", data.token, [data.pane], []).messages).toEqual([]);
    const delivered = reg.getDatabase().prepare(`SELECT d.state,m.read_at FROM relay_peer_delivery d
      JOIN peer_exchanges e USING(id) LEFT JOIN messages m ON m.id=e.message_id WHERE d.id=?`);
    expect(delivered.get(data.id)).toMatchObject({ state: "picked-up", read_at: expect.any(Number) });
    expect(delivered.get(data.held)).toMatchObject({ state: "held", read_at: null });
    expect(own("cancel", data.pending, "hub")).toMatchObject({ writableMachine: "hub", generation: 2 });
    const available = relay.poll("hub", data.token, [data.pane], []).messages;
    expect(available).toHaveLength(6);
    expect(available.every((m) => m.id !== data.id && m.id !== data.held)).toBe(true);
  } finally {
    reg.close();
    store.close();
    db.close();
  }
  verifyHubCheckpoint(w.target, sha256);
});

it("includes committed WAL data and reserves every writer until the last image is captured", async () => {
  const w = fixture();
  const handles = w.files.map((path) => new DatabaseSync(path));
  const db = handles[0]!;
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=91");
    expect(statSync(w.registry + "-wal").size).toBeGreaterThan(0);
    const capture = checkpointHub(w.home, w.target);
    try {
      for (const other of handles) expect(() => other.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE")).toThrow(/locked/);
      expect(() => reserveServiceProfile()).toThrow(/active/);
    } finally {
      await capture;
    }
    for (const other of handles) other.exec("BEGIN IMMEDIATE; ROLLBACK");
    const image = new DatabaseSync(join(w.target, "registry.db"), { readOnly: true });
    try {
      expect(image.prepare("PRAGMA user_version").get()?.user_version).toBe(91);
      expect(image.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("delete");
    } finally {
      image.close();
    }
  } finally {
    handles.forEach((h) => h.close());
  }
});

it("does not partially start when an owner or service is active, or lift a cutover hold", async () => {
  const w = fixture();
  const guard = reserveServiceProfile();
  try {
    await expect(checkpointHub(w.home, w.target)).rejects.toThrow(/active/);
  } finally {
    guard.close();
  }
  const busy = new DatabaseSync(w.owners);
  try {
    busy.exec("BEGIN IMMEDIATE");
    await expect(checkpointHub(w.home, w.target)).rejects.toThrow(/locked/);
    expect(existsSync(w.target)).toBe(false);
  } finally {
    busy.close();
  }
  for (const file of w.files) {
    const db = new DatabaseSync(file);
    try {
      db.exec("BEGIN IMMEDIATE; ROLLBACK");
    } finally {
      db.close();
    }
  }
  const hold = reserveServiceProfile();
  hold.prepare("UPDATE writer SET hold=?,backup=?,state=?").run(randomUUID(), "a".repeat(64), "b".repeat(64));
  hold.exec("COMMIT");
  hold.close();
  await expect(checkpointHub(w.home, w.target)).rejects.toThrow(/suspended/);
  expect(() => reserveServiceProfile()).toThrow(/suspended/);
  expect(existsSync(w.target)).toBe(false);
});

it("rejects substituted older ledgers, stale receipts and sidecars before creating the recovery directory", async () => {
  const w = fixture();
  const early = await checkpointHub(w.home, join(w.home, "early"));
  await handoff(w);
  const latest = await checkpointHub(w.home, w.target);
  expect(() => recoverHub(w.target, early.sha256, w.dest)).toThrow(/checksum/);
  for (const file of latest.files) {
    const target = join(w.target, file);
    const current = readFileSync(target);
    copyFileSync(join(early.directory, file), target);
    expect(() => recoverHub(w.target, latest.sha256, w.dest)).toThrow(/checksum/);
    writeFileSync(target, current);
  }
  writeFileSync(join(w.target, "devices.db-wal"), "extra");
  expect(() => recoverHub(w.target, latest.sha256, w.dest)).toThrow(/unexpected/);
  expect(existsSync(w.dest)).toBe(false);
});

it("refuses profile aliases, alternate registry paths, existing targets and permissive or linked files", async () => {
  const w = fixture();
  await expect(checkpointHub(w.dir, w.target)).rejects.toThrow(/exact home/);
  const link = join(w.home, "alias");
  symlinkSync(w.hub, link);
  await expect(checkpointHub(w.home, join(link, "copy"))).rejects.toThrow(/outside/);
  chmodSync(w.devices, 0o644);
  await expect(checkpointHub(w.home, w.target)).rejects.toThrow(/Unsafe/);
  chmodSync(w.devices, 0o600);
  const { sha256 } = await checkpointHub(w.home, w.target);
  vi.stubEnv("AM_REGISTRY", join(w.dest, "devices.db"));
  await expect(checkpointHub(w.home, w.dest)).rejects.toThrow(/exact home/);
  expect(() => recoverHub(w.target, sha256, w.dest)).toThrow(/live registry/);
  expect(existsSync(w.dest)).toBe(false);
  vi.stubEnv("AM_REGISTRY", undefined);
  expect(() => recoverHub(w.target, sha256, w.target)).toThrow();
  expect(() => recoverHub(w.target, sha256, join(w.target, "copy"))).toThrow(/outside/);
  const image = join(w.target, "devices.db");
  const alternate = join(w.home, "alternate");
  copyFileSync(image, alternate);
  rmSync(image);
  symlinkSync(alternate, image);
  expect(() => verifyHubCheckpoint(w.target, sha256)).toThrow();
});

it.each(["delivery", "ownership"])("refuses inconsistent %s without a success receipt", async (kind) => {
  const w = fixture();
  await handoff(w);
  const db = new DatabaseSync(kind === "delivery" ? w.registry : w.owners);
  try {
    if (kind === "delivery") db.exec("UPDATE messages SET read_at=NULL WHERE via='peer-mailbox'");
    else db.exec("UPDATE owners SET owner='laptop'");
  } finally {
    db.close();
  }
  await expect(checkpointHub(w.home, w.target)).rejects.toThrow(/delivery|ownership/);
  expect(existsSync(w.target)).toBe(false);
  reserveServiceProfile().close();
});

it("rejects a symlinked checkpoint directory even with trailing separators", async () => {
  const w = fixture();
  const { sha256 } = await checkpointHub(w.home, w.target);
  const alias = join(w.home, "linked");
  symlinkSync(w.target, alias);
  for (const input of [alias, alias + "/", alias + "///", alias + "/.", alias + "/../linked/"]) {
    expect(() => verifyHubCheckpoint(input, sha256)).toThrow();
    expect(() => recoverHub(input, sha256, w.dest)).toThrow();
    expect(existsSync(w.dest)).toBe(false);
  }
  expect(verifyHubCheckpoint(w.target + "//", sha256).sha256).toBe(sha256);
  expect(recoverHub(w.target + "/", sha256, w.dest).sha256).toBe(sha256);
});
