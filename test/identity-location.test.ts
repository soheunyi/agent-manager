import { describe, expect, it } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { handoff, managerMessage, reachOf, resolveAgentRef, sendMessage, whoAmI, type ActionContext } from "../server/actions.ts";
import { mainWorkspace, openTarget } from "../server/open.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, livePaneOf, locationOf, stoppedHerdrView } from "../server/snapshot.ts";
import { subagentToView } from "../server/sources/claudeSubagents.ts";
import type { AgentDispatch, AgentLocation, AgentView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

function makeCtx(reg: Registry, agents: AgentView[], nowMs = T0): { ctx: ActionContext; prompts: Array<{ target: string; text: string }> } {
  const prompts: Array<{ target: string; text: string }> = [];
  const ctx: ActionContext = {
    registry: reg,
    agents,
    parentOf: new Map(),
    prompt: async (target, text) => {
      prompts.push({ target, text });
    },
    now: () => nowMs,
    workstreams: reg.listWorkstreams().map((w) => ({
      id: w.id,
      name: w.name,
      mainId: w.main_agent_id,
      threadIds: w.thread_ids,
      coordinatorId: w.coordinator_id ?? null,
    })),
  };
  return { ctx, prompts };
}

describe("identity Step 3: location field and routing", () => {
  it("finalizeKeys sets location on every view and leaves dispatch unset", () => {
    const reg = new Registry(":memory:");
    const claudeCli = herdrAgentToView({
      pane_id: "w1:p1",
      workspace_id: "w1",
      tab_id: "t1",
      agent: "claude",
      agent_status: "idle",
      cwd: "/repo",
      focused: false,
      name: "Orch",
      agent_session: { value: "s-c1" },
    });
    const agyUnknown = herdrAgentToView({
      pane_id: "w1:p2",
      workspace_id: "w1",
      tab_id: "t1",
      agent: "agy",
      agent_status: "working",
      cwd: "/repo",
      focused: false,
      name: "Boot",
      agent_session: null,
    });
    const claudeApp = view({ key: "claude-app:app-1", source: "claude-app", kind: "claude", app: { id: "app-1", model: null } });
    const codexApp = view({ key: "codex-app:codex-1", source: "codex-app", kind: "codex", app: { id: "codex-1", model: null } });
    const agyApp = view({ key: "agy-app:agy-1", source: "agy-app", kind: "agy", app: { id: "agy-1", model: null } });
    const sub = subagentToView(claudeCli, "s-c1", "sub-1", { description: "helper" }, T0, T0);
    const stoppedApp = view({
      key: "codex-app:old-1",
      source: "codex-app",
      kind: "codex",
      app: { id: "old-1", model: null },
      stopped: { paneId: null, agentSession: "old-1", stoppedAt: T0 - 5000 },
    });

    // Raw producers do not set location before finalizeKeys.
    expect(claudeCli.location).toBeUndefined();

    // First scan records a stopped herdr worker separately.
    const toStop = herdrView("w1:p9", "codex", "s-stop");
    reg.reconcile([claudeCli, agyUnknown, toStop, claudeApp, codexApp, agyApp, sub, stoppedApp], T0, true);
    const rows = reg.reconcile([claudeCli, agyUnknown, claudeApp, codexApp, agyApp, sub, stoppedApp], T0 + 10, true);
    const stoppedRow = reg.recentlyStoppedHerdr(0)[0]!;
    const stoppedHerdr = stoppedHerdrView(stoppedRow);
    expect(stoppedHerdr.location).toBeUndefined();
    rows.set(stoppedHerdr.key, stoppedRow);

    const fin = finalizeKeys([claudeCli, agyUnknown, claudeApp, codexApp, agyApp, sub, stoppedApp, stoppedHerdr], rows);
    const agents = applyRegistry(fin.views, fin.rows);
    const byKey = new Map(agents.map((a) => [a.key, a]));

    expect(byKey.get("claude:s-c1")?.location).toEqual<AgentLocation>({ kind: "herdr", paneId: "w1:p1" });
    expect(byKey.get("pane:w1:p2")?.location).toEqual<AgentLocation>({ kind: "herdr", paneId: "w1:p2" });
    expect(byKey.get("claude-app:app-1")?.location).toEqual<AgentLocation>({ kind: "app", source: "claude-app" });
    expect(byKey.get("codex-app:codex-1")?.location).toEqual<AgentLocation>({ kind: "app", source: "codex-app" });
    expect(byKey.get("agy-app:agy-1")?.location).toEqual<AgentLocation>({ kind: "app", source: "agy-app" });
    expect(byKey.get("claude-subagent:s-c1:sub-1")?.location).toEqual<AgentLocation>({ kind: "none" });
    expect(byKey.get("codex:s-stop")?.location).toEqual<AgentLocation>({ kind: "none" });
    const stoppedAppAgent = agents.find((a) => a.app?.id === "old-1");
    expect(stoppedAppAgent?.location).toEqual<AgentLocation>({ kind: "none" });
    expect(stoppedAppAgent?.key).toBe("codex-app:old-1");

    for (const a of agents) {
      expect(a.location).toBeDefined();
      expect(a.dispatch).toBeUndefined();
    }

    // Optional dispatch shape remains valid on AgentView.
    const sampleDispatch: AgentDispatch = { by: "server", at: T0, task: "step-3" };
    expect(sampleDispatch.by).toBe("server");
  });

  it("keeps Q6 desktop and herdr rows separate with distinct locations", () => {
    const reg = new Registry(":memory:");
    const appRow = view({ key: "claude-app:shared-s1", source: "claude-app", kind: "claude", app: { id: "shared-s1", model: null } });
    const cliRow = herdrView("w2:p4", "claude", "shared-s1");

    const rows = reg.reconcile([appRow, cliRow], T0, true);
    const fin = finalizeKeys([appRow, cliRow], rows);
    const agents = applyRegistry(fin.views, fin.rows);

    const appAgent = agents.find((a) => a.source === "claude-app");
    const cliAgent = agents.find((a) => a.source === "herdr");
    expect(appAgent?.id).toBeTruthy();
    expect(cliAgent?.id).toBeTruthy();
    expect(appAgent?.id).not.toBe(cliAgent?.id);
    expect(appAgent?.key).toBe("claude-app:shared-s1");
    expect(cliAgent?.key).toBe("claude:shared-s1");
    expect(appAgent?.location).toEqual<AgentLocation>({ kind: "app", source: "claude-app" });
    expect(cliAgent?.location).toEqual<AgentLocation>({ kind: "herdr", paneId: "w2:p4" });
  });

  it("preserves raw view compatibility while obeying explicit location first", () => {
    const rawHerdr = herdrView("w3:p1", "claude", "c-raw");
    const rawApp = view({ key: "codex-app:t-raw", source: "codex-app", kind: "codex", app: { id: "t-raw", model: null } });
    const rawSub = view({ key: "claude-subagent:c-raw:sub1", source: "claude-subagent", kind: "claude" });
    const rawStopped = stoppedHerdrView({
      id: "id-stop",
      source: "herdr",
      external_id: "w3:p9",
      agent_session: "s-raw",
      pane_id: "w3:p9",
      kind: "claude",
      role: "executor",
      role_note: "",
      parent_id: null,
      created_at: T0 - 1000,
      last_seen_at: T0 - 10,
      ended_at: T0,
      title: "Old",
      cwd: "/repo",
    });

    expect(locationOf(rawHerdr)).toEqual({ kind: "herdr", paneId: "w3:p1" });
    expect(livePaneOf(rawHerdr)).toBe("w3:p1");
    expect(locationOf(rawApp)).toEqual({ kind: "app", source: "codex-app" });
    expect(livePaneOf(rawApp)).toBeNull();
    expect(locationOf(rawSub)).toEqual({ kind: "none" });
    expect(locationOf(rawStopped)).toEqual({ kind: "none" });
    expect(livePaneOf(rawStopped)).toBeNull();

    // Explicit location takes precedence over raw source/herdr fields.
    const suppressed: AgentView = { ...rawHerdr, location: { kind: "none" } };
    expect(locationOf(suppressed)).toEqual({ kind: "none" });
    expect(livePaneOf(suppressed)).toBeNull();
    expect(reachOf(suppressed)).toEqual({ via: "none", why: "no route" });

    const relocated: AgentView = { ...rawHerdr, location: { kind: "herdr", paneId: "w9:p2" } };
    expect(locationOf(relocated)).toEqual({ kind: "herdr", paneId: "w9:p2" });
    expect(livePaneOf(relocated)).toBe("w9:p2");
    expect(reachOf(relocated)).toEqual({ via: "herdr", pane: "w9:p2" });

    const movedToApp: AgentView = { ...rawHerdr, location: { kind: "app", source: "agy-app" }, app: { id: "a-1", model: null } };
    expect(locationOf(movedToApp)).toEqual({ kind: "app", source: "agy-app" });
    expect(livePaneOf(movedToApp)).toBeNull();
    expect(reachOf(movedToApp)).toEqual({ via: "queue", to: "herdr:w3:p1", pickup: "inbox-check" });
    expect(openTarget(movedToApp, new Map([[movedToApp.key, movedToApp]]))).toEqual({ kind: "app", app: "Antigravity" });
  });

  it("routes reachOf, actions, openTarget, mainWorkspace, and resolveAgentRef through location", async () => {
    const reg = new Registry(":memory:");
    const main = view({
      key: "claude-app:main-1",
      source: "claude-app",
      kind: "claude",
      app: { id: "main-1", model: null },
      location: { kind: "app", source: "claude-app" },
    });
    const orchBase = herdrView("w1:p1", "claude", "orch-s1");
    const workerBase = herdrView("w1:p2", "codex", "work-s1");
    const unroutableBase = herdrView("w1:p3", "claude", "gone-s1");
    const reviewerBase = herdrView("w1:p4", "claude", "rev-s1");

    const rows = reg.reconcile([main, orchBase, workerBase, unroutableBase, reviewerBase], T0, true);
    const fin = finalizeKeys([main, orchBase, workerBase, unroutableBase, reviewerBase], rows);
    const applied = applyRegistry(fin.views, fin.rows);

    const mainAgent = applied.find((a) => a.key === "claude-app:main-1")!;
    const orchBase2 = applied.find((a) => a.key === "claude:orch-s1")!;
    const workerBase2 = applied.find((a) => a.key === "codex:work-s1")!;
    const unroutableBase2 = applied.find((a) => a.key === "claude:gone-s1")!;
    const reviewerBase2 = applied.find((a) => a.key === "claude:rev-s1")!;

    const ws = reg.createWorkstream("Loc", mainAgent.id, T0);
    reg.setCoordinator(ws.id, orchBase2.id);
    const idea = reg.addIdea(ws.id, "Idea A", "", "user", false, T0);
    reg.setAgentIdea(workerBase2.id, idea.id, orchBase2.id, T0, "step3");
    reg.update(workerBase2.id, { parentId: orchBase2.id }, new Map());

    const orch: AgentView = { ...orchBase2, location: { kind: "herdr", paneId: "w9:p2" } };
    const worker: AgentView = { ...workerBase2, parentKey: orchBase2.key, ideaId: idea.id, ideaLabel: "step3", location: { kind: "herdr", paneId: "w9:p5" } };
    const unroutable: AgentView = { ...unroutableBase2, location: { kind: "none" } };
    const reviewer: AgentView = { ...reviewerBase2, location: { kind: "herdr", paneId: "w9:p8" } };
    const agents = [mainAgent, orch, worker, unroutable, reviewer];

    const { ctx, prompts } = makeCtx(reg, agents, T0 + 100);
    ctx.parentOf.set(worker.id, orch.id);

    // resolveAgentRef uses livePaneOf (location), not stale herdr.paneId.
    expect(resolveAgentRef("w9:p2", agents)?.id).toBe(orch.id);
    expect(resolveAgentRef("pane:w9:p2", agents)?.id).toBe(orch.id);
    expect(resolveAgentRef("w1:p1", agents)).toBeNull();
    expect(resolveAgentRef("w1:p3", agents)).toBeNull();
    expect(resolveAgentRef("pane:w1:p3", agents)).toBeNull();

    // reachOf routes via location with exact existing results.
    expect(reachOf(orch)).toEqual({ via: "herdr", pane: "w9:p2" });
    expect(reachOf(mainAgent)).toEqual({
      via: "queue",
      to: "claude-app:main-1",
      notice: "claude-socket",
      claudeSession: "claude-app:main-1",
      pickup: "next-prompt",
    });
    expect(reachOf(unroutable)).toEqual({ via: "none", why: "no route" });

    // managerMessage & sendMessage deliver to location.paneId ("w9:p2") and queue-only on location:none.
    const r1 = await managerMessage(ctx, orch, "ping orch");
    expect(r1).toMatchObject({ outcome: "submitted", via: "am" });
    expect(prompts.at(-1)).toEqual({ target: "w9:p2", text: expect.stringContaining("ping orch") });

    const promptCountBefore = prompts.length;
    const r2 = await sendMessage(ctx, { from: orch.id, to: unroutable.id, text: "cannot reach" });
    expect(r2).toMatchObject({ outcome: "error", via: "am", error: "no herdr route to this agent" });
    expect(prompts).toHaveLength(promptCountBefore);

    const r3 = await sendMessage(ctx, { from: orch.id, to: mainAgent.id, text: "queued app" });
    expect(r3).toMatchObject({ outcome: "queued", via: "am" });
    expect(prompts).toHaveLength(promptCountBefore);

    // whoAmI & ideaAction & handoff emit relocated pane from location.
    expect(whoAmI(ctx, mainAgent.id)).toMatchObject({
      isMain: true,
      coordinator: { pane: "w9:p2", key: "claude:orch-s1" },
    });
    expect(ideaAction(ctx, { actor: "w9:p2", op: "list" })).toMatchObject({
      agents: expect.arrayContaining([expect.objectContaining({ key: "codex:work-s1", pane: "w9:p5" })]),
    });
    const blockedHandoff = await handoff(ctx, { actor: orch.id, worker: worker.id, to: unroutable.id, note: "blocked" });
    expect(blockedHandoff.change).toMatchObject({ outcome: "delivery_failed", new_parent_id: unroutable.id });

    const handoffRes = await handoff(ctx, { actor: orch.id, worker: worker.id, to: reviewer.id, note: "done" });
    expect(handoffRes.change).toMatchObject({ outcome: "applied", new_parent_id: reviewer.id });
    expect(prompts.at(-1)).toEqual({ target: "w9:p8", text: expect.stringContaining("w9:p5") });

    // openTarget & mainWorkspace obey location.
    const byKey = new Map(agents.map((a) => [a.key, a]));
    expect(openTarget(orch, byKey)).toEqual({ kind: "herdr", paneId: "w9:p2" });
    expect(openTarget(unroutable, byKey)).toBeNull();
    expect(mainWorkspace([unroutable])).toBeNull();
    const movedWorkspaceWorker: AgentView = {
      ...worker,
      herdr: { ...worker.herdr!, workspaceId: "w9" },
      location: { kind: "herdr", paneId: "w9:p5" },
    };
    expect(mainWorkspace([unroutable, movedWorkspaceWorker])).toBe("w9");
  });

  it("Registry.liveByPane follows pane moves and omits ended panes", () => {
    const reg = new Registry(":memory:");
    const p1 = herdrView("w4:p1", "claude", "sess-live");
    reg.reconcile([p1], T0, true);
    expect(reg.liveByPane("w4:p1")?.agent_session).toBe("sess-live");

    // Session moves to w4:p7 on the next scan.
    const moved = herdrView("w4:p7", "claude", "sess-live");
    reg.reconcile([moved], T0 + 10, true);
    expect(reg.liveByPane("w4:p1")).toBeUndefined();
    expect(reg.liveByPane("w4:p7")?.agent_session).toBe("sess-live");

    // Agent disappears: no live row owns w4:p7.
    reg.reconcile([], T0 + 20, true);
    expect(reg.liveByPane("w4:p7")).toBeUndefined();
  });
});
