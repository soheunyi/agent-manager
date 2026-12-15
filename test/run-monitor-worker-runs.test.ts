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
import type { HerdrAgent, HerdrTab } from "../server/herdr.ts";
import type { Snapshot } from "../shared/types.ts";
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

describe("minimal measurement-only worker_runs and GET /api/worker-runs", () => {
  it("stores minimal schema without raw brief or delivery_status, captures pre-debounce transition time, and serves GET /api/worker-runs", async () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const cols = (reg.getDatabase().prepare("pragma table_info(worker_runs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(["id", "agent_id", "workstream_id", "idea_id", "label", "dispatched_at", "end_kind", "ended_at"]);
    expect(cols).not.toContain("task");
    expect(cols).not.toContain("delivery_status");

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
      generatedAt: now, agents: [], health: [{ source: "herdr", ok: true, error: null, count: 1 }],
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

    // 1. Dispatch run 1 -> transitions to idle at finishObservedAt before SETTLE_MS debounce.
    const d1 = (await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "review-pr-42-abc", brief: "Secret brief text", kind: "claude",
    })) as { agent: string; pane: string };
    await refresh();

    let memo = new Map<string, WorkerMemo>();
    const runIdOf = (id: string) => runtime.activeRunId(id);
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;

    const finishObservedAt = now + 5000;
    now = finishObservedAt;
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "idle";
    await refresh();
    let ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    // Debounce settles later at finishObservedAt + SETTLE_MS, but WorkerEvent captures first observed time `at: finishObservedAt`.
    now = finishObservedAt + SETTLE_MS;
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d1.agent, kind: "finished", at: finishObservedAt });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    // 2. Warm follow-up -> blocked (pre-debounce transition time captured).
    now += 1000;
    await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "fix-pr-42-def", followUp: "review-pr-42-abc", brief: "Fix brief",
    });
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;

    const blockObservedAt = now + 3000;
    now = blockObservedAt;
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "blocked";
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;
    now = blockObservedAt + SETTLE_MS;
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    expect(ch.events.get(wsRow.id)?.[0]).toMatchObject({ agentId: d1.agent, kind: "blocked", at: blockObservedAt });
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    // 3. Third run -> worker disappears mid-run -> stopped.
    now += 1000;
    const d3 = (await ideaAction(ctx(), {
      actor: "w1:p1", op: "dispatch", idea: ideaRow.id, label: "impl-3", brief: "Third task", kind: "claude",
    })) as { agent: string; pane: string };
    await refresh();
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf).memo;

    const stopObservedAt = now + 2000;
    now = stopObservedAt;
    agents.splice(agents.findIndex((a) => a.pane_id === d3.pane), 1);
    await refresh();
    ch = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, runIdOf);
    memo = ch.memo;
    await runtime.onWorkerTurnEvents(snap, wsRow.id, ch.events.get(wsRow.id)!, now);

    const all = reg.listWorkerRuns({ workstreamId: wsRow.id });
    expect(all).toHaveLength(3);
    expect(all.map((r) => [r.label, r.end_kind, r.ended_at])).toEqual([
      ["impl-3", "stopped", stopObservedAt],
      ["fix-pr-42-def", "blocked", blockObservedAt],
      ["review-pr-42-abc", "finished", finishObservedAt],
    ]);

    // Check read-only GET /api/worker-runs route (no task field, keyset pagination, 405 on POST).
    const rAll = mockHttp("GET", `/api/worker-runs?workstreamId=${wsRow.id}`);
    expect(handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: rAll.sendJson }, rAll.req, rAll.res, rAll.url, "GET")).toBe(true);
    expect(rAll.result().status).toBe(200);
    expect(rAll.result().body.runs).toHaveLength(3);
    for (const viewRun of rAll.result().body.runs) {
      expect("task" in viewRun).toBe(false);
      expect("deliveryStatus" in viewRun).toBe(false);
      expect(viewRun.durationMs).toBe(viewRun.endedAt - viewRun.dispatchedAt);
    }

    const p1 = mockHttp("GET", `/api/worker-runs?workstreamId=${wsRow.id}&limit=2`);
    handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: p1.sendJson }, p1.req, p1.res, p1.url, "GET");
    expect(p1.result().body.runs).toHaveLength(2);
    const p2 = mockHttp("GET", `/api/worker-runs?workstreamId=${wsRow.id}&limit=2&beforeId=${p1.result().body.nextBeforeId}`);
    handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: p2.sendJson }, p2.req, p2.res, p2.url, "GET");
    expect(p2.result().body.runs).toHaveLength(1);

    const rPost = mockHttp("POST", "/api/worker-runs");
    expect(handleWorkerRunRoute({ listWorkerRuns: (f) => reg.listWorkerRuns(f), sendJson: rPost.sendJson }, rPost.req, rPost.res, rPost.url, "POST")).toBe(true);
    expect(rPost.result().status).toBe(405);

    // Check activitySeq advances on member status and outgoing error messages.
    const h1 = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    agents.find((a) => a.pane_id === d1.pane)!.agent_status = "working";
    await refresh();
    const hStatus = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    expect(hStatus.activitySeq).not.toBe(h1.activitySeq);

    reg.logMessage({ from_agent_id: snap.workstreams![0]!.coordinatorId!, to_agent_id: "outside", text: "fail", sent_at: now + 15, via: "am", outcome: "error", error: "blocked" });
    const hErr = ideaAction(ctx(), { actor: "w1:p1", op: "health" }) as { activitySeq: string };
    expect(hErr.activitySeq).not.toBe(hStatus.activitySeq);

    expect(toWorkerRunView({
      id: 99, agent_id: "a1", workstream_id: wsRow.id, idea_id: null, label: "x",
      dispatched_at: 100, end_kind: "unknown", ended_at: null,
    })).toEqual({
      id: 99, agentId: "a1", workstreamId: wsRow.id, ideaId: null, label: "x",
      dispatchedAt: 100, endKind: "unknown", endedAt: null, durationMs: null,
    });
  });

  it("holds runId and pre-debounce timestamp across settleMs and batching without closing a newer run", async () => {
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
      listWorkspaces: async () => [], createWorkspace: vi.fn(), listTabs: async () => [], createTab: vi.fn(),
      listPanes: async () => [], splitTargetPane: vi.fn(), getPane: async () => null, getAgent: async () => null,
      startAgent: vi.fn(), waitForAgentReady: vi.fn(), promptAgent: vi.fn(), readAgent: async () => "Done.",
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

    const run1 = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: idea.id, label: "worker-1", dispatchedAt: now });
    let memo = new Map<string, WorkerMemo>();
    let snap = snapAt("working", "working");
    memo = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, (id) => runtime.activeRunId(id)).memo;

    // Transition observed at t=5000 before debounce settles.
    now = 5000;
    snap = snapAt("working", "idle");
    let w = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, (id) => runtime.activeRunId(id));
    memo = w.memo;
    expect(w.events.get(ws.id) ?? []).toHaveLength(0);

    // Zero or wrong runId never closes open runs; starting run2 marks unclosed run1 unknown with ended_at=null.
    now = 6000;
    const run2 = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: idea.id, label: "worker-1", dispatchedAt: now });
    expect(reg.closeWorkerRun(workerId, "finished", 6500, 0)).toBe(false);
    expect(reg.listWorkerRuns({ agentId: workerId }).find((r) => r.id === run1.id)).toMatchObject({ end_kind: "unknown", ended_at: null });

    now = 5000 + SETTLE_MS;
    snap = snapAt("working", "idle");
    w = workerChanges(memo, snap.agents, snap.workstreams!, snap.ideas!, now, SETTLE_MS, (id) => runtime.activeRunId(id));
    memo = w.memo;
    const ev = w.events.get(ws.id)?.[0];
    expect(ev).toMatchObject({ agentId: workerId, kind: "finished", runId: run1.id, at: 5000 });

    let batch = idleNoticeEvents(new Map(), w.events, snap.agents, snap.workstreams!, now);
    now += 1000;
    snap = snapAt("idle", "idle");
    batch = idleNoticeEvents(batch.held, new Map(), snap.agents, snap.workstreams!, now);
    await runtime.onWorkerTurnEvents(snap, ws.id, batch.ready.get(ws.id)!, now);
    expect(reg.listWorkerRuns({ agentId: workerId }).find((r) => r.id === run2.id)).toMatchObject({ end_kind: null, ended_at: null });

    // Keyset pagination handles equal dispatched_at timestamps without skipping or duplicating rows.
    const tRunA = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: idea.id, label: "tie-a", dispatchedAt: 9000 });
    reg.closeWorkerRun(workerId, "finished", 9010, tRunA.id);
    const tRunB = reg.recordWorkerRun({ agentId: workerId, workstreamId: ws.id, ideaId: idea.id, label: "tie-b", dispatchedAt: 9000 });
    reg.closeWorkerRun(workerId, "finished", 9020, tRunB.id);
    const pg1 = reg.listWorkerRuns({ agentId: workerId, limit: 1 });
    const pg2 = reg.listWorkerRuns({ agentId: workerId, beforeId: pg1[0]!.id, limit: 1 });
    expect([pg1[0]!.id, pg2[0]!.id]).toEqual([tRunB.id, tRunA.id]);
  });

  it("marks all pre-restart open runs end_kind=unknown with ended_at=null on first healthy refresh before notifyCoordinators", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-worker-runs-restart-"));
    tempDirs.push(dir);
    const dbFile = path.join(dir, "registry.db");

    const reg1 = new Registry(dbFile);
    const ws = reg1.createWorkstream("AM", null, 1000);
    const idea = reg1.addIdea(ws.id, "Restart", "", "user", false, 1000);
    const orchView = view({
      key: "claude:orch", source: "herdr", kind: "claude", status: "idle",
      herdr: { paneId: "w1:p0", workspaceId: "w1", tabId: "t1", name: null, focused: true, agentSession: "s-0" },
    });
    const mkWorker = (n: number, status: "working" | "idle") =>
      view({
        key: `claude:w${n}`, source: "herdr", kind: "claude", status,
        herdr: { paneId: `w1:p${n}`, workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: `s-${n}` },
      });
    const wWorking = mkWorker(1, "working");
    const wIdle = mkWorker(2, "working");
    const rMap = reg1.reconcile([orchView, wWorking, wIdle], 1000, true);
    const orchId = rMap.get(orchView.key)!.id;
    const w1Id = rMap.get(wWorking.key)!.id;
    const w2Id = rMap.get(wIdle.key)!.id;
    reg1.setCoordinator(ws.id, orchId);
    for (const id of [w1Id, w2Id]) reg1.setAgentIdea(id, idea.id, orchId, 1000, "w");
    const run1 = reg1.recordWorkerRun({ agentId: w1Id, workstreamId: ws.id, ideaId: idea.id, label: "working-across-restart", dispatchedAt: 1000 });
    const run2 = reg1.recordWorkerRun({ agentId: w2Id, workstreamId: ws.id, ideaId: idea.id, label: "idle-across-restart", dispatchedAt: 1000 });
    reg1.close();

    // Server restarts against persisted DB: runtime2 uses mandatory production refresh order:
    // recoverWorkerRuns(snap) runs when Herdr is healthy BEFORE workerChanges / notifyCoordinators.
    const reg2 = new Registry(dbFile);
    registries.push(reg2);
    const herdrStub: DispatchRuntimeHerdr = {
      listWorkspaces: async () => [], createWorkspace: vi.fn(), listTabs: async () => [], createTab: vi.fn(),
      listPanes: async () => [], splitTargetPane: vi.fn(), getPane: async () => null, getAgent: async () => null,
      startAgent: vi.fn(), waitForAgentReady: vi.fn(), promptAgent: vi.fn(), readAgent: async () => "",
    };
    let snap: Snapshot = {
      generatedAt: 5000,
      agents: applyRegistry([orchView, wWorking, { ...wIdle, status: "idle" }], reg2.reconcile([orchView, wWorking, { ...wIdle, status: "idle" }], 5000, true), reg2),
      health: [{ source: "herdr", ok: false, error: "connecting", count: 0 }],
      workstreams: [{ id: ws.id, name: ws.name, mainId: null, threadIds: [], coordinatorId: orchId }],
      ideas: [{ id: idea.id, workstreamId: ws.id, parentId: null, name: idea.name, description: "", status: "open", pending: null, latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false }],
    };
    const runtime2 = createDispatchRuntime({
      registry: reg2, herdr: herdrStub, getSnapshot: () => snap, refresh: async () => {},
      scheduleRefresh: vi.fn(), alertMain: vi.fn(), readDiffStat: async () => "", now: () => 5000,
    });

    // Unhealthy Herdr tick defers recovery.
    expect(runtime2.recoverWorkerRuns(snap)).toBe(0);
    expect(reg2.openWorkerRuns()).toHaveLength(2);

    // First healthy tick: recovers ALL pre-restart open runs as end_kind="unknown", ended_at=null without inferring completion.
    snap = { ...snap, health: [{ source: "herdr", ok: true, error: null, count: 3 }] };
    expect(runtime2.recoverWorkerRuns(snap)).toBe(2);
    const rowsAfterRestart = reg2.listWorkerRuns({ workstreamId: ws.id });
    expect(rowsAfterRestart.find((r) => r.id === run1.id)).toMatchObject({ end_kind: "unknown", ended_at: null });
    expect(rowsAfterRestart.find((r) => r.id === run2.id)).toMatchObject({ end_kind: "unknown", ended_at: null });

    // Following production refresh order, workerChanges sees no open activeRunId on pre-restart runs.
    const ch = workerChanges(new Map(), snap.agents, snap.workstreams!, snap.ideas!, 5000, SETTLE_MS, (id) => runtime2.activeRunId(id));
    expect(runtime2.activeRunId(w1Id)).toBeUndefined();
    expect(ch.events.size).toBe(0);
  });

  it("rebinds an open worker_run when moveAgentLinks reassigns rotated identity", () => {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const ws = reg.createWorkstream("AM", null, 100);
    const oldView = view({ key: "claude:old", source: "herdr", kind: "claude", herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "old" } });
    const oldId = reg.reconcile([oldView], 100, true).get(oldView.key)!.id;
    reg.recordWorkerRun({ agentId: oldId, workstreamId: ws.id, ideaId: ws.id, label: "worker-1", dispatchedAt: 100 });

    const newView = view({ key: "claude:new", source: "herdr", kind: "claude", herdr: { paneId: "w1:p2", workspaceId: "w1", tabId: "t2", name: null, focused: false, agentSession: "new" } });
    const newId = reg.reconcile([newView], 200, true).get(newView.key)!.id;
    reg.moveAgentLinks(oldId, newId);
    expect(reg.listWorkerRuns({ agentId: newId })).toHaveLength(1);
    expect(reg.listWorkerRuns({ agentId: oldId })).toHaveLength(0);
  });
});
