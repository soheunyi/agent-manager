import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { ideaOwners, initializeIdeaPins, pinIdeaOwner, revokeIdeaOwner, type IdeaOwner } from "../server/ideaOwnership.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { prepareIdeaProof } from "../server/ideaCaller.ts";
import { view } from "./helpers.ts";

let dir: string;
let reg: Registry;
let owner: IdeaOwner;
let other: IdeaOwner;
let enabled: boolean;
let primary: boolean;
const db = () => reg.getDatabase();
const policy = {
  instance: "local",
  enabledLocal: (ws: string) => enabled && ws === owner.workstream,
  primary: (thread: string, agent: string) => primary && [owner, other].some(o => o.agent === agent && o.threadId === thread),
};
const registry = () => new Registry(join(dir, "test.db"));
function pin(o = owner) { return pinIdeaOwner(db(), policy, o); }
function link(o: IdeaOwner) { reg.setAgentIdea(o.agent, o.idea, "user", 10); }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pin-"));
  reg = registry();
  enabled = primary = true;
  const app = (name: string) => view({ key: "codex-app:" + name, source: "codex-app", kind: "codex" });
  const rows = reg.reconcile(["main", "first", "second"].map(app), 10, true);
  const ws = reg.createWorkstream("test", rows.get(app("main").key)!.id);
  const idea = reg.addIdea(ws.id, "Idea", "", "user", false);
  const record = (threadId: string) => ({ threadId, workstream: ws.id, idea: idea.id, agent: rows.get(app(threadId).key)!.id });
  owner = record("first");
  other = record("second");
  link(owner);
});
afterEach(() => {
  reg.close();
  rmSync(dir, { recursive: true, force: true });
});

it("keeps ordinary registry startup untouched and requires explicit enrollment of an existing link", () => {
  expect(() => ideaOwners(db(), policy)).toThrow("Missing");
  expect(db().prepare("SELECT 1 FROM sqlite_master WHERE name='idea_owner_pins'").get()).toBeUndefined();
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  expect(live.byThread(owner.threadId)).toBeNull();
  expect(() => pin(other)).toThrow("Unverified");
  expect(() => pin({ ...owner, idea: owner.workstream })).toThrow("Unverified");
  expect(() => pin({ ...owner, threadId: other.threadId })).toThrow("Unverified");
  expect(() => pin({ ...owner, workstream: "other" })).toThrow("Unverified");
  const generation = pin();
  expect(() => pin()).toThrow();
  expect(live.byThread(owner.threadId)).toEqual({ ...owner, generation });
  expect(live.target(owner.workstream, "root")).toBeNull();
  expect(live.target("other", ideaScope(owner.idea))).toBeNull();
  const child = reg.addIdea(owner.idea, "child", "", "user", false);
  expect(live.target(owner.workstream, ideaScope(child.id))).toBeNull();
  expect(live.byThread(other.threadId)).toBeNull();
});

it("preserves an exact pin across normal refreshes and restart, without transferring it to a different instance", () => {
  initializeIdeaPins(db());
  const generation = pin();
  link(owner);
  reg.reconcile([view({ key: "codex-app:first", source: "codex-app", kind: "codex" })], 20, true);
  reg.close();
  reg = registry();
  expect(ideaOwners(db(), policy).byThread(owner.threadId)).toEqual({ ...owner, generation });
  expect(ideaOwners(db(), { ...policy, instance: "other" }).byThread(owner.threadId)).toBeNull();
});

it("invalidates both a pending proof and a queued start across same-timestamp replacement and return", async () => {
  initializeIdeaPins(db());
  const generation = pin();
  const live = ideaOwners(db(), policy);
  const actor = live.target(owner.workstream, ideaScope(owner.idea))!;
  const store = new ExecutionStore(":memory:", { deliveryTarget: live.target });
  try {
    const { task } = store.submitLocalTask(actor, "a", { brief: "work" });
    const queued = store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
    if (queued.kind !== "queued") throw Error("not queued");
    const proof = await prepareIdeaProof(owner.threadId, '{"op":"status"}', live.byThread,
      async () => ({ id: "turn", status: "inProgress" }));
    link(other);
    expect(live.byThread(other.threadId)).toBeNull();
    link(owner);
    expect(live.byThread(owner.threadId)).toBeNull();
    expect(pin()).toBeGreaterThan(generation);
    expect(await proof.verify()).toBeNull();
    expect(live.permits(actor)).toBe(false);
    expect(store.beginStart({ attemptId: queued.attempt.attemptId, worker: { worker: "w", session: "s" },
      placement: { machine: "machine", pane: "p", provider: "agy", accountKey: null } })).toEqual({ kind: "stale-owner" });
    expect(store.getAttempt(queued.attempt.attemptId)?.state).toBe("queued");
  } finally { store.close(); }
});

