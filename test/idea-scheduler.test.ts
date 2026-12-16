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
  const access = { machine: "local", enabled, permits: () => true, account: vi.fn((): "primary" | "second" | null => null), live };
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
  async function restart() {
    await w.refresh();
    db.close();
    db = open();
    pool = scheduler();
    events = lifecycle();
    pool.restore(ws, w.snapshot, events);
  }
  function finish(id: string, pane = "p1") {
    w.occupants.get(pane)!.agent_status = "done";
    w.history.set(pane, "⏺ AM-RESULT " + id + " OK\nreport\nAM-END\n❯");
  }
  return { w, ws, access, owner, pool, queue, cancel: (id: string) => pool.local.cancel(owner,id), live, enabled, drain: () => pool.drain(ws), poll, restart, finish, send, blocked,
    errors, reads, dispatch, get: (id: string) => db.getAttempt(id)!, pending: () => db.pendingReceipts() };
}

it("starts available ordinary jobs concurrently up to the cap, then drains on verified quiet completion", async () => {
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
  h.w.screens.set("p1","──────\n❯ unsent draft\n──────");
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(first.attemptId).state).toBe("succeeded"));
  expect(h.get(third.attemptId).state).toBe("queued");
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  h.w.occupants.delete("p1");
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(third.attemptId).state).toBe("running"));
  expect(h.get(first.attemptId).result?.result).toBe("report");
  expect(h.send).not.toHaveBeenCalled();
  expect(h.errors).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(3);
});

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

it("recovers an already finished worker on the first healthy startup poll and never replays", async () => {
  const h = setup();
  const a = h.queue("a");
  await h.drain();
  h.finish(a.attemptId);
  await h.restart();
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
  expect(h.get(a.attemptId).state).toBe("succeeded");
  await h.restart();
  await h.poll();
  await h.poll();
  expect(h.reads).toHaveBeenCalledTimes(1);
  expect(h.errors).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(1);
});

