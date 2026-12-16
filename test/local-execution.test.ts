import { fixture } from "./idleWorkerFixture.ts";
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DispatchCoordinator, type DispatchSlot } from "../server/dispatch.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { LocalExecution } from "../server/dispatch/localExecution.ts";

function nextJob(local: LocalExecution, input: Awaited<ReturnType<Parameters<LocalExecution["dispatchNext"]>[1]>>) {
  return local.dispatchNext(input.workstreamId, async () => input);
}
const codexReport = (id: string) => "• AM-RESULT " + id + " OK\n  tested\n  AM-END\n›";
const dirs: string[] = [];
const stores = new Set<ExecutionStore>();
afterEach(() => {
  for (const db of stores) db.close();
  stores.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});
function disk() {
  const dir = mkdtempSync(join(tmpdir(), "local-execution-"));
  dirs.push(dir);
  return join(dir, "local.sqlite");
}
const request = { idea: "I", label: "job", brief: "Read the fixture", kind: "claude" };
const owner = { agent: "idea-agent", workstream: "W", generation: 1, scope: ideaScope("I") };
const usage = [{ provider: "claude" as const, headroom: 55, plan: null, windows: [], updatedAt: 1, stale: false, note: null }];
const report = (id: string, result = "tested", status = "OK") => "⏺ AM-RESULT " + id + " " + status + "\n  " + result + "\n  AM-END\n❯";
const idle: DispatchSlot = { agentId: "a", sessionId: "s", pane: "p", kind: "claude", state: "idle", turnEnded: true, idleSince: 10,
  lastTask: { idea: "I", label: "job" } };

function harness(path = ":memory:") {
  const binding = { value: owner };
  const db = new ExecutionStore(path, { now: () => 1, deliveryTarget: (workstream, scope) => ({ ...binding.value, workstream, scope }) });
  stores.add(db);
  const splitWorkerPane = vi.fn(async () => "p");
  const startInPane = vi.fn(async () => ({ paneId: "p", agentId: "a", sessionId: "s" }));
  const prompt = vi.fn(async (_pane: string, _text: string) => {});
  const assign = vi.fn(async () => {});
  const coordinator = new DispatchCoordinator({ splitWorkerPane, startInPane, prompt, assign });
  const permits = vi.fn(() => true);
  const verified = { machine: "machine", pane: "p", provider: "claude" as const, accountKey: null };
  const verify = vi.fn(async (): Promise<typeof verified | null> => verified);
  const local = new LocalExecution(db, coordinator, { permits, verify });
  const dispatch = (slots: DispatchSlot[] = []) => nextJob(local, { slots, workstreamId: "W", now: 2, usage, cap: 1 });
  const submit = (key: string) => local.submit(owner, key, request);
  const close = () => { db.close(); stores.delete(db); };
  return { db, binding, verified, coordinator, local, submit, dispatch, permits, verify, assign, startInPane, prompt, splitWorkerPane, close };
}

it("persists FIFO without adding a second queue, even for equal timestamps", async () => {
  const path = disk();
  const a = harness(path);
  const first = a.submit("z");
  const second = a.submit("a");
  expect(a.submit("z")).toEqual(first);
  expect(() => a.local.submit(owner, "z", { ...request, brief: "different" })).toThrow();
  await expect(a.dispatch([{ ...idle, state: "working" }])).rejects.toMatchObject({ code: "local_deferred" });
  expect(a.coordinator.queue.size()).toBe(0);
  a.close();
  const b = harness(path);
  expect(b.db.openAttempts("W").map(a => a.attemptId)).toEqual([first.attemptId, second.attemptId]);
  await b.dispatch();
  expect(b.prompt.mock.calls[0]?.[1]).toContain(first.attemptId);
  expect(b.db.getAttempt(first.attemptId)?.state).toBe("running");
  expect(b.local.cancel(owner, second.attemptId).state).toBe("abandoned");
  expect(() => b.local.cancel(owner, first.attemptId)).toThrow();
  expect(await b.dispatch()).toBeNull();
});

