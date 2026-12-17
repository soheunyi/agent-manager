// Issue #75 follow-up: every route that names a stopped record (pull, push, unassign) must use one ref that
// resolves to that record, never to a live agent that holds its old pane.

import { describe, expect, it, vi } from "vitest";
import { Registry } from "../server/registry.ts";
import { ideaAction } from "./legacyActions.ts";
import { resolveAgentRef, setTask, type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime } from "../server/dispatch.ts";
import { healthReport, healthRefOf, workerChanges, type WorkerEvent, type WorkerMemo } from "../server/health.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

interface World {
  reg: Registry;
  ws: WorkstreamView;
  ctx: ActionContext;
  coord: AgentView;
  stopped: AgentView[];
  agents: AgentView[];
}

/** Stopped agy records, all with old pane w8:p5; `liveOnPane` puts a new live worker on that pane. */
function world(opts: { liveOnPane: boolean; stoppedCount?: number }): World {
  const n = opts.stoppedCount ?? 1;
  const reg = new Registry(":memory:");
  const o = herdrView("w8:p1", "claude", "so");
  const olds = Array.from({ length: n }, (_, i) => herdrView("w8:p5", "agy", `conv-old-${i}`));
  const rows = reg.reconcile([o], 0, true);
  const wsRow = reg.createWorkstream("am", null, 0);
  const oId = rows.get(o.key)!.id;
  reg.setCoordinator(wsRow.id, oId);
  const ws: WorkstreamView = { id: wsRow.id, name: "am", mainId: null, threadIds: [], coordinatorId: oId };
  const stopped = olds.map((old, i) => {
    // Observe each occupant in its own snapshot so the registry tracks distinct, ended sessions.
    const seen = reg.reconcile([o, old], 2 * i + 1, true, { verifyAgySession: () => "verified" });
    const id = seen.get(old.key)!.id;
    reg.reconcile([o], 2 * i + 2, true);
    reg.setAgentIdea(id, wsRow.id, oId, 0, `review-${i}`);
    const { herdr: _h, ...rest } = old;
    return {
      ...rest,
      id,
      key: `agy-cli:conv-old-${i}`,
      status: "stopped",
      ideaId: ws.id,
      ideaLabel: `review-${i}`,
      stopped: { paneId: "w8:p5", agentSession: `conv-old-${i}`, stoppedAt: 1 },
    } as AgentView;
  });
  const coord: AgentView = { ...o, id: oId };
  const live: AgentView[] = opts.liveOnPane
    ? [{ ...herdrView("w8:p5", "agy", "conv-new"), id: "live-new", key: "agy-cli:conv-new", ideaId: ws.id, ideaLabel: "live" }]
    : [];
  const agents = [coord, ...stopped, ...live];
  const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => undefined, now: () => 10, workstreams: [ws] };
  return { reg, ws, ctx, coord, stopped, agents };
}

/** The push path: a worker that worked until now and shows as stopped; returns the stopped events. */
function stoppedEvents(w: World): WorkerEvent[] {
  const prev = new Map<string, WorkerMemo>(
    w.stopped.map((a) => [a.id, { status: "working", since: 0, worked: true, told: true, ref: "w8:p5", label: a.ideaLabel ?? null, idea: null, wsId: w.ws.id }]),
  );
  const out = workerChanges(prev, w.agents, [w.ws], [], 100, 0);
  return (out.events.get(w.ws.id) ?? []).filter((e) => e.kind === "stopped");
}

const problems = (w: World) =>
  healthReport({ ws: w.ws, agents: w.agents, workstreams: [w.ws], ideas: [], now: 10, oldestQueued: new Map(), errors: [] }, new Map()).problems.filter(
    (p) => p.kind === "worker-stopped",
  );

describe("op:unassign on the ref health gives when the old pane is free", () => {
  it("resolves the old pane ID to the stopped record and unassigns it", () => {
    const w = world({ liveOnPane: false });
    const p = problems(w)[0]!;
    expect(p.agent).toBe("w8:p5");
    expect(resolveAgentRef(p.agent, w.agents)).toBeNull();
    ideaAction(w.ctx, { actor: "w8:p1", op: "unassign", agent: p.agent });
    expect(w.reg.agentIdeas().has(w.stopped[0]!.id)).toBe(false);
  });

  it("names two stopped records on one free pane by key, and each key resolves to its own record", () => {
    const w = world({ liveOnPane: false, stoppedCount: 2 });
    const refs = problems(w).map((p) => p.agent).sort();
    expect(refs).toEqual(["agy-cli:conv-old-0", "agy-cli:conv-old-1"]);
    expect(resolveAgentRef("w8:p5", w.agents)).toBeNull();
    expect(() => ideaAction(w.ctx, { actor: "w8:p1", op: "unassign", agent: "w8:p5" })).toThrowError(expect.objectContaining({ status: 404 }));
    for (const a of w.stopped) expect(resolveAgentRef(healthRefOf(a, w.agents), w.agents)?.id).toBe(a.id);
  });
});

