import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { connectPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { Registry } from "../server/registry.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "peer-preflight-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".config", "agent-manager", "hub");
  mkdirSync(dir, { recursive: true });
  const registry = join(home, "separate-registry.db");
  const relayFile = join(dir, "relay-owners.db");
  const owners = new DatabaseSync(relayFile);
  const store = new HubStore(join(dir, "devices.db"), { relayFile });
  cleanup.push(
    () => owners.close(),
    () => store.close(),
  );
  const pane = "codex-app:next";
  store.poll(
    store.enroll("hub"),
    [{ provider: "codex-app", pane, session: "next", status: "recent", revision: "v1" }],
    [],
    () => true,
  );
  const run = (idea: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ["scripts/check-relay-chat.ts", idea, "laptop", "hub", ...args],
      { env: { HOME: home, AM_REGISTRY: registry }, encoding: "utf8", timeout: 5000 },
    );
    expect(stdout + stderr).not.toContain(home);
    expect(stdout + stderr).not.toContain("private fixture");
    return { status, report: stdout ? JSON.parse(stdout) : undefined };
  };
  const open = () => {
    const reg = new Registry(registry);
    cleanup.push(() => reg.close());
    return reg;
  };
  return { home, dir, registry, run, open, owners, store, pane };
}

it("keeps basic chat checks independent and never initializes a missing peer registry", () => {
  const { run, registry } = fixture();
  const id = randomUUID(),
    ws = randomUUID();
  const basic = run(id);
  expect(basic.status).toBe(0);
  expect(basic.report).not.toHaveProperty("peerRequested");
  for (const args of [
    ["--peer-workstream"],
    ["--peer-workstream", "private fixture"],
    ["--peer-workstream", ws, "--peer-workstream", ws],
    ["--phone", ws, "--phone", ws],
  ]) {
    expect(run(id, ...args).status).toBe(2);
  }
  expect(run(id, "--peer-workstream", ws).status).toBe(2);
  expect(existsSync(registry)).toBe(false);
});

it("requires the exact approved idea, matching workstream and existing peer storage", () => {
  const { run, open, store, dir } = fixture();
  const reg = open();
  const ws = reg.createWorkstream("private fixture").id;
  const other = reg.createWorkstream("other").id;
  const idea = reg.addIdea(ws, "target", "private fixture", "user", false).id;
  const proposed = reg.addIdea(ws, "pending", "", "agent", true).id;
  const check = (id: string, workstream = ws) => run(id, "--peer-workstream", workstream);
  const blocked = (reason: string) => ({ status: 1, report: { blockers: [reason] } });
  expect(check(idea)).toMatchObject(blocked("peer-storage-missing"));
  const db = reg.getDatabase();
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='relay_peer_delivery'").get()).toBeUndefined();
  connectPeerRelay(db, dir, store);
  const before = db.prepare("PRAGMA data_version").get();
  expect(check(randomUUID())).toMatchObject(blocked("peer-idea-missing"));
  expect(check(idea, other)).toMatchObject(blocked("peer-workstream-mismatch"));
  expect(check(proposed)).toMatchObject(blocked("peer-idea-unapproved"));
  expect(check(idea)).toMatchObject({ status: 0, report: { stage: "preview", peerRequested: true, blockers: [] } });
  expect(db.prepare("PRAGMA data_version").get()).toEqual(before);
  db.prepare("DELETE FROM workstreams WHERE id=?").run(ws);
  expect(check(idea)).toMatchObject(blocked("peer-workstream-missing"));
  db.exec("ALTER TABLE relay_peer_delivery RENAME COLUMN device_digest TO unexpected");
  expect(check(idea).status).toBe(2);
}, 15000);

it("rechecks the graph before acceptance alongside the independent phone grant in either flag order", () => {
  const { home, dir, run, open, owners, store, pane } = fixture();
  const reg = open();
  connectPeerRelay(reg.getDatabase(), dir, store);
  const ws = reg.createWorkstream("fixture").id;
  const idea = reg.addIdea(ws, "target", "", "user", false).id;
  const tree = randomUUID(),
    transfer = randomUUID();
  const phone = reg.phoneCredentials.issue({ label: "private fixture" });
  const peer = ["--peer-workstream", ws],
    grant = ["--phone", phone.credential.id];
  expect(run(idea, ...peer).status).toBe(0);
  relayOwnerCommand(owners, ["register", tree, idea, "laptop"]);
  relayOwnerCommand(owners, ["bind", tree, "0", "laptop", "codex-app:sender"]);
  const report = join(home, "report");
  writeFileSync(report, JSON.stringify({ revision: "b".repeat(40), relayRef: "refs/relay/topic" }));
  relayOwnerCommand(owners, ["begin", tree, transfer, "0", "laptop", "hub", report]);
  const pending = [tree, transfer, pane];
  expect(run(idea, ...pending, ...peer, ...grant).report.blockers).toEqual(["phone-not-granted"]);
  store.grant(phone.credential.id, "hub");
  const result = run(idea, ...pending, ...grant, ...peer);
  expect(result).toMatchObject({
    status: 0,
    report: { stage: "before-acceptance", peerRequested: true, phoneRequested: true, blockers: [] },
  });
  expect(JSON.stringify(result)).not.toContain(phone.credential.id);
  reg.getDatabase().prepare("DELETE FROM ideas WHERE id=?").run(idea);
  expect(run(idea, ...pending, ...peer, ...grant)).toMatchObject({
    status: 1,
    report: { blockers: ["peer-idea-missing"] },
  });
  expect(relayOwnerCommand(owners, ["status", tree]).writableMachine).toBeNull();
}, 15000);
