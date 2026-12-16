import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalAdmission } from "../server/dispatch/localAdmission.ts";
import { ExecutionStore, ideaScope, type Placement, type DeliveryTarget } from "../server/executionStore.ts";
import { IdeaRequests } from "../server/ideaRequests.ts";

const owner = { workstream: "ws", agent: "idea", generation: 1, scope: ideaScope("a") };
const next = { ...owner, agent: "replacement", generation: 2 };
const job = { idea: "a", label: "test", brief: "check" };
const binding: Placement = { machine: "here", pane: "p", provider: "codex", accountKey: "primary" };
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of [...cleanups].reverse()) cleanup();
  cleanups.length = 0;
});

function setup(file = ":memory:") {
  let live = owner;
  const permits = (o: DeliveryTarget) => live.agent === o.agent && live.generation === o.generation &&
    o.workstream === live.workstream && o.scope === live.scope;
  const verify = vi.fn(async (): Promise<Placement | null> => binding);
  const store = new ExecutionStore(file, { deliveryTarget: () => live });
  const close = () => { store.close(); cleanups.splice(cleanups.indexOf(close), 1); };
  cleanups.push(close);
  const local = new LocalAdmission(store, { permits, verify });
  const target = { agent: "worker", session: "s", pane: "p", provider: "codex" as const, text: "the assignment",
    assign: vi.fn(async (): Promise<void> => {}), send: vi.fn(async (_text: string): Promise<void> => {}) };
  const submit = (key = "k") => local.submit(owner, key, job).attemptId;
  const start = (id: string) => local.start("ws", id, target);
  return { store, local, target, submit, start, verify, replace: () => { live = next; }, close };
}

it("uses authenticated requests for scoped dispatch, status and cancellation without a second queue", async () => {
  vi.useFakeTimers();
  const { store, local } = setup();
  const turn = { id: "turn", status: "inProgress", items: [] as unknown[] };
  const reply = vi.fn(async (..._args: unknown[]) => true);
  const schedule = vi.fn();
  const api = new IdeaRequests({ store, local, reply, schedule, issue: vi.fn(),
    lookup: threadId => ({ ...owner, idea: "a", threadId }) }, async () => turn);
  async function operation(op: string) {
    const raw = JSON.stringify({ op, key: "task", ...(op === "dispatch" && { label: "first", brief: "check" }) });
    const result = await api.receive("test", "Bearer test", { thread: "thread", raw });
    if (result.status !== 202) throw Error();
    const cmd = "python3 -I -B ~/.agents/skills/agent-manager/idea_request.py '" + raw + "'";
    turn.items = [{ type: "commandExecution", id: "item", command: "/bin/zsh -lc " + JSON.stringify(cmd),
      source: "unifiedExecStartup", aggregatedOutput: result.marker + "\n", status: "completed", exitCode: 0,
      startedAtMs: Date.now() - 5000, completedAtMs: Date.now() }];
    await vi.advanceTimersByTimeAsync(105);
    await result.settled;
    return reply.mock.calls.at(-1)?.[1];
  }
  expect(await operation("dispatch")).toMatchObject({ state: "queued" });
  const [a] = store.openAttempts("ws");
  expect(await operation("dispatch")).toMatchObject({ attempt: a!.attemptId });
  expect(store.openAttempts("ws")).toHaveLength(1);
  expect(await operation("status")).toMatchObject({ state: "queued" });
  expect(await operation("cancel")).toMatchObject({ state: "abandoned" });
  expect(await operation("status")).toMatchObject({ state: "abandoned" });
  expect(schedule).toHaveBeenCalledTimes(3);
  expect(store.openAttempts("ws")).toHaveLength(0);
});

it("requires the exact owner and scope, preserving stale records for explicit replacement cancellation", () => {
  const h = setup();
  const id = h.submit();
  expect(h.local.queued("other", id)).toBeNull();
  expect(() => h.local.submit(owner, "k", { ...job, brief: "different" })).toThrow();
  expect(() => h.local.submit(owner, "k", { ...job, idea: "b" })).toThrow();
  expect(() => h.local.cancel({ ...owner, scope: ideaScope("b") }, id)).toThrow();
  h.replace();
  expect(h.local.queued("ws", id)).toBeNull();
  expect(() => h.submit()).toThrow();
  expect(() => h.local.cancel(owner, id)).toThrow();
  expect(h.local.cancel(next, id).state).toBe("abandoned");
  expect(h.store.openAttempts("ws")).toEqual([]);
});