it("writes a durable start before sending, never repeats an uncertain send, recovers the original result", async () => {
  const path = disk();
  const h = harness(path);
  const { attemptId, taskId } = h.submit("a");
  h.prompt.mockImplementation(async () => {
    expect(h.db.getAttempt(attemptId)?.state).toBe("starting");
    throw Error("lost ack");
  });
  await expect(h.dispatch()).rejects.toThrow("lost ack");
  const worker = h.db.getAttempt(attemptId)!.worker!;
  expect(h.db.getAttempt(attemptId)?.state).toBe("unknown");
  h.close();
  const b = harness(path);
  expect(b.submit("a").state).toBe("unknown");
  expect(await b.dispatch()).toBeNull();
  b.submit("b");
  await expect(b.dispatch()).rejects.toThrow("missing worker");
  await expect(b.dispatch([idle])).rejects.toMatchObject({ code: "local_deferred" });
  expect(b.prompt).not.toHaveBeenCalled();
  expect(() => b.local.finish(attemptId, { ...worker, assignment: { ...worker.assignment!, generation: 2 } }, report(attemptId))).toThrow();
  expect(b.local.finish(attemptId, worker, report(attemptId))).toMatchObject({ kind: "recorded", afterUnknown: true });
  expect(b.local.finish(attemptId, worker, report(attemptId))).toMatchObject({ kind: "duplicate" });
  expect(b.local.finish(attemptId, worker, report(attemptId, "different"))).toMatchObject({ kind: "result-mismatch" });
  expect(b.db.receipts(taskId)).toHaveLength(1);
  b.close();
  const c = harness(path);
  expect(c.db.receipts(taskId)[0]).toMatchObject({ state: "pending", payload: { status: "succeeded", result: "tested" } });
});

it("uses one start across concurrent dispatch requests", async () => {
  const h = harness();
  h.submit("once");
  const results = await Promise.allSettled([h.dispatch(), h.dispatch()]);
  expect(results.filter(r => r.status === "fulfilled" && r.value?.status === "dispatched")).toHaveLength(1);
  expect(h.prompt).toHaveBeenCalledTimes(1);
  expect(h.splitWorkerPane).toHaveBeenCalledTimes(1);
});

it("does not drain a legacy queue from the durable path", async () => {
  const h = harness();
  h.coordinator.queue.enqueue("W", request, 1);
  h.submit("a");
  await expect(h.dispatch()).rejects.toMatchObject({ code: "legacy_queue" });
  expect(h.prompt).not.toHaveBeenCalled();
  expect(h.coordinator.queue.size()).toBe(1);
});

it.each(["mount", "owner", "cancel", "session"])("rechecks %s while the executor is waiting", async change => {
  const h = harness();
  const a = h.submit("key");
  h.verify.mockImplementationOnce(async () => {
    if (change === "mount") h.permits.mockReturnValue(false);
    if (change === "owner") h.binding.value = { ...owner, agent: "new" };
    if (change === "cancel") h.local.cancel(owner, a.attemptId);
    return change === "session" ? null : h.verified;
  });
  await expect(h.dispatch()).rejects.toMatchObject({ code: "local_execution_refused" });
  expect(h.prompt).not.toHaveBeenCalled();
  expect(h.db.getAttempt(a.attemptId)?.worker).toBeNull();
});

it("requires a fresh assignment generation for warm reuse", async () => {
  const h = harness();
  const a = h.submit("a");
  await h.dispatch();
  const worker = h.db.getAttempt(a.attemptId)!.worker!;
  h.local.finish(a.attemptId, worker, report(a.attemptId));
  const b = h.local.submit(owner, "b", { ...request, followUp: a.attemptId });
  await expect(nextJob(h.local, { slots: [idle], workstreamId: "W", usage, cap: 1, now: 11 }))
    .resolves.toMatchObject({ decision: { action: "reuse-chat" } });
  const current = h.db.getAttempt(b.attemptId)!.worker!;
  expect(current).toEqual({ ...worker, assignment: { ...worker.assignment!, generation: 2 } });
  expect(h.prompt.mock.calls[1]?.[1]).toContain(b.attemptId);
  expect(() => h.local.finish(b.attemptId, worker, report(b.attemptId))).toThrow();
  expect(h.local.finish(b.attemptId, current, report(a.attemptId))).toMatchObject({ kind: "unknown" });
  expect(h.local.finish(b.attemptId, current, report(b.attemptId, "cannot access", "FAILED")))
    .toMatchObject({ kind: "recorded", attempt: { state: "failed" } });
});

