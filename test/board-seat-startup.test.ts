// Regression tests for Bugs 2-4 in boardFlow seat startup & herdr helpers:
// - Bug 2: wait for herdr agent.get interactive_ready (60s deadline, clear timeout, no duplicate starts/briefs)
// - Bug 3: dedicated "advisory-board" tab placement & concurrent seat start locking (never split user's tab)
// - Bug 4: agy launch args (--model <model|gemini-4-hydrogen-medium> --mode accept-edits), preserving other providers

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ADVISORS_TAB_LABEL,
  BoardFlowRuntime,
  DEFAULT_AGY_MODEL,
  DEFAULT_READY_TIMEOUT_MS,
  seatStartArgs,
  startBoardSeat,
  type BoardFlowContext,
  type BoardFlowOptions,
} from "../server/boardFlow.ts";
import {
  getAgent,
  HerdrError,
  listPanes,
  listTabs,
  splitTargetPane,
  waitForAgentReady,
  type HerdrAgent,
  type HerdrPane,
  type HerdrTab,
} from "../server/herdr.ts";
import { Registry } from "../server/registry.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../shared/types.ts";
import { herdrView, view } from "./helpers.ts";

interface FakeHerdrState {
  workspaces: Array<{ workspace_id: string; label: string }>;
  tabs: HerdrTab[];
  panes: HerdrPane[];
  agentsByPane: Map<string, HerdrAgent>;
  tabCreateCalls: Array<{ workspaceId: string | null; label: string | null; focus: boolean }>;
  splitCalls: Array<{ targetPaneId: string; direction: string; focus: boolean }>;
  workspaceCreateCalls: Array<{ label: string | null; focus: boolean }>;
  getAgentCalls: string[];
}

