// Round 2 wiring tests: op:"dispatch", real executor wiring via DispatchRuntime against
// temporary :memory: registries and fake herdr, slot building from dispatchedWorkers + status_events,
// notice-lifecycle queue draining, hand-started alerts, in-flight alert suppression, and resetPaneToShell.

import { describe, expect, it } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { type ActionContext } from "../server/actions.ts";
import {
  buildSlotsFromDispatched,
  createDispatchRuntime,
  lastTurnEndAt,
  WORKERS_TAB_LABEL,
  type DispatchedWorkerRow,
  type DispatchRegistry,
  type DispatchRuntimeHerdr,
} from "../server/dispatch.ts";
import { resetPaneToShell, type HerdrAgent, type HerdrTab } from "../server/herdr.ts";
import { applyRegistry, Registry, RegistryError } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, livePaneOf, stoppedHerdrView } from "../server/snapshot.ts";
import type { AgentView, IdeaView, ProviderUsage, Snapshot, WorkstreamView } from "../shared/types.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;

function usageOf(
  provider: ProviderUsage["provider"],
  headroom: number | null,
  opts?: { authError?: string | null },
): ProviderUsage {
  return {
    provider,
    plan: "pro",
    windows: headroom === null ? [] : [{ name: "five_hour", usedPercent: 100 - headroom, resetsAt: T0 + 3600_000, windowMinutes: 300 }],
    updatedAt: T0,
    stale: false,
    headroom,
    note: null,
    authError: opts?.authError ?? null,
  };
}

/**
 * Installs or delegates to the shared p6 registry contract (`dispatch_workers`, `markDispatched`,
 * `dispatchedWorkers`, `closeDispatched`, `AgentView.dispatch`, and `addThread` 409) on a temp `:memory:` Registry.
 */
function installDispatchContract(reg: Registry): DispatchRegistry & {
  applyWithDispatch(views: AgentView[]): AgentView[];
  addThreadChecked(wsId: string, agentId: string, now?: number): void;
} {
  const existing = reg as Registry & Partial<DispatchRegistry>;
  const hasNative =
    typeof existing.markDispatched === "function" &&
    typeof existing.dispatchedWorkers === "function" &&
    typeof existing.closeDispatched === "function";

  const db = reg.getDatabase();
  if (!hasNative) {
    db.exec(`
      create table if not exists dispatch_workers (
        agent_id      text primary key,
        workstream_id text not null,
        task          text,
        label         text,
        started_at    integer not null,
        last_task_at  integer not null,
        closed_at     integer
      );
    `);
  }

  const contract: DispatchRegistry = hasNative
    ? {
        markDispatched: (a, w, l, t, n) => existing.markDispatched!(a, w, l, t, n),
        dispatchedWorkers: (w) => existing.dispatchedWorkers!(w),
        closeDispatched: (a, n) => existing.closeDispatched!(a, n),
      }
    : {
        markDispatched(agentId, workstreamId, label, task, now = Date.now()) {
          db.prepare(
            `insert into dispatch_workers (agent_id, workstream_id, task, label, started_at, last_task_at, closed_at)
             values (?, ?, ?, ?, ?, ?, null)
             on conflict(agent_id) do update set
               workstream_id = excluded.workstream_id,
               task = excluded.task,
               label = excluded.label,
               last_task_at = excluded.last_task_at,
               closed_at = null`,
          ).run(agentId, workstreamId, task, label, now, now);
        },
        dispatchedWorkers(workstreamId?: string): DispatchedWorkerRow[] {
          if (workstreamId !== undefined) {
            return db
              .prepare("select * from dispatch_workers where workstream_id = ? and closed_at is null order by started_at, agent_id")
              .all(workstreamId) as unknown as DispatchedWorkerRow[];
          }
          return db
            .prepare("select * from dispatch_workers where closed_at is null order by started_at, agent_id")
            .all() as unknown as DispatchedWorkerRow[];
        },
        closeDispatched(agentId, now = Date.now()) {
          db.prepare("update dispatch_workers set closed_at = ? where agent_id = ? and closed_at is null").run(now, agentId);
        },
      };

  return {
    ...contract,
    applyWithDispatch(views: AgentView[]): AgentView[] {
      const active = new Map(contract.dispatchedWorkers().map((r) => [r.agent_id, r]));
      return views.map((v) => {
        if (v.dispatch) return v;
        const row = active.get(v.id);
        if (!row || row.closed_at !== null) return v;
        return {
          ...v,
          dispatch: {
            by: "server",
            at: row.started_at,
            ...(row.task ? { task: row.task } : {}),
          },
        };
      });
    },
    addThreadChecked(wsId: string, agentId: string, now = Date.now()): void {
      if (hasNative) {
        reg.addThread(wsId, agentId, now);
        return;
      }
      if (contract.dispatchedWorkers().some((r) => r.agent_id === agentId && r.closed_at == null)) {
        throw new RegistryError(409, "a dispatched worker cannot be Main or an idea's thread");
      }
      reg.addThread(wsId, agentId, now);
    },
  };
}

interface FakeHerdrState {
  herdr: DispatchRuntimeHerdr;
  agents: HerdrAgent[];
  tabs: HerdrTab[];
  panes: { pane_id: string; tab_id: string; workspace_id: string; agent: string | null }[];
  prompts: { paneId: string; text: string }[];
  starts: { paneId: string; name: string; kind: string; args: string[] }[];
  resets: string[];
  splits: string[];
  tails: Map<string, string>;
  processArgs: Map<string, string[]>;
  onBeforeBindRefresh?: () => void;
}

