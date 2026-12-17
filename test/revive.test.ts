// Reviving a stopped worker: reuse its pane, and the revived agent takes over the stopped record.

import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import { healthReport } from "../server/health.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView } from "./helpers.ts";

function setup() {
  const reg = new Registry(":memory:");
  const o = herdrView("w8:p1", "claude", "so");
  const dead = herdrView("w8:p5", "agy", "conv-1");
  const other = herdrView("w8:p6", "agy", "conv-2");
  const fresh = herdrView("w8:p7", "agy");
  const rows = reg.reconcile([o, dead, other, fresh], 0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;
  const wsRow = reg.createWorkstream("am", null, 0);
  reg.setCoordinator(wsRow.id, id(o));
  const ws: WorkstreamView = { id: wsRow.id, name: "am", mainId: null, threadIds: [], coordinatorId: id(o) };
  reg.setAgentIdea(id(dead), ws.id, id(o), 0, "builder-2");
  reg.setAgentIdea(id(other), ws.id, id(o), 0, "builder-1");
  const stoppedOf = (v: AgentView, label: string): AgentView => {
    const { herdr: _h, ...rest } = v;
    return { ...rest, id: id(v), key: `herdr-stopped:${id(v)}`, status: "stopped", ideaId: ws.id, ideaLabel: label, stopped: { paneId: v.herdr!.paneId, agentSession: v.herdr!.agentSession, stoppedAt: 1 } };
  };
  const agents: AgentView[] = [
    { ...o, id: id(o) },
    stoppedOf(dead, "builder-2"),
    stoppedOf(other, "builder-1"),
    { ...fresh, id: id(fresh) },
  ];
  const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async () => undefined, now: () => 10, workstreams: [ws] };
  return { reg, ws, ctx, id, dead, other, fresh };
}

describe("revive takes over the stopped record", () => {
  it("assigning the same idea and label takes the stopped twin off the map", () => {
    const { reg, ws, ctx, id, dead, other, fresh } = setup();
    const r = ideaAction(ctx, { actor: "w8:p1", op: "assign", agent: "w8:p7", label: "builder-2" });
    expect(r).toMatchObject({ agent: id(fresh), replaced: [id(dead)] });
    // The twin is off the map; the other stopped worker and the revived agent keep their places.
    const links = reg.agentIdeas();
    expect(links.has(id(dead))).toBe(false);
    expect(links.get(id(other))).toBe(ws.id);
    expect(links.get(id(fresh))).toBe(ws.id);
    expect(reg.agentIdeaLabels().get(id(fresh))).toBe("builder-2");
  });

  it("a different label replaces nothing", () => {
    const { ctx } = setup();
    expect(ideaAction(ctx, { actor: "w8:p1", op: "assign", agent: "w8:p7", label: "builder-3" })).not.toHaveProperty("replaced");
  });
});

describe("revive hint", () => {
  it("names the old pane and a herdr start command for it", () => {
    const { ws, ctx } = setup();
    const r = healthReport({ ws, agents: ctx.agents, workstreams: [ws], ideas: [], now: 10, oldestQueued: new Map(), errors: [] }, new Map());
    const w = r.workers.find((x) => x.ref === "w8:p5")!;
    expect(w).toMatchObject({ status: "stopped", pane: "w8:p5", resume: "agy --conversation conv-1" });
    const p = r.problems.find((x) => x.kind === "worker-stopped" && x.agent === "w8:p5")!;
    expect(p.detail).toContain("herdr agent start builder-2 --kind agy --pane w8:p5 -- --conversation conv-1");
    expect(p.detail).toContain('same idea and label ("builder-2")');
  });
});