it("connects the execution store to the actual dispatch runtime, registry and worker pool", async () => {
  const w = fixture(1);
  const { db } = harness();
  const workstream = w.ws.id;
  const actor = { ...owner, workstream, scope: ideaScope(w.idea.id) };
  const local = new LocalExecution(db, w.runtime.coordinator, {
    permits: fence => fence.workstream === workstream && fence.agent === actor.agent,
    verify: async (_, agent, session, pane) => w.registry.liveByPane(pane)?.id === agent &&
      w.occupants.get(pane)?.agent_session?.value === session ? { machine: "machine", pane, provider: "claude", accountKey: null } : null,
  });
  const run = async () => nextJob(local, { workstreamId: workstream, workspaceName: w.ws.name,
    slots: await w.runtime.buildWorkstreamSlots(w.snapshot, workstream), now: w.snapshot.generatedAt,
    usage: w.snapshot.usage!, cap: 1 });
  const input = { ...request, idea: w.idea.id };
  const a = local.submit(actor, "a", input);
  const b = local.submit(actor, "b", input, "record-only");
  await expect(run()).resolves.toMatchObject({ status: "dispatched" });
  await w.refresh();
  const worker = db.getAttempt(a.attemptId)!.worker!;
  expect(w.promptAgent.mock.calls[0]![1]).toContain(a.attemptId);
  expect(worker.worker).toBe(w.snapshot.agents[0]!.id);
  await expect(run()).rejects.toMatchObject({ code: "local_deferred" });
  expect(w.runtime.queue.size()).toBe(0);
  w.occupants.get("p1")!.agent_status = "done";
  await w.refresh();
  const first = report(a.attemptId);
  local.finish(a.attemptId, worker, first);
  await w.runtime.onWorkerTurnEvents(w.snapshot, workstream, [
    { kind: "finished", agentId: worker.worker, ref: "p1", status: "done", label: input.label, idea: input.idea },
  ], w.snapshot.generatedAt, new Map([["p1", first]]));
  await expect(run()).rejects.toMatchObject({code:"local_deferred"});
  expect(w.resetPaneToShell).not.toHaveBeenCalled();
  w.occupants.delete("p1");
  await w.refresh();
  await expect(run()).resolves.toMatchObject({ status: "dispatched" });
  expect(w.promptAgent).toHaveBeenCalledTimes(2);
  expect(w.promptAgent.mock.calls[1]![1]).toContain(b.attemptId);
  expect(db.getAttempt(b.attemptId)?.state).toBe("running");
});

it("pins the account from the first Codex start even after queueing", async () => {
  const h = harness();
  const codex = { ...h.verified, provider: "codex" as const, accountKey: "primary" as const };
  let placement = { ...codex, accountKey: "primary" as "primary" | "second" };
  const local = new LocalExecution(h.db, h.coordinator, { permits: h.permits, verify: async () => placement });
  const input = { workstreamId: "W", now: 11, usage: [{ ...usage[0]!, provider: "codex" as const }], cap: 1 };
  const req = { ...request, kind: "codex" };
  const a = local.submit(owner, "first", req);
  await nextJob(local, { ...input, now: 1, slots: [] });
  const worker = h.db.getAttempt(a.attemptId)!.worker!;
  expect(worker.assignment).toMatchObject(codex);
  local.finish(a.attemptId, worker, codexReport(a.attemptId));
  const next = local.submit(owner, "next", { ...req, followUp: a.attemptId });
  const slot = { ...idle, kind: "codex", accountKey: "primary" as const };
  await expect(nextJob(local, { ...input, slots: [] })).rejects.toThrow("original Codex");
  placement = { ...codex, accountKey: "second" };
  await expect(nextJob(local, { ...input, slots: [slot] })).rejects.toThrow("secondary quota is fresh-only");
  expect(h.db.getAttempt(next.attemptId)?.state).toBe("queued");
  expect(h.prompt).toHaveBeenCalledTimes(1);
});