function createFakeHerdrState(opts: { emptyWorkspaces?: boolean; existingAdvisorsTabEmpty?: boolean } = {}): FakeHerdrState {
  const workspaces = opts.emptyWorkspaces ? [] : [{ workspace_id: "w8", label: "am" }];
  const tabs: HerdrTab[] = opts.emptyWorkspaces
    ? []
    : [
        {
          tab_id: "w8:t1",
          workspace_id: "w8",
          number: 1,
          label: "1",
          focused: true,
          pane_count: 1,
          agent_status: "idle",
        },
      ];
  const panes: HerdrPane[] = opts.emptyWorkspaces
    ? []
    : [
        {
          pane_id: "w8:p1",
          terminal_id: "term-1",
          workspace_id: "w8",
          tab_id: "w8:t1",
          focused: true,
          agent: "claude",
          agent_status: "idle",
          cwd: "/tmp/am",
        },
      ];
  if (!opts.emptyWorkspaces && opts.existingAdvisorsTabEmpty) {
    tabs.push({
      tab_id: "w8:t2",
      workspace_id: "w8",
      number: 2,
      label: ADVISORS_TAB_LABEL,
      focused: false,
      pane_count: 1,
      agent_status: "unknown",
    });
    panes.push({
      pane_id: "w8:p20",
      terminal_id: "term-20",
      workspace_id: "w8",
      tab_id: "w8:t2",
      focused: false,
      agent: null,
      agent_status: "unknown",
      cwd: "/tmp/am",
    });
  }

  return {
    workspaces,
    tabs,
    panes,
    agentsByPane: new Map(),
    tabCreateCalls: [],
    splitCalls: [],
    workspaceCreateCalls: [],
    getAgentCalls: [],
  };
}

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function createSeatHarness(opts: {
  emptyWorkspaces?: boolean;
  existingAdvisorsTabEmpty?: boolean;
  agyModel?: string | null;
  claudeModel?: string | null;
  onStartAgent?: (paneId: string, name: string, kind: string, args: string[], state: FakeHerdrState) => Promise<void> | void;
  onGetAgent?: (paneId: string, callIndex: number, state: FakeHerdrState) => Promise<HerdrAgent | null> | HerdrAgent | null;
} = {}) {
  const state = createFakeHerdrState(opts);
  const reg = new Registry(":memory:");
  const runtime = new BoardFlowRuntime();
  cleanups.push(() => {
    runtime.stop();
    reg.close();
  });

  let now = 1000;
  const mainUserPane = { ...herdrView("w8:p1", "claude", "sess-user"), status: "idle" as const, projects: ["/tmp/am"] };
  const mainApp = view({
    key: "claude-app:m1",
    source: "claude-app",
    projects: ["/tmp/am"],
    app: { id: "m1", model: null },
  });
  const rows = reg.reconcile([mainApp, mainUserPane], now, true);
  const mainId = rows.get(mainApp.key)!.id;
  const userPaneId = rows.get(mainUserPane.key)!.id;
  const wsRow = reg.createWorkstream("am", mainId, now);
  const ws: WorkstreamView = {
    id: wsRow.id,
    name: wsRow.name,
    mainId,
    threadIds: [mainId],
    orchestratorId: null,
  };

  const { board } = reg.boards.ensureBoard(ws.id, { seedPresets: false, now });
  const skeptic = reg.boards.addSeat(
    board.id,
    { name: "skeptic", label: "Skeptic", kind: "claude", model: opts.claudeModel ?? null, roleText: "Finds holes." },
    now,
  );
  const theorist = reg.boards.addSeat(
    board.id,
    { name: "theorist", label: "Theorist", kind: "codex", roleText: "Checks rigor." },
    now,
  );
  const bigPic = reg.boards.addSeat(
    board.id,
    { name: "big-picture", label: "Big Picture", kind: "agy", model: opts.agyModel ?? null, roleText: "Significance." },
    now,
  );

  const initialAgents: AgentView[] = opts.emptyWorkspaces
    ? [{ ...mainApp, id: mainId }]
    : [
        { ...mainApp, id: mainId },
        { ...mainUserPane, id: userPaneId },
      ];

  const snapshot: Snapshot = {
    generatedAt: now,
    agents: initialAgents,
    health: [
      { source: "herdr", ok: true, error: null, count: opts.emptyWorkspaces ? 0 : 1 },
      { source: "registry", ok: true, error: null, count: initialAgents.length },
    ],
    workstreams: [ws],
    ideas: [],
    boards: [board],
    boardSeats: reg.boards.listSeatViews(board.id, initialAgents),
    boardTopics: [],
  };

  let nextWsNum = 9;
  let nextTabNum = 10;
  let nextPaneNum = 30;
  const started: Array<{ paneId: string; name: string; kind: string; args: string[] }> = [];
  const prompts: Array<{ paneId: string; text: string }> = [];
  const getAgentCounts = new Map<string, number>();

  const ctx: BoardFlowContext = {
    registry: reg,
    store: reg.boards,
    snapshot,
    herdrSocket: "/tmp/unused-injected.sock",
    promptAgent: async (paneId, text) => {
      prompts.push({ paneId, text });
    },
    readAgent: async () => "",
    listAgents: async () => [...state.agentsByPane.values()],
    startAgent: async (paneId, name, kind, args) => {
      started.push({ paneId, name, kind, args });
      if (opts.onStartAgent) {
        await opts.onStartAgent(paneId, name, kind, args, state);
      } else {
        const pane = state.panes.find((p) => p.pane_id === paneId);
        if (pane) {
          pane.agent = kind;
          pane.agent_status = "idle";
        }
        const agentInfo: HerdrAgent = {
          pane_id: paneId,
          workspace_id: pane?.workspace_id ?? "w8",
          tab_id: pane?.tab_id ?? "w8:t2",
          agent: kind,
          agent_status: "idle",
          interactive_ready: true,
          launch_pending: false,
          focused: false,
          name,
        };
        state.agentsByPane.set(paneId, agentInfo);
      }
      const viewAgent: AgentView = {
        ...herdrView(paneId, kind, `sess-${name}`),
        status: "idle",
        projects: ["/tmp/am"],
      };
      const rec = reg.reconcile([...snapshot.agents.filter((a) => a.herdr?.paneId !== paneId), viewAgent], now, true);
      const aid = rec.get(viewAgent.key)!.id;
      snapshot.agents = [...snapshot.agents.filter((a) => a.herdr?.paneId !== paneId), { ...viewAgent, id: aid }];
    },
    refresh: async () => {
      reg.boards.reconcileSeatAgents(snapshot.agents, now);
      snapshot.boardSeats = reg.boards.listSeatViews(board.id, snapshot.agents);
    },
    scheduleRefresh: () => undefined,
    now: () => now,
  };

  const flowOpts: BoardFlowOptions = {
    runtime,
    bindAttempts: 2,
    bindDelayMs: 0,
    readyTimeoutMs: 500,
    readyPollMs: 5,
    herdr: {
      listWorkspaces: async () => state.workspaces,
      createWorkspace: async (cwd, label, focus) => {
        state.workspaceCreateCalls.push({ label, focus });
        const wsId = `w${++nextWsNum}`;
        const tabId = `${wsId}:t1`;
        const paneId = `${wsId}:p1`;
        state.workspaces.push({ workspace_id: wsId, label: label ?? "" });
        const tab: HerdrTab = {
          tab_id: tabId,
          workspace_id: wsId,
          number: 1,
          label: "1",
          focused: focus,
          pane_count: 1,
          agent_status: "unknown",
        };
        const rootPane: HerdrPane = {
          pane_id: paneId,
          terminal_id: `term-${nextPaneNum}`,
          workspace_id: wsId,
          tab_id: tabId,
          focused: focus,
          agent: null,
          agent_status: "unknown",
          cwd,
        };
        state.tabs.push(tab);
        state.panes.push(rootPane);
        return { workspace: { workspace_id: wsId, label }, tab, root_pane: rootPane };
      },
      listTabs: async (workspaceId) =>
        workspaceId ? state.tabs.filter((t) => t.workspace_id === workspaceId) : state.tabs,
      createTab: async (workspaceId, label, cwd, focus) => {
        state.tabCreateCalls.push({ workspaceId, label, focus });
        const wsId = workspaceId ?? "w8";
        const tabId = `${wsId}:t${++nextTabNum}`;
        const paneId = `${wsId}:p${++nextPaneNum}`;
        const tab: HerdrTab = {
          tab_id: tabId,
          workspace_id: wsId,
          number: state.tabs.filter((t) => t.workspace_id === wsId).length + 1,
          label: label ?? "",
          focused: focus,
          pane_count: 1,
          agent_status: "unknown",
        };
        const rootPane: HerdrPane = {
          pane_id: paneId,
          terminal_id: `term-${nextPaneNum}`,
          workspace_id: wsId,
          tab_id: tabId,
          focused: focus,
          agent: null,
          agent_status: "unknown",
          cwd,
        };
        state.tabs.push(tab);
        state.panes.push(rootPane);
        return { tab, root_pane: rootPane };
      },
      listPanes: async (workspaceId) =>
        workspaceId ? state.panes.filter((p) => p.workspace_id === workspaceId) : state.panes,
      splitTargetPane: async (targetPaneId, cwd, direction, focus) => {
        state.splitCalls.push({ targetPaneId, direction, focus });
        const target = state.panes.find((p) => p.pane_id === targetPaneId);
        if (!target) throw new Error(`missing target pane ${targetPaneId}`);
        const pane: HerdrPane = {
          pane_id: `${target.workspace_id}:p${++nextPaneNum}`,
          terminal_id: `term-${nextPaneNum}`,
          workspace_id: target.workspace_id,
          tab_id: target.tab_id,
          focused: focus,
          agent: null,
          agent_status: "unknown",
          cwd,
        };
        state.panes.push(pane);
        const tab = state.tabs.find((t) => t.tab_id === target.tab_id);
        if (tab) tab.pane_count += 1;
        return pane;
      },
      getAgent: async (paneId) => {
        state.getAgentCalls.push(paneId);
        const count = (getAgentCounts.get(paneId) ?? 0) + 1;
        getAgentCounts.set(paneId, count);
        if (opts.onGetAgent) return await opts.onGetAgent(paneId, count, state);
        return state.agentsByPane.get(paneId) ?? null;
      },
    },
  };

  return {
    reg,
    runtime,
    state,
    ctx,
    flowOpts,
    seats: { skeptic, theorist, bigPic },
    started,
    prompts,
  };
}

