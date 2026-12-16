import { afterEach, describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { heldHub } from "./fixtures/heldHub.ts";
import { retireHub, retirementReceipt, verifyHubCheckpoint } from "../server/hubRecovery.ts";
import { reserveServiceProfile, lockProfile } from "../server/registryWriter.ts";
import { transferSource } from "../server/registryCutover.ts";
import { Registry } from "../server/registry.ts";
import { PeerMailboxStore } from "../server/peerMailbox.ts";
import { HubPeerRelay } from "../server/hubPeerRelay.ts";

let root: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture() {
  vi.stubEnv("AM_REGISTRY", undefined);
  const w = await heldHub();
  root = w.root;
  const source = join(w.root, "source"),
    backup = join(w.root, "a"),
    save = join(w.root, "saved");
  const hub = () => vi.stubEnv("HOME", w.home);
  const useLaptop = () => vi.stubEnv("HOME", source);
  hub();
  const graph = new DatabaseSync(w.graph);
  const { transfer: id, backup: digest } = graph.prepare("SELECT * FROM workstream_binding").get() as {
    transfer: string;
    backup: string;
  };
  graph.close();
  const restore = (receipt: unknown, image = join(save, "workstreams.db")) =>
    transferSource(source, backup, digest, id, { op: "restore", receipt, image });
  const retire = () => retireHub(w.home, save, id);
  function handback() {
    const db = new DatabaseSync(w.owners);
    try {
      const back = randomUUID();
      db.prepare("INSERT INTO transfers VALUES(?,?,1,'hub','laptop','r','ref','accepted')").run(back, w.tree);
      db.prepare(
        "INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,'laptop','codex-app:back',?)",
      ).run(w.idea, w.tree, back);
      db.prepare("UPDATE owners SET owner='laptop',generation=2 WHERE worktree=?").run(w.tree);
    } finally {
      db.close();
    }
  }
  return { ...w, id, source, save, backup, digest, hub, useLaptop, handback, restore, retire };
}

function send(w: Awaited<ReturnType<typeof fixture>>) {
  const db = new DatabaseSync(w.graph);
  try {
    const relay = new HubPeerRelay(db, w.owners, w.devices, w.env.AM_HUB_LOCAL_ENROLLMENT);
    const mailbox = new PeerMailboxStore(db);
    mailbox.relay = relay;
    const pane = "codex-app:analysis-chat";
    for (let i = 1; i <= 7; i++)
      mailbox.reserveAutoWakeOrHold(() => {
        const sender = relay.localSender("codex-app:sender");
        return {
          workstreamId: w.ws,
          relationship: "child",
          linkId: null,
          linkRevision: null,
          fromIdeaId: sender.idea,
          toIdeaId: w.target,
          fromAgentId: sender.id,
          toAgentId: relay.target(w.target)!.id,
          fromIdeaName: "Data checks",
          toIdeaName: "Analysis",
          text: "work " + i,
          noReply: true,
          deliveryMode: "inbox_queued",
          idempotencyKey: randomUUID(),
          requestedExchangeId: null,
          createdAt: i,
        };
      });
    const ids = relay.poll("laptop", w.laptop, [pane], []).messages.map((m) => m.id);
    expect(ids).toHaveLength(6);
    expect(relay.pickups("laptop", w.laptop, ids)).toEqual(ids);
    const edge = w.idea + "::" + w.target;
    mailbox.markEdgeRead(edge, {});
    return { edge, read: db.prepare("SELECT read_at FROM messages ORDER BY id").all() };
  } finally {
    db.close();
  }
}

describe.skipIf(!DatabaseSync.prototype.deserialize)("operator rollback of a mounted writer", () => {
  it("recovers signed history, cursors and budgets without granting an old route authority", async () => {
    const w = await fixture();
    const { edge, read } = send(w);
    w.handback();
    const stale = new DatabaseSync(w.owners);
    try {
      const write = stale.prepare("UPDATE owners SET generation=generation+1");
      const { receipt, checkpoint } = await w.retire();
      expect(verifyHubCheckpoint(w.save, checkpoint.sha256).files).toHaveLength(4);
      expect(retirementReceipt(w.home, w.id)).toEqual(receipt);
      expect(JSON.stringify(receipt)).not.toMatch(/nonce|work 1|signer|sender/);
      expect(() => write.run()).toThrow(/Retired/);
      expect(() => reserveServiceProfile()).toThrow();
      w.useLaptop();
      expect(() => w.restore({ ...receipt, graph: "f".repeat(64) })).toThrow(/proof/);
      expect(() => w.restore(receipt, w.index.image)).toThrow(/checksum/);
      expect(() =>
        transferSource(w.source, w.backup, w.digest, w.id, {
          op: "release",
          receipt: { ...receipt, stage: "rejected", graph: null },
        }),
      ).toThrow(/rejection/);
      expect(() => reserveServiceProfile()).toThrow(/suspended/);
      expect(w.restore(receipt)).toMatchObject({ archived: 7, suspended: false });
      expect(() => w.restore(receipt)).toThrow(/stale/);
      const guard = reserveServiceProfile();
      const reg = new Registry(join(w.source, ".config/agent-manager/registry.db"), { cacheFile: ":memory:" });
      try {
        const db = reg.getDatabase();
        expect(
          db.prepare("SELECT read_at FROM retired_peer_routes WHERE message IS NOT NULL ORDER BY message").all(),
        ).toEqual(read);
        expect(db.prepare("SELECT 1 FROM messages").get()).toBeUndefined();
        expect(db.prepare("SELECT count(*) n FROM agents").get()?.n).toBe(2);
        const activity = reg.peerMailbox.listEdgeActivity(edge);
        expect(activity.exchanges.map((e) => e.text)).toEqual(Array.from({ length: 7 }, (_, i) => "work " + (i + 1)));
        expect(activity.unreadCount).toBe(0);
        expect(db.prepare("SELECT wake_count,total_wakes FROM peer_wake_chains").get()).toEqual({
          wake_count: 6,
          total_wakes: 6,
        });
        expect(() =>
          reg.peerMailbox.releaseHeldExchangeOnce({
            exchangeOrRowId: activity.exchanges[6]!.id,
            expectedPausedRevision: 1,
            releasedBy: "test",
            now: 20,
            validateLive: () => ({ deliveryMode: "inbox_queued" }),
          }),
        ).toThrow(/retired/);
      } finally {
        reg.close();
        guard.close();
      }
    } finally {
      stale.close();
    }
  });
  it("rejects an active writer, wrong hold, remote owner or pending transfer", async () => {
    const w = await fixture();
    const guard = lockProfile(false);
    try {
      await expect(w.retire()).rejects.toThrow(/active/);
    } finally {
      guard.db.close();
    }
    await expect(retireHub(w.home, w.save, randomUUID())).rejects.toThrow(/exact/);
    await expect(w.retire()).rejects.toThrow(/Return all/);
    w.handback();
    const db = new DatabaseSync(w.owners);
    try {
      db.prepare("INSERT INTO transfers VALUES(?,?,2,'laptop','hub','r','ref','pending')").run(randomUUID(), w.tree);
      await expect(w.retire()).rejects.toThrow(/Return all/);
      expect(() => retirementReceipt(w.home, w.id)).toThrow();
    } finally {
      db.close();
    }
  });
  it("keeps authority on failed capture or a late fence error", async () => {
    const w = await fixture();
    w.handback();
    const db = new DatabaseSync(w.devices);
    try {
      db.exec("CREATE TRIGGER inject BEFORE UPDATE ON transfer_record BEGIN SELECT RAISE(ABORT,'fault'); END");
      await expect(w.retire()).rejects.toThrow(/fault/);
      expect(db.prepare("SELECT state FROM transfer_record").get()?.state).toBe("activated");
      expect(() => retirementReceipt(w.home, w.id)).toThrow();
      db.exec("DROP TRIGGER inject");
      await retireHub(w.home, w.save + "2", w.id);
    } finally {
      db.close();
    }
  });
  it("survives process loss either side of both commits", async () => {
    const w = await fixture();
    w.handback();
    const crash = (home: string, args: string[], timing: string, input = "") => {
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
 import { DatabaseSync } from 'node:sqlite';
 const exec=DatabaseSync.prototype.exec;
 DatabaseSync.prototype.exec=function(sql){
 if(sql==='COMMIT' && this.location()?.endsWith('/writer/authority.db')){
 if(process.env.TIMING==='after')exec.call(this,sql);
 process.kill(process.pid,'SIGKILL');
 }
 return exec.call(this,sql)
 };
 process.argv.splice(1,0,"scripts/hub-machine-registry.ts");
 await import("./scripts/hub-machine-registry.ts");
 `,
          ...args,
        ],
        { env: { HOME: home, PATH: home, TIMING: timing }, encoding: "utf8", timeout: 7000, input },
      );
      expect(child.signal, child.stderr).toBe("SIGKILL");
      expect(child.stdout).toBe("");
    };
    for (const t of ["before", "after"]) {
      crash(w.home, ["retire-hub", w.home, w.save + t, w.id], t);
      if (t === "before") {
        lockProfile(false).db.close();
        expect(() => retirementReceipt(w.home, w.id)).toThrow();
      }
    }
    const receipt = retirementReceipt(w.home, w.id);
    expect(() => lockProfile(false)).toThrow();
    w.useLaptop();
    const image = join(w.root, "received.db");
    copyFileSync(join(w.save + "after", "workstreams.db"), image);
    for (const t of ["before", "after"]) {
      crash(
        w.source,
        ["restore-source", w.source, w.backup, "--sha256", w.digest, w.id, image],
        t,
        JSON.stringify(receipt),
      );
      const { db, held } = lockProfile(false);
      try {
        expect(!!held).toBe(t === "before");
      } finally {
        db.close();
      }
    }
    reserveServiceProfile().close();
  }, 30000);
});
