// Places instead of roles and "reports to" (PLAN 4.15).

import { describe, expect, it } from "vitest";
import { Registry } from "../server/registry.ts";
import { ideaAction, sendIdeaToOrchestrator, whoAmI, type ActionContext } from "../server/actions.ts";
import { placeIndex } from "../shared/places.ts";
import type { AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;
const app = (id: string, extra: Partial<AgentView> = {}) =>
  view({ key: `codex-app:${id}`, source: "codex-app", app: { id, model: null }, ...extra });
const idea = (id: string, ws: string, name = id): IdeaView => ({
  id, workstreamId: ws, parentId: null, name, description: "", status: "open", pending: null, latestFinding: null,
  rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false,
});

describe("placeIndex", () => {
  const ws: WorkstreamView = { id: "W", name: "theory", mainId: "M", threadIds: ["M", "T"], orchestratorId: "O" };
  const agents: AgentView[] = [
    app("m", { id: "M" }),
    app("t", { id: "T", ideaId: "I1" }),
    { ...herdrView("w1:p1", "claude"), id: "O" },
    { ...herdrView("w1:p2", "codex"), id: "X", ideaId: "I1", ideaLabel: "reviewer" },
    { ...herdrView("w1:p3", "codex"), id: "R", ideaId: "W" },
    view({ key: "claude-subagent:s", source: "claude-subagent", id: "S", parentKey: "codex-app:t", parentSource: "claude-subagent" }),
    { ...herdrView("w9:p9", "codex"), id: "U", parentKey: "herdr:w1:p1", parentSource: "declared" },
  ];
  const idx = placeIndex(agents, [ws], [idea("I1", "W", "OT cost")]);

  it("places every agent from the map and the workstream, without a tree", () => {
    expect(agents.map((a) => idx.of(a).kind)).toEqual(["main", "idea", "orchestrator", "worker", "worker", "subagent", "unlinked"]);
    expect(idx.of(agents[3]!)).toMatchObject({ idea: "OT cost", label: "reviewer" });
    expect(idx.of(agents[4]!)).toMatchObject({ idea: null });
  });

  it("counts members by place; an old 'reports to' link does not make a member", () => {
    expect(idx.members("W").map((a) => a.id)).toEqual(["M", "T", "O", "X", "R", "S"]);
  });
});

function setup() {
  const reg = new Registry(":memory:");
  const main = app("main");
  const orch = herdrView("w1:p1", "claude", "s-o");
  const worker = herdrView("w1:p2", "codex", "s-w");
  const rows = reg.reconcile([main, orch, worker], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;
  const ws = reg.createWorkstream("theory", id(main), T0);
  reg.setOrchestrator(ws.id, id(orch));
  const agents = [main, orch, worker].map((v) => ({ ...v, id: id(v) }));
  const workstreams = (): WorkstreamView[] =>
    reg.listWorkstreams().map((w) => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids, orchestratorId: w.orchestrator_id ?? null }));
  const sent: string[] = [];
  const ctx: ActionContext = { registry: reg, agents, parentOf: new Map(), prompt: async (p, t) => void sent.push(`${p}: ${t}`), now: () => T0, workstreams: workstreams() };
  return { reg, ws, ctx, sent, id, main, orch, worker };
}

describe("the stored orchestrator", () => {
  it("is the only writer, without any role", () => {
    const { ctx } = setup();
    expect(ideaAction(ctx, { actor: "w1:p1", op: "propose", name: "x", why: "y" })).toMatchObject({ pending: "new" });
    expect(() => ideaAction(ctx, { actor: "w1:p2", op: "propose", name: "x" })).toThrow(/only a workstream's orchestrator/);
  });

  it("gets 'Start work on this' and is named by whoami", async () => {
    const { reg, ws, ctx, sent } = setup();
    const i = reg.addIdea(ws.id, "OT cost", "", "user", false);
    await sendIdeaToOrchestrator(ctx, i.id);
    expect(sent[0]).toMatch(/^w1:p1: /);
    expect(whoAmI(ctx, "codex-app:main")).toMatchObject({ isMain: true, orchestrator: { pane: "w1:p1" } });
  });

  it("is one per workstream, and never Main or an idea's thread", () => {
    const { reg, ws, id, main, orch } = setup();
    const other = reg.createWorkstream("other", null, T0);
    expect(() => reg.setOrchestrator(other.id, id(orch))).toThrow(/already orchestrates/);
    expect(() => reg.setOrchestrator(ws.id, id(main))).toThrow(/cannot be the orchestrator/);
  });
});

describe("assigning workers", () => {
  it("places a worker on an idea with a label, or on the whole workstream", () => {
    const { reg, ws, ctx, id, worker } = setup();
    const i = reg.addIdea(ws.id, "OT cost", "", "user", false);
    ideaAction(ctx, { actor: "w1:p1", op: "assign", agent: "w1:p2", idea: i.id, label: "reviewer" });
    expect(reg.agentIdeas().get(id(worker))).toBe(i.id);
    expect(reg.agentIdeaLabels().get(id(worker))).toBe("reviewer");
    ideaAction(ctx, { actor: "w1:p1", op: "assign", agent: "w1:p2" });
    expect(reg.agentIdeas().get(id(worker))).toBe(ws.id);
  });

  it("refuses to assign Main or the orchestrator itself", () => {
    const { ctx } = setup();
    expect(() => ideaAction(ctx, { actor: "w1:p1", op: "assign", agent: "codex-app:main" })).toThrow(/not a worker/);
    expect(() => ideaAction(ctx, { actor: "w1:p1", op: "assign", agent: "w1:p1" })).toThrow(/not a worker/);
  });
});