describe("resolveAgentRef edge cases", () => {
  it("rejects an empty pane as an action target or actor during restart", () => {
    const w = world({ liveOnPane: false });
    const missing = expect.objectContaining({ status: 404 });
    expect(() => setTask(w.ctx, { agent: "w8:p5", task: "new occupant's task" })).toThrowError(missing);
    expect(() => ideaAction(w.ctx, { actor: "w8:p5", op: "unassign", agent: w.stopped[0]!.key })).toThrowError(missing);
    expect(w.reg.agentIdeas().has(w.stopped[0]!.id)).toBe(true);
  });

  it("lets a live agent win over a stopped record on the same pane", () => {
    const w = world({ liveOnPane: true });
    expect(resolveAgentRef("w8:p5", w.agents)?.id).toBe("live-new");
  });

  it("does not match an empty herdr-stopped: suffix, even for an unpersisted stopped view with an empty id", () => {
    const w = world({ liveOnPane: false });
    const blank: AgentView = { ...w.stopped[0]!, id: "", key: "agy-cli:blank", stopped: { paneId: "w8:p7", agentSession: "x", stoppedAt: 1 } };
    expect(resolveAgentRef("herdr-stopped:", [...w.agents, blank])).toBeNull();
  });

  it("returns null for an empty or non-string ref", () => {
    const w = world({ liveOnPane: false });
    expect(resolveAgentRef("", w.agents)).toBeNull();
    expect(resolveAgentRef(undefined, w.agents)).toBeNull();
  });
});

describe("push notices name a stopped record like the health report does", () => {
  it("uses the snapshot key when a live agent holds the old pane, and that key unassigns the stopped record", () => {
    const w = world({ liveOnPane: true });
    const evs = stoppedEvents(w);
    expect(evs).toHaveLength(1);
    expect(evs[0]!.ref).toBe("agy-cli:conv-old-0");
    ideaAction(w.ctx, { actor: "w8:p1", op: "unassign", agent: evs[0]!.ref });
    expect(w.reg.agentIdeas().has(w.stopped[0]!.id)).toBe(false);
  });

  it("keeps the old pane ID when nothing holds it, and that ID unassigns the stopped record", () => {
    const w = world({ liveOnPane: false });
    const evs = stoppedEvents(w);
    expect(evs[0]!.ref).toBe("w8:p5");
    ideaAction(w.ctx, { actor: "w8:p1", op: "unassign", agent: evs[0]!.ref });
    expect(w.reg.agentIdeas().has(w.stopped[0]!.id)).toBe(false);
  });

  it("names two stopped records on one free pane by their own keys", () => {
    const refs = stoppedEvents(world({ liveOnPane: false, stoppedCount: 2 })).map((e) => e.ref).sort();
    expect(refs).toEqual(["agy-cli:conv-old-0", "agy-cli:conv-old-1"]);
  });
});

it("closes the dispatched worker named by a stopped event and forgets its cached pane", async () => {
  const w = world({ liveOnPane: false, stoppedCount: 2 });
  const [first, second] = w.stopped;
  w.reg.markDispatched(first!.id, w.ws.id, "first", null, 1);
  w.reg.markDispatched(second!.id, w.ws.id, "second", null, 2);
  const snapshot: Snapshot = { generatedAt: 10, agents: w.agents, workstreams: [w.ws], health: [] };
  const runtime = createDispatchRuntime({
    registry: w.reg, getSnapshot: () => snapshot, refresh: vi.fn(), scheduleRefresh: vi.fn(), alertMain: vi.fn(),
    herdr: {
      listWorkspaces: vi.fn(), createWorkspace: vi.fn(), listTabs: vi.fn(), createTab: vi.fn(), listPanes: vi.fn(),
      splitTargetPane: vi.fn(), getAgent: vi.fn(), startAgent: vi.fn(), promptAgent: vi.fn(), readAgent: vi.fn(),
    },
  });
  await runtime.buildWorkstreamSlots(snapshot, w.ws.id);
  const events = stoppedEvents(w);
  expect(events.map((e) => e.ref)).toEqual([first!.key, second!.key]);
  await runtime.onWorkerTurnEvents(snapshot, w.ws.id, [events[0]!], 11);
  expect(w.reg.dispatchedWorkers(w.ws.id).map((r) => r.agent_id)).toEqual([second!.id]);

  // A simultaneous disappearance reported by bare pane must not pick up the just-closed worker.
  const close = vi.spyOn(w.reg, "closeDispatched");
  const gone: WorkerEvent = { ...events[1]!, ref: "w8:p5", status: "gone" };
  await runtime.onWorkerTurnEvents(snapshot, w.ws.id, [events[1]!, gone], 12);
  expect(close.mock.calls).toEqual([[second!.id, 12]]);
  expect(w.reg.dispatchedWorkers(w.ws.id)).toEqual([]);
});

describe("manual-revive detail when the old pane is taken", () => {
  const detail = (w: World) => problems(w)[0]!.detail;
  const withCmd = (w: World) => {
    // A resumable session gives the detail a revive command and a --pane start line.
    w.stopped[0]!.stopped = { ...w.stopped[0]!.stopped!, agentSession: "conv-old-0" };
    return w;
  };

  it("does not tell the coordinator to start the worker in or reuse the taken pane", () => {
    const d = detail(withCmd(world({ liveOnPane: true })));
    expect(d).not.toContain("--pane w8:p5");
    expect(d).not.toContain("Reuse its old pane");
    expect(d).toContain("w8:p5 now holds another live agent");
  });

  it("still offers the old pane when it is free", () => {
    const d = detail(withCmd(world({ liveOnPane: false })));
    expect(d).toContain("Reuse its old pane w8:p5");
    expect(d).toContain("--pane w8:p5");
  });
});