describe("Bug 2: interactive_ready polling before seat brief", () => {
  it("waits until herdr agent.get reports interactive_ready=true before sending the brief", async () => {
    const events: string[] = [];
    const h = createSeatHarness({
      onStartAgent: async (paneId, name, kind, _args, state) => {
        events.push(`start:${paneId}`);
        state.agentsByPane.set(paneId, {
          pane_id: paneId,
          workspace_id: "w8",
          tab_id: "w8:t2",
          agent: kind,
          agent_status: "idle",
          interactive_ready: false,
          launch_pending: true,
          focused: false,
          name,
        });
      },
      onGetAgent: async (paneId, callIdx, state) => {
        events.push(`get:${paneId}:${callIdx}`);
        if (callIdx <= 2) return null; // agent_not_found initially
        if (callIdx === 3) {
          return { ...state.agentsByPane.get(paneId)!, launch_pending: true, interactive_ready: false };
        }
        if (callIdx === 4) {
          return { ...state.agentsByPane.get(paneId)!, launch_pending: false, interactive_ready: false };
        }
        const ready: HerdrAgent = {
          ...state.agentsByPane.get(paneId)!,
          launch_pending: false,
          interactive_ready: true,
        };
        state.agentsByPane.set(paneId, ready);
        return ready;
      },
    });
    const origPrompt = h.ctx.promptAgent;
    h.ctx.promptAgent = async (paneId, text) => {
      events.push(`brief:${paneId}`);
      await origPrompt(paneId, text);
    };

    const res = await startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts);
    expect(res.paneId).toBe("w8:p31");
    expect(h.prompts).toHaveLength(1);
    expect(events).toEqual([
      "start:w8:p31",
      "get:w8:p31:1",
      "get:w8:p31:2",
      "get:w8:p31:3",
      "get:w8:p31:4",
      "get:w8:p31:5",
      "brief:w8:p31",
    ]);
  });

  it("enforces the 60s readiness deadline, fails clearly on timeout, and prevents duplicate starts/briefs on retry", async () => {
    expect(DEFAULT_READY_TIMEOUT_MS).toBe(60_000);

    let fakeClock = 0;
    let readyFlag = false;
    const h = createSeatHarness({
      onStartAgent: async (paneId, name, kind, _args, state) => {
        state.agentsByPane.set(paneId, {
          pane_id: paneId,
          workspace_id: "w8",
          tab_id: "w8:t2",
          agent: kind,
          agent_status: "idle",
          interactive_ready: false,
          launch_pending: false,
          focused: false,
          name,
        });
      },
      onGetAgent: async (paneId, _idx, state) => {
        const cur = state.agentsByPane.get(paneId);
        return cur ? { ...cur, interactive_ready: readyFlag } : null;
      },
    });

    const opts60s: BoardFlowOptions = {
      ...h.flowOpts,
      readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
      readyPollMs: 5000,
      readyNow: () => fakeClock,
      sleep: async (ms) => {
        fakeClock += ms;
      },
    };

    await expect(startBoardSeat(h.ctx, h.seats.skeptic.id, opts60s)).rejects.toThrow(
      /did not become interactive_ready.*60000 ms/,
    );
    expect(fakeClock).toBe(60_000);
    expect(h.started).toHaveLength(1);
    expect(h.prompts).toHaveLength(0);

    // Retry once interactive_ready flips true: reuses bound pane, does NOT startAgent twice, sends brief once.
    readyFlag = true;
    const r2 = await startBoardSeat(h.ctx, h.seats.skeptic.id, opts60s);
    expect(r2.paneId).toBe(h.started[0]!.paneId);
    expect(h.started).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);

    // Third call is completely idempotent: no second start, no second brief.
    const r3 = await startBoardSeat(h.ctx, h.seats.skeptic.id, opts60s);
    expect(r3.paneId).toBe(r2.paneId);
    expect(h.started).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
  });

  it("fails immediately when a different agent takes over the pane instead of polling 60s", async () => {
    await expect(
      waitForAgentReady("w8:p99", {
        expectedKind: "claude",
        expectedName: "adv-skeptic",
        timeoutMs: 60_000,
        pollMs: 1000,
        getAgent: async () => ({
          pane_id: "w8:p99",
          workspace_id: "w8",
          tab_id: "w8:t2",
          agent: "codex",
          agent_status: "idle",
          interactive_ready: true,
          launch_pending: false,
          focused: false,
          name: "other",
        }),
      }),
    ).rejects.toThrow(/runs codex instead of claude/);
  });
});