it("never reuses a secondary session and counts it until confirmed stopped", async () => {
  const h = harness();
  const verified = { ...h.verified, provider: "codex" as const, accountKey: "second" as const };
  const local = new LocalExecution(h.db, h.coordinator, { permits: h.permits, verify: async () => verified });
  const req = { ...request, kind: "codex" };
  const a = local.submit(owner, "a", req);
  await nextJob(local, { workstreamId: "W", now: 1, cap: 1, slots: [],
    usage: [{ ...usage[0]!, provider: "codex" as const }] });
  const worker = h.db.getAttempt(a.attemptId)!.worker!;
  expect(worker.assignment).toMatchObject(verified);
  local.finish(a.attemptId, worker, codexReport(a.attemptId));
  expect(() => local.submit(owner, "b", { ...req, followUp: a.attemptId })).toThrow("secondary sessions");
  expect(h.db.openAttempts("W")).toHaveLength(0);
  h.submit("c");
  const secondary = { ...idle, kind: "codex", accountKey: "second" };
  await expect(h.dispatch([secondary])).rejects.toMatchObject({ code: "local_deferred" });
  expect(h.prompt).toHaveBeenCalledTimes(1);
  expect(h.startInPane).toHaveBeenCalledTimes(1);
});

it("never reports an uncertain execution as running after late prompt acknowledgment", async () => {
  const h = harness();
  const { attemptId } = h.submit("a");
  h.prompt.mockImplementationOnce(async () => {
    h.db.markUnknown({ attemptId, reason: "identity lost" });
  });
  await expect(h.dispatch()).rejects.toThrow("prompt not confirmed");
  expect(h.db.getAttempt(attemptId)?.state).toBe("unknown");
  expect(await h.dispatch()).toBeNull();
  expect(h.prompt).toHaveBeenCalledTimes(1);
});

it("holds stale owner instructions while allowing eligible FIFO work and explicit same-Idea cancellation", async () => {
  const h = harness();
  const old = h.submit("stale");
  const next = { ...owner, generation: 2, agent: "new" };
  h.binding.value = next;
  const other = { ...next, scope: ideaScope("other") };
  const local = new LocalExecution(h.db, h.coordinator, { verify: h.verify, permits: who => who.generation === 2 });
  const eligible = local.submit(other, "current", { ...request, idea: "other" });
  await nextJob(local, { workstreamId: "W", cap: 1, slots: [], usage, now: 10 });
  expect(h.prompt.mock.calls[0]?.[1]).toContain(eligible.attemptId);
  expect(h.db.getAttempt(old.attemptId)?.state).toBe("queued");
  expect(() => local.cancel(owner, old.attemptId)).toThrow();
  expect(() => local.cancel(other, old.attemptId)).toThrow();
  expect(local.cancel(next, old.attemptId).state).toBe("abandoned");
  expect(h.prompt).toHaveBeenCalledOnce();
});

it.each(["signed-out", "under-floor", "changed-model"])("never disrupts the original Codex session for a %s continuation", async fault => {
  const h = harness();
  const primary = { ...h.verified, provider: "codex" as const, accountKey: "primary" as const };
  const local = new LocalExecution(h.db, h.coordinator, { permits: h.permits, verify: async () => primary });
  const codex = { ...usage[0]!, provider: "codex" as const };
  const first = local.submit(owner, "first", { ...request, kind: "codex" });
  await nextJob(local, { workstreamId: "W", slots: [], now: 1, cap: 1, usage: [codex] });
  local.finish(first.attemptId, h.db.getAttempt(first.attemptId)!.worker!, codexReport(first.attemptId));
  expect(() => local.submit(owner, "bad", { ...request, kind: "agy", followUp: first.attemptId })).toThrow();
  const follow = local.submit(owner, "follow", { ...request, kind: fault === "changed-model" ? "codex" : undefined, followUp: first.attemptId,
    ...(fault === "changed-model" ? { model: "different" } : {}) });
  const slot = { ...idle, kind: "codex", model: "original", accountKey: "primary" };
  const provider = fault === "signed-out" ? { ...codex, authError: "sign in" } :
    fault === "under-floor" ? { ...codex, headroom: 2 } : codex;
  await expect(nextJob(local, { workstreamId: "W", slots: [slot], cap: 1, now: 20,
    warmWindowMs: 100, usage: [provider, ...usage] })).rejects.toMatchObject({ code: "local_held" });
  expect(h.db.getAttempt(follow.attemptId)?.state).toBe("queued");
  expect(h.assign).toHaveBeenCalledOnce();
  expect(h.startInPane).toHaveBeenCalledOnce();
  expect(h.prompt).toHaveBeenCalledOnce();
});

