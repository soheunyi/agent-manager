// Dispatched agy workers can rotate session IDs mid-run in the same pane (e.g. w6:pR, w6:pQ).
// Fix A moves the open dispatch_workers record (and linked idea assignment) to the single matching
// live replacement row before checkHandStartedWorkers runs.
// Fix B suppresses duplicate hand-started alerts across server restarts for 24 hours using messages.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ideaAction } from "./legacyActions.ts";
import { managerMessage, type ActionContext } from "../server/actions.ts";
import {
  createDispatchRuntime,
  WORKERS_TAB_LABEL,
  type DispatchedWorkerRow,
  type DispatchRegistry,
  type DispatchRuntimeHerdr,
} from "../server/dispatch.ts";
import type { HerdrAgent, HerdrTab } from "../server/herdr.ts";
import { applyRegistry, Registry, RegistryError } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, livePaneOf, stoppedHerdrView } from "../server/snapshot.ts";
import type { AgentView, IdeaView, ProviderUsage, Snapshot, WorkstreamView } from "../shared/types.ts";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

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

function makeMainView(now: number): AgentView {
  return {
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
}

function setupWorld(opts?: {
  dbPath?: string;
  fake?: FakeHerdrState;
  startNow?: number;
  seed?: boolean;
  persistAlerts?: boolean;
}) {
  const reg = new Registry(opts?.dbPath ?? ":memory:");
  const contract = installDispatchContract(reg);
  const fake = opts?.fake ?? createFakeHerdr({ wsId: "w8", wsLabel: "AM", orchPane: "w8:p1", orchCwd: "/repo" });

  let now = opts?.startNow ?? T0;
  const mainView = makeMainView(now);

  let wsRow = reg.listWorkstreams()[0];
  let ideaRow = reg.listIdeas()[0];
  let mainId = wsRow?.main_agent_id ?? "";
  let orchId = wsRow?.coordinator_id ?? "";

  if (opts?.seed !== false && !wsRow) {
    const orchRaw = herdrAgentToView(fake.agents[0]!);
    const rows0 = reg.reconcile([mainView, orchRaw], now, true);
    mainId = rows0.get(mainView.key)!.id;
    orchId = rows0.get(orchRaw.key)!.id;
    wsRow = { ...reg.createWorkstream("AM", mainId, now), thread_ids: [mainId] };
    reg.setCoordinator(wsRow.id, orchId);
    ideaRow = reg.addIdea(wsRow.id, "Step 6", "Wire dispatch", "user", false, now);
  }

  let currentSnapshot: Snapshot = {
    generatedAt: now,
    agents: [],
    health: [],
    usage: [usageOf("claude", 70), usageOf("codex", 60), usageOf("agy", 80)],
  };
  const terminalTitles = new Map<string, string>();
  const alerts: { wsId: string; text: string }[] = [];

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

  const refresh = async () => {
    fake.beforeRefresh?.();
    terminalTitles.clear();
    for (const a of fake.agents) {
      if (a.terminal_title_stripped) terminalTitles.set(a.pane_id, a.terminal_title_stripped);
    }
    const rawHerdr = fake.agents.map(herdrAgentToView);
    const rows = reg.reconcile([mainView, ...rawHerdr], now, true, { verifyAgySession: () => "verified" });
    runtime.followRotatedSessions();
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
    return runtime.checkHandStartedWorkers(currentSnapshot, fake.tabs, [{ workspace_id: "w8", label: "AM" }]);
  };

  const runtime = createDispatchRuntime({
    registry: reg,
    dispatchRegistry: contract,
    herdr: fake.herdr,
    getSnapshot: () => currentSnapshot,
    getTerminalTitles: () => terminalTitles,
    refresh: async () => {
      await refresh();
    },
    scheduleRefresh: () => undefined,
    alertMain: async (s, ws, text) => {
      alerts.push({ wsId: ws.id, text });
      if (opts?.persistAlerts) {
        const main = ws.mainId ? s.agents.find((a) => a.id === ws.mainId) : undefined;
        if (main) await managerMessage(actionCtx(), main, text);
      }
    },
    readDiffStat: async () => "",
    now: () => now,
    bindAttempts: 3,
    bindDelayMs: 0,
  });

  return {
    reg,
    contract,
    fake,
    wsRow: wsRow!,
    ideaRow: ideaRow!,
    mainId,
    orchId,
    runtime,
    refresh,
    actionCtx,
    alerts,
    getSnapshot: () => currentSnapshot,
    advanceTime: (ms: number) => {
      now += ms;
    },
    setNow: (t: number) => {
      now = t;
    },
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dispatch follows rotated session", () => {
  it("moves dispatch record and idea assignment to the new agy row and emits no hand-started alert", async () => {
    const w = setupWorld();
    await w.refresh();

    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "agy-worker",
      kind: "agy",
      brief: "Long task",
    })) as { pane: string; agent: string };
    await w.refresh();

    expect(w.alerts).toHaveLength(0);
    expect(w.reg.dispatchedWorkers().map((r) => r.agent_id)).toEqual([first.agent]);
    expect(w.reg.agentIdeas().get(first.agent)).toBe(w.ideaRow.id);
    expect(w.reg.agentIdeaLabels().get(first.agent)).toBe("agy-worker");

    // Mid-run, agy rotates to a new session ID in the same pane.
    w.advanceTime(8 * MIN);
    const paneAgent = w.fake.agents.find((a) => a.pane_id === first.pane)!;
    paneAgent.agent_session = { value: "agy-rotated-sess-2" };

    const tabAlerts = await w.refresh();

    const oldRow = w.reg.get(first.agent)!;
    const liveRow = w.reg.liveByPane(first.pane)!;
    expect(oldRow.ended_at).not.toBeNull();
    expect(liveRow.id).not.toBe(first.agent);

    // Open dispatch record and idea link moved onto the new row.
    const open = w.reg.dispatchedWorkers();
    expect(open).toHaveLength(1);
    expect(open[0]!.agent_id).toBe(liveRow.id);
    expect(open[0]!.label).toBe("agy-worker");
    expect(w.reg.agentIdeas().get(liveRow.id)).toBe(w.ideaRow.id);
    expect(w.reg.agentIdeaLabels().get(liveRow.id)).toBe("agy-worker");
    expect(w.reg.agentIdeas().has(first.agent)).toBe(false);

    // Live snapshot reflects the moved dispatch and checkHandStartedWorkers raises no alert,
    // including after the turn's busy reservation is released.
    const liveView = w.getSnapshot().agents.find((a) => !a.stopped && livePaneOf(a) === first.pane);
    expect(liveView?.id).toBe(liveRow.id);
    expect(liveView?.dispatch?.by).toBe("server");
    expect(tabAlerts).toEqual([]);
    w.runtime.coordinator.release(w.wsRow.id, first.pane);
    expect(w.runtime.checkHandStartedWorkers(w.getSnapshot(), w.fake.tabs, [{ workspace_id: "w8", label: "AM" }])).toEqual([]);
    expect(w.alerts).toHaveLength(0);
  });

  it("leaves the dispatch record unmoved when two candidate live agents match in the pane", async () => {
    const w = setupWorld();
    await w.refresh();

    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "agy-worker",
      kind: "agy",
      brief: "Task with ambiguous pane",
    })) as { pane: string; agent: string };
    await w.refresh();

    // End the original row and create two live agy rows in the same pane at/after ended_at.
    const endAt = T0 + 5 * MIN;
    const db = w.reg.getDatabase();
    db.prepare("update agents set ended_at = ? where id = ?").run(endAt, first.agent);
    const insertLive = db.prepare(
      `insert into agents (id, source, external_id, agent_session, pane_id, kind, product, session_unknown, role, role_note, parent_id, created_at, last_seen_at, ended_at)
       values (?, 'herdr', null, ?, ?, 'agy', 'agy-cli', 0, 'unassigned', '', null, ?, ?, null)`,
    );
    insertLive.run("cand-1", "sess-cand-1", first.pane, endAt, endAt);
    insertLive.run("cand-2", "sess-cand-2", first.pane, endAt + 1000, endAt + 1000);

    const moved = w.runtime.followRotatedSessions();
    expect(moved).toEqual([]);
    expect(w.reg.dispatchedWorkers().map((r) => r.agent_id)).toEqual([first.agent]);
    expect(w.reg.agentIdeas().get(first.agent)).toBe(w.ideaRow.id);
  });

  it("leaves the dispatch record unmoved when the new live agent in the pane has a different kind", async () => {
    const w = setupWorld();
    await w.refresh();

    const first = (await ideaAction(w.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w.ideaRow.id,
      label: "agy-worker",
      kind: "agy",
      brief: "Task before kind switch",
    })) as { pane: string; agent: string };
    await w.refresh();

    // Same pane now runs claude instead of agy.
    w.advanceTime(5 * MIN);
    const paneAgent = w.fake.agents.find((a) => a.pane_id === first.pane)!;
    paneAgent.agent = "claude";
    paneAgent.agent_session = { value: "claude-different-kind-sess" };
    paneAgent.terminal_title_stripped = "claude";

    await w.refresh();

    const oldRow = w.reg.get(first.agent)!;
    const liveRow = w.reg.liveByPane(first.pane)!;
    expect(oldRow.ended_at).not.toBeNull();
    expect(liveRow.kind).toBe("claude");
    expect(liveRow.id).not.toBe(first.agent);

    // Dispatch record and idea link stayed on the old row.
    expect(w.reg.dispatchedWorkers().map((r) => r.agent_id)).toEqual([first.agent]);
    expect(w.reg.agentIdeas().get(first.agent)).toBe(w.ideaRow.id);
    expect(w.reg.agentIdeas().has(liveRow.id)).toBe(false);
  });

  it("does not repeat hand-started alerts after restart within 24 hours on the same DB", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-dispatch-rotate-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "registry.db");

    const fake = createFakeHerdr({ wsId: "w8", wsLabel: "AM", orchPane: "w8:p1", orchCwd: "/repo" });
    const w1 = setupWorld({ dbPath, fake, startNow: T0, persistAlerts: true });
    await w1.refresh();

    // Create the workers tab via one legitimate dispatch.
    await ideaAction(w1.actionCtx(), {
      actor: "w8:p1",
      op: "dispatch",
      idea: w1.ideaRow.id,
      label: "legit",
      kind: "claude",
      brief: "Legit task",
    });
    await w1.refresh();
    expect(w1.alerts).toHaveLength(0);

    // Manually add a hand-started claude pane in the workers tab.
    const workersTab = fake.tabs.find((t) => t.label === WORKERS_TAB_LABEL)!;
    fake.panes.push({ pane_id: "w8:p-hand", tab_id: workersTab.tab_id, workspace_id: "w8", agent: "claude" });
    fake.agents.push({
      pane_id: "w8:p-hand",
      workspace_id: "w8",
      tab_id: workersTab.tab_id,
      agent: "claude",
      agent_status: "idle",
      cwd: "/repo",
      foreground_cwd: "/repo",
      focused: false,
      terminal_title_stripped: "claude",
      agent_session: { value: "hand-sess-restart" },
    });

    const firstAlerts = await w1.refresh();
    expect(firstAlerts).toHaveLength(1);
    expect(w1.alerts).toHaveLength(1);

    // Hand-started assign also alerts once and logs to messages.
    ideaAction(w1.actionCtx(), {
      actor: "w8:p1",
      op: "assign",
      agent: "w8:p-hand",
      idea: w1.ideaRow.id,
      label: "manual",
    });
    // Wait a tick for async alertMain -> managerMessage to write to SQLite.
    await Promise.resolve();
    expect(w1.alerts).toHaveLength(2);
    expect(w1.reg.messagesTo(w1.mainId, 10)).toHaveLength(2);
    w1.reg.close();

    // Simulate server restart 1 hour later: new Registry and DispatchRuntime on the same DB.
    const w2 = setupWorld({ dbPath, fake, startNow: T0 + 1 * HOUR, seed: false, persistAlerts: true });
    const afterRestartAlerts = await w2.refresh();
    expect(afterRestartAlerts).toEqual([]);
    expect(w2.alerts).toHaveLength(0);

    // Repeating op:"assign" after restart with the same label also skips the duplicate alert.
    ideaAction(w2.actionCtx(), {
      actor: "w8:p1",
      op: "assign",
      agent: "w8:p-hand",
      idea: w2.ideaRow.id,
      label: "manual",
    });
    await Promise.resolve();
    expect(w2.alerts).toHaveLength(0);
    w2.reg.close();

    // After the 24-hour dedupe window expires, a fresh instance alerts again.
    const w3 = setupWorld({ dbPath, fake, startNow: T0 + 25 * HOUR, seed: false, persistAlerts: true });
    const afterWindowAlerts = await w3.refresh();
    expect(afterWindowAlerts).toHaveLength(1);
    expect(w3.alerts).toHaveLength(1);
    w3.reg.close();
  });
});
