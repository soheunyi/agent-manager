import { readFileSync } from "node:fs";
import { createDispatchRuntime } from "../server/dispatch.ts";
import { expect, it, vi } from "vitest";
import { WorkerLifecycle, type WorkerLifecycleIO } from "../server/workerLifecycle.ts";
import { idleNoticeEvents, noticeText, SETTLE_MS } from "../server/health.ts";
import type { AgentStatus, Snapshot } from "../shared/types.ts";
import type { HerdrAgent } from "../server/herdr.ts";
import { herdrView } from "./helpers.ts";
import { fixture } from "./idleWorkerFixture.ts";

function setup(coordinatorId: string | null = "coord") {
  const ws = { id: "ws", name: "Agent Manager", mainId: null, threadIds: [], coordinatorId };
  const worker = (id: string, status: AgentStatus, label = "ordinary") => ({
    ...herdrView(id, "claude", id), id, session: { product: "claude", id }, ideaId: ws.id, ideaLabel: label, status,
  });
  const snap: Snapshot = { agents: [], workstreams: [ws], generatedAt: 0, health: [] };
  const live = (id: string): HerdrAgent => ({ pane_id: id, agent: "claude", agent_session: { value: id },
    agent_status: "done", workspace_id: "workspace", tab_id: "workers", focused: false });
  const io = {
    current: () => snap,
    list: vi.fn(async () => snap.agents.map(a => live(a.id))),
    read: vi.fn(async (pane: string) => "⏺ Result " + pane),
    dispatch: vi.fn<WorkerLifecycleIO["dispatch"]>(async () => {}),
    publish: vi.fn<WorkerLifecycleIO["publish"]>(async () => {}),
    blocked: vi.fn<WorkerLifecycleIO["blocked"]>(async () => {}),
    error: vi.fn(),
  };
  const lifecycle = new WorkerLifecycle(io);
  const observe = (now: number, ...agents: Snapshot["agents"]) => {
    snap.agents = agents;
    return lifecycle.observe(snap, now);
  };
  return { ws, io, lifecycle, observe, worker, live, snap };
}

it.each([null, "missing", "stopped", "rotating"])("runs bookkeeping once without delivery (%s)", async id => {
  const { io, observe, worker, lifecycle, ws } = setup(id);
  const agents = (done: boolean) => [
    worker("a", done ? "done" : "working"),
    worker("b", done ? "idle" : "working", "review-pr-8-ticket"),
    worker("c", done ? "blocked" : "working"),
  ];
  observe(0, ...agents(false));
  observe(1, ...agents(true));
  const fresh = observe(SETTLE_MS + 1, ...agents(true));
  const coordinator = id === "stopped" || id === "rotating"
    ? [worker(id, id === "stopped" ? "stopped" : "working")] : [];
  const batch = idleNoticeEvents(new Map(), fresh, coordinator, [ws], 5000);
  const notify = vi.fn(async () => {});
  lifecycle.notify(batch.ready, batch.held, 5000, () => id === "rotating", notify);
  expect(notify).not.toHaveBeenCalled();
  if (id === "rotating") expect(batch.held.get(ws.id)?.events).toEqual(fresh.get(ws.id));
  expect(io.blocked).toHaveBeenCalledTimes(1);
  expect(io.publish.mock.calls.filter(([, e]) => e.label === "review-pr-8-ticket")).toHaveLength(1);
  const events = fresh.get(ws.id)!;
  expect(events.map(e => e.kind)).toEqual(["finished", "finished", "blocked"]);
  await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledTimes(1));
  expect(io.dispatch.mock.calls[0]![4].get("a")).toBe("⏺ Result a");
  expect(observe(9000, ...agents(true)).size).toBe(0);
  await lifecycle.repliesFor(events);
  expect(io.read).toHaveBeenCalledTimes(2);
  expect(io.dispatch).toHaveBeenCalledTimes(1);
});

it("retains separate results through same-pane reuse and a failed notification", async () => {
  const { io, observe, worker, lifecycle, ws } = setup();
  const finish = async (at: number, label: string) => {
    lifecycle.assigned("a");
    observe(at, worker("a", "working", label));
    observe(at + 1, worker("a", "done", label));
    io.read.mockResolvedValueOnce("⏺ Finished " + label);
    const fresh = observe(at + SETTLE_MS + 1, worker("a", "done", label));
    await lifecycle.repliesFor(fresh.get(ws.id)!);
    return fresh;
  };
  const held = idleNoticeEvents(new Map(), await finish(0, "first"), [worker("coord", "working")], [ws], 5000);
  const ready = idleNoticeEvents(held.held, await finish(6000, "second"), [worker("coord", "idle")], [ws], 11000);
  const events = ready.ready.get(ws.id)!;
  const text = noticeText(events, await lifecycle.repliesFor(events));
  expect(text).toMatch(/first[\s\S]*Finished first[\s\S]*second[\s\S]*Finished second/);
  const notify = vi.fn().mockRejectedValue(new Error("not sent"));
  lifecycle.notify(ready.ready, ready.held, 11000, () => false, notify);
  await vi.waitFor(() => expect(io.error).toHaveBeenCalledWith("worker notice", expect.any(Error)));
  expect(io.dispatch).toHaveBeenCalledTimes(2);
  expect(io.read).toHaveBeenCalledTimes(2);
});

