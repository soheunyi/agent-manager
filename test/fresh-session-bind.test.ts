// A fresh session in a reused pane was recorded on the pane's previous agy session: right after the
// restart herdr still reported the old session, the bind step took it, and the real worker then looked
// hand-started (w8:pK, 2026-12-05). The bind must wait for an agent that was not in the pane before.
// Harness copied from dispatch-wiring.test.ts (local to that file), plus a beforeRefresh hook.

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
  beforeRefresh?: () => void;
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
    fake.beforeRefresh?.();
    terminalTitles.clear();
    for (const a of fake.agents) {
      if (a.terminal_title_stripped) terminalTitles.set(a.pane_id, a.terminal_title_stripped);
    }
    const rawHerdr = fake.agents.map(herdrAgentToView);
    const rows = reg.reconcile([mainView, ...rawHerdr], now, true, { verifyAgySession: () => "verified" });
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


describe("fresh-session bind", () => {
  it("binds the new session, not the previous agent still reported in the pane", async () => {
    const w = setupWorld();
    await w.refresh();

    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "builder-1",
      kind: "agy",
      brief: "Step 1 work",
    })) as { pane: string; agent: string };
    await w.refresh();

    // The turn ends and the worker sits idle past the warm window.
    w.advanceTime(2 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "done";
    await w.refresh();
    w.advanceTime(1 * MIN);
    w.fake.agents.find((a) => a.pane_id === first.pane)!.agent_status = "idle";
    await w.refresh();
    w.advanceTime(20 * MIN);

    // herdr keeps reporting the old session for two more refreshes after the restart.
    const oldAgent = { ...w.fake.agents.find((a) => a.pane_id === first.pane)! };
    const origStart = w.fake.herdr.startAgent;
    let staleRefreshes = 0;
    let fresh: (typeof w.fake.agents)[number] | undefined;
    w.fake.herdr.startAgent = async (paneId, name, kind, args, sock) => {
      await origStart(paneId, name, kind, args, sock);
      fresh = w.fake.agents.find((a) => a.pane_id === paneId);
      w.fake.agents = [...w.fake.agents.filter((a) => a.pane_id !== paneId), oldAgent];
      staleRefreshes = 2;
    };
    w.fake.beforeRefresh = () => {
      if (staleRefreshes > 0 && --staleRefreshes === 0 && fresh) {
        w.fake.agents = [...w.fake.agents.filter((a) => a.pane_id !== first.pane), fresh];
      }
    };

    const second = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "builder-2",
      kind: "agy",
      brief: "Unrelated task",
    })) as { decision: string; pane: string; agent: string };
    w.fake.herdr.startAgent = origStart;
    w.fake.beforeRefresh = undefined;
    await w.refresh();

    expect(second.decision).toBe("fresh-session");
    expect(second.pane).toBe(first.pane);
    expect(second.agent).not.toBe(first.agent);
    const live = w.getSnapshot().agents.find((a) => !a.stopped && livePaneOf(a) === first.pane);
    expect(second.agent).toBe(live?.id);
  });
});