it("keeps missing workers unknown and holds capacity across recovery", async () => {
  const h = setup();
  const a = h.queue("a");
  h.queue("b");
  await h.drain();
  h.w.occupants.delete("p1");
  await h.restart();
  expect(h.get(a.attemptId).state).toBe("unknown");
  await expect(h.drain()).rejects.toThrow("missing worker");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("passes blocked events through without treating approval as a final report", async () => {
  const h = setup();
  const a = h.queue("a");
  await h.drain();
  await h.poll();
  h.w.occupants.get("p1")!.agent_status = "blocked";
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.blocked).toHaveBeenCalledOnce());
  expect(h.get(a.attemptId).state).toBe("running");
  expect(h.reads).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

it.each(["draft", "duplicate", "replacement", "disabled"])("refuses input on %s before any prompt", async fault => {
  const h = setup();
  const a = h.queue("a");
  if (fault === "draft") {
    const draft = "──────\n❯ private unsent\n──────";
    h.w.herdr.readWorkerScreen.mockResolvedValue(draft);
    h.w.herdr.readWorkerScreenAnsi.mockResolvedValue(draft);
  }
  else h.live.mockImplementationOnce(async () => {
    const row = h.w.occupants.get("p1")!;
    if (fault === "disabled") h.enabled.mockReturnValue(false);
    if (fault === "replacement") return [{ ...row, agent_session: { value: "foreign" } }];
    if (fault === "duplicate") return [row, { ...row, pane_id: "p2" }];
    return [row];
  });
  await expect(h.drain()).rejects.toThrow();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
  expect(h.get(a.attemptId).state).toBe("queued");
});

it("does not release an unconfirmed send and accepts the verified later report on restart", async () => {
  const h = setup();
  h.w.promptAgent.mockRejectedValueOnce(new Error("lost ack"));
  const a = h.queue("a");
  await expect(h.drain()).rejects.toThrow("lost ack");
  expect(h.get(a.attemptId).state).toBe("unknown");
  h.finish(a.attemptId);
  await h.restart();
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledOnce());
  expect(h.get(a.attemptId).state).toBe("succeeded");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("requires a complete healthy snapshot for both admission and recovery", async () => {
  const h = setup();
  h.queue("a");
  h.w.snapshot.health = [];
  await expect(h.drain()).rejects.toThrow("pool is not available");
  await expect(h.restart()).rejects.toThrow("healthy");
  expect(h.w.startAgent).not.toHaveBeenCalled();
});

it("refuses to capture from a replaced session during the pane read", async () => {
  const h = setup();
  const a = h.queue("a");
  await h.drain();
  await h.poll();
  h.finish(a.attemptId);
  h.reads.mockImplementationOnce(async p => {
    h.w.occupants.get(p)!.agent_session = { value: "different" };
    return h.w.history.get(p)!;
  });
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(a.attemptId).state).toBe("unknown"));
  expect(h.pending()).toEqual([]);
  expect(h.send).not.toHaveBeenCalled();
});

it("never consumes a forged marker in a visible draft", async () => {
  const h = setup();
  const a = h.queue("a");
  await h.drain();
  await h.poll();
  h.finish(a.attemptId);
  h.w.history.set("p1", h.w.history.get("p1") + " unsent");
  await h.poll();
  await h.poll();
  await vi.waitFor(() => expect(h.get(a.attemptId).state).toBe("unknown"));
  expect(h.send).not.toHaveBeenCalled();
});

it("releases the actual runtime shell when cancellation arrives during pane allocation", async () => {
  const h = setup();
  const cancelled = h.queue("cancel");
  const list = h.w.herdr.listPanes;
  const spy = vi.spyOn(h.w.herdr,"listPanes").mockImplementationOnce(async () => {
    h.cancel(cancelled.attemptId);
    return list();
  });
  await expect(h.drain()).rejects.toThrow("left queue");
  spy.mockRestore();
  expect(h.w.startAgent).not.toHaveBeenCalled();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
  h.queue("replacement");
  expect(await h.drain()).toBe(1);
  expect(h.w.newPanes).toEqual(["p1"]);
});

it("rechecks the live worker after inspecting the composer", async () => {
  const h = setup();
  const a = h.queue("changed");
  h.w.herdr.readWorkerScreenAnsi.mockImplementationOnce(async pane => {
    h.w.occupants.get(pane)!.agent_session = { value: "different" };
    return h.w.screens.get(pane)!;
  });
  await expect(h.drain()).rejects.toThrow();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
  expect(h.get(a.attemptId).state).toBe("queued");
});

it("holds the new CLI after pre-assignment rejection until inventory proves exit",async()=>{
  const h=setup();
  h.queue("one");
  h.live.mockImplementationOnce(async()=>{
    h.w.screens.set("p1","──────\n❯ private draft\n──────");
    return [...h.w.occupants.values()];
  });
  await expect(h.drain()).rejects.toThrow();
  expect(h.w.startAgent).toHaveBeenCalledOnce();
  expect(h.w.runtime.coordinator.reservations(h.ws)).toMatchObject([{status:"failed_occupied",restorePhase:"unassigned"}]);
  await h.w.refresh();
  expect(await h.drain()).toBe(0);
  expect(h.w.startAgent).toHaveBeenCalledOnce();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
  h.w.occupants.clear();
  await h.w.refresh();
  expect(await h.drain()).toBe(1);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
  expect(h.w.startAgent.mock.calls.at(-1)?.[0]).toBe("p1");
});

it("holds a stopped live assignment without reading a replacement",async()=>{
  const h=setup();
  const a=h.queue("one");
  await h.drain();
  await h.poll();
  h.w.occupants.delete("p1");
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(a.attemptId).state).toBe("unknown"));
  expect(h.reads).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

it("refuses mounted pools and a snapshot changed while building slots",async()=>{
  const h=setup();
  vi.spyOn(h.w.runtime,"buildWorkstreamSlots").mockImplementationOnce(async()=>{
    h.w.snapshot.generatedAt++;
    return [];
  });
  await expect(h.w.runtime.localPool(h.ws)).rejects.toThrow("changed");
  Object.defineProperty(h.w.runtime,"sharedPool",{value:{}});
  await expect(h.w.runtime.localPool(h.ws)).rejects.toThrow("unmounted");
});

it.each(["primary","second","alias","revoked","raw-restart","raw-before","raw-after"])("checks Codex assignment and capture with %s evidence",async fault=>{
  const h=setup();
  h.w.snapshot.usage![0]!.provider="codex";
  h.access.account.mockReturnValue(fault==="second"?"second":"primary");
  const start=h.w.startAgent.getMockImplementation()!;
  h.w.startAgent.mockImplementation(async(pane,name,kind)=>{
    await start(pane,name,kind);
    const row=h.w.occupants.get(pane)!;
    row.agent_session={...row.agent_session!,source:"herdr:codex"};
    h.w.screens.set(pane,"› Ask Codex to do anything\n  gpt-5.4 high · ~/repo");
  });
  if(fault==="alias") h.live.mockImplementation(async()=>{
    const row=h.w.occupants.get("p1")!;
    return [row,{...row,pane_id:"alias"}];
  });
  const a=h.pool.local.submit(h.owner,"one",{idea:h.w.idea.id,label:"one",brief:"Check fixture",kind:"codex"});
  if(fault==="alias" || fault==="second"){
    await expect(h.drain()).rejects.toThrow();
    expect(h.w.promptAgent).not.toHaveBeenCalled();
    return;
  }
  expect(await h.drain()).toBe(1);
  await h.poll();
  if(fault==="revoked") h.access.account.mockReturnValue(null);
  const raw = () => { const row=h.w.occupants.get("p1")!; row.agent_session={value:row.agent_session!.value}; };
  if(fault==="raw-restart") { raw(); await h.restart(); expect(h.get(a.attemptId).state).toBe("unknown"); return; }
  if(fault==="raw-before") raw();
  if(fault==="raw-after") h.reads.mockImplementationOnce(async pane=>{raw();return h.w.history.get(pane)!;});
  h.finish(a.attemptId);
  h.w.history.set("p1","• AM-RESULT "+a.attemptId+" OK\n  report\n  AM-END\n›");
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(a.attemptId).state).toBe(fault==="primary"?"succeeded":"unknown"));
});