it("keeps a missing Codex target queued and starts later eligible work", async () => {
  const h = harness();
  const local = new LocalExecution(h.db, h.coordinator, { permits: h.permits, verify: async (_owner,_id,_session,pane) =>
    ({ ...h.verified, pane, provider: "codex", accountKey: "primary" }) });
  const req = { ...request, kind: "codex" };
  const opts = { workstreamId: "W", now: 1, cap: 1, usage: [{ ...usage[0]!, provider: "codex" as const }], slots: [] };
  const first = local.submit(owner, "first", req);
  await nextJob(local, opts);
  local.finish(first.attemptId, h.db.getAttempt(first.attemptId)!.worker!, codexReport(first.attemptId));
  h.coordinator.reconcile("W", [idle]);
  const follow = local.submit(owner, "follow", { ...req, followUp: first.attemptId });
  const next = local.submit(owner, "other", req);
  h.splitWorkerPane.mockResolvedValueOnce("other");
  h.startInPane.mockResolvedValueOnce({paneId:"other",agentId:"b",sessionId:"b"});
  await nextJob(local, opts);
  expect(h.db.getAttempt(follow.attemptId)?.state).toBe("queued");
  expect(h.db.getAttempt(next.attemptId)?.state).toBe("running");
  expect(h.prompt).toHaveBeenCalledTimes(2);
});

it("does not assign or poison an untouched warm pane on cancellation during verification", async () => {
  const h = harness();
  const first = h.submit("first");
  await h.dispatch();
  h.local.finish(first.attemptId, h.db.getAttempt(first.attemptId)!.worker!, report(first.attemptId));
  const follow = h.local.submit(owner, "next", { ...request, followUp: first.attemptId });
  h.verify.mockImplementationOnce(async () => {
    h.local.cancel(owner, follow.attemptId);
    return h.verified;
  });
  await expect(h.dispatch([idle])).rejects.toThrow();
  expect(h.assign).toHaveBeenCalledOnce();
  expect(h.prompt).toHaveBeenCalledOnce();
  expect(h.coordinator.reservations("W")).toEqual([]);
});

it("restores unused capacity after a cancellation before split startup", async () => {
  const h = harness();
  const unused = vi.fn();
  const a = h.submit("first");
  const cancel = () => { h.local.cancel(owner, a.attemptId); };
  const coordinator = new DispatchCoordinator({
    splitWorkerPane: async () => { cancel(); return { paneId: "p", onUnusedShell: unused }; },
    verifyOccupant: async () => cancel(), startInPane: h.startInPane, assign: h.assign, prompt: h.prompt,
  });
  const local = new LocalExecution(h.db, coordinator, { permits: h.permits, verify: h.verify });
  await expect(nextJob(local, { workstreamId: "W", slots: [],
    now: 20, cap: 1, usage })).rejects.toThrow("left queue");
  expect(unused).toHaveBeenCalledTimes(1);
  expect(h.assign).not.toHaveBeenCalled();
  expect(h.startInPane).not.toHaveBeenCalled();
  expect(coordinator.reservations("W")).toEqual([]);
});

