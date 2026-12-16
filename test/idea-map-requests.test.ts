import { afterEach, it, expect, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { ideaOwners, initializeIdeaPins, pinIdeaOwner } from "../server/ideaOwnership.ts";
import { ideaMapRequests, initializeMapReceipts, mapCommand } from "../server/ideaMapRequests.ts";
import { IdeaRequests } from "../server/ideaRequests.ts";
import { view } from "./helpers.ts";

const close: (() => void)[] = [];
afterEach(() => { close.splice(0).forEach(fn => fn()); vi.useRealTimers(); });
const proposal = { op: "propose-child", name: "Follow-up", description: "Explore a subtopic", why: "Separate", key: "p" };
const closure = { op: "propose-status", key: "c", status: "done", why: "Complete" };
const finding = { op: "record-finding", key: "f", text: "Tested" };
function setup() {
  const registry = new Registry(":memory:");
  const db = registry.getDatabase();
  initializeIdeaPins(db);
  initializeMapReceipts(db);
  const policy = { instance: "test", enabledLocal: () => true, primary: () => true };
  const views = ["main","owner","other"].map(k => view({ key: "codex-app:" + k, source: "codex-app", kind: "codex" }));
  const ids = [...registry.reconcile(views, 1, true).values()].map(v => v.id);
  const workstream = registry.createWorkstream("test", ids[0]).id;
  const idea = registry.addIdea(workstream, "Parent", "", "user", false).id;
  const agent = ids[1]!;
  registry.setAgentIdea(agent, idea, "user");
  const target = { workstream, idea, threadId: "owner", agent };
  const generation = pinIdeaOwner(db, policy, target);
  const binding = { ...target, generation };
  const owners = ideaOwners(db, policy);
  const store = new ExecutionStore(":memory:", { deliveryTarget: owners.target });
  close.push(() => { registry.close(); store.close(); });
  const map = ideaMapRequests(registry, store, owners);
  const command = (data: object) => ({ raw: JSON.stringify(data), binding, itemId: "i", turnId: "t" });
  const run = (data: object) => map.record(command(data));
  return { registry, idea, db, store, binding, owners, map, command, run, other: ids[2]!, policy };
}

it("records one pending child, leaves user decisions intact and conveys no child authority", () => {
  const h = setup();
  const receipt = h.run(proposal);
  expect(h.registry.getIdea(receipt.id)).toMatchObject({ parent_id: h.idea, pending: "new", proposed_by: h.binding.agent });
  expect(h.owners.target(h.binding.workstream, ideaScope(receipt.id))).toBeNull();
  expect(() => h.run({ ...proposal, name: "Different" })).toThrow();
  h.registry.resolveIdea(receipt.id, false);
  expect(h.run(proposal)).toMatchObject({ id: receipt.id, replayed: true });
  expect(h.registry.listIdeas()).toHaveLength(1);
});

it("refuses cross-node, author and status overrides", () => {
  for (const bad of [{ ...proposal, parent: "other" }, { ...closure, status: "open" },
    { ...finding, agent: "other" }, { ...finding, idea: "other" }, { ...finding, text: "a".repeat(501) },
    { ...proposal, key: null }, { ...closure, why: "" }]) expect(() => mapCommand(JSON.stringify(bad))).toThrow();
});

it("records findings once and rolls back both proposal and receipt after storage failure", () => {
  const h = setup();
  h.run(finding);
  h.run(finding);
  expect(h.registry.findings(h.idea)).toMatchObject([{ text: "Tested", by: h.binding.agent }]);
  h.db.exec("CREATE TRIGGER fail BEFORE INSERT ON local_map_receipts BEGIN SELECT RAISE(ABORT,'fault'); END");
  const map = ideaMapRequests(h.registry, h.store, ideaOwners(h.db,h.policy));
  expect(() => map.record(h.command(proposal))).toThrow("fault");
  expect(h.registry.listIdeas()).toHaveLength(1);
});

it("blocks closure with active work and limits the pending receipt to its exact command and pin", () => {
  const h = setup();
  const owner = h.owners.target(h.binding.workstream, ideaScope(h.idea))!;
  const { task } = h.store.submitLocalTask(owner, "worker", { completion: "individual" });
  const a = h.store.queueAttempt({ taskId: task.taskId, attemptKey: "initial" });
  if (a.kind !== "queued") throw Error();
  expect(() => h.run(closure)).toThrow();
  h.store.abandonAttempt({ attemptId: a.attempt.attemptId, reason: "cancelled" });
  h.run(closure);
  expect(h.owners.byThread("owner")).toBeNull();
  expect(h.map.pendingReceipt(h.command(closure))).toBe(true);
  expect(h.map.pendingReceipt(h.command({ ...closure, why: "changed" }))).toBe(false);
  expect(() => h.run(finding)).toThrow();
  h.registry.setAgentIdea(h.other, h.idea, "user");
  expect(h.map.pendingReceipt(h.command(closure))).toBe(false);
});

it("acknowledges a verified closure privately without reopening a suspended pin", async () => {
  vi.useFakeTimers();
  const h = setup();
  const turn = { id: "t", status: "inProgress", items: [] as unknown[] };
  const reply = vi.fn(async (_intent: unknown, _output: object, guard: () => boolean) => guard());
  const issue = vi.fn(), schedule = vi.fn();
  const api = new IdeaRequests({ store: h.store, map: h.map, lookup: h.owners.byThread,
    local: { submit: vi.fn(), cancel: vi.fn() }, schedule, issue, reply }, async () => turn);
  const raw = JSON.stringify(closure);
  const request = () => api.receive("fixture", "Bearer fixture", { thread: "owner", raw });
  const res = await request();
  if (res.status !== 202) throw Error();
  const cmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + raw + "'";
  turn.items = [{ type: "commandExecution", id: "item", source: "unifiedExecStartup",
    command: "/bin/zsh -lc " + JSON.stringify(cmd), aggregatedOutput: res.marker + "\n",
    status: "completed", exitCode: 0, startedAtMs: Date.now() - 100, completedAtMs: Date.now() }];
  await vi.advanceTimersByTimeAsync(105);
  await res.settled;
  expect(reply).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ recorded: "proposal" }), expect.any(Function));
  expect(issue).not.toHaveBeenCalled();
  expect(schedule).not.toHaveBeenCalled();
  expect((await request()).status).toBe(403);
  expect(h.registry.getIdea(h.idea)).toMatchObject({ pending: "done", status: "open" });
  h.registry.resolveIdea(h.idea, false);
  expect(h.run(closure).replayed).toBe(true);
  expect(h.registry.getIdea(h.idea)?.pending).toBeNull();
});
