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
