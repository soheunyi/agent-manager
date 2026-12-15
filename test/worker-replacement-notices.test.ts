import { describe, expect, it } from "vitest";
import { healthReport, idleNoticeEvents, workerChanges, type WorkerEvent } from "../server/health.ts";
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
      runtime.notices.observe(s, events, time, auth);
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
    expect(runtime.notices.observe(s, changes.events, time, () => false).size).toBe(0);
    const blocked: WorkerEvent = { ...stop[0]!, kind: "blocked", status: "blocked", ref: "p2" };
    stop.push(blocked);
    expect(schedule(skip).ready.get(ws.id)).toEqual([blocked]);
  });

  it.each(["held", "missing result", "another turn", "failed", "old mismatch", "stale", "blocked", "rotation",
    "auth-finished", "auth-stopped", "reassigned", "different replacement", "ambiguous pane", "expired"])("keeps the ordinary stop wake for %s", async reason => {
    expect((await replace(reason)).skip.size).toBe(0);
  });
});
