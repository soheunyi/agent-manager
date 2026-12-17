// Issue #75: health must not name a stopped record by a pane ID that another live agent now holds.

import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { ideaAction } from "./legacyActions.ts";
import { resolveAgentRef, type ActionContext } from "../server/actions.ts";
import { healthReport, healthRefOf, type HealthProblem } from "../server/health.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

interface Setup {
  reg: Registry;
  ws: WorkstreamView;
  ctx: ActionContext;
  stopped: AgentView;
  live: AgentView;
  agents: AgentView[];
}

/** One stopped agy record (session conv-old, keyed by session) whose pane w8:p5 now holds a new live worker. */
function setup(paneReused: boolean): Setup {
  const reg = new Registry(":memory:");
  const o = herdrView("w8:p1", "claude", "so");
  const old = herdrView("w8:p5", "agy", "conv-old");
  const rows = reg.reconcile([o, old], 0, true);
  const wsRow = reg.createWorkstream("am", null, 0);
  const oId = rows.get(o.key)!.id;
  const oldId = rows.get(old.key)!.id;
  reg.setCoordinator(wsRow.id, oId);
  reg.setAgentIdea(oldId, wsRow.id, oId, 0, "review-1");
  const ws: WorkstreamView = { id: wsRow.id, name: "am", mainId: null, threadIds: [], coordinatorId: oId };
  const { herdr: _h, ...rest } = old;
  const stopped: AgentView = {
    ...rest,
    id: oldId,
    key: "agy-cli:conv-old",
    status: "stopped",
    ideaId: ws.id,
    ideaLabel: "review-1",
    stopped: { paneId: "w8:p5", agentSession: "conv-old", stoppedAt: 1 },
  };
  const live: AgentView = { ...herdrView(paneReused ? "w8:p5" : "w8:p9", "agy", "conv-new"), id: "live-new", key: "agy-cli:conv-new", ideaId: ws.id, ideaLabel: "review-2" };
  const agents: AgentView[] = [{ ...o, id: oId }, stopped, live];
  const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => undefined, now: () => 10, workstreams: [ws] };
  return { reg, ws, ctx, stopped, live, agents };
}

const report = (s: Setup) =>
  healthReport({ ws: s.ws, agents: s.agents, workstreams: [s.ws], ideas: [], now: 10, oldestQueued: new Map(), errors: [] }, new Map());
const stoppedProblem = (s: Setup): HealthProblem => report(s).problems.find((p) => p.kind === "worker-stopped")!;

describe("health names a stopped record whose pane was reused", () => {
  it("gives the snapshot key, not the pane ID that now names the live worker", () => {
    const s = setup(true);
    const p = stoppedProblem(s);
    expect(p.agent).toBe("agy-cli:conv-old");
    expect(p.agent).not.toBe("w8:p5");
    expect(report(s).workers.find((w) => w.id === s.stopped.id)).toMatchObject({ ref: "agy-cli:conv-old", pane: null });
  });

  it("explains in the detail that the old pane is taken and the key must be used", () => {
    const p = stoppedProblem(setup(true));
    expect(p.detail).toContain("w8:p5 now holds another live agent");
    expect(p.detail).toContain('op:"unassign" with agent agy-cli:conv-old');
  });

  it("the key health gives resolves to the stopped record, and the pane ID resolves to the live worker", () => {
    const s = setup(true);
    expect(resolveAgentRef(stoppedProblem(s).agent, s.agents)?.id).toBe(s.stopped.id);
    expect(resolveAgentRef("w8:p5", s.agents)?.id).toBe("live-new");
  });

  it("op:unassign with the health key closes the stopped record", () => {
    const s = setup(true);
    ideaAction(s.ctx, { actor: "w8:p1", op: "unassign", agent: stoppedProblem(s).agent });
    expect(s.reg.agentIdeas().has(s.stopped.id)).toBe(false);
  });

  it("op:unassign accepts the herdr-stopped:<record id> ref that wake lists", () => {
    const s = setup(true);
    expect(resolveAgentRef(`herdr-stopped:${s.stopped.id}`, s.agents)?.id).toBe(s.stopped.id);
    ideaAction(s.ctx, { actor: "w8:p1", op: "unassign", agent: `herdr-stopped:${s.stopped.id}` });
    expect(s.reg.agentIdeas().has(s.stopped.id)).toBe(false);
  });

  it("herdr-stopped:<id> never resolves to a live agent", () => {
    const s = setup(true);
    expect(resolveAgentRef(`herdr-stopped:${s.live.id}`, s.agents)).toBeNull();
  });
});

describe("health keeps the pane ID when no other agent holds the pane", () => {
  it("names the stopped record by its old pane and adds no reuse note", () => {
    const s = setup(false);
    const p = stoppedProblem(s);
    expect(p.agent).toBe("w8:p5");
    expect(report(s).workers.find((w) => w.id === s.stopped.id)?.pane).toBe("w8:p5");
    expect(p.detail).not.toContain("now holds another live agent");
    expect(healthRefOf(s.stopped, s.agents)).toBe("w8:p5");
  });
});