it.each(["snapshot","registry","missing"])("never uses a raw Codex session after %s identity loss",async fault=>{
  const h=setup();
  await h.w.idleWorkers(1);
  const a=h.w.snapshot.agents[0]!;
  const session=a.session!.id;
  a.kind="codex";
  a.session={id:session,product:"codex"};
  a.herdr!.agentSession=session;
  h.w.registry.getDatabase().prepare("UPDATE agents SET kind='codex', session_unknown=? WHERE id=?")
    .run(fault==="registry"?1:0,a.id);
  if (fault==="snapshot") a.sessionUnknown=true;
  if (fault==="missing") delete a.session;
  h.access.account.mockReturnValue("primary");
  const job=h.queue("wait");
  expect(await h.drain()).toBe(0);
  expect(h.access.account).not.toHaveBeenCalled();
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  expect(h.w.startAgent).not.toHaveBeenCalled();
  expect(h.get(job.attemptId).state).toBe("queued");
});

it("holds a running worker with a stale echoed session even below capacity",async()=>{
  const h=setup(2);
  h.queue("first");
  await h.drain();
  await h.poll();
  h.w.snapshot.agents[0]!.sessionUnknown=true;
  h.queue("next");
  await expect(h.drain()).rejects.toThrow("missing worker");
  expect(h.w.startAgent).toHaveBeenCalledOnce();
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("waits at capacity without resetting an idle worker from another task",async()=>{
  const h=setup();
  await h.w.idleWorkers(1);
  const job=h.queue("wait");
  expect(await h.drain()).toBe(0);
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
  expect(h.get(job.attemptId).state).toBe("queued");
});

it("cannot lose a submission between loop completion and promise cleanup",async()=>{
  const h=setup();
  const idle=h.drain();
  const wake=Promise.resolve().then(()=>{ h.queue("late"); return h.drain(); });
  expect(await idle).toBe(0);
  expect(await wake).toBe(1);
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("rejects duplicate pane IDs elsewhere in the live inventory",async()=>{
  const h=setup();
  h.queue("first");
  h.live.mockImplementationOnce(async()=>{
    const row=h.w.occupants.get("p1")!;
    const other={...row,pane_id:"other",agent_session:{value:"another"}};
    return [row,other,other];
  });
  await expect(h.drain()).rejects.toThrow();
  expect(h.w.promptAgent).not.toHaveBeenCalled();
});

it.each(["idle","changed","draft"])("only continues the verified same task in an empty composer (%s)",async scenario=>{
  const h=setup();
  const a=h.queue("one");
  await h.drain();
  await h.poll();
  h.finish(a.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(a.attemptId).state).toBe("succeeded"));
  const b=h.pool.local.submit(h.owner,"follow",{idea:h.w.idea.id,label:"follow",brief:"Continue",kind:"claude",followUp:a.attemptId});
  if(scenario==="changed") h.w.occupants.get("p1")!.agent_session={value:"other"};
  if(scenario==="draft") h.w.screens.set("p1","──────\n❯ unsent text\n──────");
  if(scenario==="idle") expect(await h.drain()).toBe(1);
  else await expect(h.drain()).rejects.toThrow();
  expect(h.w.startAgent).toHaveBeenCalledOnce();
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
  expect(h.w.promptAgent).toHaveBeenCalledTimes(scenario==="idle"?2:1);
  expect(h.get(b.attemptId).state).toBe(scenario==="idle"?"running":"queued");
});

it("waits if legacy dispatch gave the same worker another task in the same Idea",async()=>{
  const h=setup();
  const first=h.queue("one");
  await h.drain();
  await h.poll();
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(first.attemptId).state).toBe("succeeded"));
  const follow=h.pool.local.submit(h.owner,"follow",{idea:h.w.idea.id,label:"follow",brief:"Continue",kind:"claude",followUp:first.attemptId});
  const worker=h.get(first.attemptId).worker!.worker;
  h.w.registry.markDispatched(worker,h.ws,"one","Unrelated legacy assignment",h.w.snapshot.generatedAt);
  await expect(h.drain()).rejects.toThrow("worker not verified");
  expect(h.get(follow.attemptId).state).toBe("queued");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it("refuses a legacy reassignment that copies the visible task suffix",async()=>{
  const h=setup();
  const first=h.queue("one");
  await h.drain();
  await h.poll();
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(first.attemptId).state).toBe("succeeded"));
  const follow=h.pool.local.submit(h.owner,"follow",{idea:h.w.idea.id,label:"follow",brief:"Continue",kind:"claude",followUp:first.attemptId});
  const worker=h.get(first.attemptId).worker!.worker;
  const row=h.w.registry.dispatchedWorkers(h.ws).find(r=>r.agent_id===worker)!;
  h.w.registry.markDispatched(worker,h.ws,row.label,"Intervening job\n["+first.attemptId+"]",row.last_task_at);
  await expect(h.drain()).rejects.toThrow("worker not verified");
  expect(h.get(follow.attemptId).state).toBe("queued");
  expect(h.w.promptAgent).toHaveBeenCalledOnce();
});

it.each(["idle","draft","last-check"])("after 16 minutes a pinned continuation never blocks an ordinary job (%s)",async fault=>{
  const h=setup(2);
  const first=h.queue("first");
  await h.drain();
  await h.poll();
  h.finish(first.attemptId);
  await h.poll();
  await h.poll();
  await vi.waitFor(()=>expect(h.get(first.attemptId).state).toBe("succeeded"));
  h.w.advance(16*60_000);
  await h.w.refresh();
  const follow=h.pool.local.submit(h.owner,"follow",{idea:h.w.idea.id,label:"follow",brief:"Continue",kind:"claude",followUp:first.attemptId});
  const next=h.queue("ordinary");
  if(fault==="draft") h.w.screens.set("p1","──────\n❯ unsent\n──────");
  if(fault==="last-check"){
    let reads=0;
    h.live.mockImplementation(async()=>{
      const rows=[...h.w.occupants.values()];
      // The pool and first verification pass. Change only the last live read.
      if(++reads===5) return rows.map(row=>({...row,agent_status:"blocked" as const}));
      return rows;
    });
  }
  expect(await h.drain()).toBe(fault==="idle"?2:1);
  expect(h.get(follow.attemptId).state).toBe(fault==="idle"?"running":"queued");
  expect(h.get(next.attemptId).state).toBe("running");
  expect(h.w.promptAgent.mock.calls.at(-1)?.[0]).toBe("p2");
  expect(h.w.resetPaneToShell).not.toHaveBeenCalled();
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