describe("Bug 3: dedicated advisory-board tab placement and concurrent starts", () => {
  it("creates an unfocused advisory-board tab, uses its first pane, and splits subsequent seats inside it", async () => {
    const h = createSeatHarness();

    const r1 = await startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts);
    expect(h.state.tabCreateCalls).toEqual([{ workspaceId: "w8", label: "advisory-board", focus: false }]);
    expect(h.state.splitCalls).toEqual([]);
    expect(r1.paneId).toBe("w8:p31");

    const r2 = await startBoardSeat(h.ctx, h.seats.theorist.id, h.flowOpts);
    expect(h.state.tabCreateCalls).toHaveLength(1);
    expect(h.state.splitCalls).toEqual([{ targetPaneId: "w8:p31", direction: "right", focus: false }]);
    expect(r2.paneId).toBe("w8:p32");

    const r3 = await startBoardSeat(h.ctx, h.seats.bigPic.id, h.flowOpts);
    expect(h.state.tabCreateCalls).toHaveLength(1);
    expect(h.state.splitCalls).toEqual([
      { targetPaneId: "w8:p31", direction: "right", focus: false },
      { targetPaneId: "w8:p32", direction: "right", focus: false },
    ]);
    expect(r3.paneId).toBe("w8:p33");

    // User's pane w8:p1 in tab w8:t1 was never split.
    expect(h.state.splitCalls.some((s) => s.targetPaneId === "w8:p1")).toBe(false);
    expect(h.state.panes.filter((p) => p.tab_id === "w8:t1")).toHaveLength(1);
  });

  it("reuses the first free pane of an existing empty advisory-board tab without creating another tab or splitting", async () => {
    const h = createSeatHarness({ existingAdvisorsTabEmpty: true });

    const r1 = await startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts);
    expect(r1.paneId).toBe("w8:p20");
    expect(h.state.tabCreateCalls).toHaveLength(0);
    expect(h.state.splitCalls).toHaveLength(0);
  });

  it("leaves already-placed seats in advisory-board tab intact and splits a new 4th seat inside advisory-board", async () => {
    const h = createSeatHarness();
    // Simulate existing live seats already placed in w8:t2 ("advisory-board") at w8:p9, w8:pA, w8:pB.
    h.state.tabs.push({
      tab_id: "w8:t2",
      workspace_id: "w8",
      number: 2,
      label: "advisory-board",
      focused: false,
      pane_count: 3,
      agent_status: "idle",
    });
    const existingBindings: Array<[typeof h.seats.skeptic, string, string, string]> = [
      [h.seats.skeptic, "w8:p9", "claude", "sess-p9"],
      [h.seats.theorist, "w8:pA", "codex", "sess-pA"],
      [h.seats.bigPic, "w8:pB", "agy", "sess-pB"],
    ];
    for (const [seat, paneId, kind, sess] of existingBindings) {
      h.state.panes.push({
        pane_id: paneId,
        terminal_id: `term-${paneId}`,
        workspace_id: "w8",
        tab_id: "w8:t2",
        focused: false,
        agent: kind,
        agent_status: "idle",
      });
      h.state.agentsByPane.set(paneId, {
        pane_id: paneId,
        workspace_id: "w8",
        tab_id: "w8:t2",
        agent: kind,
        agent_status: "idle",
        interactive_ready: true,
        launch_pending: false,
        focused: false,
        name: `adv-${seat.name}`,
      });
      const v = { ...herdrView(paneId, kind, sess), status: "idle" as const, projects: ["/tmp/am"] };
      const rec = h.reg.reconcile([...h.ctx.snapshot.agents, v], 1000, true);
      const aid = rec.get(v.key)!.id;
      h.ctx.snapshot.agents = [...h.ctx.snapshot.agents, { ...v, id: aid }];
      h.reg.boards.bindSeatAgent(seat.id, aid, paneId, 1000);
      // Mark them as already briefed (e.g. already participated).
      h.runtime.briefedBindings.set(seat.id, { paneId, agentId: aid, sentAt: 1000 });
    }

    // Existing 3 seats stay in place with zero starts or splits.
    const rSkeptic = await startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts);
    expect(rSkeptic.paneId).toBe("w8:p9");
    expect(h.started).toHaveLength(0);
    expect(h.prompts).toHaveLength(0);

    // Adding a 4th seat ("pragmatist") finds "advisory-board" dynamically and splits there.
    const pragmatist = h.reg.boards.addSeat(
      h.seats.skeptic.board_id,
      { name: "pragmatist", label: "Pragmatist", kind: "agy", roleText: "Practical checks." },
      1000,
    );
    const r4 = await startBoardSeat(h.ctx, pragmatist.id, h.flowOpts);
    expect(h.state.tabCreateCalls).toHaveLength(0);
    expect(h.state.splitCalls).toEqual([{ targetPaneId: "w8:pB", direction: "right", focus: false }]);
    expect(r4.paneId).toBe("w8:p31");
    expect(h.started[0]!.args).toEqual(["--model", DEFAULT_AGY_MODEL, "--mode", "accept-edits"]);
    expect(h.prompts).toHaveLength(1);
  });

  it("serializes concurrent starts across seats so only one advisory-board tab is created and user tab is untouched", async () => {
    const h = createSeatHarness({
      onStartAgent: async (paneId, name, kind, _args, state) => {
        // Delay agent recognition so concurrent seats enter pane allocation before earlier seats finish starting!
        await new Promise((r) => setTimeout(r, 15));
        const pane = state.panes.find((p) => p.pane_id === paneId);
        if (pane) pane.agent = kind;
        state.agentsByPane.set(paneId, {
          pane_id: paneId,
          workspace_id: "w8",
          tab_id: pane?.tab_id ?? "w8:t11",
          agent: kind,
          agent_status: "idle",
          interactive_ready: true,
          launch_pending: false,
          focused: false,
          name,
        });
      },
    });

    const [r1, r2, r3] = await Promise.all([
      startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts),
      startBoardSeat(h.ctx, h.seats.theorist.id, h.flowOpts),
      startBoardSeat(h.ctx, h.seats.bigPic.id, h.flowOpts),
    ]);

    expect(h.state.tabCreateCalls).toHaveLength(1);
    expect(new Set([r1.paneId, r2.paneId, r3.paneId]).size).toBe(3);
    expect(h.state.splitCalls.every((s) => s.targetPaneId !== "w8:p1")).toBe(true);
    expect(h.state.panes.filter((p) => p.tab_id === "w8:t1")).toHaveLength(1);
    expect(h.prompts).toHaveLength(3);
  });

  it("creates a workspace and an advisory-board tab when the workstream has no herdr workspace yet", async () => {
    const h = createSeatHarness({ emptyWorkspaces: true });

    const r1 = await startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts);
    expect(h.state.workspaceCreateCalls).toEqual([{ label: "am", focus: false }]);
    expect(h.state.tabCreateCalls).toEqual([{ workspaceId: "w10", label: "advisory-board", focus: false }]);
    expect(r1.paneId).toBe("w10:p31");
  });
});