it("refuses disabled, mounted or nonprimary chats at pin time and during use", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  enabled = false;
  expect(() => pin()).toThrow();
  enabled = true;
  primary = false;
  expect(() => pin()).toThrow();
  primary = true;
  pin();
  primary = false;
  expect(live.byThread(owner.threadId)).toBeNull();
  primary = true;
  enabled = false;
  expect(live.byThread(owner.threadId)).toBeNull();
});

it("ignores worker labels but refuses another user link and promotions to Main", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  reg.setAgentIdea(other.agent, owner.idea, "coordinator", 10, "worker");
  expect(live.byThread(owner.threadId)).not.toBeNull();
  expect(() => pin(other)).toThrow();
  db().prepare("UPDATE agent_ideas SET by='user' WHERE agent_id=?").run(other.agent);
  expect(live.byThread(owner.threadId)).toBeNull();
  expect(() => pin()).toThrow();
  reg.setAgentIdea(other.agent, null, "user", 10);
  expect(live.byThread(owner.threadId)).toBeNull();
  pin();
  reg.updateWorkstream(owner.workstream, { mainAgentId: owner.agent });
  expect(live.byThread(owner.threadId)).toBeNull();
  expect(() => pin()).toThrow();
});

it("refuses changes to the fences even after reopening", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  db().exec("DROP TRIGGER idea_pin_0");
  expect(live.byThread(owner.threadId)).toBeNull();
  expect(() => ideaOwners(db(), policy)).toThrow();
  expect(() => pin()).toThrow();
  expect(() => initializeIdeaPins(db())).toThrow();
});

it("preserves authority on rolled-back changes, revokes permanently on committed thread removal", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  const generation = pin();
  db().exec("BEGIN IMMEDIATE");
  reg.removeThread(owner.workstream, owner.agent);
  db().exec("ROLLBACK");
  expect(live.byThread(owner.threadId)?.generation).toBe(generation);
  reg.removeThread(owner.workstream, owner.agent);
  reg.addThread(owner.workstream, owner.agent, 10);
  expect(live.byThread(owner.threadId)).toBeNull();
  expect(pin()).toBeGreaterThan(generation);
});

it("revokes only the pinned owner, never an identically relinked replacement", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  const generation = pin();
  expect(revokeIdeaOwner(db(), "foreign", owner, generation)).toBe(false);
  expect(revokeIdeaOwner(db(), policy.instance, owner, generation)).toBe(true);
  const next = pin();
  expect(revokeIdeaOwner(db(), policy.instance, owner, generation)).toBe(false);
  expect(live.byThread(owner.threadId)?.generation).toBe(next);
});

it("does not allow SQLite replacement to silently preserve the generation", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  db().prepare("INSERT OR REPLACE INTO workstream_threads SELECT * FROM workstream_threads WHERE agent_id=?")
    .run(owner.agent);
  expect(live.byThread(owner.threadId)).toBeNull();
});

it("preserves open/active and rejected proposals, permanently revokes accepted closure", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  const generation = pin();
  for (const status of ["active", "open"]) {
    reg.updateIdea(owner.idea, { status });
    expect(live.byThread(owner.threadId)?.generation).toBe(generation);
  }
  reg.proposeIdeaStatus(owner.idea, "done", owner.agent);
  expect(live.byThread(owner.threadId)).toBeNull();
  reg.resolveIdea(owner.idea, false);
  expect(live.byThread(owner.threadId)?.generation).toBe(generation);
  reg.proposeIdeaStatus(owner.idea, "done", owner.agent);
  reg.resolveIdea(owner.idea, true);
  reg.proposeIdeaStatus(owner.idea, "open", owner.agent);
  expect(live.byThread(owner.threadId)).toBeNull();
  expect(pin()).toBeGreaterThan(generation);
});

