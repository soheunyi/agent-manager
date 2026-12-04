// Orchestrator health: worker notices (push) and op:"health" (pull).

import { describe, expect, it } from "vitest";
import { healthReport, noticeText, workerChanges, type WorkerMemo } from "../server/health.ts";
import { Registry } from "../server/registry.ts";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import type { AgentStatus, AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const ws: WorkstreamView = { id: "W", name: "am", mainId: "M", threadIds: ["M"], orchestratorId: "O" };
const orch = { ...herdrView("w8:p1", "codex"), id: "O" };
const main = view({ key: "claude-app:m", source: "claude-app", id: "M", app: { id: "m", model: null } });
const worker = (status: AgentStatus, extra: Partial<AgentView> = {}): AgentView => ({
  ...herdrView("w8:p4", "agy"),
  id: "X",
  ideaId: "W",
  ideaLabel: "builder-1",
  status,
  ...extra,
});

/** Runs refreshes at the given times with the given worker states; returns the notices of each. */
function run(steps: [number, AgentView[]][]) {
  let memo = new Map<string, WorkerMemo>();
  return steps.map(([t, ws_]) => {
    const r = workerChanges(memo, [orch, main, ...ws_], [ws], [], t, 4000);
    memo = r.memo;
    return r.notices.flatMap((n) => n.events.map((e) => `${n.orchestrator.herdr!.paneId}:${e.kind}`));
  });
}

describe("worker notices", () => {
  it("tells the orchestrator once when a worker settles after working", () => {
    expect(run([[0, [worker("idle")]], [5, [worker("working")]], [10, [worker("idle")]], [5000, [worker("idle")]], [9000, [worker("idle")]]])).toEqual([
      [],
      [],
      [],
      ["w8:p1:finished"],
      [],
    ]);
  });

  it("ignores a flicker inside one turn", () => {
    expect(run([[0, [worker("working")]], [1000, [worker("idle")]], [2000, [worker("working")]], [9000, [worker("working")]]]).flat()).toEqual([]);
  });

  it("reports blocked and stopped workers, and a closed pane", () => {
    expect(run([[0, [worker("working")]], [10, [worker("blocked")]], [5000, [worker("blocked")]]])[2]).toEqual(["w8:p1:blocked"]);
    const gone = run([[0, [worker("working")]], [10, []]]);
    expect(gone[1]).toEqual(["w8:p1:stopped"]);
  });

  it("sends nothing on the first sight, or without an orchestrator", () => {
    expect(run([[0, [worker("blocked")]], [9000, [worker("blocked")]]]).flat()).toEqual([]);
    const r = workerChanges(new Map(), [main, worker("idle")], [{ ...ws, orchestratorId: null }], [], 0);
    expect(r.notices).toEqual([]);
  });

  it("names the worker, its label and how to read its result", () => {
    const text = noticeText([{ ref: "w8:p4", label: "builder-1", idea: null, kind: "finished", status: "idle" }]);
    expect(text).toMatch(/w8:p4 \(builder-1\) finished a turn/);
    expect(text).toMatch(/herdr agent read w8:p4/);
  });
});

describe("health report", () => {
  it("lists workers and threads with their problems", () => {
    const r = healthReport({
      ws,
      agents: [orch, { ...main, queued: 2 }, worker("blocked")],
      workstreams: [ws],
      ideas: [],
      now: 60 * 60_000,
      oldestQueued: new Map([["M", 0]]),
      errors: [{ from: "O", to: "X", error: "no running agent", sentAt: 1 }],
    });
    expect(r.workers).toMatchObject([{ ref: "w8:p4", label: "builder-1", status: "blocked" }]);
    expect(r.problems.map((p) => p.kind).sort()).toEqual(["send-error", "thread-waiting", "worker-blocked"]);
  });

  it("is an orchestrator-only op", () => {
    const reg = new Registry(":memory:");
    const o = herdrView("w1:p1", "claude", "s");
    const w = herdrView("w1:p2", "codex", "s2");
    const rows = reg.reconcile([o, w], 0, true);
    const wsRow = reg.createWorkstream("t", null, 0);
    reg.setOrchestrator(wsRow.id, rows.get(o.key)!.id);
    const agents = [o, w].map((v) => ({ ...v, id: rows.get(v.key)!.id }));
    const wsv: WorkstreamView = { id: wsRow.id, name: "t", mainId: null, threadIds: [], orchestratorId: rows.get(o.key)!.id };
    const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => undefined, now: () => 0, workstreams: [wsv] };
    expect(ideaAction(ctx, { actor: "w1:p1", op: "health" })).toMatchObject({ workstream: { name: "t" }, problems: [] });
    expect(() => ideaAction(ctx, { actor: "w1:p2", op: "health" })).toThrow(/only a workstream's orchestrator/);
  });
});