function createFakeHerdr(init: { wsId: string; wsLabel: string; orchPane: string; orchCwd: string }): FakeHerdrState {
  let paneSeq = 1;
  let tabSeq = 1;
  let sessSeq = 0;

  const state: FakeHerdrState = {
    agents: [
      {
        pane_id: init.orchPane,
        workspace_id: init.wsId,
        tab_id: `${init.wsId}:t1`,
        agent: "claude",
        agent_status: "idle",
        cwd: init.orchCwd,
        foreground_cwd: init.orchCwd,
        focused: true,
        agent_session: { value: "orch-sess-1" },
      },
    ],
    tabs: [
      {
        tab_id: `${init.wsId}:t1`,
        workspace_id: init.wsId,
        number: 1,
        label: "main",
        focused: true,
        pane_count: 1,
        agent_status: "idle",
      },
    ],
    panes: [{ pane_id: init.orchPane, tab_id: `${init.wsId}:t1`, workspace_id: init.wsId, agent: "claude" }],
    prompts: [],
    starts: [],
    resets: [],
    splits: [],
    tails: new Map(),
    processArgs: new Map(),
    herdr: null as unknown as DispatchRuntimeHerdr,
  };

  state.herdr = {
    async listWorkspaces() {
      return [{ workspace_id: init.wsId, label: init.wsLabel }];
    },
    async createWorkspace() {
      throw new Error("unexpected workspace creation");
    },
    async listTabs(wsId) {
      return wsId ? state.tabs.filter((t) => t.workspace_id === wsId) : [...state.tabs];
    },
    async createTab(wsId, label) {
      const tabId = `${wsId}:t${++tabSeq}`;
      const paneId = `${wsId}:pw${++paneSeq}`;
      const tab: HerdrTab = {
        tab_id: tabId,
        workspace_id: wsId!,
        number: tabSeq,
        label: label!,
        focused: false,
        pane_count: 1,
        agent_status: "idle",
      };
      state.tabs.push(tab);
      state.panes.push({ pane_id: paneId, tab_id: tabId, workspace_id: wsId!, agent: null });
      return { tab, root_pane: { pane_id: paneId } };
    },
    async listPanes(wsId) {
      return wsId ? state.panes.filter((p) => p.workspace_id === wsId) : [...state.panes];
    },
    async splitTargetPane(anchorPaneId) {
      const anchor = state.panes.find((p) => p.pane_id === anchorPaneId);
      if (!anchor) throw new Error(`missing anchor pane ${anchorPaneId}`);
      const paneId = `${anchor.workspace_id}:pw${++paneSeq}`;
      state.splits.push(paneId);
      state.panes.push({ pane_id: paneId, tab_id: anchor.tab_id, workspace_id: anchor.workspace_id, agent: null });
      return { pane_id: paneId };
    },
    async getPane(paneId) {
      const p = state.panes.find((x) => x.pane_id === paneId);
      if (!p) return null;
      const ag = state.agents.find((a) => a.pane_id === paneId);
      return {
        pane_id: p.pane_id,
        terminal_id: `term-${p.pane_id}`,
        workspace_id: p.workspace_id,
        tab_id: p.tab_id,
        focused: ag?.focused ?? false,
        agent: ag?.agent ?? p.agent,
        agent_status: ag?.agent_status ?? "idle",
        agent_session: ag?.agent_session ?? null,
        terminal_title_stripped: ag?.terminal_title_stripped ?? null,
      };
    },
    async getAgent(target) {
      return state.agents.find((a) => a.pane_id === target) ?? null;
    },
    async getPaneProcessInfo(paneId) {
      const argv = state.processArgs.get(paneId);
      if (!argv) return null;
      return { pane_id: paneId, foreground_processes: [{ pid: 100, name: argv[0] ?? "agent", argv }] };
    },
    async resetPaneToShell(paneId) {
      state.resets.push(paneId);
      const pane = state.panes.find((p) => p.pane_id === paneId);
      if (pane) pane.agent = null;
      state.agents = state.agents.filter((a) => a.pane_id !== paneId);
    },
    async startAgent(paneId, name, kind, args) {
      state.starts.push({ paneId, name, kind, args: [...args] });
      const pane = state.panes.find((p) => p.pane_id === paneId);
      if (!pane) throw new Error(`unknown pane ${paneId}`);
      pane.agent = kind;
      state.processArgs.set(paneId, [kind, ...args]);
      const sid = `sess-${++sessSeq}`;
      state.agents = state.agents.filter((a) => a.pane_id !== paneId);
      state.agents.push({
        pane_id: paneId,
        workspace_id: pane.workspace_id,
        tab_id: pane.tab_id,
        agent: kind,
        agent_status: "idle",
        interactive_ready: true,
        launch_pending: false,
        cwd: init.orchCwd,
        foreground_cwd: init.orchCwd,
        focused: false,
        name,
        terminal_title_stripped: [kind, ...args].join(" "),
        agent_session: { value: sid },
      });
    },
    async waitForAgentReady(paneId) {
      state.onBeforeBindRefresh?.();
      const ag = state.agents.find((a) => a.pane_id === paneId);
      if (!ag) throw new Error(`missing agent in ${paneId}`);
      return ag;
    },
    async promptAgent(paneId, text) {
      state.prompts.push({ paneId, text });
      const ag = state.agents.find((a) => a.pane_id === paneId);
      if (ag) ag.agent_status = "working";
    },
    async readAgent(paneId) {
      return state.tails.get(paneId) ?? "";
    },
  };

  return state;
}

