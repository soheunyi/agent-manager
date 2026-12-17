import type { AgentView, WorkstreamView } from "../shared/types.ts";
import type { Batch } from "../server/health.ts";
import { livePaneOf } from "../server/snapshot.ts";
import { describe, expect, it } from "vitest";
import { healthReport, workerChanges, type WorkerEvent } from "../server/health.ts";
import { fixture } from "./idleWorkerFixture.ts";

const codeReply = "⏺ Done. All tests passed.";

describe("planned replacement notices", () => {
  async function replace(condition = "") {
    const w = fixture();
    await w.idleWorkers(1);
    const { snapshot: s, runtime, ws } = w;
    const old = s.agents[0]!;
    const now = s.generatedAt;
    // Render both workers at the workstream root for the health scheduler.
    const views = () => [w.actor, ...s.agents.map(a => ({ ...a, ideaId: ws.id }))];
    const active = workerChanges(new Map(), [w.actor, { ...old, ideaId: ws.id, status: "working" }], s.workstreams!, [], now - 1, 0);
    const finish = workerChanges(active.memo, views(), s.workstreams!, [], now, 0);
    const finished = finish.events.get(ws.id)!;
    expect(finished.map(e => e.kind)).toEqual(["finished"]);
    const auth = (_ws: string, e: WorkerEvent) => condition === "auth-" + e.kind;
    const observe = (events: Map<string, WorkerEvent[]>, time: number) =>
      runtime.notices.observe(s, events, time, auth, new Map());
    observe(finish.events, now);
    const tails = new Map([["p1", condition === "missing result" ? "" : codeReply]]);
    const errors = new Map(finished.filter(e => auth(ws.id, e)).map(e => [e, true]));
    if (condition !== "held") runtime.notices.delivered(finished, tails, errors);
    if (condition === "reassigned") runtime.notices.assigned(old.id);
    if (condition === "another turn") {
      old.status = "working";
      observe(new Map(), now);
      old.status = "done";
    }
    if (condition === "failed") {
      w.promptAgent.mockRejectedValueOnce(Error("prompt failed"));
      await expect(w.run("next")).rejects.toThrow("prompt failed");
    } else {
      await expect(w.run("next")).resolves.toMatchObject({ decision: "fresh-session", pane: "p1" });
    }
    await w.refresh();
    const ended = s.agents.find(a => a.id === old.id)!;
    const next = s.agents.find(a => a.id !== old.id)!;
    expect(ended.stopped?.paneId).toBe("p1");
    expect(next.dispatch).toBeDefined();
    if (condition === "old mismatch") ended.stopped!.stoppedAt++;
    if (condition === "stale") next.sessionUnknown = true;
    if (condition === "blocked") next.status = "blocked";
    if (condition === "different replacement") next.herdr!.agentSession = "rotated";
    if (condition === "ambiguous pane") s.agents.push({ ...next, id: "conflict", ideaId: undefined });
    if (condition === "rotation") s.workstreams![0]!.coordinatorId = "other";
    if (condition === "held") runtime.notices.delivered(finished, tails, errors);
    const time = s.generatedAt + (condition === "expired" ? 31_000 : 4000);
    const changes = workerChanges(finish.memo, views(), s.workstreams!, [], time, 0);
    const stop = changes.events.get(ws.id)!;
    expect(stop.map(e => e.kind)).toEqual(["stopped"]);
    const skip = observe(changes.events, time);
    return { w, stop, skip, views, changes, next, time };
  }

  it("omits one delivered, successfully replaced worker from wakes only, once", async () => {
    const { w, stop, skip, views, changes, next, time } = await replace();
    const { snapshot: s, runtime, ws } = w;
    const schedule = (exclude?: Set<WorkerEvent>) =>
      idleNoticeEvents(new Map(), changes.events, views(), s.workstreams!, time, undefined, exclude);
    expect(schedule().ready.get(ws.id)).toEqual(stop);
    const result = schedule(skip);
    expect(result.ready.size).toBe(0);
    const report = healthReport({ ws: s.workstreams![0]!, agents: views(), workstreams: s.workstreams!,
      ideas: [], now: time, oldestQueued: new Map(), errors: [] }, new Map());
    expect(report.problems).toContainEqual(expect.objectContaining({ kind: "worker-stopped", agent: stop[0]!.ref }));
    const other: WorkerEvent = { ref: "other", label: "test", idea: null, kind: "finished", status: "done" };
    const held = new Map([[ws.id, { since: time - 1, events: [other] }]]);
    const busy = views().map(a => a.id === w.actor.id ? { ...a, status: "working" as const } : a);
    const delayed = idleNoticeEvents(held, changes.events, busy, s.workstreams!, time, undefined, skip);
    expect(delayed.ready.size).toBe(0);
    expect(delayed.held.get(ws.id)?.events).toEqual([other]);
    expect(result.dispatchOnly.get(ws.id)).toEqual(stop);
    await runtime.onWorkerTurnEvents(s, ws.id, stop, time);
    expect(runtime.isDispatchedWorker(next.id)).toBe(true);
    expect(runtime.notices.observe(s, changes.events, time, () => false, new Map()).size).toBe(0);
    const blocked: WorkerEvent = { ...stop[0]!, kind: "blocked", status: "blocked", ref: "p2" };
    stop.push(blocked);
    expect(schedule(skip).ready.get(ws.id)).toEqual([blocked]);
  });

  it.each(["held", "missing result", "another turn", "failed", "old mismatch", "stale", "blocked", "rotation",
    "auth-finished", "auth-stopped", "reassigned", "different replacement", "ambiguous pane", "expired"])("keeps the ordinary stop wake for %s", async reason => {
    expect((await replace(reason)).skip.size).toBe(0);
  });
});