it.each(["before", "during", "new assignment", "duplicate", "unknown", "failed read", "new turn"])(
  "withholds unverifiable output and still drains (%s)", async reason => {
    const { io, observe, worker, live, lifecycle } = setup(null);
    const done = worker("a", "done");
    if (reason === "unknown") done.sessionUnknown = true;
    if (reason === "before") io.list.mockResolvedValue([]);
    if (reason === "during") io.list.mockResolvedValueOnce([live("a")]).mockResolvedValueOnce([]);
    if (reason === "new turn") io.list.mockResolvedValueOnce([live("a")])
      .mockResolvedValueOnce([{ ...live("a"), completion_seq: 2 }]);
    if (reason === "failed read") io.read.mockRejectedValue(new Error("unavailable"));
    if (reason === "new assignment") io.read.mockImplementation(async () => {
      lifecycle.assigned("a");
      return "wrong result";
    });
    observe(0, worker("a", "working"));
    observe(1, done);
    const duplicate = { ...worker("other", "done"), session: done.session };
    const events = observe(5000, done, ...(reason === "duplicate" ? [duplicate] : [])).get("ws")!;
    expect((await lifecycle.repliesFor(events)).size).toBe(0);
    if (reason === "before" || reason === "unknown" || reason === "duplicate") expect(io.read).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledTimes(1));
    expect(io.dispatch.mock.calls[0]![4].size).toBe(0);
  },
);

it("releases a real dispatch slot and starts the queued task once with no coordinator registered", async () => {
  const w = fixture(1);
  await w.run("first");
  await w.refresh();
  expect(await w.run("next")).toMatchObject({ queued: true });
  w.snapshot.workstreams![0]!.coordinatorId = null;
  const snap = (): Snapshot => ({ ...w.snapshot, agents: w.snapshot.agents.map(a => ({ ...a, ideaId: w.ws.id })) });
  const drain = vi.fn<WorkerLifecycleIO["dispatch"]>((...args) => w.runtime.onWorkerTurnEvents(...args));
  const lifecycle = new WorkerLifecycle({
    current: snap, list: async () => [...w.occupants.values()], read: w.herdr.readAgent,
    dispatch: drain, publish: async () => {}, blocked: async () => {}, error: vi.fn(),
  });
  lifecycle.observe(snap(), 0);
  w.occupants.get("p1")!.agent_status = "done";
  await w.refresh();
  lifecycle.observe(snap(), 1);
  lifecycle.observe(snap(), 5000);
  lifecycle.observe(snap(), 6000);
  await vi.waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
  expect(await drain.mock.results[0]!.value).toMatchObject({ remaining: 0 });
  expect(w.promptAgent).toHaveBeenCalledTimes(2);
});

it("does not wait for delivery or replay a batch when the coordinator stops before flush", async () => {
  const { lifecycle, worker, observe, io, ws } = setup();
  observe(0, worker("a", "working"));
  observe(1, worker("a", "done"));
  const fresh = observe(5000, worker("a", "done"));
  const held = idleNoticeEvents(new Map(), fresh, [worker("coord", "working")], [ws], 5000);
  expect(held.held.size).toBe(1);
  await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledTimes(1));
  const next = idleNoticeEvents(held.held, observe(6000, worker("a", "done")), [], [ws], 6000);
  expect(next.ready.size).toBe(0);
  expect(io.dispatch).toHaveBeenCalledTimes(1);
});

it("drains a second transition while the first notification is in flight", async () => {
  const { lifecycle, worker, observe, io, ws } = setup();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(() => gate);
  const held = new Map();
  observe(0, worker("a", "working"));
  observe(1, worker("a", "done"));
  lifecycle.notify(observe(5000, worker("a", "done")), held, 5000, () => false, send);
  observe(6000, worker("a", "working"));
  observe(7000, worker("a", "done"));
  lifecycle.notify(observe(12000, worker("a", "done")), held, 12000, () => false, send);
  await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledTimes(2));
  expect(send).toHaveBeenCalledTimes(1);
  expect(held.get(ws.id).events).toHaveLength(1);
  release();
  await vi.waitFor(() => expect(lifecycle.isDelivering(ws.id)).toBe(false));
});

