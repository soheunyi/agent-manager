import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { it, describe, expect, vi, afterEach } from "vitest";
import { view } from "./helpers.ts";
import { Registry } from "../server/registry.ts";
import { backupRegistry } from "../server/registryBackup.ts";
import { pairGenerations, prepareGeneration, validateGeneration } from "../server/offlineMachineRegistry.ts";
import { HubStore } from "../server/hubStore.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";
import { PeerMailboxStore } from "../server/peerMailbox.ts";
import { acceptedSender } from "../server/pairedSender.ts";
import { enrollmentKey } from "../server/machineRegistry.ts";
import { sendPaired } from "../server/pairedSend.ts";
import { checkPairedBindings } from "../server/pairedPeerHistory.ts";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import type { PeerSendRequest } from "../shared/types.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
  vi.unstubAllEnvs();
});
async function fixture(existing = false) {
  const root = mkdtempSync(join(tmpdir(), "paired-send-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("HOME", root);
  vi.stubEnv("AM_REGISTRY", undefined);
  const path = (name: string) => join(root, name);
  let idea = "",
    target = "";
  async function seed(machine: string) {
    const file = path(machine + ".db");
    const reg = new Registry(file, { cacheFile: ":memory:" });
    const db = reg.getDatabase();
    db.exec("PRAGMA journal_mode=DELETE");
    if (machine === "laptop" || existing)
      db.exec(
        "INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES ('original','codex-app','codex','codex-app','same',1,2)",
      );
    if (machine === "laptop") {
      db.exec(
        "INSERT INTO agents(id,source,kind,product,external_id,created_at,last_seen_at) VALUES ('main','codex-app','codex','codex-app','main',1,2)",
      );
      const ws = reg.createWorkstream("work", "main", 1);
      idea = reg.addIdea(ws.id, "original", "", "user", false).id;
      target = reg.addIdea(idea, "related", "", "user", false).id;
      reg.setAgentIdea("original", idea, "user");
    }
    reg.close();
    const b = await backupRegistry(file, path(machine + "-backup"));
    return prepareGeneration(b.backupDir, b.sha256, machine, path(machine + "-seed"));
  }
  const pair = pairGenerations(await seed("laptop"), await seed("hub"), path("pair"));
  const graph = new DatabaseSync(":memory:");
  cleanup.push(() => graph.close());
  graph.deserialize(gunzipSync(readFileSync(pair.image)));
  graph.exec("PRAGMA foreign_keys=ON;CREATE TABLE workstream_binding(seed TEXT)");
  const ownersFile = path("owners"),
    devices = path("devices");
  const store = new HubStore(devices, { relayFile: ownersFile });
  const owners = new DatabaseSync(ownersFile);
  cleanup.push(
    () => store.close(),
    () => owners.close(),
  );
  const laptop = store.enroll("laptop"),
    hub = store.enroll("hub");
  const pin = enrollmentKey(createHash("sha256").update(hub).digest("hex"));
  store.configureDirectory(pair);
  const tree = randomUUID(),
    transfer = randomUUID(),
    other = randomUUID();
  const pane = "codex-app:same",
    dest = "codex-app:target";
  for (const [t, i, p] of [
    [tree, idea, pane],
    [other, target, dest],
  ] as const) {
    relayOwnerCommand(owners, ["register", t, i, "laptop"]);
    relayOwnerCommand(owners, ["bind", t, "0", "laptop", p]);
  }
  owners.exec("CREATE TABLE relay_confirmation_devices(transfer_id TEXT PRIMARY KEY,enrollment TEXT)");
  owners
    .prepare("INSERT INTO transfers VALUES(?,?,0,'laptop','hub','revision','refs/relay/test','accepted')")
    .run(transfer, tree);
  owners
    .prepare("INSERT INTO relay_checkpoints VALUES(?, 'digest','location','challenge',?)")
    .run(transfer, Date.now() - 1000);
  owners.prepare("INSERT INTO relay_confirmation_devices VALUES(?,?)").run(transfer, pin);
  owners
    .prepare("INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,'hub',?,?)")
    .run(idea, tree, pane, transfer);
  owners.prepare("UPDATE owners SET owner='hub',generation=1 WHERE worktree=?").run(tree);
  store.poll(
    hub,
    [{ pane, provider: "codex-app", session: "same", revision: "rev", status: "active" }],
    [],
    () => false,
  );
  const id = store.currentAgent("hub", pane)!;
  const mailbox = new PeerMailboxStore(graph);
  const relay = (mailbox.relay = new HubPeerRelay(graph, ownersFile, devices, pin));
  const registry = new Registry(":memory:");
  cleanup.push(() => registry.close());
  const actor = view({
    key: pane,
    id: "local",
    source: "codex-app",
    kind: "codex",
    app: { id: "same", model: null },
    status: "active",
  });
  const state = new DatabaseSync(path("codex"));
  cleanup.push(() => state.close());
  state.exec(`CREATE TABLE threads(id,archived,originator,thread_source,source,agent_nickname);
    CREATE TABLE thread_spawn_edges(child_thread_id);
    INSERT INTO threads VALUES('same',0,'Codex Desktop','agent_created_thread','vscode',NULL)`);
  const ctx = { registry, agents: [actor], parentOf: new Map(), now: Date.now, prompt: vi.fn(async () => {}) };
  const send = (args: Partial<PeerSendRequest> = {}) =>
    sendPaired(
      { graph, mailbox, relay },
      ctx,
      {
        actor: "codex-thread:same",
        toIdea: target,
        text: "result",
        idempotencyKey: "retry",
        ...args,
      },
      path("codex"),
    );
  return { state, send, graph, idea, target, actor, id, laptop, dest, relay, tree, transfer, owners, pane, pin, ctx };
}

describe.skipIf(!DatabaseSync.prototype.serialize || !DatabaseSync.prototype.deserialize)(
  "mounted Codex sender",
  () => {
    it("requires a top-level local Codex relay even when absent from the normal desktop list", async () => {
      const w = await fixture();
      w.ctx.agents.length = 0;
      expect(w.send().message?.fromAgentId).toBe(w.id);
      w.state.exec("INSERT INTO thread_spawn_edges VALUES('same')");
      expect(() => w.send()).toThrow(/local Codex relay/);
      w.state.exec("DELETE FROM thread_spawn_edges; UPDATE threads SET archived=1");
      expect(() => w.send()).toThrow(/local Codex relay/);
      expect(() => w.send({ actor: "local" })).toThrow(/standalone/);
    });
    it.each([false, true])(
      "keeps history and the current directory sender distinct, preexisting=%s",
      async (existing) => {
        const w = await fixture(existing);
        const first = w.send();
        expect(first.message?.fromAgentId).toBe(w.id);
        expect(w.id).not.toBe("original");
        expect(w.send({ actor: w.pane }).exchange.id).toBe(first.exchange.id);
        expect(w.graph.prepare("SELECT agent_id FROM agent_ideas").all()).toEqual([{ agent_id: "original" }]);
        expect(w.graph.prepare("SELECT sender,binding FROM hub_relay_senders").all()).toEqual([
          { sender: w.id, binding: w.transfer },
        ]);
        expect(w.relay.poll("laptop", w.laptop, [w.dest], []).messages.map((m) => m.id)).toEqual([first.exchange.id]);
        expect(w.relay.pickups("laptop", w.laptop, [first.exchange.id])).toEqual([first.exchange.id]);
        expect(validateGeneration(w.graph).agents).toBe(3);
        checkPairedBindings(w.graph);
        w.owners.exec("DELETE FROM relay_confirmation_devices");
        expect(() => checkPairedBindings(w.graph)).toThrow(/history/);
        w.graph.exec("DELETE FROM hub_relay_senders");
        expect(() => validateGeneration(w.graph)).toThrow(/history|identity/);
        expect(() => w.send()).toThrow();
      },
    );
    it("reserves six wakes, holds the seventh and blocks replays during handback", async () => {
      const w = await fixture();
      const wake = (i: number) => w.send({ wake: true, idempotencyKey: String(i) });
      for (let i = 1; i <= 6; i++) expect(wake(i).wakeCount).toBe(i);
      expect(wake(7).held).toBe(true);
      expect(wake(7).idempotentReplay).toBe(true);
      expect(w.graph.prepare("SELECT 1 FROM messages").all()).toHaveLength(6);
      expect(w.ctx.prompt).not.toHaveBeenCalled();
      w.owners
        .prepare("INSERT INTO transfers VALUES(?,?,1,'hub','laptop','revision','refs/relay/back','pending')")
        .run(randomUUID(), w.tree);
      expect(() => wake(7)).toThrow();
      expect(() => w.send()).toThrow();
      w.owners.exec(
        "UPDATE transfers SET state='cancelled' WHERE state='pending';UPDATE owners SET generation=2 WHERE owner='hub'",
      );
      expect(w.send().message?.text).toBe("result");
    });
    it("rolls back actor creation, deliveries and budget on edge or origin failure", async () => {
      const w = await fixture();
      expect(() => w.send({ toIdea: w.idea })).toThrow(/same idea/);
      expect(() => w.send({ fromIdea: w.target })).toThrow(/mismatch/);
      w.graph.exec("UPDATE ideas SET parent_id=NULL WHERE parent_id IS NOT NULL");
      expect(() => w.send()).toThrow(/not linked/);
      w.graph.prepare("UPDATE ideas SET parent_id=? WHERE id=?").run(w.idea, w.target);
      w.graph.exec(
        "CREATE TRIGGER fail BEFORE INSERT ON hub_relay_senders BEGIN SELECT RAISE(ABORT,'history failure'); END",
      );
      expect(() => w.send({ wake: true })).toThrow(/history failure/);
      expect(w.graph.prepare("SELECT 1 FROM agents WHERE machine='hub'").get()).toBeUndefined();
      for (const table of [
        "peer_wake_chains",
        "messages",
        "peer_exchanges",
        "relay_peer_delivery",
        "hub_relay_origins",
      ])
        expect(w.graph.prepare("SELECT 1 FROM " + table).get()).toBeUndefined();
    });
    it("refuses a worker, missing pin, unconfirmed chat, mismatched report or original user link", async () => {
      const w = await fixture();
      w.actor.role = "executor";
      expect(() => w.send()).toThrow(/standalone/);
      w.actor.role = "unassigned";
      const chat = { idea: w.idea, pane: w.pane, machine: "hub", binding: w.transfer, worktree: w.tree };
      w.graph.exec("BEGIN IMMEDIATE");
      try {
        expect(() => acceptedSender(w.graph, chat)).toThrow(/confirmed/);
      } finally {
        w.graph.exec("ROLLBACK");
      }
      for (const sql of [
        "UPDATE peer_owners.relay_checkpoints SET confirmed_at=NULL",
        "UPDATE peer_owners.relay_checkpoints SET confirmed_at=9999999999999",
        "UPDATE peer_owners.relay_confirmation_devices SET enrollment='other'",
        "UPDATE peer_devices.directory_hub_report_cursors SET fingerprint='changed'",
        "UPDATE peer_devices.directory_hub_agent_keys SET global_key='changed' WHERE machine='hub'",
        "UPDATE peer_devices.devices SET received=1",
        "UPDATE main.agent_ideas SET by='worker'",
        "UPDATE main.agents SET role='coordinator' WHERE id='original'",
        "DELETE FROM main.workstream_threads",
        "UPDATE peer_owners.relay_chat_links SET pane='codex-app:wrong' WHERE binding LIKE 'initial-%'",
        "UPDATE peer_owners.owners SET owner='laptop'",
      ]) {
        const fresh = await fixture();
        fresh.graph.exec(sql);
        expect(() => fresh.send(), sql).toThrow(/confirmed/);
      }
    });
  },
);