describe("real four-second stop settling", () => {
  it.each(["slow launch", "idle lag", "stale poll", "reconciled exit", "cold twin", "quick finish", "quick block", "external removal", "failed prompt", "timeout",
    "late auth", "blocked", "session drift"])("interleaves refreshes during %s", async scenario => {
    const w = fixture();
    const { runtime, ws, snapshot: s } = w;
    await w.idleWorkers(1);
    const old = s.agents[0]!;
    s.ideas = [{ id: w.idea.id, workstreamId: ws.id, parentId: null, description: "", name: "Dispatch", status: "active",
      pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }];
    const initial = s.generatedAt;
    const views = () => [w.actor, ...s.agents];
    let memo = workerChanges(new Map(), [w.actor, { ...old, status: "working" }],
      s.workstreams!, s.ideas!, initial - 1).memo;
    const sent: WorkerEvent[] = [];
    const counted: WorkerEvent[] = [];
    let auth = false;
    const observe = () => {
      const now = s.generatedAt;
      const changes = workerChanges(memo, views(), s.workstreams!, s.ideas!, now);
      memo = changes.memo;
      const held = new Map();
      const skip = runtime.notices.observe(s, changes.events, now, () => auth, held);
      const batch = idleNoticeEvents(held, changes.events, views(), s.workstreams!, now, undefined, skip);
      const notices = batch.ready.get(ws.id) ?? [];
      sent.push(...notices);
      counted.push(...(changes.events.get(ws.id) ?? []));
      runtime.notices.delivered(notices, new Map([["p1", codeReply]]), new Map());
    };
    const poll = async (ms: number) => { w.advance(ms); await w.refresh(); observe(); };
    observe();
    await poll(4100);
    expect(sent.map(e => e.kind)).toEqual(["finished"]);
    w.occupants.get("p1")!.agent_status = "idle";
    await poll(250);
    const earlier = { ...s, agents: [...s.agents] };
    const reset = w.resetPaneToShell.getMockImplementation()!;
    if (scenario === "reconciled exit") w.resetPaneToShell.mockImplementation(async (pane, opts) => {
      await reset(pane, opts);
      await poll(200);
    });
    const start = w.startAgent.getMockImplementation()!;
    w.startAgent.mockImplementation(async (...args) => {
      await poll(250);
      if (!["idle lag", "stale poll", "quick finish", "quick block"].includes(scenario)) {
        await poll(4200);
        expect(counted.map(e => e.kind)).toEqual(["finished", "stopped"]);
        expect(sent.map(e => e.kind)).toEqual(["finished"]);
      }
      return start(...args);
    });
    if (scenario === "failed prompt") {
      w.promptAgent.mockRejectedValueOnce(Error("fail"));
      await expect(w.run("next")).rejects.toThrow("fail");
    } else if (scenario === "cold twin") {
      w.advance(20 * 60_000);
      await expect(w.run("task-1", { followUp: old.id })).resolves.toMatchObject({ decision: "fresh-session" });
      expect(w.registry.agentIdeas().has(old.id)).toBe(false);
    } else await w.run("next");
    if (scenario === "external removal") w.registry.setAgentIdea(old.id, null, "other", s.generatedAt);
    if (scenario === "stale poll") runtime.notices.observe(earlier, new Map(), earlier.generatedAt, () => false, new Map());
    if (scenario === "late auth") auth = true;
    const occupant = w.occupants.get("p1")!;
    if (scenario === "idle lag" || scenario === "timeout") occupant.agent_status = "idle";
    if (scenario === "blocked") occupant.agent_status = "blocked";
    if (scenario === "session drift") occupant.agent_session = { value: "different" };
    await poll(250);
    if (scenario === "idle lag") occupant.agent_status = "working";
    if (scenario === "quick finish") occupant.agent_status = "done";
    if (scenario === "quick block") occupant.agent_status = "blocked";
    await poll(4200);
    if (scenario === "timeout") expect(sent.map(e => e.kind)).toEqual(["finished"]);
    await poll(31_000);
    await poll(5_000);
    const stopped = sent.filter(e => e.kind === "stopped" && e.agentId === old.id);
    const shouldAlert = ["failed prompt", "timeout", "late auth", "blocked", "session drift", "quick block", "external removal"].includes(scenario);
    expect(stopped).toHaveLength(shouldAlert ? 1 : 0);
    if (shouldAlert) expect(stopped[0]!.ref).not.toBe("p1");
    expect(counted.filter(e => e.kind === "stopped" && e.agentId === old.id)).toHaveLength(1);
  });
});

