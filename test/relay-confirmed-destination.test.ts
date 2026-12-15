import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { prepareGeneration } from "../server/offlineMachineRegistry.ts";
import { HubStore } from "../server/hubStore.ts";
import { checkpointDigest, checksum } from "../server/relayCheckpoint.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "departure-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, ".config", "agent-manager"), dir = join(root, "hub");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ledger = join(dir, "relay-owners.db");
  const db = new DatabaseSync(ledger);
  const hub = new HubStore(join(dir, "devices.db"));
  cleanup.push(() => db.close(), () => hub.close());
  const idea = randomUUID(), tree = randomUUID(), transfer = randomUUID(), chat = randomUUID();
  const pane = "codex-app:" + chat;
  const owner = (op: string, ...args: string[]) => relayOwnerCommand(db, [op, tree, ...args]);
  const file = (name: string, value: unknown) => {
    const path = join(home, name);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return path;
  };
  const run = (script: string, ...args: string[]) => {
    const r = spawnSync(process.execPath, ["scripts/" + script + ".ts", ...args],
      { env: { HOME: home }, encoding: "utf8", timeout: 5000 });
    expect(r.error).toBeUndefined();
    expect(r.stdout + r.stderr).not.toContain(home);
    expect(r.stdout + r.stderr).not.toContain("private-note");
    return { error: r.stderr, status: r.status, report: r.stdout ? JSON.parse(r.stdout) : undefined };
  };
  const revision = "c".repeat(40);
  const manifest = { revision, base: "b".repeat(40), relayRef: "refs/relay/example", changed: [], skipped: [],
    handoff: { task: "private-note", done: "tests", next: "measure" } };
  const digest = checkpointDigest(manifest);
  const report = file("report", { ...manifest, checkpointSha256: digest });
  const checkout = join(home, "checkout");
  const receipt = file("receipt", { ...manifest, checkpointSha256: digest, checkout, transferId: transfer });
  const poll = (token: string, visible = true) => hub.poll(token, visible ?
    [{ provider: "codex-app", pane, session: chat, status: "recent", revision: "v1" }] : [], [], () => false);
  const token = hub.enroll("hub");
  poll(token);
  owner("register", idea, "laptop");
  owner("bind", "0", "laptop", "codex-app:source");
  owner("begin", transfer, "0", "laptop", "hub", report);
  const accepted = run("hub-relay-owner", "accept", tree, transfer, "hub", receipt, pane);
  expect(accepted.status, accepted.error).toBe(0);
  const challenge = accepted.report.confirmation.challenge;
  const ack = file("ack", { chat: pane, transferId: transfer, revision, challenge, checkpointSha256: digest,
    checkoutSha256: checksum(checkout) });
  const confirm = () => run("hub-relay-owner", "confirm", tree, transfer, "hub", ack);
  const args = [idea, "laptop", "hub", tree, transfer, pane, "--confirmed", digest];
  const check = (...params: string[]) => run("check-relay-chat", ...params);
  const ready = (...flags: string[]) => check(...args, ...flags);
  const reenroll = () => {
    hub.revoke("hub");
    poll(hub.enroll("hub"));
  };
  return { args, check, ready, confirm, hub, db, ledger, token, poll, owner, reenroll, revision, report, challenge, root };
}

it("requires a new observation after acknowledgment and never reports phone or writer authority", () => {
  const w = fixture();
  expect(w.ready().report.blockers).toContain("confirmation-not-current");
  expect(w.confirm().status).toBe(0);
  expect(w.ready().report.blockers).toContain("awaiting-post-confirmation-report");
  w.poll(w.token);
  const bytes = readFileSync(w.ledger);
  const result = w.ready();
  expect(result).toMatchObject({ status: 0, report: { checkOnly: true, stage: "after-confirmation",
    generation: 1, revision: w.revision, blockers: [], phoneRequested: false } });
  expect(JSON.stringify(result)).not.toContain(w.challenge);
  expect(JSON.stringify(result)).not.toContain(w.token);
  expect(result.report.writableMachine).toBeUndefined();
  expect(readFileSync(w.ledger)).toEqual(bytes);
  for (const i of [0, 1, 3, 4, 5, 7]) {
    const args = w.args.slice();
    args[i] = i === 1 ? "other" : i === 5 ? "codex-app:other" : i === 7 ? "0".repeat(64) : randomUUID();
    expect(w.check(...args).status).toBe(1);
  }
  expect(w.ready("--confirmed", "a".repeat(64)).status).toBe(2);
  expect(w.check(...w.args.slice(0, 3), ...w.args.slice(6)).status).toBe(2);
  w.poll(w.token, false);
  expect(w.confirm().status).toBe(0); // Historical replay remains idempotent.
  expect(w.ready().report.blockers).toContain("receiving-chat-not-confirmed");
  w.poll(w.token);
  const back = randomUUID();
  w.owner("begin", back, "1", "hub", "laptop", w.report);
  expect(w.ready().status).toBe(1);
  w.owner("cancel", back, "hub");
  expect(w.ready().status).toBe(1);
}, 15000);

