import fs from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ideaAction, type ActionContext } from "../server/actions.ts";
import { createDispatchRuntime, type DispatchRuntimeHerdr } from "../server/dispatch.ts";
import { idleNoticeEvents, SETTLE_MS, workerChanges, type WorkerMemo } from "../server/health.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { handleWorkerRunRoute, toWorkerRunView } from "../server/workerRunRoutes.ts";
import { HerdrError, type HerdrAgent, type HerdrTab } from "../server/herdr.ts";
import type { Snapshot, WorkstreamView } from "../shared/types.ts";
import { view } from "./helpers.ts";

const registries: Registry[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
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
    const runIdOf = (id: string) => runtime.activeRunId(id);
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;

    // 1. Worker finishes -> run closed with end_kind="finished"
    now += 5000;
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "idle";
    await refresh();
    let ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    now += 4000;
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d1.agent, kind: "finished" });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    // 2. Second run on same agent via warm follow-up -> gets blocked
    now += 1000;
    await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "fix-pr-42-def", followUp: "review-pr-42-abc", brief: "Fix PR #42",
    });
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;

    now += 3000;
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "blocked";
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;
    now += 4000;
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d1.agent, kind: "blocked" });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    // 3. Third run -> worker stops mid-run
    now += 1000;
    const d3 = (await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "impl-3", brief: "Third task", kind: "claude",
    })) as { agent: string; pane: string };
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;

    now += 2000;
    const idx = agents.findIndex((a) => a.pane_id === d3.pane);
    agents.splice(idx, 1);
    await refresh();
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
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
    const pr420Run = reg.recordWorkerRun({ agentId: otherAgent, workstreamId: wsRow.id, ideaId: ideaRow.id, label: "review-pr-420-xyz", task: "Review PR #420", dispatchedAt: now + 5 });
    reg.closeWorkerRun(otherAgent, "finished", now + 20, pr420Run.id);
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
    // Outgoing error from a workstream member (even to an outside recipient) must also advance activitySeq
    reg.logMessage({ from_agent_id: snap.workstreams![0]!.coordinatorId!, to_agent_id: "outside-recipient", text: "outbound fail", sent_at: now + 15, via: "am", outcome: "error", error: "blocked" });
    const h3 = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    expect(h3.activitySeq).not.toBe(h2.activitySeq);
  });

  it("ignores delayed prior completion events and never falls back to closing latest open run without explicit runId", async () => {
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

    // Missing/zero runId or delayed run1.id must NEVER fall back to closing run2
    expect(dr.closeWorkerRun(workerId, "finished", 250, 0)).toBe(false);
    expect(dr.closeWorkerRun(workerId, "finished", 190, run2.id)).toBe(false);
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

  it("captures run identity at transition and holds it across settleMs debounce and batch holds", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("AM", null, now);
    const idea = reg.addIdea(ws.id, "Eff", "", "user", false, now);

    const orchRaw = view({
      key: "claude:orch", source: "herdr", kind: "claude", status: "working",
      herdr: { paneId: "w1:p1", workspaceId: "w1", tabId: "t1", name: null, focused: false, agentSession: "s-orch" },
    });
    const workerRaw = view({
      key: "claude:w1", source: "herdr", kind: "claude", status: "working",
      herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "s-w1" },
    });
    const rMap = reg.reconcile([orchRaw, workerRaw], now, true);
    const orchId = rMap.get(orchRaw.key)!.id;
    const workerId = rMap.get(workerRaw.key)!.id;
    reg.setCoordinator(ws.id, orchId);
    reg.setAgentIdea(workerId, idea.id, orchId, now, "worker-1");
    reg.markDispatched(workerId, ws.id, "worker-1", "Run 1", now);

    const herdrStub: DispatchRuntimeHerdr = {
      listWorkspaces: async () => [],
      createWorkspace: vi.fn(),
      listTabs: async () => [],
      createTab: vi.fn(),
      listPanes: async () => [],
      splitTargetPane: vi.fn(),
      getPane: async () => null,
      getAgent: async () => null,
      startAgent: vi.fn(),
      waitForAgentReady: vi.fn(),
      promptAgent: vi.fn(),
      readAgent: async () => "Done.",
    };
    const snapAt = (orchStatus: "working" | "idle", wStatus: "working" | "idle"): Snapshot => ({
      generatedAt: now,
      agents: applyRegistry(
        [{ ...orchRaw, status: orchStatus }, { ...workerRaw, status: wStatus }],
        reg.reconcile([{ ...orchRaw, status: orchStatus }, { ...workerRaw, status: wStatus }], now, true),
        reg,
      ).map((a) => (a.id === workerId ? { ...a, ideaId: idea.id, ideaLabel: "worker-1" } : a)),
      health: [{ source: "herdr", ok: true, error: null, count: 2 }],
      workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [], coordinatorId: orchId }],
      ideas: [{ id: idea.id, workstreamId: ws.id, parentId: null, name: idea.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
    });
    const runtime = createDispatchRuntime({
      registry: reg, herdr: herdrStub, getSnapshot: () => snapAt("idle", "idle"), refresh: async () => {},
      scheduleRefresh: vi.fn(), alertMain: vi.fn(), readDiffStat: async () => "", now: () => now,
    });

    // Simulate run1 active in DB & runtime while worker is working
    const run1 = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: idea.id, label: "worker-1", task: "Run 1", dispatchedAt: now });
    expect(runtime.activeRunId(workerId)).toBe(run1.id);

    let memo = new Map<string, WorkerMemo>();
    let snap = snapAt("working", "working");
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, (id) => runtime.activeRunId(id)).memo;

    // At t=5000 worker transitions working -> idle (runId=1 captured at transition; settleMs=4000 NOT elapsed yet)
    now = 5000;
    snap = snapAt("working", "idle");
    let w = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, (id) => runtime.activeRunId(id));
    memo = w.memo;
    expect(w.events.get(ws.id) ?? []).toHaveLength(0);

    // At t=6000 (inside the 4s debounce window), run2 starts on the same agent before snapshot polls "working"
    now = 6000;
    const run2 = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: idea.id, label: "worker-1", task: "Run 2", dispatchedAt: now });
    expect(run2.id).not.toBe(run1.id);
    // Simulate runtime tracking run2 as active (even while run2 takes over activeRunId(workerId))
    let dynamicRunId = run2.id;

    // At t=9000 (5000 + SETTLE_MS) the debounced transition settles; must still carry run1.id (NOT run2.id!)
    now = 5000 + SETTLE_MS;
    snap = snapAt("working", "idle");
    w = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, () => dynamicRunId);
    memo = w.memo;
    const ev = w.events.get(ws.id)?.[0];
    expect(ev).toMatchObject({ agentId: workerId, kind: "finished", runId: run1.id });

    // Hold in idleNoticeEvents while coordinator is working, then flush when coordinator is idle
    let batch = idleNoticeEvents(new Map(), w.events, snap.agents, snap.workstreams!, now);
    expect(batch.ready.size).toBe(0);
    expect(batch.held.get(ws.id)?.events[0]?.runId).toBe(run1.id);
    now += 1000;
    snap = snapAt("idle", "idle");
    batch = idleNoticeEvents(batch.held, new Map(), snap.agents, snap.workstreams!, now);
    const flushed = batch.ready.get(ws.id)!;
    expect(flushed[0]?.runId).toBe(run1.id);

    // Delivering the debounced run1 event must NOT close run2
    await runtime.onWorkerTurnEvents(snap, ws.id, flushed, now);
    const storedRun2 = reg.listWorkerRuns({ agentId: workerId }).find((r) => r.id === run2.id)!;
    expect(storedRun2.end_kind).toBeNull();
    expect(storedRun2.ended_at).toBeNull();
  });

  it("recovers open runs across a server restart with unknown end time while keeping live working runs open", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-worker-runs-restart-"));
    tempDirs.push(dir);
    const dbFile = path.join(dir, "registry.db");

    const reg1 = new Registry(dbFile);
    const ws = reg1.createWorkstream("AM", null, 1000);
    const idea = reg1.addIdea(ws.id, "Recovery", "", "user", false, 1000);
    const mkWorker = (n: number, status: "working" | "idle" | "blocked") =>
      view({
        key: `claude:w${n}`, source: "herdr", kind: "claude", status,
        herdr: { paneId: `w1:p${n}`, workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: `s-${n}` },
      });
    const rIdle = mkWorker(1, "working");
    const rBlocked = mkWorker(2, "working");
    const rGone = mkWorker(3, "working");
    const rWorking = mkWorker(4, "working");
    const initMap = reg1.reconcile([rIdle, rBlocked, rGone, rWorking], 1000, true);
    const idIdle = initMap.get(rIdle.key)!.id;
    const idBlocked = initMap.get(rBlocked.key)!.id;
    const idGone = initMap.get(rGone.key)!.id;
    const idWorking = initMap.get(rWorking.key)!.id;
    for (const [n, id] of [[1, idIdle], [2, idBlocked], [3, idGone], [4, idWorking]] as const) {
      reg1.setAgentIdea(id, idea.id, "user", 1000, `w-${n}`);
      reg1.markDispatched(id, ws.id, `w-${n}`, `Task ${n}`, 1000);
      reg1.recordWorkerRun({ agentId: id, workstreamId: ws.id, ideaId: idea.id, label: `w-${n}`, task: `Task ${n}`, dispatchedAt: 1000 + n });
    }
    const seqBeforeRestart = reg1.workstreamActivitySeq(ws.id, [idIdle, idBlocked, idGone, idWorking]);
    reg1.close();

    // Reopen Registry + create new DispatchRuntime simulating process restart at t=5000
    const reg2 = new Registry(dbFile);
    registries.push(reg2);
    const postRestartViews = [mkWorker(1, "idle"), mkWorker(2, "blocked"), mkWorker(4, "working")];
    const r2Map = reg2.reconcile(postRestartViews, 5000, true);
    const snapAgents = applyRegistry(postRestartViews, r2Map, reg2);

    const herdrStub: DispatchRuntimeHerdr = {
      listWorkspaces: async () => [],
      createWorkspace: vi.fn(),
      listTabs: async () => [],
      createTab: vi.fn(),
      listPanes: async () => [],
      splitTargetPane: vi.fn(),
      getPane: async () => null,
      getAgent: async () => null,
      startAgent: vi.fn(),
      waitForAgentReady: vi.fn(),
      promptAgent: vi.fn(),
      readAgent: async () => "Done.",
    };
    let currentSnap: Snapshot = {
      generatedAt: 5000,
      agents: snapAgents,
      health: [{ source: "herdr", ok: false, error: "starting", count: 0 }],
      workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [], coordinatorId: null }],
      ideas: [{ id: idea.id, workstreamId: ws.id, parentId: null, name: idea.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
    };
    const runtime2 = createDispatchRuntime({
      registry: reg2, herdr: herdrStub, getSnapshot: () => currentSnap, refresh: async () => {},
      scheduleRefresh: vi.fn(), alertMain: vi.fn(), readDiffStat: async () => "", now: () => 5000,
    });

    // While herdr health is ok:false, recovery must wait instead of misclassifying open runs
    await runtime2.onRecoveryRefresh(currentSnap);
    expect(reg2.openWorkerRuns()).toHaveLength(4);

    // First healthy snapshot recovers dead/idle/blocked runs with end_kind and ended_at = null
    currentSnap = { ...currentSnap, health: [{ source: "herdr", ok: true, error: null, count: 3 }] };
    await runtime2.onRecoveryRefresh(currentSnap);

    const byLabel = new Map(reg2.listWorkerRuns({ workstreamId: ws.id }).map((r) => [r.label!, r]));
    expect(byLabel.get("w-1")).toMatchObject({ end_kind: "finished", ended_at: null });
    expect(toWorkerRunView(byLabel.get("w-1")!).durationMs).toBeNull();
    expect(byLabel.get("w-2")).toMatchObject({ end_kind: "blocked", ended_at: null });
    expect(toWorkerRunView(byLabel.get("w-2")!).durationMs).toBeNull();
    expect(byLabel.get("w-3")).toMatchObject({ end_kind: "stopped", ended_at: null });
    expect(toWorkerRunView(byLabel.get("w-3")!).durationMs).toBeNull();
    expect(byLabel.get("w-4")).toMatchObject({ end_kind: null, ended_at: null });
    expect(runtime2.activeRunId(idWorking)).toBe(byLabel.get("w-4")!.id);

    // Recovered closed rows (end_kind != null, ended_at == null) must NOT be treated as still open
    expect(reg2.closeWorkerRun(idIdle, "stopped", 6000, byLabel.get("w-1")!.id)).toBe(false);
    expect(reg2.listWorkerRuns({ agentId: idIdle })[0]).toMatchObject({ end_kind: "finished", ended_at: null });
    expect(reg2.workstreamActivitySeq(ws.id, [idIdle, idBlocked, idGone, idWorking])).not.toBe(seqBeforeRestart);

    // Still-working run keeps accumulating until it closes later with its real end time
    expect(reg2.closeWorkerRun(idWorking, "finished", 9000, runtime2.activeRunId(idWorking)!)).toBe(true);
    const finishedW4 = reg2.listWorkerRuns({ agentId: idWorking })[0]!;
    expect(finishedW4).toMatchObject({ end_kind: "finished", ended_at: 9000 });
    expect(toWorkerRunView(finishedW4).durationMs).toBe(9000 - finishedW4.dispatched_at);
  });

  it("paginates GET /api/worker-runs using (dispatched_at, id) cursor without skipping out-of-order rows", () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const ws = reg.createWorkstream("AM", null, 100);
    const agent = reg.reconcile([view({
      key: "claude:w1", source: "herdr", kind: "claude",
      herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "s1" },
    })], 100, true).values().next().value!.id;

    // Insert runs with non-monotonic dispatched_at vs auto-increment id (including tied dispatched_at)
    const r1 = reg.recordWorkerRun({ agentId: agent, workstreamId: ws.id, label: "r1", task: "r1", dispatchedAt: 100 });
    const r2 = reg.recordWorkerRun({ agentId: agent, workstreamId: ws.id, label: "r2", task: "r2", dispatchedAt: 300 });
    const r3 = reg.recordWorkerRun({ agentId: agent, workstreamId: ws.id, label: "r3", task: "r3", dispatchedAt: 200 });
    const r4 = reg.recordWorkerRun({ agentId: agent, workstreamId: ws.id, label: "r4", task: "r4", dispatchedAt: 200 });
    const r5 = reg.recordWorkerRun({ agentId: agent, workstreamId: ws.id, label: "r5", task: "r5", dispatchedAt: 100 });

    const seenIds: number[] = [];
    let beforeId: number | null = null;
    for (let page = 0; page < 5; page++) {
      const urlPath = beforeId === null
        ? `/api/worker-runs?workstreamId=${ws.id}&limit=2`
        : `/api/worker-runs?workstreamId=${ws.id}&limit=2&beforeId=${beforeId}`;
      const call = mockHttp("GET", urlPath);
      expect(handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: call.sendJson }, call.req, call.res, call.url, "GET")).toBe(true);
      const { runs, nextBeforeId } = call.result().body as { runs: { id: number }[]; nextBeforeId: number | null };
      seenIds.push(...runs.map((r) => r.id));
      if (nextBeforeId === null) break;
      beforeId = nextBeforeId;
    }

    // Expected order: dispatched_at desc, id desc -> r2(300,2), r4(200,4), r3(200,3), r5(100,5), r1(100,1)
    expect(seenIds).toEqual([r2.id, r4.id, r3.id, r5.id, r1.id]);
    expect(reg.listWorkerRuns({ workstreamId: ws.id, beforeId: 999999 })).toEqual([]);
    const idx = reg.getDatabase().prepare("select sql from sqlite_master where type='index' and name='worker_runs_active'").get() as { sql: string } | undefined;
    expect(idx?.sql).toContain("where end_kind is null");
  });

  it("separates definite delivery failure, uncertain delivery, and short completed turns via explicit runId", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    let now = 1000;
    const ws = reg.createWorkstream("AM", null, now);
    const workstream = { id: ws.id, name: ws.name, mainId: null, threadIds: [] };
    const idea = reg.addIdea(ws.id, "Eff", "", "user", false, now);
    let snap: Snapshot = {
      generatedAt: now, agents: [], health: [], workstreams: [workstream],
      ideas: [{ id: idea.id, workstreamId: ws.id, parentId: null, name: idea.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
      usage: [{ provider: "claude", plan: null, headroom: 80, windows: [], updatedAt: now, stale: false, note: null, authError: null }],
    };

    let promptMode: "ok" | "blocked" | "timeout" = "ok";
    const panes = [{ pane_id: "w1:p2", tab_id: "t2", workspace_id: "w1", agent: "claude" as string | null }];
    const agentState: HerdrAgent = {
      pane_id: "w1:p2", workspace_id: "w1", tab_id: "t2", agent: "claude", agent_status: "idle",
      focused: false, interactive_ready: true, launch_pending: false, agent_session: { value: "s-1" },
    };
    const refresh = async () => {
      const views = [herdrAgentToView(agentState)];
      const rows = reg.reconcile(views, now, true);
      const finalized = finalizeKeys(views, rows);
      snap = { ...snap, generatedAt: now, agents: applyRegistry(finalized.views, finalized.rows, reg) };
      reg.recordStatuses(snap.agents, now);
    };
    const runtime = createDispatchRuntime({
      registry: reg, bindAttempts: 1, bindDelayMs: 0, getSnapshot: () => snap, refresh,
      scheduleRefresh: vi.fn(), alertMain: vi.fn(), readDiffStat: async () => "", now: () => now,
      herdr: {
        listWorkspaces: async () => [{ workspace_id: "w1", label: "AM" }],
        createWorkspace: vi.fn(),
        listTabs: async () => [{ tab_id: "t2", workspace_id: "w1", label: "workers" }],
        createTab: vi.fn(),
        listPanes: async () => panes,
        splitTargetPane: vi.fn(),
        getPane: async () => ({ ...agentState, terminal_id: "t-1", agent_session: agentState.agent_session! }),
        getAgent: async () => agentState,
        getPaneProcessInfo: async () => ({ pane_id: "w1:p2", foreground_processes: [{ pid: 10, name: "claude", argv: ["claude"] }] }),
        startAgent: async () => {},
        waitForAgentReady: async () => agentState,
        readWorkerScreen: async () => "❯\n? for shortcuts",
        readAgent: async () => "Done.",
        promptAgent: async () => {
          if (promptMode === "blocked") throw new HerdrError("agent_blocked", "approval dialog");
          if (promptMode === "timeout") throw new HerdrError("timeout", "prompt timed out");
        },
      },
    });
    await refresh();
    const wId = snap.agents[0]!.id;
    reg.setAgentIdea(wId, idea.id, "user", now, "w-1");
    reg.markDispatched(wId, ws.id, "w-1", "seed", now);
    await refresh();
    const actor = { ...view({ id: "coord", key: "claude:c", source: "herdr", kind: "claude" }) };

    // 1. Short completed turn: idle -> idle between polls with idleSince advancing past reservedAt
    now = 2000;
    promptMode = "ok";
    await runtime.dispatchFromAction({
      actor, workstream, nodeId: idea.id,
      request: { idea: idea.id, label: "short-turn", brief: "Quick task", followUp: wId },
    });
    const runShort = reg.listWorkerRuns({ agentId: wId })[0]!;
    expect(runShort.delivery_status).toBe("delivered");
    expect(runShort.end_kind).toBeNull();

    // Short turn runs working at t=2100 -> idle at t=2300 (< 4s settleMs, so workerChanges emits no event yet)
    now = 2100;
    agentState.agent_status = "working";
    await refresh();
    now = 2300;
    agentState.agent_status = "idle";
    await refresh();
    now = 2400;
    await runtime.onWorkerTurnEvents(snap, ws.id, [], now);
    expect(reg.listWorkerRuns({ agentId: wId }).find((r) => r.id === runShort.id)).toMatchObject({
      delivery_status: "delivered",
      end_kind: "finished",
      ended_at: 2300,
    });

    // 2. Definite prompt failure closes that exact attempt immediately as failed
    now = 3000;
    promptMode = "blocked";
    await expect(
      runtime.dispatchFromAction({
        actor, workstream, nodeId: idea.id,
        request: { idea: idea.id, label: "fail-turn", brief: "Blocked task", followUp: wId },
      }),
    ).rejects.toThrow("agent_blocked");
    const runFail = reg.listWorkerRuns({ agentId: wId })[0]!;
    expect(runFail).toMatchObject({ delivery_status: "failed", end_kind: "failed", ended_at: 3000 });
    expect(runtime.activeRunId(wId)).toBeUndefined();

    // Clear failed reservation for the next test
    runtime.coordinator.release(ws.id, "w1:p2");

    // 3. Uncertain prompt timeout marks delivery_status="uncertain", then recovers as "delivered" when worker works
    now = 4000;
    promptMode = "timeout";
    await expect(
      runtime.dispatchFromAction({
        actor, workstream, nodeId: idea.id,
        request: { idea: idea.id, label: "timeout-turn", brief: "Timed out prompt", followUp: wId },
      }),
    ).rejects.toThrow("timeout");
    const runUncertain = reg.listWorkerRuns({ agentId: wId })[0]!;
    expect(runUncertain).toMatchObject({ delivery_status: "uncertain", end_kind: null, ended_at: null });

    // Worker IS actually working on next poll -> transitions uncertain to delivered
    snap = { ...snap, generatedAt: 4500, agents: snap.agents.map((a) => ({ ...a, status: "working" as const })) };
    await runtime.onWorkerTurnEvents(snap, ws.id, [], 4500);
    expect(reg.listWorkerRuns({ agentId: wId }).find((r) => r.id === runUncertain.id)).toMatchObject({
      delivery_status: "delivered",
      end_kind: null,
    });
  });

  it("retries restart recovery when agent identity/status is unknown and marks unconfirmed runs unresolved", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const ws = reg.createWorkstream("AM", null, 100);
    const idea = reg.addIdea(ws.id, "Recovery", "", "user", false, 100);

    const vUnknown = view({
      key: "claude:u1", source: "herdr", kind: "unknown", status: "unknown", sessionUnknown: true,
      herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: null },
    });
    const vUncertain = view({
      key: "claude:u2", source: "herdr", kind: "claude", status: "working",
      herdr: { paneId: "w1:p3", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "s2" },
    });
    const rMap = reg.reconcile([vUnknown, vUncertain], 100, true);
    const idUnknown = rMap.get(vUnknown.key)!.id;
    const idUncertain = rMap.get(vUncertain.key)!.id;
    reg.markDispatched(idUnknown, ws.id, "u1", "Unknown boot", 100);
    const runUnknown = reg.recordWorkerRun({ agentId: idUnknown, workstreamId: ws.id, ideaId: idea.id, label: "u1", task: "Unknown boot", dispatchedAt: 100, deliveryStatus: "delivered" });
    reg.markDispatched(idUncertain, ws.id, "u2", "Timed out", 100);
    const runUncertain = reg.recordWorkerRun({ agentId: idUncertain, workstreamId: ws.id, ideaId: idea.id, label: "u2", task: "Timed out", dispatchedAt: 100, deliveryStatus: "uncertain" });

    let snap: Snapshot = {
      generatedAt: 200,
      agents: applyRegistry([vUnknown, { ...vUncertain, status: "idle" }], rMap, reg),
      health: [{ source: "herdr", ok: true, error: null, count: 2 }],
      workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [], coordinatorId: null }],
    };
    const runtime = createDispatchRuntime({
      registry: reg, getSnapshot: () => snap, refresh: async () => {},
      scheduleRefresh: vi.fn(), alertMain: vi.fn(), now: () => 200,
      herdr: {
        listWorkspaces: async () => [], createWorkspace: vi.fn(), listTabs: async () => [], createTab: vi.fn(),
        listPanes: async () => [], splitTargetPane: vi.fn(), getPane: async () => null, getAgent: async () => null,
        startAgent: vi.fn(), waitForAgentReady: vi.fn(), promptAgent: vi.fn(), readAgent: vi.fn(),
      },
    });

    // Tick 1: u2 (uncertain delivery, now idle) closes as "unresolved" with ended_at=null; u1 stays pending retry!
    runtime.recoverWorkerRuns(snap);
    expect(reg.listWorkerRuns({ agentId: idUncertain }).find((r) => r.id === runUncertain.id)).toMatchObject({
      delivery_status: "uncertain",
      end_kind: "unresolved",
      ended_at: null,
    });
    expect(reg.listWorkerRuns({ agentId: idUnknown }).find((r) => r.id === runUnknown.id)).toMatchObject({
      end_kind: null,
      ended_at: null,
    });

    // Tick 2: u1 missing from snapshot (transient unknown pane while ended_at stays null) STILL waits/retries!
    snap = { ...snap, generatedAt: 300, agents: snap.agents.filter((a) => a.id !== idUnknown) };
    runtime.recoverWorkerRuns(snap);
    expect(reg.listWorkerRuns({ agentId: idUnknown }).find((r) => r.id === runUnknown.id)).toMatchObject({
      end_kind: null,
    });

    // Tick 3: u1 resolves cleanly as live idle claude -> closes as finished with ended_at=null!
    const vResolved = view({
      key: "claude:u1", source: "herdr", kind: "claude", status: "idle", sessionUnknown: false,
      herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "s1" },
    });
    snap = { ...snap, generatedAt: 400, agents: [{ ...vResolved, id: idUnknown }] };
    runtime.recoverWorkerRuns(snap);
    expect(reg.listWorkerRuns({ agentId: idUnknown }).find((r) => r.id === runUnknown.id)).toMatchObject({
      end_kind: "finished",
      ended_at: null,
    });
  });
});
