import { randomUUID, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { runRegistryBackupCli } from "../scripts/hub-registry-backup.ts";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { connectPeerRelay } from "../server/hubPeerRelay.ts";
import { HubStore } from "../server/hubStore.ts";
import { preparePeerBranch } from "../server/peerBranch.ts";
import { peerSendAction } from "../server/peerMailboxActions.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { view } from "./helpers.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function fixture(change?: (db: DatabaseSync, ws: string, parent: string, target: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "peer-branch-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "fixture.db");
  const reg = new Registry(file, { cacheFile: ":memory:" });
  const db = reg.getDatabase();
  db.exec(`PRAGMA journal_mode=DELETE;
    INSERT INTO agents(id,source,kind,external_id,created_at,last_seen_at)
      VALUES ('private-sender','codex-app','codex','private-conversation',1,1);
    INSERT INTO messages(from_agent_id,to_agent_id,text,sent_at,via,outcome)
      VALUES ('private-sender','target','private-message',2,'am','queued');`);
  const ws = reg.createWorkstream("private-root", "private-sender").id;
  const parent = reg.addIdea(ws, "private-parent", "private-description", "user", false).id;
  const target = reg.addIdea(parent, "private-target", "private-description", "user", false).id;
  reg.updateIdea(target, { status: "active" });
  const other = reg.addIdea(ws, "private-sibling", "private-description", "user", true).id;
  const foreign = reg.createWorkstream("private-foreign").id;
  try { change?.(db, ws, parent, target); } finally { reg.close(); }
  const backup = await backupRegistry(file, join(home, "backup"));
  const output = join(home, "output");
  const args = ["peer-copy", backup.backupDir, output, "--sha256", backup.sha256, ws, target];
  return { home, ws, parent, target, other, foreign, backup, output, args };
}

describe.skipIf(!DatabaseSync.prototype.deserialize || !DatabaseSync.prototype.serialize)("offline peer branch", () => {
  it("reopens only the canonical path, with no sender, access, user text or unrelated IDs", async () => {
    const { home, ws, parent, target, other, foreign, backup, output, args } = await fixture();
    const before = readFileSync(backup.backupFile);
    const receipt = await runRegistryBackupCli(args) as ReturnType<typeof preparePeerBranch>;
    expect(receipt).toMatchObject({ workstream: ws, idea: target, ideas: 2, sourceSha256: backup.sha256 });
    const bytes = readFileSync(receipt.image);
    expect(createHash("sha256").update(bytes).digest("hex")).toEqual(receipt.sha256);
    for (const value of ["private-", other, foreign]) expect(bytes.includes(value)).toBe(false);
    expect(statSync(receipt.image).mode & 0o777).toBe(0o600);
    expect(statSync(output).mode & 0o777).toBe(0o700);
    await expect(runRegistryBackupCli(args)).rejects.toThrow();
    expect(readFileSync(receipt.image).equals(bytes)).toBe(true);
    expect(readFileSync(backup.backupFile).equals(before)).toBe(true);
    const dir = join(home, ".config", "agent-manager", "hub");
    mkdirSync(dir, { recursive: true });
    const reg = new Registry(receipt.image, { cacheFile: ":memory:" });
    cleanup.push(() => reg.close());
    const db = reg.getDatabase();
    expect(reg.getIdea(target)).toMatchObject({ parent_id: parent, workstream_id: ws, status: "active", description: "" });
    expect(reg.getIdea(parent)).toMatchObject({ parent_id: null, workstream_id: ws, name: parent });
    expect(reg.getWorkstream(ws)).toMatchObject({ coordinator_id: null, main_agent_id: null });
    for (const table of ["agents","messages","workstream_threads","agent_ideas","phone_credentials","peer_exchanges","idea_findings"])
      expect(db.prepare("SELECT 1 FROM " + table).get()).toBeUndefined();
    const relayFile = join(dir, "relay-owners.db");
    const store = new HubStore(join(dir, "devices.db"), { relayFile });
    const owners = new DatabaseSync(relayFile);
    cleanup.push(() => store.close(), () => owners.close());
    const relay = reg.peerMailbox.relay = connectPeerRelay(db, dir, store)!;
    const token = store.enroll("hub");
    const pane = "codex-app:receiver";
    store.poll(token, [{ provider: "codex-app", session: "receiver", pane, status: "recent", revision: "v1" }], [], () => true);
    const result = spawnSync(process.execPath, ["scripts/check-relay-chat.ts", target, "laptop", "hub", "--peer-workstream", ws],
      { env: { HOME: home, AM_REGISTRY: receipt.image }, encoding: "utf8", timeout: 5000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ peerRequested: true, blockers: [] });

    const tree = randomUUID();
    relayOwnerCommand(owners, ["register", tree, target, "hub"]);
    relayOwnerCommand(owners, ["bind", tree, "0", "hub", pane]);
    const agent = view({ key: "codex-app:sender", source: "codex-app", kind: "codex", app: { id: "sender", model: null } });
    agent.id = reg.reconcile([agent], 1, true).get(agent.key)!.id;
    const ctx = { registry: reg, agents: [agent], parentOf: new Map(), now: Date.now, prompt: async () => {},
      workstreams: [{ id: ws, name: ws, mainId: null, threadIds: [agent.id], coordinatorId: null }] };
    const send = () => peerSendAction(ctx, { actor: agent.key, toIdea: target, text: "test", noReply: true });
    expect(send).toThrow();
    agent.ideaId = parent;
    reg.setAgentIdea(agent.id, parent, "user");
    const message = send().exchange;
    expect(relay.poll("hub", token, [pane], []).messages).toMatchObject([{ id: message.id, pane, text: "test" }]);
  });

  it.each([
    ["cycle", "UPDATE ideas SET parent_id=id WHERE id=?"],
    ["missing ancestor", "DELETE FROM ideas WHERE id=?"],
    ["proposal", "UPDATE ideas SET pending='new' WHERE id=?"],
    ["pending close", "UPDATE ideas SET pending='done' WHERE id=?"],
    ["inactive", "UPDATE ideas SET status='dropped' WHERE id=?"],
    ["foreign", "UPDATE ideas SET workstream_id='elsewhere' WHERE id=?"],
    ["truncated workstream", "UPDATE ideas SET workstream_id=workstream_id||char(0)||'other' WHERE id=?"],
    ["ambiguous", "INSERT INTO workstreams (id,name,created_at) VALUES (?,'other',1)"],
  ])("refuses %s without writing", async (_, sql) => {
    const { args, output } = await fixture((db, _ws, parent) => { db.prepare(sql).run(parent); });
    await expect(runRegistryBackupCli(args)).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
  });

  it("refuses prior wake budgets, malformed input, wrong scope and stale receipts", async () => {
    const { args, output, foreign } = await fixture((db, ws) => {
      db.prepare("INSERT INTO peer_wake_chains(exchange_id,workstream_id,wake_count,created_at,updated_at) VALUES('held',?,6,1,1)").run(ws);
    });
    await expect(runRegistryBackupCli(args)).rejects.toThrow(/peer history/);
    await expect(runRegistryBackupCli([...args, "extra"])).rejects.toThrow(/Usage/);
    await expect(runRegistryBackupCli(args.with(5, foreign))).rejects.toThrow(/mismatch/);
    await expect(runRegistryBackupCli(args.with(4, "a".repeat(64)))).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
  });
});
