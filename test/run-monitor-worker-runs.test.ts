import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRuntimeHerdr } from "../server/dispatch.ts";
import { workerChanges, type WorkerMemo } from "../server/health.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { handleWorkerRunRoute } from "../server/workerRunRoutes.ts";
import type { HerdrAgent, HerdrTab } from "../server/herdr.ts";
import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import { view } from "./helpers.ts";

const registries: Registry[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
});

function mockHttp(method: string, urlPath: string) {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  const res = new ServerResponse(req);
  let statusCode = 0;
  let body = "";
  const sendJson = (_res: ServerResponse, status: number, payload: unknown) => {
    statusCode = status;
    body = JSON.stringify(payload);
  };
  return {
    req,
    res,
    url: new URL(urlPath, "http://127.0.0.1:7777"),
    sendJson,
    result: () => ({ status: statusCode, body: JSON.parse(body) }),
  };
}

describe("worker_runs log and GET /api/worker-runs (Items 1 & 3)", () => {
  it("records one row per dispatch and closes it on finished, blocked, and stopped WorkerEvents", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1_800_000_000_000;
    const wsRow = reg.createWorkstream("Agent Manager", null, now);
    const ideaRow = reg.addIdea(wsRow.id, "Efficiency", "", "user", false, now);

    const orch: HerdrAgent = {
      pane_id: "w1:p1", workspace_id: "w1", tab_id: "t1", agent: "claude",
      agent_status: "idle", focused: true, agent_session: { value: "orch-1" },
    };
    const agents: HerdrAgent[] = [orch];
    const tabs: HerdrTab[] = [
      { tab_id: "t1", workspace_id: "w1", number: 1, label: "main", focused: true, pane_count: 1, agent_status: "idle" },
      { tab_id: "t2", workspace_id: "w1", number: 2, label: "workers", focused: false, pane_count: 0, agent_status: "idle" },
    ];
    let seq = 0;
    const panes: { pane_id: string; tab_id: string; workspace_id: string; agent: string | null }[] = [];
    let snap: Snapshot = {
      generatedAt: now, agents: [], health: [],
      workstreams: [{ id: wsRow.id, name: wsRow.name, mainId: null, threadIds: [], coordinatorId: null }],
      ideas: [{ id: ideaRow.id, workstreamId: wsRow.id, parentId: null, name: ideaRow.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
      usage: [{ provider: "claude", plan: null, windows: [], updatedAt: now, stale: false, headroom: 80, note: null, authError: null }],
    };

    const refresh = async () => {
      const views = agents.map(herdrAgentToView);
      const rows = reg.reconcile(views, now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: applyRegistry(finalized.views, finalized.rows, reg) };
      const orchRow = reg.liveByPane("w1:p1");
      if (orchRow && !snap.workstreams![0]!.coordinatorId) {
        reg.setCoordinator(wsRow.id, orchRow.id);
        snap.workstreams![0]!.coordinatorId = orchRow.id;
      }
      const agentIdeas = reg.agentIdeas();
      const agentLabels = reg.agentIdeaLabels();
      snap.agents = snap.agents.map((a) => ({
        ...a,
        ...(agentIdeas.has(a.id) ? { ideaId: agentIdeas.get(a.id) } : {}),
        ...(agentLabels.has(a.id) ? { ideaLabel: agentLabels.get(a.id) } : {}),
      }));
      reg.recordStatuses(snap.agents, now);
    };

    const herdr: DispatchRuntimeHerdr = {
      listWorkspaces: async () => [{ workspace_id: "w1", label: "AM" }],
      createWorkspace: vi.fn(),
      listTabs: async () => tabs,
      createTab: async () => {
        const pane_id = `w1:pw${++seq}`;
        panes.push({ pane_id, tab_id: "t2", workspace_id: "w1", agent: null });
        return { tab: tabs[1]!, root_pane: { pane_id, terminal_id: `term-${pane_id}`, workspace_id: "w1", tab_id: "t2", focused: false, agent: null, agent_status: "idle" } };
      },
      listPanes: async () => panes,
      splitTargetPane: async () => {
        const pane_id = `w1:pw${++seq}`;
        panes.push({ pane_id, tab_id: "t2", workspace_id: "w1", agent: null });
        return { pane_id };
      },
      getPane: async (paneId) => {
        const ag = agents.find((a) => a.pane_id === paneId);
        return panes.some((p) => p.pane_id === paneId)
          ? { pane_id: paneId, terminal_id: `term-${paneId}`, workspace_id: "w1", tab_id: "t2", focused: false, agent: ag?.agent ?? null, agent_status: ag?.agent_status ?? "idle", agent_session: ag?.agent_session ?? null }
          : null;
      },
      getAgent: async (paneId) => agents.find((a) => a.pane_id === paneId) ?? null,
      getPaneProcessInfo: async (paneId) => {
        const ag = agents.find((a) => a.pane_id === paneId);
        return ag?.agent ? { pane_id: paneId, foreground_processes: [{ pid: 100, name: ag.agent, argv: [ag.agent] }] } : { pane_id: paneId, foreground_processes: [] };
      },
      startAgent: async (paneId, name, kind) => {
        const p = panes.find((x) => x.pane_id === paneId);
        if (p) p.agent = kind;
        agents.push({
          pane_id: paneId, workspace_id: "w1", tab_id: "t2", agent: kind, agent_status: "idle",
          focused: false, interactive_ready: true, launch_pending: false, name, agent_session: { value: `sess-${seq}` },
        });
      },
      waitForAgentReady: async (paneId) => agents.find((a) => a.pane_id === paneId)!,
      promptAgent: async (paneId) => {
        const ag = agents.find((a) => a.pane_id === paneId);
        if (ag) ag.agent_status = "working";
      },
      readAgent: async () => "Done.",
      readWorkerScreen: async () => "❯\n? for shortcuts",
    };

    const runtime = createDispatchRuntime({
      registry: reg, herdr, getSnapshot: () => snap, refresh, scheduleRefresh: vi.fn(), alertMain: vi.fn(),
      readDiffStat: async () => "", now: () => now, bindAttempts: 2, bindDelayMs: 0,
    });
    await refresh();

    const ctx = (): ActionContext => ({
      registry: reg, agents: snap.agents, parentOf: new Map(), prompt: async () => undefined, now: () => now,
      workstreams: snap.workstreams, usage: snap.usage, dispatchWorker: (inp) => runtime.dispatchFromAction(inp),
    });

    const d1 = (await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "review-pr-42-abc", brief: "Review PR #42", kind: "claude",
    })) as { agent: string; pane: string };
    await refresh();

    let memo = new Map<string, WorkerMemo>();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now).memo;

    // 1. Worker finishes -> run closed with end_kind="finished"
    now += 5000;
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "idle";
    await refresh();
    let ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now);
    memo = ch.memo;
    now += 4000;
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d1.agent, kind: "finished" });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    // 2. Second run on same agent via warm follow-up -> gets blocked
    now += 1000;
    await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "fix-pr-42-def", followUp: "review-pr-42-abc", brief: "Fix PR #42",
    });
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now).memo;

    now += 3000;
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "blocked";
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now).memo;
    now += 4000;
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d1.agent, kind: "blocked" });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    // 3. Third run -> worker stops mid-run
    now += 1000;
    const d3 = (await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "impl-3", brief: "Third task", kind: "claude",
    })) as { agent: string; pane: string };
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now).memo;

    now += 2000;
    const idx = agents.findIndex((a) => a.pane_id === d3.pane);
    agents.splice(idx, 1);
    await refresh();
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d3.agent, kind: "stopped" });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    const all = reg.listWorkerRuns({ workstreamId: wsRow.id });
    expect(all).toHaveLength(3);
    expect(all.map((r) => [r.label, r.end_kind])).toEqual([
      ["impl-3", "stopped"],
      ["fix-pr-42-def", "blocked"],
      ["review-pr-42-abc", "finished"],
    ]);
    for (const r of all) {
      expect(r.dispatched_at).toBeTypeOf("number");
      expect(r.ended_at).toBeGreaterThanOrEqual(r.dispatched_at);
    }

    // Check read-only GET /api/worker-runs route
    const rAll = mockHttp("GET", `/api/worker-runs?workstreamId=${wsRow.id}`);
    expect(handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: rAll.sendJson }, rAll.req, rAll.res, rAll.url, "GET")).toBe(true);
    expect(rAll.result().status).toBe(200);
    expect(rAll.result().body.runs).toHaveLength(3);

    // PR #420 run must NOT match ?pr=42 (neither label nor task text)
    const otherAgent = d3.agent;
    reg.recordWorkerRun({ agentId: otherAgent, workstreamId: wsRow.id, ideaId: ideaRow.id, label: "review-pr-420-xyz", task: "Review PR #420", dispatchedAt: now + 5 });
    reg.closeWorkerRun(otherAgent, "finished", now + 20);
    const rPr = mockHttp("GET", "/api/worker-runs?pr=42");
    expect(handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: rPr.sendJson }, rPr.req, rPr.res, rPr.url, "GET")).toBe(true);
    expect(rPr.result().body.runs.map((x: { label: string }) => x.label)).toEqual(["fix-pr-42-def", "review-pr-42-abc"]);

    // Keyset pagination (limit + beforeId) retrieves all runs across pages
    const p1 = mockHttp("GET", `/api/worker-runs?workstreamId=${wsRow.id}&limit=2`);
    handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: p1.sendJson }, p1.req, p1.res, p1.url, "GET");
    expect(p1.result().body.runs).toHaveLength(2);
    expect(p1.result().body.nextBeforeId).toBeTypeOf("number");
    const p2 = mockHttp("GET", `/api/worker-runs?workstreamId=${wsRow.id}&limit=2&beforeId=${p1.result().body.nextBeforeId}`);
    handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: p2.sendJson }, p2.req, p2.res, p2.url, "GET");
    expect(p2.result().body.runs).toHaveLength(2);

    const rPost = mockHttp("POST", "/api/worker-runs");
    expect(handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: rPost.sendJson }, rPost.req, rPost.res, rPost.url, "POST")).toBe(true);
    expect(rPost.result().status).toBe(405);

    // Check activitySeq in op:"health" advances when ONLY a member status changes or a message is logged
    const h1 = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "working";
    await refresh();
    const hStatus = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    expect(hStatus.activitySeq).not.toBe(h1.activitySeq);

    reg.logMessage({ from_agent_id: null, to_agent_id: snap.workstreams![0]!.coordinatorId!, text: "ping", sent_at: now + 10, via: "am", outcome: "submitted", error: null });
    const h2 = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    expect(h2.activitySeq).not.toBe(hStatus.activitySeq);
  });

  it("ignores delayed prior completion events that arrive after a warm follow-up started on the same agent", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 100;
    const ws = reg.createWorkstream("AM", null, now);
    const workerView = view({ key: "claude:w1", source: "herdr", kind: "claude", herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "s1" } });
    const workerId = reg.reconcile([workerView], now, true).get(workerView.key)!.id;
    const run1 = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: ws.id, label: "run-1", task: "First", dispatchedAt: 100 });
    const snap: Snapshot = { generatedAt: 200, agents: applyRegistry([workerView], reg.reconcile([workerView], 200, true), reg), health: [] };

    // Follow-up dispatches at t=200 before delayed finish event from run1 arrives (both with t=190 and late t=210 via runId)
    const run2 = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: ws.id, label: "run-2", task: "Second", dispatchedAt: 200 });
    const dr = {
      markDispatched: reg.markDispatched.bind(reg),
      dispatchedWorkers: reg.dispatchedWorkers.bind(reg),
      closeDispatched: reg.closeDispatched.bind(reg),
      recordWorkerRun: reg.recordWorkerRun.bind(reg),
      closeWorkerRun: reg.closeWorkerRun.bind(reg),
    };
    reg.markDispatched(workerId, ws.id, "run-2", "Second", 200);

    // Delayed event captured for run1 (runId = run1.id) at t=190 or t=210 must NOT close run2
    expect(dr.closeWorkerRun(workerId, "finished", 190)).toBe(false);
    expect(dr.closeWorkerRun(workerId, "finished", 210, run1.id)).toBe(false);
    const openRun2 = reg.listWorkerRuns({ agentId: workerId }).find((r) => r.id === run2.id)!;
    expect(openRun2.ended_at).toBeNull();

    // Closing run2 with its own runId works cleanly with non-negative duration
    expect(dr.closeWorkerRun(workerId, "finished", 260, run2.id)).toBe(true);
    const closedRun2 = reg.listWorkerRuns({ agentId: workerId }).find((r) => r.id === run2.id)!;
    expect(closedRun2.ended_at).toBe(260);
    expect(closedRun2.end_kind).toBe("finished");
    void snap;
  });

  it("rebinds an open worker_run when followRotatedSessions moves agent links", () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const ws = reg.createWorkstream("AM", null, 100);
    const oldView = view({ key: "claude:old", source: "herdr", kind: "claude", herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "old" } });
    const oldId = reg.reconcile([oldView], 100, true).get(oldView.key)!.id;
    reg.markDispatched(oldId, ws.id, "worker-1", "task", 100);
    reg.recordWorkerRun({ agentId: oldId, workstreamId: ws.id, ideaId: ws.id, label: "worker-1", task: "task", dispatchedAt: 100 });

    const newView = view({ key: "claude:new", source: "herdr", kind: "claude", herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "new" } });
    const newId = reg.reconcile([newView], 200, true).get(newView.key)!.id;
    expect(newId).not.toBe(oldId);

    reg.moveAgentLinks(oldId, newId);
    expect(reg.listWorkerRuns({ agentId: newId })).toHaveLength(1);
    expect(reg.listWorkerRuns({ agentId: oldId })).toHaveLength(0);
  });
});