it.each(["done", "dropped"])("never revives a proof, queued attempt or delivery grant after %s", async status => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  const generation = pin();
  const actor = live.target(owner.workstream, ideaScope(owner.idea))!;
  const store = new ExecutionStore(":memory:", { deliveryTarget: live.target });
  try {
    const queue = (key: string) => {
      const { task } = store.submitLocalTask(actor, key, { brief: "check" });
      const a = store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
      if (a.kind !== "queued") throw Error();
      return a.attempt.attemptId;
    };
    const input = { worker: { worker: "worker", session: "session" },
      placement: { machine: "local", pane: "p", provider: "agy", accountKey: null } } as const;
    const attemptId = queue("finished");
    const started = store.beginStart({ ...input, attemptId });
    if (started.kind !== "started") throw Error();
    const result = store.recordResult({ attemptId, worker: started.attempt.worker!,
      outcome: { status: "succeeded", result: "done" } });
    if (result.kind !== "recorded") throw Error();
    const id = result.receipt.receiptId;
    const queued = queue("second");
    let calls = 0;
    const proof = await prepareIdeaProof(owner.threadId, '{"op":"status"}', live.byThread, async () => {
      calls++;
      return { id: "turn", status: "inProgress" };
    });
    reg.updateIdea(owner.idea, { status }, 10);
    expect(store.claimReceipt(id, actor).kind).toBe("unavailable");
    reg.updateIdea(owner.idea, { status: "open" }, 10);
    expect(live.byThread(owner.threadId)).toBeNull();
    expect(pin()).toBeGreaterThan(generation);
    expect(await proof.verify()).toBeNull();
    expect(calls).toBe(1);
    expect(store.beginStart({ ...input, attemptId: queued }).kind).toBe("stale-owner");
    expect(store.claimReceipt(id, actor).kind).toBe("unavailable");
    const next = live.target(owner.workstream, actor.scope)!;
    expect(store.claimReceipt(id, next).kind).toBe("claimed");
  } finally { store.close(); }
});

it("rejects normal coordinator promotion and revokes a pin on a direct promotion", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  expect(() => reg.setCoordinator(owner.workstream, owner.agent)).toThrow();
  expect(live.byThread(owner.threadId)).not.toBeNull();
  db().prepare("UPDATE workstreams SET coordinator_id=? WHERE id=?").run(owner.agent, owner.workstream);
  reg.setCoordinator(owner.workstream, null);
  expect(live.byThread(owner.threadId)).toBeNull();
});

it("worker insertion immediately invalidates a pin", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  reg.markDispatched(owner.agent, owner.workstream, "worker", "job");
  db().prepare("DELETE FROM dispatch_workers WHERE agent_id=?").run(owner.agent);
  expect(live.byThread(owner.threadId)).toBeNull();
});

it.each(["ended_at", "role", "parent_id"])("revokes even after %s is restored", column => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  const change = db().prepare("UPDATE agents SET " + column + "=? WHERE id=?");
  change.run(column === "ended_at" ? 10 : column === "role" ? "executor" : other.agent, owner.agent);
  change.run(column === "role" ? "unassigned" : null, owner.agent);
  expect(live.byThread(owner.threadId)).toBeNull();
});

it("rejects an identity restored after a workstream ID change or new Idea approval", () => {
  initializeIdeaPins(db());
  const live = ideaOwners(db(), policy);
  pin();
  const swap = db().prepare("UPDATE workstreams SET id=? WHERE id=?");
  swap.run("temporary", owner.workstream);
  swap.run(owner.workstream, "temporary");
  expect(live.byThread(owner.threadId)).toBeNull();
  pin();
  db().prepare("UPDATE ideas SET pending='new' WHERE id=?").run(owner.idea);
  reg.resolveIdea(owner.idea, true);
  expect(live.byThread(owner.threadId)).toBeNull();
});
