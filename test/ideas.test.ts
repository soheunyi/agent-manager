// Idea map (PLAN 4.14): approval rules, orchestrator-only writes, sending an idea to the orchestrator.

import { describe, expect, it } from "vitest";
import { Registry, applyRegistry } from "../server/registry.ts";
import { ideaAction, sendIdeaToOrchestrator, type ActionContext } from "../server/actions.ts";
import type { AgentView, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

function setup() {
  const reg = new Registry(":memory:");
  const ui = view({ key: "claude-app:local_ui", app: { id: "local_ui", model: null }, role: "user-interface" });
  const orch = { ...herdrView("w1:p1", "claude", "s-orch"), parentKey: ui.key, parentSource: "declared" as const };
  const worker = { ...herdrView("w1:p2", "codex", "s-w"), parentKey: orch.key, parentSource: "declared" as const };
  const outsider = herdrView("w9:p1", "claude", "s-out");
  const rows = reg.reconcile([ui, orch, worker, outsider], T0, true);
  const id = (v: AgentView) => rows.get(v.key)!.id;
  reg.update(id(orch), { role: "orchestrator" }, new Map());
  reg.update(id(outsider), { role: "orchestrator" }, new Map());
  const ws = reg.createWorkstream("theory", id(ui), T0);
  const agents = applyRegistry([ui, orch, worker, outsider], new Map([...rows].map(([k, r]) => [k, reg.get(r.id)!])));
  const workstreams: WorkstreamView[] = [{ id: ws.id, name: ws.name, mainId: id(ui), threadIds: [id(ui)] }];
  const sent: string[] = [];
  const ctx: ActionContext = {
    registry: reg,
    agents,
    parentOf: new Map(),
    prompt: async (pane, text) => void sent.push(`${pane}: ${text}`),
    now: () => T0 + 5,
    workstreams,
  };
  return { reg, ws, ctx, sent, id, orch, worker };
}

describe("idea approval", () => {
  it("keeps an orchestrator's idea pending until the user accepts; rejecting deletes it", () => {
    const { reg, ws, ctx } = setup();
    const a = ideaAction(ctx, { actor: "w1:p1", op: "propose", name: "OT cost" }) as { id: string; pending: string };
    expect(a.pending).toBe("new");
    expect(() => ideaAction(ctx, { actor: "w1:p1", op: "propose", idea: a.id, name: "child" })).toThrow(/waiting/);
    reg.resolveIdea(a.id, true);
    expect(reg.getIdea(a.id)).toMatchObject({ pending: null, status: "open", workstream_id: ws.id, parent_id: null });
    const b = ideaAction(ctx, { actor: "w1:p1", op: "propose", idea: a.id, name: "entropic reg" }) as { id: string };
    expect(reg.resolveIdea(b.id, false)).toBeNull();
    expect(reg.getIdea(b.id)).toBeUndefined();
  });

  it("applies active at once, and waits for the user on done and dropped", () => {
    const { reg, ws, ctx } = setup();
    const idea = reg.addIdea(ws.id, "scoring", "", "user", false);
    ideaAction(ctx, { actor: "w1:p1", op: "status", idea: idea.id, status: "active" });
    expect(reg.getIdea(idea.id)!.status).toBe("active");
    ideaAction(ctx, { actor: "w1:p1", op: "status", idea: idea.id, status: "done" });
    expect(reg.getIdea(idea.id)).toMatchObject({ status: "active", pending: "done" });
    reg.resolveIdea(idea.id, true);
    expect(reg.getIdea(idea.id)).toMatchObject({ status: "done", pending: null });
  });

  it("lets the user add and change ideas directly", () => {
    const { reg, ws } = setup();
    const idea = reg.addIdea(ws.id, "mine", "why", "user", false);
    expect(idea.pending).toBeNull();
    reg.updateIdea(idea.id, { status: "dropped", name: "mine v2" });
    expect(reg.getIdea(idea.id)).toMatchObject({ status: "dropped", name: "mine v2" });
    expect(() => reg.updateIdea(idea.id, { status: "nope" })).toThrow(/status/);
  });
});

describe("orchestrator-only writes", () => {
  it("refuses a worker, and an orchestrator of another workstream", () => {
    const { ctx } = setup();
    expect(() => ideaAction(ctx, { actor: "w1:p2", op: "propose", name: "x" })).toThrow(/only a workstream's orchestrator/);
    expect(() => ideaAction(ctx, { actor: "w9:p1", op: "propose", name: "x" })).toThrow(/in no workstream/);
  });

  it("posts findings without approval and puts an agent on an idea", () => {
    const { reg, ws, ctx, id, worker } = setup();
    const idea = reg.addIdea(ws.id, "scoring", "", "user", false);
    ideaAction(ctx, { actor: "w1:p1", op: "finding", idea: idea.id, text: "12% better" });
    ideaAction(ctx, { actor: "w1:p1", op: "finding", text: "root note" });
    expect(reg.latestFindings().get(idea.id)!.text).toBe("12% better");
    expect(reg.latestFindings().get(ws.id)!.text).toBe("root note");
    ideaAction(ctx, { actor: "w1:p1", op: "assign", agent: "w1:p2", idea: idea.id });
    expect(reg.agentIdeas().get(id(worker))).toBe(idea.id);
    const listed = ideaAction(ctx, { actor: "w1:p1", op: "list" }) as { ideas: { id: string; parent: string }[] };
    expect(listed.ideas).toEqual([expect.objectContaining({ id: idea.id, parent: "root" })]);
  });
});

describe("send an idea to the orchestrator", () => {
  it("delivers one herdr prompt to the workstream's orchestrator", async () => {
    const { reg, ws, ctx, sent } = setup();
    const idea = reg.addIdea(ws.id, "scoring", "compare A and B", "user", false);
    const m = await sendIdeaToOrchestrator(ctx, idea.id);
    expect(m.outcome).toBe("submitted");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^w1:p1: .*"scoring".*compare A and B/);
  });
});

describe("idea agents (one app thread per idea)", () => {
  it("makes a user-linked thread the idea's one agent and adds it to the workstream", async () => {
    const { reg, ws } = setup();
    const t1 = view({ key: "codex-app:t1", source: "codex-app", app: { id: "t1", model: null } });
    const t2 = view({ key: "agy-app:c2", source: "agy-app", app: { id: "c2", model: null } });
    const rows = reg.reconcile([t1, t2], T0, true);
    const [id1, id2] = [rows.get(t1.key)!.id, rows.get(t2.key)!.id];
    const idea = reg.addIdea(ws.id, "OT cost", "", "user", false);
    reg.setAgentIdea(id1, idea.id, "user");
    expect(reg.workstreamOf(id1)).toBe(ws.id);
    reg.setAgentIdea(id2, idea.id, "user");
    expect(reg.agentIdeas().get(id1)).toBeUndefined();
    expect(reg.agentIdeas().get(id2)).toBe(idea.id);
    expect(() => reg.setAgentIdea(id2, ws.id, "user")).toThrow(/Main/);
  });

  it("tells an idea agent its idea and its orchestrator's pane", async () => {
    const { reg, ws, ctx } = setup();
    const { whoAmI } = await import("../server/actions.ts");
    const t1 = view({ key: "codex-app:t1", source: "codex-app", app: { id: "t1", model: null } });
    const id1 = reg.reconcile([t1], T0, true).get(t1.key)!.id;
    const idea = reg.addIdea(ws.id, "OT cost", "why", "user", false);
    reg.setAgentIdea(id1, idea.id, "user");
    const me = { ...t1, id: id1, ideaId: idea.id };
    const out = whoAmI(
      { ...ctx, agents: [...ctx.agents, me], workstreams: [{ ...ctx.workstreams![0]!, threadIds: [...ctx.workstreams![0]!.threadIds, id1] }] },
      "codex-app:t1",
    ) as { idea: { name: string }; orchestrator: { pane: string }; isMain: boolean };
    expect(out.idea.name).toBe("OT cost");
    expect(out.orchestrator.pane).toBe("w1:p1");
    expect(out.isMain).toBe(false);
  });
});
