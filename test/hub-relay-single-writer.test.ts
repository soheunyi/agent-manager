import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { relayOwnerCommand } from "../scripts/hub-relay-owner.ts";
import { createRelayAuthority } from "../server/dispatch/relayAuthority.ts";
import { dispatchDigest, RemoteAuthority, type Grant } from "../server/dispatch/remoteAuthority.ts";
import { inspectRemoteCheckout } from "../server/dispatch/remoteCheckout.ts";
import { HubStore } from "../server/hubStore.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function fixture(legacy = false) {
  const home = mkdtempSync(join(tmpdir(), "single-writer-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".config", "agent-manager", "hub");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "relay-owners.db");
  const open = () => {
    const db = new DatabaseSync(file);
    cleanup.push(() => { if (db.isOpen) db.close(); });
    return db;
  };
  const db = open(), operator = open();
  const runner = { machine: "hub", enrollment: randomUUID(), executor: randomUUID(), herdr: randomUUID() };
  const scope = { runner, workstream: randomUUID(), role: "hub" as const };
  const tree = randomUUID(), idea = randomUUID(), coordinator = randomUUID(), transfer = randomUUID();
  const data = { revision: "a".repeat(40), relayRef: "refs/relay/test" };
  const grant: Grant = { ...scope, task: { id: randomUUID(), idea, worktree: tree, transferId: transfer, generation: 1,
    revision: data.revision, purpose: "emergency-relay", coordinator, coordinatorGeneration: 1, provider: "codex", brief: "synthetic" } };
  const digest = dispatchDigest(grant);
  const allow = () => ({ ...scope, digest, source: "user" as const, coordinator, coordinatorGeneration: 1,
    occupiedByOthers: 0, providerAllowed: true });
  const authority = legacy ? new RemoteAuthority(db, () => true) : createRelayAuthority(db, allow);
  const token = authority.enroll(scope);
  const ref = { runner, id: grant.task.id, digest };
  authority.exchange(token, { op: "poll", runner, seq: 1 });
  const own = (op: string, ...args: string[]) => relayOwnerCommand(operator, [op, tree, ...args]);
  const pane = "codex-app:target";
  const report = join(dir, "snapshot"), receipt = join(dir, "receipt");
  writeFileSync(report, JSON.stringify(data));
  writeFileSync(receipt, JSON.stringify({ ...data, transferId: transfer, checkout: "/synthetic" }));
  own("register", idea, "laptop");
  const accept = (chat: boolean) => {
    if (chat) own("bind", "0", "laptop", "codex-app:source");
    own("begin", transfer, "0", "laptop", "hub", report);
    return own("accept", transfer, "hub", receipt, ...(chat ? [pane] : []));
  };
  const bind = () => own("bind", "1", "hub", pane);
  return { home, dir, db, operator, file, tree, idea, grant, digest, ref, token, authority, runner, accept, bind, own,
    restart: () => createRelayAuthority(open(), allow) };
}

it("excludes a second managed writer after a desktop handoff, including across process boundaries", () => {
  const w = fixture();
  const accepted = w.accept(true);
  expect(accepted.activeChat?.worktree).toBe(w.tree);
  expect(() => w.authority.reserve(w.grant)).toThrow();
  expect(w.authority.status(w.ref.id)).toBeUndefined();
  w.db.close();
  expect(() => w.restart().reserve(w.grant)).toThrow();
  expect(() => inspectRemoteCheckout({ role: "hub", machine: "hub", worktree: w.tree, idea: w.idea,
    revision: w.grant.task.revision, generation: 1, transferId: w.grant.task.transferId, root: "/missing",
    repository: "/missing", checkout: { machine: "hub", path: "/missing/test" } }, accepted)).toThrow(/chat/);
});

it("holds the exact worktree through reservation, claim, start, loss of the runner and restart", () => {
  const w = fixture();
  w.accept(false);
  expect(w.authority.reserve(w.grant)).toBe("reserved");
  expect(w.bind).toThrow(/dispatch/);
  w.authority.exchange(w.token, { op: "claim", seq: 2, ...w.ref });
  expect(w.bind).toThrow(/dispatch/);
  w.authority.exchange(w.token, { op: "begin", seq: 3, ...w.ref });
  expect(w.bind).toThrow(/dispatch/);
  w.authority.revoke(w.runner);
  w.db.close();
  expect(w.bind).toThrow(/dispatch/);
  const other = randomUUID();
  relayOwnerCommand(w.operator, ["register", other, w.idea, "hub"]);
  // A different checkout can have its own chat even in this idea.
  const chat = relayOwnerCommand(w.operator, ["bind", other, "0", "hub", "codex-app:other"]);
  expect(chat.activeChat?.worktree).toBe(other);
  const restarted = w.restart();
  expect(restarted.status(w.ref.id)?.state).toBe("uncertain");
  expect(() => restarted.resolve(w.ref.id, w.digest, "cancel-before-claim")).toThrow();
  expect(w.own("status")).toMatchObject({ dispatchHeld: true });
  restarted.resolve(w.ref.id, w.digest, "confirmed-stopped");
  expect(w.own("status")).not.toHaveProperty("dispatchHeld");
});

it("prevents a late chat binding to a started worker until confirmed stopped", () => {
  const w = fixture();
  w.accept(false);
  w.authority.reserve(w.grant);
  w.authority.exchange(w.token, { op: "claim", seq: 2, ...w.ref });
  w.authority.exchange(w.token, { op: "begin", seq: 3, ...w.ref });
  w.authority.exchange(w.token, { op: "report", seq: 4, ...w.ref, outcome: { result: "started",
    session: { ...w.runner, pane: "w1:p1", session: "synthetic", provider: "codex" } } });
  expect(w.bind).toThrow(/dispatch/);
  w.authority.resolve(w.ref.id, w.digest, "confirmed-stopped");
  expect(w.bind().activeChat?.worktree).toBe(w.tree);
});

it.each(["claim", "begin"])("rechecks a legacy conflicting reservation before %s", (step) => {
  const w = fixture(true);
  w.accept(true);
  w.authority.reserve(w.grant);
  if (step === "begin") w.authority.exchange(w.token, { op: "claim", seq: 2, ...w.ref });
  const restored = w.restart();
  const result = restored.exchange(w.token, { op: step, seq: 3, ...w.ref });
  expect(result).toMatchObject(step === "claim" ? { grant: null } : { begin: null });
  expect(restored.status(w.ref.id)?.state).toBe("cancelled");
  expect(w.own("status").writableMachine).toBe("hub");
});

it("withholds departure on legacy overlaps, then restores the original binding after reconciliation", () => {
  const w = fixture(true);
  w.accept(true);
  w.authority.reserve(w.grant);
  const store = new HubStore(join(w.dir, "devices.db"), { relayFile: w.file });
  cleanup.push(() => store.close());
  store.poll(store.enroll("laptop"), [], [], () => false);
  const run = () => spawnSync(process.execPath, ["scripts/check-relay-chat.ts", w.idea, "hub", "laptop"],
    { env: { HOME: w.home }, encoding: "utf8", timeout: 5000 });
  const preview = run();
  expect(preview.status).toBe(1);
  expect(JSON.parse(preview.stdout).blockers).toContain("dispatch-conflict");
  const status = execFileSync(process.execPath, ["scripts/hub-relay-owner.ts", "status", w.tree],
    { env: { HOME: w.home }, encoding: "utf8", timeout: 5000 });
  expect(JSON.parse(status)).toMatchObject({ dispatchHeld: true, writableMachine: null });
  expect(() => w.own("begin", randomUUID(), "1", "hub", "laptop", join(w.dir, "snapshot"))).toThrow(/dispatch/);
  w.authority.resolve(w.ref.id, w.digest, "cancel-before-claim");
  expect(run().status).toBe(0);
  expect(w.own("status").activeChat?.pane).toBe("codex-app:target");
});

it("enforces exclusion on another connection using the older reservation and binding paths", () => {
  const chat = fixture(true);
  chat.accept(true);
  chat.restart();
  expect(() => chat.authority.reserve(chat.grant)).toThrow(/active relay chat/);
  const worker = fixture();
  worker.accept(false);
  worker.authority.reserve(worker.grant);
  worker.db.close();
  expect(() => worker.operator.prepare("INSERT INTO relay_chat_links(idea,worktree,machine,pane,binding) VALUES(?,?,?,?,?)")
    .run(worker.idea, worker.tree, "hub", "codex-app:late", randomUUID())).toThrow(/dispatch/);
  expect(worker.own("status").activeChat).toBeNull();
});

it("supports committed transfer retries while a code-only worker holds the checkout", () => {
  const w = fixture();
  w.accept(false);
  w.authority.reserve(w.grant);
  const accepted = w.accept(false);
  expect(accepted).toMatchObject({ generation: 1, dispatchHeld: true, activeChat: null });
  expect(w.authority.reserve(w.grant)).toBe("reserved");
  w.authority.resolve(w.ref.id, w.digest, "cancel-before-claim");
  expect(w.bind().activeChat?.worktree).toBe(w.tree);
});

it("holds a previously claimed start on an older authority until operator reconciliation", () => {
  const w = fixture(true);
  w.accept(true);
  w.authority.reserve(w.grant);
  w.authority.exchange(w.token, { op: "claim", seq: 2, ...w.ref });
  const upgraded = w.restart();
  expect(() => w.authority.exchange(w.token, { op: "begin", seq: 3, ...w.ref })).toThrow(/active relay chat/);
  expect(upgraded.status(w.ref.id)?.state).toBe("claimed");
  expect(w.own("status").writableMachine).toBeNull();
  upgraded.resolve(w.ref.id, w.digest, "confirmed-stopped");
  expect(w.own("status").writableMachine).toBe("hub");
});

it("allows the worker on a different worktree of the same idea", () => {
  const w = fixture();
  const other = randomUUID();
  relayOwnerCommand(w.operator, ["register", other, w.idea, "laptop"]);
  relayOwnerCommand(w.operator, ["bind", other, "0", "laptop", "codex-app:other"]);
  expect(w.accept(false).activeChat?.worktree).toBe(other);
  expect(w.authority.reserve(w.grant)).toBe("reserved");
});

it("refuses acceptance and cancellation during a legacy pending overlap", () => {
  const w = fixture(true);
  w.own("begin", w.ref.id, "0", "laptop", "hub", join(w.dir, "snapshot"));
  w.authority.reserve(w.grant);
  expect(() => w.own("accept", w.ref.id, "hub", join(w.dir, "receipt"))).toThrow(/dispatch/);
  expect(() => w.own("cancel", w.ref.id, "laptop")).toThrow(/dispatch/);
  expect(w.own("status")).toMatchObject({ generation: 0, writableMachine: null });
  w.authority.resolve(w.ref.id, w.digest, "cancel-before-claim");
  expect(w.own("cancel", w.ref.id, "laptop").writableMachine).toBe("laptop");
});