// Legacy consumer fixture for the replacement notice contract.
export function idleNoticeEvents(
  held: Batch,
  fresh: Map<string, WorkerEvent[]>,
  agents: AgentView[],
  workstreams: WorkstreamView[],
  now: number,
  excludeRefs?: ReadonlySet<string>,
  skipWake?: ReadonlySet<WorkerEvent>,
): { held: Batch; ready: Map<string, WorkerEvent[]>; dispatchOnly: Map<string, WorkerEvent[]> } {
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  const wsById = new Map(workstreams.map((w) => [w.id, w]));
  const wsIds = new Set([...held.keys(), ...fresh.keys()]);
  // Compatibility output for older callers only. WorkerLifecycle handles every fresh event before scheduling.
  const dispatchOnly = new Map(fresh);
  const nextHeld: Batch = new Map();
  const ready = new Map<string, WorkerEvent[]>();

  for (const wsId of wsIds) {
    const ws = wsById.get(wsId);
    const orch = ws?.coordinatorId ? byId.get(ws.coordinatorId) : undefined;
    if (!orch || orch.stopped || orch.status === "stopped" || !livePaneOf(orch)) continue;
    const events: WorkerEvent[] = [];
    const seen = new Set<string>();
    for (const src of [held.get(wsId)?.events ?? [], fresh.get(wsId) ?? []]) {
      for (const e of src) {
        if (excludeRefs?.has(e.ref) || skipWake?.has(e)) continue;
        const key = JSON.stringify([e.ref, e.kind, e.status, e.agentId, e.label, e.idea, e.finishedAt]);
        if (seen.has(key)) continue;
        seen.add(key);
        events.push(e);
      }
    }
    if (events.length === 0) continue;

    const hasUrgent = events.some((e) => e.kind !== "finished");
    if (hasUrgent || orch.status !== "working") {
      ready.set(wsId, events);
      dispatchOnly.delete(wsId);
    } else {
      nextHeld.set(wsId, { since: held.get(wsId)?.since ?? now, events });
    }
  }
  return { held: nextHeld, ready, dispatchOnly };
}
