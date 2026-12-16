import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fixture } from "./idleWorkerFixture.ts";
import { IdeaScheduler } from "../server/dispatch/ideaScheduler.ts";
import { ExecutionStore, ideaScope } from "../server/executionStore.ts";
import { WorkerLifecycle } from "../server/workerLifecycle.ts";
import { forwardResults } from "../server/resultRouting.ts";

const clean: Array<() => void> = [];
afterEach(() => { for (const fn of clean.splice(0)) fn(); });
function setup(cap = 1) {
  const w = fixture(cap);
  const dir = mkdtempSync(join(tmpdir(), "dispatch-"));
  const ws = w.ws.id;
  w.snapshot.workstreams![0]!.coordinatorId = null;
  w.snapshot.health = [{ source: "herdr", ok: true, count: 0, error: null },
    { source: "registry", ok: true, count: 0, error: null }];
  w.snapshot.ideas = [{ id: w.idea.id, name: "job", workstreamId: ws } as NonNullable<typeof w.snapshot.ideas>[number]];
  const owner = { workstream: ws, agent: "owner", generation: 1, scope: ideaScope(w.idea.id) };
  const live = vi.fn(async () => [...w.occupants.values()]);
  const enabled = vi.fn(() => true);
  const access = { retireCompleted: true, machine: "local", enabled, permits: () => true, account: vi.fn((): "primary" | "second" | null => null), live };
  const open = () => new ExecutionStore(join(dir, "jobs.db"), { deliveryTarget: () => owner, now: () => w.snapshot.generatedAt });
  let db = open();
  clean.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const scheduler = () => new IdeaScheduler(db, w.registry, w.runtime, access);
  let pool = scheduler();
  const queue = (key: string, quiet = false) => pool.local.submit(owner, key,
    { idea: w.idea.id, label: key, brief: "Check fixture", kind: "claude" }, quiet ? "record-only" : "individual");
  const send = vi.fn(async () => true);
  const errors = vi.fn();
  const reads = vi.fn(async (pane: string) => w.history.get(pane) ?? "");
  const blocked = vi.fn(async () => {});
  const dispatch = vi.fn<ConstructorParameters<typeof WorkerLifecycle>[0]["dispatch"]>(async (s, id, events, now, replies) => {
    await w.runtime.onWorkerTurnEvents(s, id, events, now, replies);
    await Promise.all([pool.drain(ws), forwardResults(db, ws, { current: () => owner, send })]);
  });
  const lifecycle = () => new WorkerLifecycle({
    current: () => w.snapshot, list: live, read: reads, error: errors, blocked, dispatch,
    publish: async () => {}, terminal: (s, id, event) => pool.terminal(s, id, event),
  });
  let events = lifecycle();
  async function poll() {
    w.advance(4100);
    await w.refresh();
    events.observe(w.snapshot, w.snapshot.generatedAt, [...w.occupants.values()]);
  }
  function finish(id: string, pane = "p1") {
    w.occupants.get(pane)!.agent_status = "done";
    w.history.set(pane, "⏺ AM-RESULT " + id + " OK\nreport\nAM-END\n❯");
  }
  return { w, ws, access, owner, pool, queue, cancel: (id: string) => pool.local.cancel(owner,id), live, enabled, drain: () => pool.drain(ws), poll, finish, send, blocked,
    errors, reads, dispatch, get: (id: string) => db.getAttempt(id)!, pending: () => db.pendingReceipts() };
}

it("returns only the completed slot when full and drains after refresh", async () => {
  const h = setup(2);
  const first = h.queue("first", true);
  h.queue("two");
  const third = h.queue("three");
  const run = h.drain();
  expect(h.drain()).toBe(run);
  expect(await run).toBe(2);
  expect(h.w.promptAgent).toHaveBeenCalledTimes(2);
  expect(h.get(third.attemptId).state).toBe("queued");
  await h.poll();
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(first.attemptId).state).toBe("succeeded"));
  expect(h.get(third.attemptId).state).toBe("queued");
  expect(h.w.resetPaneToShell).toHaveBeenCalledExactlyOnceWith("p1",expect.objectContaining({
    gracefulOnly:true, expectedSessionId:h.get(first.attemptId).worker!.session,
  }));
  expect(h.w.occupants.has("p1")).toBe(false);
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(third.attemptId).state).toBe("running"));
  expect(h.get(first.attemptId).result?.result).toBe("report");
  expect(h.send).not.toHaveBeenCalled();
  expect(h.errors).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(3);
});

it.each(["draft","follow","reassigned","changed"])("protects a finished slot under pressure (%s)", async scenario => {
  const h=setup();
  const a=h.queue("one");
  await h.drain();
  await h.poll();
  h.finish(a.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(a.attemptId).state).toBe("succeeded"));
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  const b=h.queue("fresh");
  if (scenario==="draft") h.w.screens.set("p1","──────\n❯ unsent text\n──────");
  if (scenario==="changed") h.w.occupants.get("p1")!.agent_session={value:"other"};
  if (scenario==="reassigned") h.w.registry.markDispatched(h.get(a.attemptId).worker!.worker,h.ws,"one","new",1234);
  if (scenario==="follow") h.pool.local.submit(h.owner,"again",{idea:h.w.idea.id,label:"one",brief:"Continue",kind:"claude",followUp:a.attemptId});
  expect(await h.drain()).toBe(scenario==="follow"?1:0);
  expect(h.get(b.attemptId).state).toBe("queued");
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(scenario==="follow"?2:1);
});

it.each(["match","wrong","missing"])("binds AGY to the prepared session before input (%s)",async mode=>{
  const h=setup();
  const prepareAgy=vi.fn(async()=>{
    if (mode==="missing") throw Error("offline");
    return mode==="match"?"session-101":"other";
  });
  const load=h.w.runtime.localPool.bind(h.w.runtime);
  vi.spyOn(h.w.runtime,"localPool").mockImplementation(async ws=>({...await load(ws),prepareAgy}));
  const task=h.pool.local.submit(h.owner,"check",{idea:h.w.idea.id,label:"check",brief:"Test",kind:"agy"});
  if(mode==="wrong") await expect(h.drain()).rejects.toThrow("could not verify");
  else expect(await h.drain()).toBe(mode==="match"?1:0);
  expect(prepareAgy).toHaveBeenCalledOnce();
  expect(h.w.startAgent).toHaveBeenCalledTimes(mode==="missing"?0:1);
  if(mode==="match") expect(h.w.startAgent).toHaveBeenCalledWith("p1",expect.anything(),"agy",
    expect.arrayContaining(["--conversation","session-101"]),undefined);
  expect(h.w.promptAgent).toHaveBeenCalledTimes(mode==="match"?1:0);
  expect(h.get(task.attemptId).state).toBe(mode==="match"?"running":"queued");
});
