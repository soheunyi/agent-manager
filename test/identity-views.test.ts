import { describe, expect, it } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { reachOf, resolveAgentRef, whoAmI, type ActionContext } from "../server/actions.ts";
import { healthReport } from "../server/health.ts";
import { mirrorPlan, tokenAdoptions } from "../server/mirror.ts";
import { openTarget } from "../server/open.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, stoppedHerdrView } from "../server/snapshot.ts";
import { subagentToView } from "../server/sources/claudeSubagents.ts";
import { dropSuperseded } from "../shared/following.ts";
import { placeIndex } from "../shared/places.ts";
import { buildForest } from "../shared/tree.ts";
import type { AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

describe("identity Step 2: finalized key consumers & helpers", () => {
  it("resolveAgentRef resolves product:session, pane:<id>, raw pane ID, registry ID, and post-rekey pane:<id>", () => {
    const reg = new Registry(":memory:");
    const p1 = { ...herdrView("w8:p1", "claude", "c1"), title: "Orch" };
    const p2 = { ...herdrView("w8:p2", "agy", null), title: "Booting" };
    const app = view({ key: "codex-app:t1", source: "codex-app", kind: "codex", app: { id: "t1", model: null } });

    const rows = reg.reconcile([p1, p2, app], T0, true);
    const fin = finalizeKeys([p1, p2, app], rows);
    const agents = applyRegistry(fin.views, fin.rows);

    expect(resolveAgentRef("claude:c1", agents)?.id).toBe(rows.get(p1.key)!.id);
    expect(resolveAgentRef("pane:w8:p2", agents)?.id).toBe(rows.get(p2.key)!.id);
    expect(resolveAgentRef("w8:p1", agents)?.id).toBe(rows.get(p1.key)!.id);
    expect(resolveAgentRef("w8:p2", agents)?.id).toBe(rows.get(p2.key)!.id);
    expect(resolveAgentRef(rows.get(p1.key)!.id, agents)?.key).toBe("claude:c1");
    expect(resolveAgentRef("codex-app:t1", agents)?.id).toBe(rows.get(app.key)!.id);

    // After w8:p2 rekeys to agy-cli:a2, stale `pane:w8:p2` reference still resolves to live pane w8:p2.
    const p2After = { ...herdrView("w8:p2", "agy", "a2"), title: "Booted" };
    const rows2 = reg.reconcile([p1, p2After, app], T0 + 10, true);
    const fin2 = finalizeKeys([p1, p2After, app], rows2);
    const agents2 = applyRegistry(fin2.views, fin2.rows);
    expect(resolveAgentRef("agy-cli:a2", agents2)?.id).toBe(rows.get(p2.key)!.id);
    expect(resolveAgentRef("pane:w8:p2", agents2)?.id).toBe(rows.get(p2.key)!.id);
  });

  it("keeps tree, places, mirror, openTarget, whoAmI, and health consistent across finalized and stopped keys", () => {
    const reg = new Registry(":memory:");
    const main = { ...view({ key: "claude-app:local_m", app: { id: "local_m", model: null } }), title: "Main" };
    const orch = { ...herdrView("w8:p1", "claude", "orch-s1"), title: "Orch" };
    const worker = { ...herdrView("w8:p4", "agy", "work-s1"), title: "Worker" };
    const unknown = { ...herdrView("w8:p5", "codex", null), title: "Temp" };
    const sub = subagentToView(orch, "orch-s1", "sub-a1", { description: "Sub" }, T0, T0);

    const rows = reg.reconcile([main, orch, worker, unknown, sub], T0, true);
    const ws = reg.createWorkstream("Core", rows.get(main.key)!.id, T0);
    reg.setCoordinator(ws.id, rows.get(orch.key)!.id);
    const idea = reg.addIdea(ws.id, "Idea 1", "", "user", false, T0);
    reg.setAgentIdea(rows.get(worker.key)!.id, idea.id, rows.get(orch.key)!.id, T0, "impl");
    reg.update(rows.get(worker.key)!.id, { parentId: rows.get(orch.key)!.id }, new Map());

    // Simulate worker stopping on the next scan while unknown remains live.
    const rows2 = reg.reconcile([main, orch, unknown, sub], T0 + 10, true);
    const stoppedWorkerRow = reg.recentlyStoppedHerdr(0)[0]!;
    const stoppedWorkerView = stoppedHerdrView(stoppedWorkerRow);
    rows2.set(stoppedWorkerView.key, stoppedWorkerRow);

    const fin = finalizeKeys([main, orch, unknown, sub, stoppedWorkerView], rows2);
    const ideasByAgent = reg.agentIdeas();
    const labelsByAgent = reg.agentIdeaLabels();
    const agents = applyRegistry(fin.views, fin.rows).map((a) => ({
      ...a,
      ...(ideasByAgent.has(a.id) ? { ideaId: ideasByAgent.get(a.id) } : {}),
      ...(labelsByAgent.has(a.id) ? { ideaLabel: labelsByAgent.get(a.id) } : {}),
    }));
    const byKey = new Map(agents.map((a) => [a.key, a]));

    // Keys and parentKeys:
    expect(byKey.has("claude:orch-s1")).toBe(true);
    expect(byKey.has("pane:w8:p5")).toBe(true);
    expect(byKey.has("agy-cli:work-s1")).toBe(true); // stopped worker keeps canonical key when unique (D3)
    expect(byKey.get("claude-subagent:orch-s1:sub-a1")?.parentKey).toBe("claude:orch-s1");
    expect(byKey.get("agy-cli:work-s1")?.parentKey).toBe("claude:orch-s1");

    // Tree, places, dropSuperseded, openTarget:
    const forest = buildForest(agents);
    const orchNode = forest.find((n) => n.agent.key === "claude:orch-s1");
    expect(orchNode?.children.map((c) => c.agent.key).sort()).toEqual(["agy-cli:work-s1", "claude-subagent:orch-s1:sub-a1"]);

    const wsViews = reg.listWorkstreams().map((w) => ({
      id: w.id,
      name: w.name,
      mainId: w.main_agent_id,
      threadIds: w.thread_ids,
      coordinatorId: w.coordinator_id ?? null,
    }));
    const ideaViews = reg.listIdeas().map((i) => ({
      id: i.id,
      workstreamId: i.workstream_id,
      parentId: i.parent_id,
      name: i.name,
      description: i.description,
      status: i.status,
      pending: i.pending,
      latestFinding: null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    }));
    const places = placeIndex(agents, wsViews, ideaViews);
    expect(places.of(byKey.get("agy-cli:work-s1")!).kind).toBe("worker");
    expect(places.of(byKey.get("claude-subagent:orch-s1:sub-a1")!).kind).toBe("subagent");

    expect(openTarget(byKey.get("claude-subagent:orch-s1:sub-a1")!, byKey)).toEqual({ kind: "herdr", paneId: "w8:p1" });
    expect(openTarget(byKey.get("agy-cli:work-s1")!, byKey)).toMatchObject({
      kind: "resume",
      agentKind: "agy",
      args: ["--conversation", "work-s1"],
    });
    expect(reachOf(byKey.get("pane:w8:p5")!)).toEqual({ via: "herdr", pane: "w8:p5" });
    expect(dropSuperseded(agents, new Set(wsViews[0]!.threadIds)).some((a) => a.key === "agy-cli:work-s1")).toBe(true);

    // Mirror & tokenAdoptions work with finalized keys:
    const unknownWithTok: AgentView = {
      ...byKey.get("pane:w8:p5")!,
      herdr: { ...byKey.get("pane:w8:p5")!.herdr!, tokens: { am_role: "reviewer", am_parent: "claude:orch-s1" } },
    };
    expect(tokenAdoptions([byKey.get("claude:orch-s1")!, unknownWithTok], fin.rows, new Map())).toEqual([
      { id: unknownWithTok.id, patch: { role: "reviewer", parentId: byKey.get("claude:orch-s1")!.id } },
    ]);
    expect(mirrorPlan(agents, new Map()).get("w8:p4")).toBeUndefined(); // stopped views have no herdr pane to mirror

    // Actions (`whoAmI`, `ideaAction` list) & `healthReport`:
    const ctx: ActionContext = {
      registry: reg,
      agents,
      parentOf: new Map(),
      prompt: async () => undefined,
      now: () => T0 + 10,
      workstreams: wsViews,
    };
    expect(whoAmI(ctx, "claude-app:local_m")).toMatchObject({
      isMain: true,
      coordinator: { pane: "w8:p1", key: "claude:orch-s1" },
    });
    expect(ideaAction(ctx, { actor: "w8:p1", op: "list" })).toMatchObject({
      agents: expect.arrayContaining([expect.objectContaining({ key: "agy-cli:work-s1", pane: "w8:p4" })]),
    });
    const health = healthReport({
      ws: wsViews[0]!,
      agents,
      workstreams: wsViews,
      ideas: ideaViews,
      now: T0 + 10,
      oldestQueued: new Map(),
      errors: [],
    });
    expect(health.workers).toHaveLength(1);
    expect(health.workers[0]).toMatchObject({ ref: "w8:p4", status: "stopped", resume: "agy --conversation work-s1" });
  });
});