it.each([false, true])("rejects a new device reporting the same name and chat, previously confirmed=%s", confirmed => {
  const w = fixture();
  if (confirmed) expect(w.confirm().status).toBe(0);
  w.reenroll();
  if (!confirmed) expect(w.confirm().status).toBe(1);
  const r = w.ready();
  expect(r.status).toBe(1);
  expect(r.report.blockers).toContain(confirmed ? "receiving-enrollment-changed" : "confirmation-not-current");
});

it("keeps older unpinned handoffs paused for verification without inventing an enrollment", () => {
  const w = fixture();
  w.db.exec("DROP TABLE relay_confirmation_devices");
  expect(w.confirm().status).toBe(1);
  expect(w.ready().status).toBe(1);
  expect(w.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='relay_confirmation_devices'").get()).toBeUndefined();
});

it("still checks requested phone grants and credentials after acknowledgment", () => {
  const w = fixture();
  const phone = randomUUID();
  const registry = new DatabaseSync(join(w.root, "registry.db"));
  cleanup.push(() => registry.close());
  registry.exec("CREATE TABLE phone_credentials (id TEXT, revoked_at INTEGER)");
  registry.prepare("INSERT INTO phone_credentials VALUES(?,NULL)").run(phone);
  expect(w.confirm().status).toBe(0);
  w.poll(w.token);
  const check = () => w.ready("--phone", phone);
  expect(check().report.blockers).toContain("phone-not-granted");
  w.hub.grant(phone, "hub");
  expect(check()).toMatchObject({ status: 0, report: { phoneRequested: true } });
  registry.exec("UPDATE phone_credentials SET revoked_at=100");
  expect(check().report.blockers).toContain("phone-inactive");
});

it.skipIf(typeof DatabaseSync.prototype.deserialize !== "function" || typeof DatabaseSync.prototype.serialize !== "function")(
  "checks the authenticated directory cursor when the hub adopts an index", async () => {
    const w = fixture();
    const source = join(w.root, "offline.db");
    const registry = new Registry(source, { cacheFile: ":memory:" });
    try { registry.getDatabase().exec("PRAGMA journal_mode=DELETE"); } finally { registry.close(); }
    chmodSync(source, 0o600);
    const backup = await backupRegistry(source, join(w.root, "backup"));
    w.hub.enroll("laptop");
    w.hub.configureDirectory(prepareGeneration(backup.backupDir, backup.sha256, "laptop", join(w.root, "index")));
    w.poll(w.token);
    expect(w.confirm().status).toBe(0);
    w.poll(w.token);
    expect(w.ready().status).toBe(0);
    w.hub["db"].exec("UPDATE directory_hub_report_cursors SET received=received-1");
    expect(w.ready().report.blockers).toContain("receiving-chat-identity-not-confirmed");
  },
);

it("withholds the confirmation and final departure check until a conflicting worker is reconciled", () => {
  const w = fixture();
  expect(w.confirm().status).toBe(0);
  w.db.exec("UPDATE relay_checkpoints SET confirmed_at=confirmed_at-500");
  w.poll(w.token);
  expect(w.ready().status).toBe(0);
  w.db.exec("CREATE TABLE dispatch_operations(worktree TEXT,state TEXT)");
  w.db.prepare("INSERT INTO dispatch_operations VALUES(?,'uncertain')").run(w.args[3]!);
  expect(w.confirm().status).not.toBe(0);
  expect(w.owner("status")).not.toHaveProperty("confirmation");
  expect(w.ready()).toMatchObject({ status: 1, report: { blockers: ["confirmation-not-current"] } });
  w.db.exec("UPDATE dispatch_operations SET state='released'");
  expect(w.ready().status).toBe(0);
});