it("commits the verified assignment before registry writes or a prompt and tolerates early results", async () => {
  const h = setup();
  const id = h.submit();
  h.target.assign.mockImplementationOnce(async () => {
    expect(h.store.getAttempt(id)).toMatchObject({ state: "starting",
      worker: { worker: "worker", session: "s", assignment: { ...binding, generation: 1 } } });
    expect(() => h.local.cancel(owner, id)).toThrow();
  });
  h.target.send.mockImplementationOnce(async text => {
    expect(text).toContain("AM-RESULT " + id);
    expect(h.target.assign).toHaveBeenCalledOnce();
    h.store.recordResult({ attemptId: id, worker: h.store.getAttempt(id)!.worker!,
      outcome: { status: "succeeded", result: "tested" } });
  });
  await h.start(id);
  expect(h.store.getAttempt(id)?.state).toBe("succeeded");
  await expect(h.start(id)).rejects.toThrow();
  expect(h.target.send).toHaveBeenCalledOnce();
});

it.each(["cancel", "replace", "invalid", "concurrent"])("revalidates after preflight %s", async fault => {
  const h = setup();
  const id = h.submit();
  h.verify.mockImplementationOnce(async () => {
    if (fault === "cancel") h.local.cancel(owner, id);
    if (fault === "replace") h.replace();
    if (fault === "concurrent") await h.start(id);
    if (fault === "invalid") return null;
    return binding;
  });
  await expect(h.start(id)).rejects.toThrow();
  expect(h.target.send).toHaveBeenCalledTimes(fault === "concurrent" ? 1 : 0);
  expect(h.target.assign).toHaveBeenCalledTimes(fault === "concurrent" ? 1 : 0);
});

it.each(["account", "pane", "owner", "machine", "assign", "send"])("holds a started attempt on %s uncertainty", async fault => {
  const h = setup();
  const id = h.submit();
  h.target.assign.mockImplementationOnce(async () => {
    if (fault === "assign") throw Error();
    if (fault === "owner") h.replace();
    if (fault === "account") h.verify.mockResolvedValueOnce({ ...binding, accountKey: "second" });
    if (fault === "pane") h.verify.mockResolvedValueOnce({ ...binding, pane: "p2" });
    if (fault === "machine") h.verify.mockResolvedValueOnce({ ...binding, machine: "away" });
  });
  h.target.send.mockRejectedValueOnce(Error());
  await expect(h.start(id)).rejects.toThrow();
  expect(h.store.getAttempt(id)?.state).toBe("unknown");
  await expect(h.start(id)).rejects.toThrow();
  expect(h.target.send).toHaveBeenCalledTimes(fault === "send" ? 1 : 0);
});

it.each(["primary", "second"] as const)("survives restart without replay and enforces %s continuation rules", async accountKey => {
  const home = mkdtempSync(join(tmpdir(), "admit-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "ledger.db");
  const first = setup(file);
  first.verify.mockResolvedValue({ ...binding, accountKey });
  const id = first.submit();
  await first.start(id);
  first.close();
  const h = setup(file);
  await expect(h.start(id)).rejects.toThrow();
  const worker = h.store.getAttempt(id)!.worker!;
  expect(worker.assignment?.accountKey).toBe(accountKey);
  const submit = () => h.local.submit(owner, "b", { ...job, followUp: id }).attemptId;
  expect(submit).toThrow();
  h.store.recordResult({ attemptId: id, worker, outcome: { status: "succeeded", result: "ready" } });
  if (accountKey === "second") { expect(submit).toThrow(); return; }
  const b = submit();
  for (const target of [{ session: "other" }, { agent: "other" }]) {
    await expect(h.local.start("ws", b, { ...h.target, ...target })).rejects.toThrow();
  }
  h.verify.mockResolvedValueOnce({ ...binding, accountKey: "second" });
  await expect(h.start(b)).rejects.toThrow();
  expect(h.target.send).not.toHaveBeenCalled();
  await h.start(b);
  expect(h.store.getAttempt(b)?.worker?.assignment?.generation).toBe(2);
});