it.each(["done", "idle"] as const)("recognizes a first %s poll after a rapid assignment once", async status => {
  const { snap, lifecycle, worker, live, io } = setup(null);
  const a = worker("a", "idle");
  snap.agents = [a];
  const poll = (time: number, seq: number) => lifecycle.observe(snap, time,
    [{ ...live("a"), completion_seq: seq, agent_status: a.status as HerdrAgent["agent_status"] }]);
  poll(0, 7);
  lifecycle.assigned(a.id);
  lifecycle.beforePrompt(a, 1)();
  poll(2, 7);
  expect(poll(5000, 7).size).toBe(0);
  a.status = status;
  poll(5001, status === "idle" ? 8 : 7);
  expect(poll(10000, 8).get("ws")).toMatchObject([{ kind: "finished", finishedAt: 5001 }]);
  expect(poll(20000, 8).size).toBe(0);
  await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledTimes(1));
});

it("never replays historical completions or credits an unconfirmed prompt", () => {
  const { snap, lifecycle, worker, live } = setup(null);
  const a = worker("a", "done");
  snap.agents = [a];
  const poll = (time: number) => lifecycle.observe(snap, time, [{ ...live("a"), completion_seq: time }]);
  poll(1);
  expect(poll(5000).size).toBe(0);
  lifecycle.assigned(a.id);
  lifecycle.beforePrompt(a, 5001);
  poll(5100);
  expect(poll(10000).size).toBe(0);
});

it("drains the queue after a missed working poll even with a continuous registry idle run", async () => {
  const w = fixture(1);
  await w.run("first");
  w.snapshot.workstreams![0]!.coordinatorId = null;
  const snap = (): Snapshot => ({ ...w.snapshot, agents: w.snapshot.agents.map(a => ({ ...a, ideaId: w.ws.id })) });
  const drain = vi.fn<WorkerLifecycleIO["dispatch"]>((...args) => w.runtime.onWorkerTurnEvents(...args));
  const lifecycle = new WorkerLifecycle({
    current: snap, list: async () => [...w.occupants.values()], read: w.herdr.readAgent,
    dispatch: drain, publish: async () => {}, blocked: async () => {}, error: vi.fn(),
  });
  const a = snap().agents[0]!;
  const assigned = w.occupants.get("p1")!;
  lifecycle.observe(snap(), 100, [{ ...assigned, agent_status: "idle" }]);
  lifecycle.assigned(a.id);
  lifecycle.beforePrompt(a, 110)();
  expect(await w.run("second")).toMatchObject({ queued: true });
  assigned.agent_status = "done";
  await w.refresh();
  const poll = (at: number) => lifecycle.observe(snap(), at, [assigned]);
  poll(120);
  expect(lifecycle.observe({ ...snap(), agents: [], health: [{ source: "herdr", ok: false, count: 0, error: "offline" }] }, 200).size).toBe(0);
  expect(poll(112).size).toBe(0);
  poll(5000);
  await vi.waitFor(() => expect(drain).toHaveBeenCalledTimes(1));
  expect(await drain.mock.results[0]!.value).toMatchObject({ remaining: 0 });
  expect(w.promptAgent).toHaveBeenCalledTimes(2);
});

it.each(["agy", "codex"])("checks %s session identity on both sides of capture", async kind => {
  const { worker, observe, lifecycle, io, live } = setup(null);
  const product = kind === "agy" ? "agy-cli" : "codex";
  const agent = (status: AgentStatus) => ({ ...worker("a", status), kind, session: { product, id: "a" } });
  const raw = { ...live("a"), agent: kind };
  io.list.mockResolvedValue([raw]);
  observe(0, agent("working"));
  observe(1, agent("done"));
  const first = observe(5000, agent("done")).get("ws")!;
  expect((await lifecycle.repliesFor(first)).get(first[0]!)).toContain("Result a");
  observe(6000, agent("working"));
  observe(7000, agent("done"));
  io.list.mockResolvedValueOnce([raw]).mockResolvedValueOnce([{ ...raw, agent_session: { value: "other" } }]);
  const second = observe(12000, agent("done")).get("ws")!;
  expect((await lifecycle.repliesFor(second)).size).toBe(0);
});

it("checks coordinator ownership and session again after awaiting replies", () => {
  const { lifecycle, worker, snap, ws } = setup();
  const original = worker("coord", "idle");
  snap.agents = [original];
  expect(lifecycle.recipient(ws.id, original)).toBe(original);
  snap.agents = [{ ...original, session: { product: "claude", id: "other" } }];
  expect(lifecycle.recipient(ws.id, original)).toBeUndefined();
  snap.agents = [original];
  ws.coordinatorId = "new-owner";
  expect(lifecycle.recipient(ws.id, original)).toBeUndefined();
});