it("never offers an unbound Codex slot or a known secondary missing the live account field", async () => {
  const h = harness();
  const local = new LocalExecution(h.db, h.coordinator, { permits: h.permits, verify: async () =>
    ({ ...h.verified, provider: "codex", accountKey: "second" }) });
  const first = local.submit(owner, "a", { ...request, kind: "codex" });
  await nextJob(local, { workstreamId: "W", now: 1, cap: 1, slots: [],
    usage: [{ ...usage[0]!, provider: "codex" as const }] });
  local.finish(first.attemptId, h.db.getAttempt(first.attemptId)!.worker!, codexReport(first.attemptId));
  h.submit("b");
  for (const agentId of ["a", "no-record"]) {
    await expect(h.dispatch([{ ...idle, kind: "codex", agentId }])).rejects.toMatchObject({ code: "local_deferred" });
  }
  expect(h.startInPane).toHaveBeenCalledOnce();
  expect(h.prompt).toHaveBeenCalledOnce();
});

it("never prompts a replacement observed after registry assignment", async () => {
  const h = harness();
  const a = h.submit("a");
  h.verify.mockResolvedValueOnce(h.verified).mockResolvedValueOnce(null);
  await expect(h.dispatch()).rejects.toThrow("worker changed during assignment");
  expect(h.assign).toHaveBeenCalledOnce();
  expect(h.prompt).not.toHaveBeenCalled();
  expect(h.db.getAttempt(a.attemptId)?.state).toBe("unknown");
  expect(await h.dispatch()).toBeNull();
});

it("reads the pool and active attempts after an earlier dispatch releases the lock", async () => {
  const h = harness();
  const a = h.submit("first");
  h.submit("next");
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  h.startInPane.mockImplementationOnce(async () => {
    await gate;
    return { paneId: "p", agentId: "a", sessionId: "s" };
  });
  const first = h.dispatch();
  await vi.waitFor(() => expect(h.startInPane).toHaveBeenCalledOnce());
  const load = vi.fn(async () => ({ workstreamId:"W", usage, now:22, cap:1, slots:[idle] }));
  const second = h.local.dispatchNext("W", load);
  await Promise.resolve();
  expect(load).not.toHaveBeenCalled();
  unlock();
  await first;
  await expect(second).rejects.toMatchObject({code:"local_deferred"});
  expect(load).toHaveBeenCalledOnce();
  expect(h.db.getAttempt(a.attemptId)?.state).toBe("running");
  expect(h.startInPane).toHaveBeenCalledOnce();
  expect(h.prompt).toHaveBeenCalledOnce();
});

it("never turns an exclusion into an observed working edge, even with a live alias", async () => {
  const h = harness();
  h.submit("first");
  await h.dispatch();
  h.submit("next");
  const slots = [{...idle, idleSince:1}, {...idle, pane:"alias", agentId:"other"}];
  await expect(nextJob(h.local,{workstreamId:"W",slots,now:2,usage,cap:2}))
    .rejects.toMatchObject({code:"local_deferred"});
  expect(h.coordinator.reservations("W")[0]?.observedWorking).toBe(false);
  expect(slots.map(s=>s.state)).toEqual(["idle","idle"]);
  expect(h.startInPane).toHaveBeenCalledOnce();
});

it("counts an unverified Codex launch identified solely by launch arguments", async () => {
  const h = harness();
  h.submit("first");
  await expect(h.dispatch([{...idle,kind:null,launchArgs:["codex"]}]))
    .rejects.toMatchObject({code:"local_deferred"});
  expect(h.startInPane).not.toHaveBeenCalled();
});

it("waits when the previous task no longer owns the pane",async()=>{
  const h=harness();
  const first=h.submit("first");
  await h.dispatch();
  h.local.finish(first.attemptId,h.db.getAttempt(first.attemptId)!.worker!,report(first.attemptId));
  const follow=h.local.submit(owner,"follow",{...request,followUp:first.attemptId});
  await expect(h.dispatch([{...idle,sessionId:"other",lastTask:{idea:"other"}}])).rejects.toThrow("binding");
  expect(h.prompt).toHaveBeenCalledOnce();
  expect(h.db.getAttempt(follow.attemptId)?.state).toBe("queued");
});