describe("Bug 4: agy launch args and provider preservation", () => {
  it("passes --model <seat model or gemini-4-hydrogen-medium> --mode accept-edits for agy only", async () => {
    expect(seatStartArgs({ kind: "agy", model: null })).toEqual([
      "--model",
      DEFAULT_AGY_MODEL,
      "--mode",
      "accept-edits",
    ]);
    expect(seatStartArgs({ kind: "agy", model: "gemini-4-hydrogen-high" })).toEqual([
      "--model",
      "gemini-4-hydrogen-high",
      "--mode",
      "accept-edits",
    ]);
    expect(seatStartArgs({ kind: "claude", model: "claude-opus-4-6" })).toEqual([]);
    expect(seatStartArgs({ kind: "codex", model: "gpt-5" })).toEqual([]);

    const h = createSeatHarness({ agyModel: "gemini-4-hydrogen-xhigh", claudeModel: "claude-opus-4-6" });
    await Promise.all([
      startBoardSeat(h.ctx, h.seats.skeptic.id, h.flowOpts),
      startBoardSeat(h.ctx, h.seats.theorist.id, h.flowOpts),
      startBoardSeat(h.ctx, h.seats.bigPic.id, h.flowOpts),
    ]);

    expect(h.started.find((s) => s.kind === "agy")?.args).toEqual([
      "--model",
      "gemini-4-hydrogen-xhigh",
      "--mode",
      "accept-edits",
    ]);
    expect(h.started.find((s) => s.kind === "claude")?.args).toEqual([]);
    expect(h.started.find((s) => s.kind === "codex")?.args).toEqual([]);
  });
});