it("drops an old handoff when a warm follow-up result is unavailable", async () => {
  const w = fixture(1);
  await w.idleWorkers(1);
  const a = w.snapshot.agents[0]!;
  const end = [{ kind: "finished" as const, status: "done", agentId: a.id, ref: "p1", idea: null, label: "task-1" }];
  const slots = () => w.runtime.buildWorkstreamSlots(w.snapshot, w.ws.id);
  const first = "⏺ First result\n──────\n❯\n──────";
  await w.runtime.onWorkerTurnEvents(w.snapshot, w.ws.id, end, 150, new Map([["p1", first]]));
  expect((await slots())[0]?.lastSummary).toContain("First result");
  await w.run("second", { followUp: a.id });
  await w.refresh();
  w.occupants.get("p1")!.agent_status = "done";
  await w.refresh();
  w.history.set("p1", first);
  w.herdr.readAgent.mockClear();
  await w.runtime.onWorkerTurnEvents(w.snapshot, w.ws.id, end, 200, new Map());
  expect((await slots())[0]?.lastSummary).toBeNull();
  expect(w.herdr.readAgent).not.toHaveBeenCalled();
  w.occupants.clear();
  await w.refresh();
  expect((await slots())[0]?.lastSummary).toBeNull();
});

it.each([false, true])("connects the runtime prompt acknowledgment to rapid completion (late session %s)", async late => {
  const w = fixture(1);
  const { lifecycle, io, snap } = setup(null);
  snap.workstreams = w.snapshot.workstreams;
  let now = 100;
  const refresh = async () => {
    await w.refresh();
    snap.agents = w.snapshot.agents.map(a => ({ ...a, ideaId: w.ws.id }));
    lifecycle.observe(snap, ++now, [...w.occupants.values()].map(row => ({ ...row })));
  };
  if (late) {
    const start = w.herdr.startAgent.getMockImplementation()!;
    w.herdr.startAgent.mockImplementation(async (pane, name, kind) => {
      await start(pane, name, kind);
      w.occupants.get(pane)!.agent_session = null;
    });
  }
  const runtime = createDispatchRuntime({
    registry: w.registry, herdr: w.herdr, cap: 1, getSnapshot: () => w.snapshot,
    refresh, scheduleRefresh: vi.fn(), now: () => now, alertMain: vi.fn(),
    onAssignment: a => lifecycle.assigned(a.id),
    beforePrompt: a => lifecycle.beforePrompt(a, now),
  });
  await runtime.dispatchFromAction({ actor: w.actor, workstream: w.snapshot.workstreams![0]!, nodeId: w.idea.id,
    request: { idea: w.idea.id, brief: "First prompt", label: "first" } });
  const live = w.occupants.get("p1")!;
  if (late) live.agent_session = { value: "new-session" };
  live.agent_status = "done";
  io.list.mockResolvedValue([live]);
  await refresh();
  now += SETTLE_MS;
  await refresh();
  await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledOnce());
  expect(io.dispatch.mock.calls[0]![4].get("p1")).toContain("Result p1");
});

it.each(["gone", "stopped"])("retains warm worker identity if %s before prompt acknowledgment", async status => {
  const { lifecycle, worker, observe, io } = setup(null);
  const a = worker("a", "idle");
  observe(0, a);
  lifecycle.assigned(a.id);
  const next = status === "gone" ? [] : [worker("a", "stopped")];
  const seen = [observe(1, ...next), observe(1 + SETTLE_MS, ...next), observe(10000, ...next)];
  expect(seen.flatMap(m => m.get("ws") ?? [])).toMatchObject([{ kind: "stopped", status, agentId: "a" }]);
  await vi.waitFor(() => expect(io.dispatch).toHaveBeenCalledOnce());
  expect(io.read).not.toHaveBeenCalled();
});

// Importing main starts the live service. Check the two composition points
// statically alongside the runtime and delayed-recipient fixtures above.
it("wires the raw refresh into observation and rechecks the recipient after waiting", () => {
  const main = readFileSync(new URL("../server/main.ts", import.meta.url), "utf8");
  expect(main).toContain("notifyCoordinators(next, now, rawHerdrAgents)");
  expect(main).toContain("lifecycle.observe(s, now, raw)");
  const send = main.slice(main.indexOf("async function sendWorkerNotice("), main.indexOf("async function alertMain("));
  expect(send).toMatch(/await lifecycle\.repliesFor\(events\);\s*const current = lifecycle\.recipient\(wsId, orch\);\s*if \(!current\) return;/);
  expect(send.indexOf("await promptAgent(")).toBeGreaterThan(send.indexOf("lifecycle.recipient("));
});