function setupWorld() {
  const reg = new Registry(":memory:");
  const contract = installDispatchContract(reg);
  const fake = createFakeHerdr({ wsId: "w8", wsLabel: "AM", orchPane: "w8:p1", orchCwd: "/repo" });

  // Seed Main thread (claude-app) and Coordinator (herdr w8:p1)
  let now = T0;
  const mainView: AgentView = {
    id: "",
    key: "claude-app:main-1",
    source: "claude-app",
    kind: "claude",
    title: "Main Chat",
    status: "active",
    projects: ["/repo"],
    lastActivityAt: now,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    app: { id: "main-1", model: null },
  };
  const orchRaw = herdrAgentToView(fake.agents[0]!);
  const rows0 = reg.reconcile([mainView, orchRaw], now, true);
  const mainId = rows0.get(mainView.key)!.id;
  const orchId = rows0.get(orchRaw.key)!.id;

  const wsRow = reg.createWorkstream("AM", mainId, now);
  reg.setCoordinator(wsRow.id, orchId);
  const ideaRow = reg.addIdea(wsRow.id, "Step 6", "Wire dispatch", "user", false, now);

  let currentSnapshot: Snapshot = { generatedAt: now, agents: [], health: [], usage: [usageOf("claude", 70), usageOf("codex", 60), usageOf("agy", 80)] };
  const terminalTitles = new Map<string, string>();
  const alerts: { wsId: string; text: string }[] = [];

  const refresh = async () => {
    terminalTitles.clear();
    for (const a of fake.agents) {
      if (a.terminal_title_stripped) terminalTitles.set(a.pane_id, a.terminal_title_stripped);
    }
    const rawHerdr = fake.agents.map(herdrAgentToView);
    const rows = reg.reconcile([mainView, ...rawHerdr], now, true);
    const stopped = reg.recentlyStoppedHerdr(0).map((r) => {
      const v = stoppedHerdrView(r);
      rows.set(v.key, r);
      return v;
    });
    const finalized = finalizeKeys([mainView, ...rawHerdr, ...stopped], rows);
    let agents = applyRegistry(finalized.views, finalized.rows);
    agents = contract.applyWithDispatch(agents);
    const agentIdeas = reg.agentIdeas();
    const ideaLabels = reg.agentIdeaLabels();
    agents = agents.map((a) => ({
      ...a,
      ...(agentIdeas.has(a.id) ? { ideaId: agentIdeas.get(a.id) } : {}),
      ...(ideaLabels.has(a.id) ? { ideaLabel: ideaLabels.get(a.id) } : {}),
    }));
    const workstreams: WorkstreamView[] = reg
      .listWorkstreams()
      .map((w) => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids, coordinatorId: w.coordinator_id ?? null }));
    const ideas: IdeaView[] = reg.listIdeas().map((i) => ({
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
    reg.recordStatuses(agents, now);
    currentSnapshot = {
      ...currentSnapshot,
      generatedAt: now,
      agents,
      workstreams,
      ideas,
    };
    await runtime.syncLiveLaunchArgs(currentSnapshot, fake.agents);
    runtime.checkHandStartedWorkers(currentSnapshot, fake.tabs, [{ workspace_id: "w8", label: "AM" }]);
  };

  const runtime = createDispatchRuntime({
    registry: reg,
    dispatchRegistry: contract,
    herdr: fake.herdr,
    getSnapshot: () => currentSnapshot,
    getTerminalTitles: () => terminalTitles,
    refresh,
    scheduleRefresh: () => undefined,
    alertMain: async (_s, ws, text) => {
      alerts.push({ wsId: ws.id, text });
    },
    readDiffStat: async () => " server/main.ts | 12 ++++++++++++\n 1 file changed, 12 insertions(+)",
    now: () => now,
    bindAttempts: 3,
    bindDelayMs: 0,
  });

  const actionCtx = (): ActionContext => ({
    registry: reg,
    agents: currentSnapshot.agents,
    parentOf: new Map(),
    prompt: async () => undefined,
    now: () => now,
    workstreams: currentSnapshot.workstreams,
    usage: currentSnapshot.usage,
    launchArgsByPane: runtime.liveLaunchArgs(),
    dispatchWorker: (input) => runtime.dispatchFromAction(input),
    isDispatchedWorker: (id) => runtime.isDispatchedWorker(id),
    onHandStartedAssign: ({ ws, agent, label }) => runtime.alertHandStartedAssign({ snapshot: currentSnapshot, ws, agent, label }),
  });

  return {
    reg,
    contract,
    fake,
    wsRow,
    ideaRow,
    mainId,
    orchId,
    runtime,
    refresh,
    actionCtx,
    alerts,
    getSnapshot: () => currentSnapshot,
    setUsage: (u: ProviderUsage[]) => {
      currentSnapshot = { ...currentSnapshot, usage: u };
    },
    advanceTime: (ms: number) => {
      now += ms;
    },
    setNow: (t: number) => {
      now = t;
    },
  };
}

describe("Round 2 dispatch wiring", () => {
  it("enforces coordinator-only op:'dispatch', validates fields, and launches into workers tab without in-flight false alerts", async () => {
    const w = setupWorld();
    await w.refresh();

    // Non-coordinator refused
    await expect(
      ideaAction(w.actionCtx(), { actor: "claude-app:main-1", op: "dispatch", brief: "hi", label: "b1" }),
    ).rejects.toThrow(/only a workstream's coordinator/);

    // Missing brief/label refused
    await expect(
      ideaAction(w.actionCtx(), { actor: "w8:p1", op: "dispatch", brief: "", label: "b1" }),
    ).rejects.toThrow(/brief is required/);
    await expect(
      ideaAction(w.actionCtx(), { actor: "w8:p1", op: "dispatch", brief: "do work", label: "" }),
    ).rejects.toThrow(/label is required/);

    // Simulate a refresh running mid-launch right before bind/markDispatched -> must NOT emit hand-started alert!
    let midLaunchRefreshed = false;
    w.fake.onBeforeBindRefresh = () => {
      if (!midLaunchRefreshed) {
        midLaunchRefreshed = true;
        void w.refresh();
      }
    };

    const res = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "builder-1",
      kind: "agy",
      model: "gemini-4-hydrogen-high",
      brief: "Implement feature X",
    })) as { decision: string; pane: string; kind: string; model: string; agent: string };

    await w.refresh();

    expect(res.decision).toBe("new-slot");
    expect(res.pane).toBe("w8:pw2");
    expect(res.kind).toBe("agy");
    expect(res.model).toBe("gemini-4-hydrogen-high");
    expect(w.fake.tabs.some((t) => t.label === WORKERS_TAB_LABEL)).toBe(true);
    expect(w.fake.starts[0]).toMatchObject({
      paneId: "w8:pw2",
      kind: "agy",
      args: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
    });
    expect(w.fake.prompts[0]).toEqual({ paneId: "w8:pw2", text: "Implement feature X" });

    // Provenance set via markDispatched & applyRegistry, and addThread rejects with exact 409 message.
    const workerView = w.getSnapshot().agents.find((a) => a.id === res.agent)!;
    expect(workerView.dispatch).toEqual({ by: "server", at: T0, task: "Implement feature X" });
    expect(() => w.contract.addThreadChecked(w.wsRow.id, res.agent)).toThrow(
      new RegistryError(409, "a dispatched worker cannot be Main or an idea's thread"),
    );

    // Zero false alerts for in-flight dispatch!
    expect(w.alerts).toHaveLength(0);
  });

  it("builds slots from dispatchedWorkers + status_events turn-end timestamps, reuses warm chat, and restarts cold/mismatched model with handoff", async () => {
    const w = setupWorld();
    await w.refresh();

    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "builder-1",
      kind: "agy",
      model: "gemini-4-hydrogen-medium",
      brief: "Step 1 work",
    })) as { pane: string; agent: string };
    await w.refresh();

    // Simulate turn completion at T0 + 2 min -> done @ T0 + 2m, then idle @ T0 + 3m (actual turn end is T0 + 2m).
    w.advanceTime(2 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "done";
    await w.refresh();
    w.advanceTime(1 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "idle";
    await w.refresh();

    const history = w.reg.statusHistory(first.agent, 0);
    expect(lastTurnEndAt(history)).toBe(T0 + 2 * MIN);

    // Warm follow-up at T0 + 10 min (8 min after turn end < 15 min) -> reuse-chat in same pane.
    w.advanceTime(7 * MIN);
    const warm = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "builder-1",
      followUp: "builder-1",
      brief: "Quick follow-up",
    })) as { decision: string; pane: string };
    expect(warm.decision).toBe("reuse-chat");
    expect(warm.pane).toBe(first.pane);
    expect(w.fake.resets).toHaveLength(0);
    await w.refresh(); // matches main.ts calling refresh() after POST /api/act/idea (records working status)

    // Simulate turn completion at T0 + 12 min, then 20 min idle -> cold follow-up with model upgrade -> fresh-session in place + handoff!
    w.advanceTime(2 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "idle";
    w.fake.tails.set(first.pane, "❯\nCompleted step 1.\n──\n? for shortcuts");
    await w.refresh();

    w.advanceTime(20 * MIN);
    const cold = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "builder-1",
      followUp: "builder-1",
      kind: "agy",
      model: "gemini-4-hydrogen-high",
      brief: "Finish edge cases",
    })) as { decision: string; pane: string; model: string; agent: string; handoff?: string };

    expect(cold.decision).toBe("fresh-session");
    expect(cold.pane).toBe(first.pane);
    expect(cold.model).toBe("gemini-4-hydrogen-high");
    expect(w.fake.resets).toEqual([first.pane]);
    expect(cold.handoff).toContain("Completed step 1.");
    expect(cold.handoff).toContain("server/main.ts | 12");
    // Old agent session closed in dispatch_workers; new session marked dispatched.
    expect(w.contract.dispatchedWorkers(w.wsRow.id).map((r) => r.agent_id)).toEqual([cold.agent]);
  });

  it("excludes authError providers and drains queued tasks on dispatched worker turn ends via notice lifecycle", async () => {
    const w = setupWorld();
    await w.refresh();

    // Spin up 6 workers (cap=6)
    const panes: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const r = (await ideaAction(w.actionCtx(), {
        actor: "w8:p1",
        op: "dispatch",
        idea: w.ideaRow.id,
        label: `w${i}`,
        kind: "claude",
        brief: `Task ${i}`,
      })) as { decision: string; pane: string };
      expect(r.decision).toBe("new-slot");
      panes.push(r.pane);
      await w.refresh();
    }

    // 7th dispatch queues at position 1
    const q1 = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "w7",
      kind: "claude",
      brief: "Queued task 7",
    })) as { queued: boolean; position: number };
    expect(q1).toMatchObject({ queued: true, position: 1 });

    // Meanwhile, claude gets an authError and codex has 90% headroom -> drain must never select claude.
    w.setUsage([
      usageOf("claude", 90, { authError: "claude: please login" }),
      usageOf("codex", 90),
      usageOf("agy", 40),
    ]);

    // Worker 2 finishes turn -> notice lifecycle triggers onWorkerTurnEvents and drains w7 into panes[1]!
    w.advanceTime(10_000);
    w.fake.agents.find((a) => a.pane_id === panes[1])!.agent_status = "idle";
    w.fake.tails.set(panes[1]!, "Finished Task 2.");
    await w.refresh();

    const drainRes = await w.runtime.onWorkerTurnEvents(
      w.getSnapshot(),
      w.wsRow.id,
      [{ ref: panes[1]!, label: "w2", idea: w.ideaRow.id, kind: "finished", status: "idle" }],
      T0 + 10_000,
    );
    expect(drainRes?.dispatched).toHaveLength(1);
    expect(drainRes?.dispatched[0]?.paneId).toBe(panes[1]);
    expect(drainRes?.dispatched[0]?.decision.kind).toBe("codex");
    expect(drainRes?.remaining).toBe(0);

    // Concurrent drain calls on empty/remaining queue cannot double-prompt
    const secondDrain = await w.runtime.drainWorkstream(w.getSnapshot(), w.wsRow.id, T0 + 11_000);
    expect(secondDrain.dispatched).toHaveLength(0);
  });

  it("alerts Main once for hand-started pane in workers tab and once for hand-started assign", async () => {
    const w = setupWorld();
    await w.refresh();

    // Ensure workers tab exists by running one dispatched worker first.
    await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "legit",
      kind: "claude",
      brief: "Legit task",
    });
    await w.refresh();
    expect(w.alerts).toHaveLength(0);

    // Now manually add a hand-started claude pane directly into the "workers" tab.
    const workersTab = w.fake.tabs.find((t) => t.label === WORKERS_TAB_LABEL)!;
    w.fake.panes.push({ pane_id: "w8:p-hand", tab_id: workersTab.tab_id, workspace_id: "w8", agent: "claude" });
    w.fake.agents.push({
      pane_id: "w8:p-hand",
      workspace_id: "w8",
      tab_id: workersTab.tab_id,
      agent: "claude",
      agent_status: "idle",
      cwd: "/repo",
      foreground_cwd: "/repo",
      focused: false,
      terminal_title_stripped: "claude",
      agent_session: { value: "hand-sess-1" },
    });

    await w.refresh();
    await w.refresh(); // Second refresh must NOT repeat the alert!
    expect(w.alerts).toHaveLength(1);
    expect(w.alerts[0]?.text).toContain("w8:p-hand");
    expect(w.alerts[0]?.text).toContain('without op:"dispatch"');

    // Hand-started assign via op:"assign" still links the worker and alerts Main once.
    const assign1 = ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "assign",
      agent: "w8:p-hand",
      idea: w.ideaRow.id,
      label: "manual",
    }) as { agent: string; idea: string };
    expect(assign1.idea).toBe(w.ideaRow.id);
    expect(w.alerts).toHaveLength(2);
    expect(w.alerts[1]?.text).toContain('via op:"assign"');

    // Repeating assign on the same hand-started agent does NOT re-alert Main.
    ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "assign",
      agent: "w8:p-hand",
      idea: w.ideaRow.id,
      label: "manual-2",
    });
    expect(w.alerts).toHaveLength(2);
  });

  it("buildSlotsFromDispatched preserves launchArgs model even when title is enriched", () => {
    const reg = new Registry(":memory:");
    const contract = installDispatchContract(reg);
    const view = herdrAgentToView({
      pane_id: "w8:p4",
      workspace_id: "w8",
      tab_id: "w8:t2",
      agent: "agy",
      agent_status: "idle",
      focused: false,
      terminal_title_stripped: "agy --model gemini-4-hydrogen-high --mode accept-edits",
      agent_session: { value: "s-agy-1" },
    });
    const rows = reg.reconcile([view], T0, true);
    const id = rows.get(view.key)!.id;
    const finalized = finalizeKeys([view], rows);
    const enriched = applyRegistry(finalized.views, finalized.rows).map((a) => ({
      ...a,
      title: "Enriched Chat Title Without Flags",
    }));

    contract.markDispatched(id, "ws-1", "builder", "Build core", T0);
    reg.recordStatuses([{ id, status: "working" }], T0 + 1000);
    reg.recordStatuses([{ id, status: "idle" }], T0 + 5000);

    const slots = buildSlotsFromDispatched({
      rows: contract.dispatchedWorkers("ws-1"),
      agents: enriched,
      statusEventsByAgent: new Map([[id, reg.statusHistory(id, 0)]]),
      terminalTitlesByPane: new Map([["w8:p4", "agy --model gemini-4-hydrogen-high --mode accept-edits"]]),
    });

    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({
      pane: "w8:p4",
      state: "idle",
      idleSince: T0 + 5000,
      kind: "agy",
      sessionId: "s-agy-1",
    });
    expect(slots[0]?.launchArgs).toBe("agy --model gemini-4-hydrogen-high --mode accept-edits");
  });

  it("resetPaneToShell exits running agent cleanly and escalates on timeout", async () => {
    let agent: string | null = "claude";
    const texts: string[] = [];
    const keys: string[][] = [];
    let clock = T0;

    await resetPaneToShell("w8:p1", {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      getPane: async () => ({
        pane_id: "w8:p1",
        terminal_id: "t1",
        workspace_id: "w8",
        tab_id: "w8:t1",
        focused: false,
        agent,
        agent_status: "idle",
      }),
      sendPaneText: async (_p, text) => {
        texts.push(text);
      },
      sendPaneKeys: async (_p, k) => {
        keys.push(k);
        if (k.includes("enter")) agent = null;
      },
    });
    expect(texts).toEqual(["/exit"]);
    expect(keys).toEqual([["enter"]]);

    // Timeout case when pane refuses to exit
    let stuckClock = T0;
    const stuckKeys: string[][] = [];
    await expect(
      resetPaneToShell("w8:p2", {
        timeoutMs: 1000,
        pollMs: 300,
        now: () => stuckClock,
        sleep: async (ms) => {
          stuckClock += ms;
        },
        getPane: async () => ({
          pane_id: "w8:p2",
          terminal_id: "t2",
          workspace_id: "w8",
          tab_id: "w8:t1",
          focused: false,
          agent: "agy",
          agent_status: "idle",
        }),
        sendPaneText: async () => undefined,
        sendPaneKeys: async (_p, k) => {
          stuckKeys.push(k);
        },
      }),
    ).rejects.toThrow(/could not reset to shell/);
    expect(stuckKeys).toEqual([["enter"], ["ctrl+c", "ctrl+c"], ["ctrl+d"]]);
  });

  it("carries requesting actor provenance across overlapping coordinators and queued drains", async () => {
    const reg = new Registry(":memory:");
    const contract = installDispatchContract(reg);
    let now = T0;

    // Two independent workstreams with distinct coordinators (orch-1 on w1:p1, orch-2 on w2:p1)
    const fake1 = createFakeHerdr({ wsId: "w1", wsLabel: "WS1", orchPane: "w1:p1", orchCwd: "/repo1" });
    const fake2 = createFakeHerdr({ wsId: "w2", wsLabel: "WS2", orchPane: "w2:p1", orchCwd: "/repo2" });

    let pauseWs1!: () => void;
    const ws1Paused = new Promise<void>((r) => {
      pauseWs1 = r;
    });
    let releaseWs1!: () => void;
    const ws1Gate = new Promise<void>((r) => {
      releaseWs1 = r;
    });
    let startSeq = 0;

    const combinedHerdr: DispatchRuntimeHerdr = {
      async listWorkspaces() {
        return [
          { workspace_id: "w1", label: "WS1" },
          { workspace_id: "w2", label: "WS2" },
        ];
      },
      async createWorkspace() {
        throw new Error("unexpected");
      },
      async listTabs(wsId) {
        return [...(await fake1.herdr.listTabs(wsId)), ...(await fake2.herdr.listTabs(wsId))];
      },
      async createTab(wsId, label, cwd, focus, sock) {
        return wsId === "w1"
          ? fake1.herdr.createTab(wsId, label, cwd, focus, sock)
          : fake2.herdr.createTab(wsId, label, cwd, focus, sock);
      },
      async listPanes(wsId) {
        return wsId === "w1" ? fake1.herdr.listPanes(wsId) : fake2.herdr.listPanes(wsId);
      },
      async splitTargetPane(paneId, cwd, dir, focus, sock) {
        return paneId.startsWith("w1:")
          ? fake1.herdr.splitTargetPane(paneId, cwd, dir, focus, sock)
          : fake2.herdr.splitTargetPane(paneId, cwd, dir, focus, sock);
      },
      async getPane(paneId) {
        return paneId.startsWith("w1:") ? fake1.herdr.getPane!(paneId) : fake2.herdr.getPane!(paneId);
      },
      async getAgent(paneId) {
        return paneId.startsWith("w1:") ? fake1.herdr.getAgent(paneId) : fake2.herdr.getAgent(paneId);
      },
      async getPaneProcessInfo(paneId) {
        return paneId.startsWith("w1:")
          ? fake1.herdr.getPaneProcessInfo!(paneId)
          : fake2.herdr.getPaneProcessInfo!(paneId);
      },
      async resetPaneToShell(paneId, opts) {
        return paneId.startsWith("w1:")
          ? fake1.herdr.resetPaneToShell!(paneId, opts)
          : fake2.herdr.resetPaneToShell!(paneId, opts);
      },
      async startAgent(paneId, name, kind, args, sock) {
        startSeq++;
        if (paneId.startsWith("w1:") && startSeq === 1) {
          pauseWs1();
          await ws1Gate;
        }
        return paneId.startsWith("w1:")
          ? fake1.herdr.startAgent(paneId, name, kind, args, sock)
          : fake2.herdr.startAgent(paneId, name, kind, args, sock);
      },
      async waitForAgentReady(paneId, kind, name) {
        return paneId.startsWith("w1:")
          ? fake1.herdr.waitForAgentReady!(paneId, kind, name)
          : fake2.herdr.waitForAgentReady!(paneId, kind, name);
      },
      async promptAgent(paneId, text, sock) {
        return paneId.startsWith("w1:")
          ? fake1.herdr.promptAgent(paneId, text, sock)
          : fake2.herdr.promptAgent(paneId, text, sock);
      },
      async readAgent(paneId, lines, sock) {
        return paneId.startsWith("w1:")
          ? fake1.herdr.readAgent(paneId, lines, sock)
          : fake2.herdr.readAgent(paneId, lines, sock);
      },
    };

    const main1: AgentView = {
      id: "",
      key: "claude-app:m1",
      source: "claude-app",
      kind: "claude",
      title: "Main 1",
      status: "active",
      projects: ["/repo1"],
      lastActivityAt: now,
      role: "unassigned",
      roleNote: "",
      parentKey: null,
      parentSource: null,
      app: { id: "m1", model: null },
    };
    const main2: AgentView = {
      ...main1,
      key: "claude-app:m2",
      title: "Main 2",
      projects: ["/repo2"],
      app: { id: "m2", model: null },
    };

    let currentSnapshot: Snapshot = {
      generatedAt: now,
      agents: [],
      health: [],
      usage: [usageOf("claude", 70), usageOf("codex", 60), usageOf("agy", 80)],
    };

    const refresh = async () => {
      const raw = [main1, main2, ...fake1.agents.map(herdrAgentToView), ...fake2.agents.map(herdrAgentToView)];
      const rows = reg.reconcile(raw, now, true);
      const finalized = finalizeKeys(raw, rows);
      let agents = applyRegistry(finalized.views, finalized.rows);
      agents = contract.applyWithDispatch(agents);
      const ideas = reg.agentIdeas();
      const labels = reg.agentIdeaLabels();
      agents = agents.map((a) => ({
        ...a,
        ...(ideas.has(a.id) ? { ideaId: ideas.get(a.id) } : {}),
        ...(labels.has(a.id) ? { ideaLabel: labels.get(a.id) } : {}),
      }));
      const workstreams: WorkstreamView[] = reg
        .listWorkstreams()
        .map((w) => ({ id: w.id, name: w.name, mainId: w.main_agent_id, threadIds: w.thread_ids, coordinatorId: w.coordinator_id ?? null }));
      reg.recordStatuses(agents, now);
      currentSnapshot = { ...currentSnapshot, generatedAt: now, agents, workstreams };
    };

    await refresh();
    const m1Id = currentSnapshot.agents.find((a) => a.key === main1.key)!.id;
    const m2Id = currentSnapshot.agents.find((a) => a.key === main2.key)!.id;
    const o1Id = currentSnapshot.agents.find((a) => livePaneOf(a) === "w1:p1")!.id;
    const o2Id = currentSnapshot.agents.find((a) => livePaneOf(a) === "w2:p1")!.id;
    const ws1 = reg.createWorkstream("WS1", m1Id, now);
    const ws2 = reg.createWorkstream("WS2", m2Id, now);
    reg.setCoordinator(ws1.id, o1Id);
    reg.setCoordinator(ws2.id, o2Id);
    await refresh();

    const runtime = createDispatchRuntime({
      registry: reg,
      dispatchRegistry: contract,
      herdr: combinedHerdr,
      getSnapshot: () => currentSnapshot,
      refresh,
      scheduleRefresh: () => undefined,
      alertMain: async () => undefined,
      now: () => now,
      bindAttempts: 3,
      bindDelayMs: 0,
      cap: 1, // low cap so WS1 can test queued drain attribution right after
    });

    const ctx = (): ActionContext => ({
      registry: reg,
      agents: currentSnapshot.agents,
      parentOf: new Map(),
      prompt: async () => undefined,
      now: () => now,
      workstreams: currentSnapshot.workstreams,
      usage: currentSnapshot.usage,
      dispatchWorker: (input) => runtime.dispatchFromAction(input),
    });

    // Launch WS1 dispatch (paused mid-startInPane) while WS2 dispatches concurrently.
    const pWs1 = ideaAction(ctx(), {
      actor: "w1:p1",
      op: "dispatch",
      label: "ws1-w1",
      kind: "claude",
      brief: "WS1 task",
    }) as Promise<{ pane: string; agent: string }>;
    await ws1Paused;

    const resWs2 = (await ideaAction(ctx(), {
      actor: "w2:p1",
      op: "dispatch",
      label: "ws2-w1",
      kind: "claude",
      brief: "WS2 task",
    })) as { pane: string; agent: string };

    releaseWs1();
    const resWs1 = await pWs1;
    await refresh(); // matches main.ts calling refresh() after POST /api/act/idea (records working status)

    const db = reg.getDatabase();
    const by1 = (db.prepare("select by from agent_ideas where agent_id = ?").get(resWs1.agent) as { by: string }).by;
    const by2 = (db.prepare("select by from agent_ideas where agent_id = ?").get(resWs2.agent) as { by: string }).by;
    expect(by1).toBe(o1Id);
    expect(by2).toBe(o2Id);

    // Queue a second item from o1Id (at cap=1), run WS2 again, then drain WS1 via turn-end event: attribution must stay o1Id!
    const queued = (await ideaAction(ctx(), {
      actor: "w1:p1",
      op: "dispatch",
      label: "ws1-queued",
      kind: "claude",
      brief: "WS1 queued task",
    })) as { queued: boolean; position: number };
    expect(queued).toEqual(expect.objectContaining({ queued: true, position: 1 }));

    now += 10_000;
    fake1.agents.find((a) => a.pane_id === resWs1.pane)!.agent_status = "idle";
    await refresh();

    const drained = await runtime.onWorkerTurnEvents(
      currentSnapshot,
      ws1.id,
      [{ ref: resWs1.pane, label: "ws1-w1", idea: ws1.id, kind: "finished", status: "idle" }],
      now,
    );
    expect(drained?.dispatched).toHaveLength(1);
    await refresh();

    const newWs1Agent = currentSnapshot.agents.find((a) => !a.stopped && livePaneOf(a) === resWs1.pane)!.id;
    const byDrained = (db.prepare("select by from agent_ideas where agent_id = ?").get(newWs1Agent) as { by: string }).by;
    expect(byDrained).toBe(o1Id);
  });

  it("fails closed on stale/blocked/ambiguous/taken-over pane before reuse or restart and preserves dispatch provenance", async () => {
    const w = setupWorld();
    await w.refresh();

    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "worker-1",
      kind: "agy",
      model: "gemini-4-hydrogen-medium",
      brief: "Initial task",
    })) as { pane: string; agent: string };
    await w.refresh();

    // Finish turn at T0 + 2m
    w.advanceTime(2 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "idle";
    await w.refresh();
    const promptsBefore = w.fake.prompts.length;

    // 1. Live pane became blocked (stale snapshot still says idle) -> reuse-chat refuses without typing!
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "blocked";
    w.advanceTime(1 * MIN);
    await expect(
      ideaAction(w.actionCtx(), {
        actor: "w8:p1",
        op: "dispatch",
        idea: w.ideaRow.id,
        label: "worker-1",
        followUp: "worker-1",
        brief: "Should not prompt blocked pane",
      }),
    ).rejects.toThrow(/blocked/);
    expect(w.fake.prompts).toHaveLength(promptsBefore);
    expect(w.fake.resets).toHaveLength(0);
    expect(w.contract.dispatchedWorkers(w.wsRow.id).map((r) => r.agent_id)).toEqual([first.agent]);

    // Clear reservation & restore idle for next check
    w.runtime.coordinator.release(w.wsRow.id, first.pane);

    // 2. Live pane session changed (/new takeover not yet in snapshot) -> cold/mismatched restart refuses without resetting!
    const liveAg = w.fake.agents.find((a) => a.pane_id === first.pane)!;
    liveAg.agent_status = "idle";
    liveAg.agent_session = { value: "unrelated-user-session" };
    w.advanceTime(20 * MIN);
    await expect(
      ideaAction(w.actionCtx(), {
        actor: "w8:p1",
        op: "dispatch",
        idea: w.ideaRow.id,
        label: "worker-1",
        followUp: "worker-1",
        kind: "agy",
        model: "gemini-4-hydrogen-high",
        brief: "Should not kill taken-over session",
      }),
    ).rejects.toThrow(/session changed/);
    expect(w.fake.resets).toHaveLength(0);
    expect(w.fake.prompts).toHaveLength(promptsBefore);
    expect(w.contract.dispatchedWorkers(w.wsRow.id).map((r) => r.agent_id)).toEqual([first.agent]);

    w.runtime.coordinator.release(w.wsRow.id, first.pane);

    // 3. Ambiguity: missing live session AND missing process_info -> fails closed!
    liveAg.agent_session = null;
    w.fake.processArgs.delete(first.pane);
    await expect(
      ideaAction(w.actionCtx(), {
        actor: "w8:p1",
        op: "dispatch",
        idea: w.ideaRow.id,
        label: "worker-1",
        followUp: "worker-1",
        kind: "agy",
        model: "gemini-4-hydrogen-high",
        brief: "Should fail closed on ambiguity",
      }),
    ).rejects.toThrow(/cannot corroborate/);
    expect(w.fake.resets).toHaveLength(0);
    expect(w.contract.dispatchedWorkers(w.wsRow.id).map((r) => r.agent_id)).toEqual([first.agent]);

    w.runtime.coordinator.release(w.wsRow.id, first.pane);

    // 4. Process mismatch: herdr omits session, process_info shows unrelated binary -> fails closed!
    w.fake.processArgs.set(first.pane, ["vim", "notes.md"]);
    await expect(
      ideaAction(w.actionCtx(), {
        actor: "w8:p1",
        op: "dispatch",
        idea: w.ideaRow.id,
        label: "worker-1",
        followUp: "worker-1",
        kind: "agy",
        model: "gemini-4-hydrogen-high",
        brief: "Should fail closed on foreign process",
      }),
    ).rejects.toThrow(/foreground process does not match/);
    expect(w.fake.resets).toHaveLength(0);
  });

  it("never types escalation keys when pane becomes blocked or occupant changes during resetPaneToShell, and keeps provenance on failed start", async () => {
    // A. Becomes blocked after /exit before ctrl+c -> aborts without sending ctrl+c or ctrl+d
    let clock = T0;
    let status: "idle" | "blocked" = "idle";
    const keysBlocked: string[][] = [];
    await expect(
      resetPaneToShell("w8:p1", {
        timeoutMs: 9_000,
        pollMs: 1_000,
        expectedKind: "claude",
        expectedSessionId: "s1",
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          status = "blocked";
        },
        getPane: async () => ({
          pane_id: "w8:p1",
          terminal_id: "t1",
          workspace_id: "w8",
          tab_id: "w8:t1",
          focused: false,
          agent: "claude",
          agent_status: status,
          agent_session: { value: "s1" },
        }),
        sendPaneText: async () => undefined,
        sendPaneKeys: async (_p, k) => {
          keysBlocked.push(k);
        },
      }),
    ).rejects.toThrow(/blocked/);
    expect(keysBlocked).toEqual([["enter"]]); // Never sent ctrl+c or ctrl+d!

    // B. Occupant PID/session changes after /exit before ctrl+c -> aborts without sending ctrl+c or ctrl+d
    let clock2 = T0;
    let pid = 101;
    let session = "s1";
    const keysChanged: string[][] = [];
    await expect(
      resetPaneToShell("w8:p1", {
        timeoutMs: 9_000,
        pollMs: 1_000,
        expectedKind: "claude",
        expectedSessionId: "s1",
        now: () => clock2,
        sleep: async (ms) => {
          clock2 += ms;
          pid = 202;
          session = "s2";
        },
        getPane: async () => ({
          pane_id: "w8:p1",
          terminal_id: "t1",
          workspace_id: "w8",
          tab_id: "w8:t1",
          focused: false,
          agent: "claude",
          agent_status: "idle",
          agent_session: { value: session },
        }),
        getPaneProcessInfo: async () => ({
          pane_id: "w8:p1",
          foreground_processes: [{ pid, name: "claude", argv: ["claude"] }],
        }),
        sendPaneText: async () => undefined,
        sendPaneKeys: async (_p, k) => {
          keysChanged.push(k);
        },
      }),
    ).rejects.toThrow(/changed/);
    expect(keysChanged).toEqual([["enter"]]); // Never sent ctrl+c or ctrl+d!

    // C. When startAgent fails on replacement, previous dispatch provenance is NOT closed.
    const w = setupWorld();
    await w.refresh();
    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "worker-1",
      kind: "agy",
      model: "gemini-4-hydrogen-medium",
      brief: "Step 1",
    })) as { pane: string; agent: string };
    await w.refresh();

    w.advanceTime(20 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "idle";
    await w.refresh();

    const origStart = w.fake.herdr.startAgent;
    w.fake.herdr.startAgent = async () => {
      throw new Error("replacement start failed");
    };

    await expect(
      ideaAction(w.actionCtx(), {
        actor: "w8:p1",
        op: "dispatch",
        idea: w.ideaRow.id,
        label: "worker-1",
        followUp: "worker-1",
        kind: "agy",
        model: "gemini-4-hydrogen-high",
        brief: "Step 2",
      }),
    ).rejects.toThrow(/replacement start failed/);

    // Previous dispatch_workers row remains active because replacement failed!
    expect(w.contract.dispatchedWorkers(w.wsRow.id).map((r) => r.agent_id)).toEqual([first.agent]);
    w.fake.herdr.startAgent = origStart;
  });

  it("wires live-snapshot-scoped launchArgsByPane into synchronous op:health for args-only matches without stale cache on reused panes", async () => {
    const w = setupWorld();
    await w.refresh();

    // 1. Seed a stopped worker (w8:p5) whose session was "conv-resume-xyz", then stop it.
    w.fake.panes.push({ pane_id: "w8:p5", tab_id: "w8:t1", workspace_id: "w8", agent: "agy" });
    w.fake.agents.push({
      pane_id: "w8:p5",
      workspace_id: "w8",
      tab_id: "w8:t1",
      agent: "agy",
      agent_status: "idle",
      cwd: "/repo",
      foreground_cwd: "/repo",
      focused: false,
      terminal_title_stripped: "agy",
      agent_session: { value: "conv-resume-xyz" },
    });
    await w.refresh();
    const stoppedAgentId = w.getSnapshot().agents.find((a) => livePaneOf(a) === "w8:p5")!.id;
    w.reg.setAgentIdea(stoppedAgentId, w.ideaRow.id, w.orchId, T0, "builder-old");

    w.advanceTime(5_000);
    w.fake.agents = w.fake.agents.filter((a) => a.pane_id !== "w8:p5");
    w.fake.panes = w.fake.panes.filter((p) => p.pane_id !== "w8:p5");
    await w.refresh();

    // 2. Add an ordinary non-dispatch pane (w8:pE) with null agent_session and truncated title "agy",
    //    but whose live foreground process_info carries `--conversation=conv-resume-xyz` (after a sidecar node process).
    w.fake.panes.push({ pane_id: "w8:pE", tab_id: "w8:t1", workspace_id: "w8", agent: "agy" });
    w.fake.agents.push({
      pane_id: "w8:pE",
      workspace_id: "w8",
      tab_id: "w8:t1",
      agent: "agy",
      agent_status: "idle",
      cwd: "/repo",
      foreground_cwd: "/repo",
      focused: false,
      state_change_seq: 10,
      terminal_title_stripped: "agy",
      agent_session: null,
    });
    const origGetProc = w.fake.herdr.getPaneProcessInfo!;
    let failProc = false;
    let paneEArgv: string[] | null = [
      "/opt/homebrew/bin/antigravity",
      "--conversation=conv-resume-xyz",
      "--mode",
      "accept-edits",
    ];
    w.fake.herdr.getPaneProcessInfo = async (paneId) => {
      if (paneId === "w8:pE") {
        if (failProc) throw new Error("process_info temporary failure");
        if (!paneEArgv) return { pane_id: paneId, foreground_processes: [] };
        return {
          pane_id: paneId,
          foreground_processes: [
            { pid: 501, name: "node", argv: ["node", "sidecar/mcp_entry.cjs"] },
            { pid: 502, name: "antigravity", argv: paneEArgv },
          ],
        };
      }
      return origGetProc(paneId);
    };

    await w.refresh();

    // op:"health" stays synchronous and matches w8:p5's resume session exclusively via launchArgsByPane on w8:pE.
    const health1 = ideaAction(w.actionCtx(), { actor: "w8:p1", op: "health" }) as {
      workers: { ref: string; status: string; resume: string | null; existingPane?: string }[];
      problems: { kind: string; agent: string; detail: string }[];
    };
    const wStopped1 = health1.workers.find((x) => x.ref === "w8:p5")!;
    expect(wStopped1.status).toBe("stopped");
    expect(wStopped1.existingPane).toBe("w8:pE");
    expect(wStopped1.resume).toBeNull();
    expect(health1.problems.find((p) => p.agent === "w8:p5")?.detail).toContain("w8:pE");

    // 3. Reusing w8:pE for a different occupant (changed state_change_seq / empty shell or new argv) + failing process_info
    //    must invalidate the cached argv instead of serving stale `--conversation=conv-resume-xyz`, and never block health!
    failProc = true;
    w.fake.agents.find((a) => a.pane_id === "w8:pE")!.state_change_seq = 11;
    await w.refresh();

    const health2 = ideaAction(w.actionCtx(), { actor: "w8:p1", op: "health" }) as {
      workers: { ref: string; status: string; resume: string | null; existingPane?: string }[];
    };
    const wStopped2 = health2.workers.find((x) => x.ref === "w8:p5")!;
    expect(wStopped2.existingPane).toBeUndefined();
    expect(wStopped2.resume).toBe("agy --conversation conv-resume-xyz");

    // 4. Even when process_info recovers with a different session argv, w8:p5 no longer matches w8:pE.
    failProc = false;
    paneEArgv = ["/opt/homebrew/bin/antigravity", "--conversation=conv-other-999"];
    await w.refresh();

    const health3 = ideaAction(w.actionCtx(), { actor: "w8:p1", op: "health" }) as {
      workers: { ref: string; status: string; resume: string | null; existingPane?: string }[];
    };
    const wStopped3 = health3.workers.find((x) => x.ref === "w8:p5")!;
    expect(wStopped3.existingPane).toBeUndefined();
    expect(wStopped3.resume).toBe("agy --conversation conv-resume-xyz");
  });
});