describe("herdr protocol 22 wire helpers (tab.*, pane.*, agent.get)", () => {
  it("talks real herdr JSON-RPC format over Unix socket for tabs, splits, and interactive_ready", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "am-herdr-proto22-"));
    const sockPath = path.join(tmpDir, "herdr.sock");

    const tabs: HerdrTab[] = [
      { tab_id: "w1:t1", workspace_id: "w1", number: 1, label: "1", focused: true, pane_count: 1, agent_status: "idle" },
    ];
    const panes: HerdrPane[] = [
      { pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true, agent: "claude", agent_status: "idle" },
    ];
    let getCount = 0;
    let nextPane = 2;

    const server = net.createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
          if (req.method === "workspace.list") {
            conn.write(JSON.stringify({ id: req.id, result: { type: "workspace_list", workspaces: [{ workspace_id: "w1", label: "am" }] } }) + "\n");
          } else if (req.method === "tab.list") {
            conn.write(JSON.stringify({ id: req.id, result: { type: "tab_list", tabs: tabs.filter((t) => !req.params.workspace_id || t.workspace_id === req.params.workspace_id) } }) + "\n");
          } else if (req.method === "tab.create") {
            const tab: HerdrTab = {
              tab_id: "w1:t2",
              workspace_id: String(req.params.workspace_id),
              number: 2,
              label: String(req.params.label ?? ""),
              focused: Boolean(req.params.focus),
              pane_count: 1,
              agent_status: "unknown",
            };
            const root_pane: HerdrPane = {
              pane_id: `w1:p${nextPane++}`,
              terminal_id: "term-2",
              workspace_id: tab.workspace_id,
              tab_id: tab.tab_id,
              focused: tab.focused,
              agent: null,
              agent_status: "unknown",
            };
            tabs.push(tab);
            panes.push(root_pane);
            conn.write(JSON.stringify({ id: req.id, result: { type: "tab_created", tab, root_pane } }) + "\n");
          } else if (req.method === "pane.list") {
            conn.write(JSON.stringify({ id: req.id, result: { type: "pane_list", panes } }) + "\n");
          } else if (req.method === "pane.split") {
            const target = panes.find((p) => p.pane_id === req.params.target_pane_id)!;
            const pane: HerdrPane = {
              pane_id: `w1:p${nextPane++}`,
              terminal_id: `term-${nextPane}`,
              workspace_id: target.workspace_id,
              tab_id: target.tab_id,
              focused: Boolean(req.params.focus),
              agent: null,
              agent_status: "unknown",
            };
            panes.push(pane);
            conn.write(JSON.stringify({ id: req.id, result: { type: "pane_info", pane } }) + "\n");
          } else if (req.method === "agent.get") {
            getCount += 1;
            if (req.params.target === "missing") {
              conn.write(JSON.stringify({ id: req.id, error: { code: "agent_not_found", message: "not found" } }) + "\n");
            } else if (getCount < 3) {
              conn.write(
                JSON.stringify({
                  id: req.id,
                  result: {
                    type: "agent_info",
                    agent: {
                      terminal_id: "term-2",
                      pane_id: req.params.target,
                      workspace_id: "w1",
                      tab_id: "w1:t2",
                      agent: "agy",
                      agent_status: "idle",
                      interactive_ready: false,
                      launch_pending: true,
                      focused: false,
                      name: "adv-big-picture",
                    },
                  },
                }) + "\n",
              );
            } else {
              conn.write(
                JSON.stringify({
                  id: req.id,
                  result: {
                    type: "agent_info",
                    agent: {
                      terminal_id: "term-2",
                      pane_id: req.params.target,
                      workspace_id: "w1",
                      tab_id: "w1:t2",
                      agent: "agy",
                      agent_status: "idle",
                      interactive_ready: true,
                      launch_pending: false,
                      focused: false,
                      name: "adv-big-picture",
                    },
                  },
                }) + "\n",
              );
            }
          }
        }
      });
    });

    await new Promise<void>((r) => server.listen(sockPath, () => r()));
    cleanups.push(async () => {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    expect(await getAgent("missing", sockPath)).toBeNull();
    expect(await listTabs("w1", sockPath)).toHaveLength(1);
    expect(await listPanes("w1", sockPath)).toHaveLength(1);

    const h = createSeatHarness();
    h.ctx.herdrSocket = sockPath;
    h.ctx.listAgents = async () => [
      {
        pane_id: "w1:p2",
        workspace_id: "w1",
        tab_id: "w1:t2",
        agent: "agy",
        agent_status: "idle",
        interactive_ready: true,
        focused: false,
        name: "adv-big-picture",
      },
    ];

    // Run startBoardSeat using REAL herdr helpers (no opts.herdr overrides!) against the protocol-22 Unix socket.
    const res = await startBoardSeat(h.ctx, h.seats.bigPic.id, {
      runtime: h.runtime,
      bindAttempts: 1,
      bindDelayMs: 0,
      readyPollMs: 5,
      readyTimeoutMs: 1000,
    });

    expect(res.paneId).toBe("w1:p2");
    expect(getCount).toBe(3);
    expect(h.started[0]!.args).toEqual(["--model", DEFAULT_AGY_MODEL, "--mode", "accept-edits"]);
    expect(h.prompts).toHaveLength(1);

    // Split inside the newly created advisors tab over the socket directly.
    const split = await splitTargetPane("w1:p2", "/tmp/am", "right", false, sockPath);
    expect(split.pane_id).toBe("w1:p3");
    expect(split.tab_id).toBe("w1:t2");
    expect(HerdrError).toBeDefined();
  });
});
