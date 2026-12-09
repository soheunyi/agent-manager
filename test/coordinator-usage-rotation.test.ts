// Tests for #92: usage-aware coordinator rotation trigger and target provider failover
// using shared/usageScore.ts, roleDefaults.coordinator[kind].model, and #82's session handoff/rollback.

import { afterEach, describe, expect, it } from "vitest";
import {
  CoordinatorRotationTracker,
  selectCoordinatorProvider,
  shouldRotateCoordinator,
  type CoordinatorRotationConfig,
} from "../server/coordinatorRotation.ts";
import { createCoordinatorRotationRuntime } from "../server/coordinatorRotationRuntime.ts";
import { type CoordinatorPaneOps, withCoordinatorPaneEnvTracking } from "../server/coordinatorPlacement.ts";
import { HerdrError, type HerdrAgent, type HerdrPane, type HerdrProcessInfo } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { coordinatorReviveArgs } from "../server/open.ts";
import { roleContextArgs, type RoleDefaults } from "../server/roleDefaults.ts";
import { RotationPanes } from "../server/rotationHandoff.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import type { AgentStatus, AgentView, ProviderUsage, Snapshot, UsageWindow, WorkstreamView } from "../shared/types.ts";
import { view } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HR = 3_600_000;
const DAY = 24 * HR;

const DEFAULT_CONFIG: CoordinatorRotationConfig = {
  enabled: true,
  maxContextTokens: 150_000,
  maxWakes: 50,
  maxAgeMs: 24 * HR,
  minWakesForAge: 10,
  cooldownMs: 30 * MIN,
};

const ROLE_DEFAULTS: RoleDefaults = {
  coordinator: {
    codex: { model: "gpt-6.2-astra", effort: "medium", compactAt: 200_000 },
    claude: { model: "opus", effort: "high", compactAt: 200_000 },
    agy: { model: "gemini-4-neon-high", compactAt: 200_000 },
  },
  executor: {
    light: {
      codex: { model: "gpt-6.2-sol", effort: "medium" },
      claude: { model: "sonnet", effort: "high" },
      agy: { model: "gemini-4-hydrogen-high" },
    },
    heavy: {
      codex: { model: "gpt-6.2-astra", effort: "high" },
      claude: { model: "opus", effort: "high" },
      agy: { model: "gemini-4-neon-high" },
    },
  },
  heavyMinHeadroom: 30,
};

function win(name: string, remainingPct: number, resetsInMs: number | null, windowMinutes: number): UsageWindow {
  return {
    name,
    usedPercent: 100 - remainingPct,
    resetsAt: resetsInMs === null ? null : NOW + resetsInMs,
    windowMinutes,
  };
}

function usage(
  provider: ProviderUsage["provider"],
  windows: UsageWindow[],
  opts: { stale?: boolean; authError?: string | null; updatedAt?: number | null } = {},
): ProviderUsage {
  const updatedAt = opts.updatedAt !== undefined ? opts.updatedAt : NOW - 10_000;
  const stale = opts.stale ?? false;
  const live = windows.filter((w) => w.resetsAt === null || w.resetsAt >= NOW);
  const headroom = updatedAt === null || stale ? null : live.length === 0 ? 100 : 100 - Math.max(...live.map((w) => w.usedPercent));
  return {
    provider,
    plan: "pro",
    windows,
    updatedAt,
    stale,
    headroom,
    note: null,
    authError: opts.authError ?? null,
  };
}

const registries: Registry[] = [];
afterEach(() => {
  for (const r of registries.splice(0)) r.close();
});

// ---------- 1. Selection & boundary rules ----------

describe("selectCoordinatorProvider and idle-boundary trigger rules", () => {
  it("keeps healthy current provider sticky even when another provider has a higher pace score", () => {
    const codex = usage("codex", [win("primary", 80, 3 * HR, 300), win("secondary", 50, 6 * DAY, 10080)]);
    const claude = usage("claude", [win("five_hour", 90, 4 * HR, 300), win("seven_day", 10, 1 * HR, 10080)]);
    const agy = usage("agy", [win("gemini:five_hour", 95, 4 * HR, 300), win("gemini:weekly", 90, 5 * DAY, 10080)]);

    const sel = selectCoordinatorProvider({
      currentKind: "codex",
      usage: [codex, claude, agy],
      now: NOW,
      roleDefaults: ROLE_DEFAULTS,
    })!;
    expect(sel.targetKind).toBe("codex");
    expect(sel.changed).toBe(false);
    expect(sel.current.tier).toBe(0);

    const decision = shouldRotateCoordinator({
      enabled: true,
      hasPane: true,
      stopped: false,
      status: "idle",
      contextTokens: 20_000,
      wakeCount: 3,
      ageMs: HR,
      msSinceLastRotate: null,
      hasPendingNotice: false,
      inFlight: false,
      config: DEFAULT_CONFIG,
      usageSelection: sel,
    });
    expect(decision).toEqual({ rotate: false, reason: "within limits" });
  });

  it("keeps unknown or stale usage sticky when there is no authError", () => {
    const staleCodex = usage("codex", [win("primary", 2, 3 * HR, 300)], { stale: true });
    const unknownClaude = usage("claude", [], { updatedAt: null });
    const healthyAgy = usage("agy", [win("gemini:five_hour", 80, 4 * HR, 300), win("gemini:weekly", 80, 5 * DAY, 10080)]);

    for (const currentKind of ["codex", "claude"] as const) {
      const sel = selectCoordinatorProvider({
        currentKind,
        usage: [staleCodex, unknownClaude, healthyAgy],
        now: NOW,
        roleDefaults: ROLE_DEFAULTS,
      })!;
      expect(sel.targetKind).toBe(currentKind);
      expect(sel.changed).toBe(false);
      expect(sel.current.tier).toBe(0);
    }
  });

  it("enforces exact underFloor (<10%) and tight 5h (<35% & pace < 1.0) boundaries", () => {
    const healthyClaude = usage("claude", [win("five_hour", 80, 4 * HR, 300), win("seven_day", 80, 5 * DAY, 10080)]);

    // 10% remaining on 5h resetting in 20m (pace >= 1.0, !underFloor, shortFactor === 1) -> healthy sticky.
    const atFloorFastReset = usage("codex", [win("primary", 10, 20 * MIN, 300), win("secondary", 60, 4 * DAY, 10080)]);
    expect(selectCoordinatorProvider({ currentKind: "codex", usage: [atFloorFastReset, healthyClaude], now: NOW })!.changed).toBe(false);

    // 9% remaining on 5h even resetting in 20m -> underFloor -> fails over to claude.
    const belowFloor = usage("codex", [win("primary", 9, 20 * MIN, 300), win("secondary", 60, 4 * DAY, 10080)]);
    const belowFloorSel = selectCoordinatorProvider({ currentKind: "codex", usage: [belowFloor, healthyClaude], now: NOW })!;
    expect(belowFloorSel).toMatchObject({ targetKind: "claude", changed: true, healthyAlternative: true });
    expect(belowFloorSel.current.tier).toBe(2);

    // 9% remaining on 7d resetting in 1h -> underFloor -> fails over to claude.
    const belowLongFloor = usage("codex", [win("primary", 80, 4 * HR, 300), win("secondary", 9, 1 * HR, 10080)]);
    expect(selectCoordinatorProvider({ currentKind: "codex", usage: [belowLongFloor, healthyClaude], now: NOW })!).toMatchObject({
      targetKind: "claude",
      changed: true,
    });

    // 35% remaining on 5h behind pace (4h left -> pace = 0.35 / 0.8 = 0.4375 < 1.0) -> shortFactor === 1 -> healthy sticky.
    const at35Pct = usage("codex", [win("primary", 35, 4 * HR, 300), win("secondary", 70, 5 * DAY, 10080)]);
    expect(selectCoordinatorProvider({ currentKind: "codex", usage: [at35Pct, healthyClaude], now: NOW })!.changed).toBe(false);

    // 34% remaining on 5h behind pace (4h left -> pace = 0.34 / 0.8 = 0.425 < 1.0) -> shortFactor < 1 -> tight 5h failover.
    const at34PctBehind = usage("codex", [win("primary", 34, 4 * HR, 300), win("secondary", 70, 5 * DAY, 10080)]);
    const tightSel = selectCoordinatorProvider({ currentKind: "codex", usage: [at34PctBehind, healthyClaude], now: NOW })!;
    expect(tightSel).toMatchObject({ targetKind: "claude", changed: true, healthyAlternative: true });
    expect(tightSel.current.tier).toBe(1);

    // 20% remaining on 5h ahead of pace (20m left -> pace = 0.20 / (20/300) = 3.0 >= 1.0) -> shortFactor === 1 -> healthy sticky.
    const at20PctAhead = usage("codex", [win("primary", 20, 20 * MIN, 300), win("secondary", 70, 5 * DAY, 10080)]);
    expect(selectCoordinatorProvider({ currentKind: "codex", usage: [at20PctAhead, healthyClaude], now: NOW })!.changed).toBe(false);
  });

  it("excludes providers with authError and triggers failover when current has authError", () => {
    const brokenCodex = usage("codex", [], { updatedAt: null, authError: "codex: please sign in" });
    const brokenAgy = usage("agy", [win("gemini:five_hour", 100, 4 * HR, 300), win("gemini:weekly", 100, 1 * HR, 10080)], {
      authError: "agy: session expired",
    });
    const healthyClaude = usage("claude", [win("five_hour", 70, 4 * HR, 300), win("seven_day", 50, 5 * DAY, 10080)]);

    const sel = selectCoordinatorProvider({
      currentKind: "codex",
      usage: [brokenCodex, brokenAgy, healthyClaude],
      now: NOW,
      roleDefaults: ROLE_DEFAULTS,
    })!;
    expect(sel).toMatchObject({ targetKind: "claude", changed: true, healthyAlternative: true });
    expect(sel.reason).toContain("authError");
  });

  it("fails over from authError to a non-authError underFloor provider when no healthy provider exists", () => {
    const brokenCodex = usage("codex", [], { updatedAt: null, authError: "codex: 401 unauthorized" });
    const brokenAgy = usage("agy", [], { updatedAt: null, authError: "agy: not logged in" });
    const lowClaude = usage("claude", [win("five_hour", 5, 3 * HR, 300), win("seven_day", 5, 5 * DAY, 10080)]);

    const sel = selectCoordinatorProvider({
      currentKind: "codex",
      usage: [brokenCodex, brokenAgy, lowClaude],
      now: NOW,
      roleDefaults: ROLE_DEFAULTS,
    })!;
    expect(sel).toMatchObject({ targetKind: "claude", changed: true, healthyAlternative: true });
  });

  it("evaluates candidate pool eligibility against roleDefaults.coordinator[kind].model", () => {
    const agyMixed = usage("agy", [
      win("gemini:five_hour", 4, 3 * HR, 300),
      win("gemini:weekly", 4, 5 * DAY, 10080),
      win("other:five_hour", 85, 4 * HR, 300),
      win("other:weekly", 85, 5 * DAY, 10080),
    ]);
    const lowCodex = usage("codex", [win("primary", 5, 3 * HR, 300), win("secondary", 5, 5 * DAY, 10080)]);
    const tightClaude = usage("claude", [win("five_hour", 20, 4 * HR, 300), win("seven_day", 60, 5 * DAY, 10080)]);

    // With Gemini coordinator model (gemini-4-neon-high), agy uses exhausted gemini:* pool -> claude (tier 1) wins.
    const geminiSel = selectCoordinatorProvider({
      currentKind: "codex",
      usage: [lowCodex, tightClaude, agyMixed],
      now: NOW,
      roleDefaults: ROLE_DEFAULTS,
    })!;
    expect(geminiSel.candidates.find((c) => c.kind === "agy")?.tier).toBe(2);
    expect(geminiSel.targetKind).toBe("claude");

    // With non-Gemini coordinator model (claude-opus-5-5-high), agy uses healthy other:* pool -> agy (tier 0) wins.
    const nonGeminiDefaults: Pick<RoleDefaults, "coordinator"> = {
      coordinator: {
        ...ROLE_DEFAULTS.coordinator,
        agy: { model: "claude-opus-5-5-high", compactAt: 200_000 },
      },
    };
    const otherSel = selectCoordinatorProvider({
      currentKind: "codex",
      usage: [lowCodex, tightClaude, agyMixed],
      now: NOW,
      roleDefaults: nonGeminiDefaults,
    })!;
    expect(otherSel.candidates.find((c) => c.kind === "agy")?.tier).toBe(0);
    expect(otherSel.targetKind).toBe("agy");

    // Conversely, when agy runs non-Gemini coordinator model and other:* is exhausted while gemini:* is 90%, agy fails over.
    const agyOtherExhausted = usage("agy", [
      win("gemini:five_hour", 90, 4 * HR, 300),
      win("gemini:weekly", 90, 5 * DAY, 10080),
      win("other:five_hour", 4, 3 * HR, 300),
      win("other:weekly", 4, 5 * DAY, 10080),
    ]);
    const healthyCodex = usage("codex", [win("primary", 80, 4 * HR, 300), win("secondary", 80, 5 * DAY, 10080)]);
    const agyFailover = selectCoordinatorProvider({
      currentKind: "agy",
      usage: [agyOtherExhausted, healthyCodex],
      now: NOW,
      roleDefaults: nonGeminiDefaults,
    })!;
    expect(agyFailover).toMatchObject({ currentKind: "agy", targetKind: "codex", changed: true });
  });

  it("does not rotate or switch provider when no healthier alternative exists", () => {
    // Case A: all underFloor
    const allUnder = [
      usage("codex", [win("primary", 5, 3 * HR, 300), win("secondary", 5, 5 * DAY, 10080)]),
      usage("claude", [win("five_hour", 8, 3 * HR, 300), win("seven_day", 8, 5 * DAY, 10080)]),
      usage("agy", [win("gemini:five_hour", 3, 3 * HR, 300), win("gemini:weekly", 3, 5 * DAY, 10080)]),
    ];
    const selUnder = selectCoordinatorProvider({ currentKind: "codex", usage: allUnder, now: NOW, roleDefaults: ROLE_DEFAULTS })!;
    expect(selUnder).toMatchObject({ targetKind: "codex", changed: false, healthyAlternative: false });

    // Case B: current is tight 5h (tier 1), others are tight 5h or underFloor
    const allTightOrWorse = [
      usage("codex", [win("primary", 25, 4 * HR, 300), win("secondary", 70, 5 * DAY, 10080)]),
      usage("claude", [win("five_hour", 30, 4 * HR, 300), win("seven_day", 90, 5 * DAY, 10080)]),
      usage("agy", [win("gemini:five_hour", 5, 4 * HR, 300), win("gemini:weekly", 90, 5 * DAY, 10080)]),
    ];
    const selTight = selectCoordinatorProvider({ currentKind: "codex", usage: allTightOrWorse, now: NOW, roleDefaults: ROLE_DEFAULTS })!;
    expect(selTight).toMatchObject({ targetKind: "codex", changed: false, healthyAlternative: false });

    // Case C: all authError
    const allAuth = [
      usage("codex", [], { updatedAt: null, authError: "codex: sign in" }),
      usage("claude", [], { updatedAt: null, authError: "claude: sign in" }),
      usage("agy", [], { updatedAt: null, authError: "agy: sign in" }),
    ];
    const selAuth = selectCoordinatorProvider({ currentKind: "codex", usage: allAuth, now: NOW, roleDefaults: ROLE_DEFAULTS })!;
    expect(selAuth).toMatchObject({ targetKind: "codex", changed: false, healthyAlternative: false });
  });

  it("blocks usage-triggered rotation when non-idle, pending notice, inFlight, or cooldown active", () => {
    const tracker = new CoordinatorRotationTracker(DEFAULT_CONFIG);
    const lowCodex = usage("codex", [win("primary", 5, 3 * HR, 300), win("secondary", 5, 5 * DAY, 10080)]);
    const healthyClaude = usage("claude", [win("five_hour", 80, 4 * HR, 300), win("seven_day", 80, 5 * DAY, 10080)]);
    const baseOrch = { id: "orch-1", kind: "codex", herdr: { paneId: "w1:p1", agentSession: "s1" } };

    for (const status of ["working", "blocked", "unknown", "stopped"] as AgentStatus[]) {
      const res = tracker.evaluate({
        wsId: "ws-1",
        orch: { ...baseOrch, status },
        now: NOW,
        hasPendingNotice: false,
        contextTokens: 10_000,
        usage: [lowCodex, healthyClaude],
        roleDefaults: ROLE_DEFAULTS,
      });
      expect(res.rotate).toBe(false);
    }

    expect(
      tracker.evaluate({
        wsId: "ws-1",
        orch: { ...baseOrch, status: "idle" },
        now: NOW,
        hasPendingNotice: true,
        contextTokens: 10_000,
        usage: [lowCodex, healthyClaude],
        roleDefaults: ROLE_DEFAULTS,
      }).rotate,
    ).toBe(false);

    // At idle boundary with no notice -> triggers
    expect(
      tracker.evaluate({
        wsId: "ws-1",
        orch: { ...baseOrch, status: "idle" },
        now: NOW,
        hasPendingNotice: false,
        contextTokens: 10_000,
        usage: [lowCodex, healthyClaude],
        roleDefaults: ROLE_DEFAULTS,
      }),
    ).toMatchObject({ rotate: true, usageSelection: { targetKind: "claude", changed: true } });

    // Cooldown suppresses immediate re-trigger after rotation
    tracker.beginRotation("ws-1");
    tracker.endRotation("ws-1", "orch-2", NOW);
    expect(
      tracker.evaluate({
        wsId: "ws-1",
        orch: { id: "orch-2", kind: "claude", herdr: { paneId: "w1:p1", agentSession: "s2" }, status: "idle" },
        now: NOW + 10 * MIN,
        hasPendingNotice: false,
        contextTokens: 10_000,
        usage: [usage("claude", [], { updatedAt: null, authError: "claude: expired" }), healthyClaude],
        roleDefaults: ROLE_DEFAULTS,
      }),
    ).toMatchObject({ rotate: false, reason: "cooldown active" });
  });
});

// ---------- 2. Production-path runtime tests with isolated Registry + Herdr doubles ----------

function createHarness(initial: {
  kind: "codex" | "claude" | "agy";
  sid?: string;
  name?: string;
  usage: ProviderUsage[];
  roleDefaults?: RoleDefaults;
  initialStatus?: AgentStatus;
  initialEnv?: Record<string, string>;
}) {
  const reg = new Registry(":memory:");
  registries.push(reg);

  const paneId = "w1:p1";
  const tabId = "w1:t1";
  const wsHerdrId = "w1";
  const coordName = initial.name ?? "coord-demo";
  const sidOld = initial.sid ?? "00000000-0000-4000-8000-000000000001";
  const codexNames = new Map<string, string>([[sidOld, "Coordinate demo workstream"]]);

  const paneEnvMap = new Map<string, Record<string, string>>();
  if (initial.initialEnv) paneEnvMap.set(paneId, { ...initial.initialEnv });

  type PaneState = {
    paneId: string;
    tabId: string;
    agent: string | null;
    status: AgentStatus;
    name: string | null;
    staleName: string | null;
    session: string | null;
    title: string | null;
    pid: number;
    cwd: string;
  };

  const panes = new Map<string, PaneState>([
    [
      paneId,
      {
        paneId,
        tabId,
        agent: initial.kind,
        status: initial.initialStatus ?? "idle",
        name: coordName,
        staleName: coordName,
        session: initial.kind === "codex" ? null : sidOld,
        title: initial.kind === "codex" ? "Coordinate demo workstream | repo" : null,
        pid: 101,
        cwd: "/repo",
      },
    ],
  ]);

  let nextPaneSeq = 2;
  let nextPid = 200;
  let nextSessionSeq = 2;
  let currentNow = NOW;
  let pendingNotice = false;
  let usageList = initial.usage;
  let nextLaunchError: Error | null = null;
  let nextReadyError: Error | null = null;

  const attemptedStarts: { pane: string; name: string; kind: string; args: string[] }[] = [];
  const startedCalls: { pane: string; name: string; kind: string; args: string[] }[] = [];
  const promptCalls: { pane: string; text: string }[] = [];
  const alertCalls: string[] = [];

  const toHerdrAgent = (p: PaneState): HerdrAgent | null =>
    p.agent
      ? {
          pane_id: p.paneId,
          workspace_id: wsHerdrId,
          tab_id: p.tabId,
          focused: false,
          agent: p.agent,
          agent_status: p.status as HerdrAgent["agent_status"],
          interactive_ready: true,
          launch_pending: false,
          cwd: p.cwd,
          name: p.name,
          terminal_title_stripped: p.title,
          agent_session: p.session ? { value: p.session } : null,
        }
      : null;

  const mainRaw = view({ key: "codex-app:main", source: "codex-app", projects: ["/repo"], app: { id: "main", model: null } });
  let snapshot: Snapshot = { generatedAt: currentNow, agents: [], health: [], workstreams: [], usage: usageList };
  let wsId = "";

  const rebuildSnapshot = () => {
    const herdrViews = [...panes.values()]
      .map(toHerdrAgent)
      .filter((a): a is HerdrAgent => a !== null)
      .map(herdrAgentToView);
    const raw = [mainRaw, ...herdrViews];
    const rows = reg.reconcile(raw, currentNow, true, { codexNames });
    const finalized = finalizeKeys(raw, rows);
    const agents = applyRegistry(finalized.views, finalized.rows);
    const wsRow = wsId ? reg.listWorkstreams().find((w) => w.id === wsId) : undefined;
    const wsView: WorkstreamView[] = wsRow
      ? [{ id: wsRow.id, name: wsRow.name, mainId: wsRow.main_agent_id, threadIds: wsRow.thread_ids, coordinatorId: wsRow.coordinator_id, orchestratorId: wsRow.coordinator_id }]
      : [];
    const ideas = wsRow
      ? reg.listIdeas().map((i) => ({
          id: i.id,
          workstreamId: i.workstream_id,
          parentId: i.parent_id,
          name: i.name,
          description: i.description,
          status: i.status,
          pending: i.pending,
          latestFinding: null,
          rationale: i.rationale ?? null,
          pendingReason: i.pending_reason ?? null,
          proposedBy: i.proposed_by,
          proposedAt: i.proposed_at ?? null,
          hasPlan: !!i.plan,
        }))
      : [];
    snapshot = {
      generatedAt: currentNow,
      agents,
      health: [],
      workstreams: wsView,
      ideas,
      usage: usageList,
    };
  };

  rebuildSnapshot();
  const main = snapshot.agents.find((a) => a.source === "codex-app")!;
  const initialOrch = snapshot.agents.find((a) => a.source === "herdr")!;
  const ws = reg.createWorkstream("Demo", main.id, currentNow);
  wsId = ws.id;
  reg.setCoordinator(wsId, initialOrch.id);
  reg.addIdea(wsId, "Stabilize usage", "Track limits", main.id, false, currentNow);
  rebuildSnapshot();

  const listAgents = async (): Promise<HerdrAgent[]> =>
    [...panes.values()].map(toHerdrAgent).filter((a): a is HerdrAgent => a !== null);

  const getAgent = async (pane: string): Promise<HerdrAgent | null> => {
    const p = panes.get(pane);
    return p ? toHerdrAgent(p) : null;
  };

  const getPane = async (pane: string): Promise<HerdrPane | null> => {
    const p = panes.get(pane);
    if (!p) return null;
    return {
      pane_id: p.paneId,
      terminal_id: `term-${p.paneId}`,
      workspace_id: wsHerdrId,
      tab_id: p.tabId,
      focused: false,
      agent: p.agent,
      agent_status: p.status as HerdrPane["agent_status"],
      cwd: p.cwd,
      terminal_title_stripped: p.title,
      agent_session: p.session ? { value: p.session } : null,
    };
  };

  const getPaneProcessInfo = async (pane: string): Promise<HerdrProcessInfo | null> => {
    const p = panes.get(pane);
    if (!p) return null;
    if (!p.agent) return { pane_id: pane, foreground_processes: [{ pid: 10, name: "-zsh" }] };
    return { pane_id: pane, foreground_processes: [{ pid: p.pid, name: p.agent, argv: [`/opt/bin/${p.agent}`] }] };
  };

  const foregroundPrograms = async (pane: string): Promise<string[] | null> => {
    const info = await getPaneProcessInfo(pane);
    return info?.foreground_processes?.map((pr) => pr.argv?.[0] ?? pr.name) ?? null;
  };

  const startAgent = async (pane: string, name: string, kind: string, args: string[]): Promise<void> => {
    attemptedStarts.push({ pane, name, kind, args });
    for (const [holderPane, holder] of panes) {
      if (holder.staleName === name) {
        throw new HerdrError("agent_name_taken", `agent name ${name} is already used; candidates: pane_id=${holderPane}`);
      }
    }
    startedCalls.push({ pane, name, kind, args });
    if (nextLaunchError) {
      const err = nextLaunchError;
      nextLaunchError = null;
      throw err;
    }
    const p = panes.get(pane);
    if (!p) throw new HerdrError("pane_not_found", `unknown pane ${pane}`);
    const resumeIdx = args.indexOf("resume");
    const dashResumeIdx = args.indexOf("--resume");
    const convIdx = args.indexOf("--conversation");
    const resumedSid =
      (resumeIdx >= 0 ? args[resumeIdx + 1] : null) ??
      (dashResumeIdx >= 0 ? args[dashResumeIdx + 1] : null) ??
      (convIdx >= 0 ? args[convIdx + 1] : null);
    const newSid = resumedSid ?? `00000000-0000-4000-8000-${String(nextSessionSeq++).padStart(12, "0")}`;
    p.agent = kind;
    p.status = "idle";
    p.name = name;
    p.staleName = name;
    p.pid = nextPid++;
    if (kind === "codex") {
      p.session = null;
      p.title = resumedSid ? "Coordinate demo workstream | repo" : null;
    } else {
      p.session = newSid;
      p.title = null;
    }
  };

  const rawPaneOps: CoordinatorPaneOps = {
    listWorkspaces: async () => [{ workspace_id: wsHerdrId, label: "Demo" }],
    listTabs: async () => [{ tab_id: tabId, workspace_id: wsHerdrId, label: "coordinator" }],
    listPanes: async () =>
      [...panes.values()].map((p) => ({
        pane_id: p.paneId,
        tab_id: p.tabId,
        agent: p.agent,
        cwd: p.cwd,
      })),
    getAgent,
    foregroundPrograms,
    createTab: async () => {
      throw new Error("unexpected createTab");
    },
    createWorkspacePane: async () => {
      throw new Error("unexpected createWorkspacePane");
    },
    splitTargetPane: async (targetPaneId, cwd) => {
      const newPane = `w1:p${nextPaneSeq++}`;
      const base = panes.get(targetPaneId);
      panes.set(newPane, {
        paneId: newPane,
        tabId: base?.tabId ?? tabId,
        agent: null,
        status: "idle",
        name: null,
        staleName: null,
        session: null,
        title: null,
        pid: nextPid++,
        cwd: cwd ?? "/repo",
      });
      return { pane_id: newPane };
    },
  };
  const coordinatorPaneOps = withCoordinatorPaneEnvTracking(rawPaneOps, paneEnvMap);

  const rotationTracker = new CoordinatorRotationTracker(DEFAULT_CONFIG);
  const rotationPanes = new RotationPanes();
  const roleDefaults = initial.roleDefaults ?? ROLE_DEFAULTS;

  const runtime = createCoordinatorRotationRuntime({
    getSnapshot: () => snapshot,
    registry: reg,
    rotationTracker,
    rotationPanes,
    roleDefaults,
    codexThreadNames: () => codexNames,
    codexThreadLoaded: async () => false,
    hasPendingNotice: () => pendingNotice,
    isNoticeDelivering: () => false,
    isCoordinatorStarting: () => false,
    refresh: async () => {
      rebuildSnapshot();
    },
    alertMain: async (_s, _w, text) => {
      alertCalls.push(text);
    },
    now: () => currentNow,
    pause: async () => {},
    herdr: {
      listAgents,
      getAgent,
      foregroundPrograms,
      startAgent,
      waitForAgentReady: async (pane, opts) => {
        if (nextReadyError) {
          const err = nextReadyError;
          nextReadyError = null;
          throw err;
        }
        const p = panes.get(pane);
        if (!p || p.agent !== opts.expectedKind || p.name !== opts.expectedName) {
          throw new HerdrError("unexpected_agent", `pane ${pane} did not become ready as ${opts.expectedKind}`);
        }
        return toHerdrAgent(p)!;
      },
      promptAgent: async (pane, text) => {
        promptCalls.push({ pane, text });
      },
      coordinatorPaneOps,
      waitForShell: (launch) => launch(),
      resetOptions: {
        socketPath: "test-socket",
        getPane,
        getPaneProcessInfo,
        now: () => currentNow,
        sleep: async () => {},
        pollMs: 1,
        timeoutMs: 100,
        sendPaneText: async () => {},
        sendPaneKeys: async (pane, keys) => {
          if (keys.includes("enter")) {
            const p = panes.get(pane);
            if (p) {
              p.agent = null;
              p.name = null;
              p.session = null;
              p.title = null;
            }
          }
        },
      },
    },
  });

  return {
    reg,
    wsId,
    paneId,
    sidOld,
    panes,
    paneEnvMap,
    rotationTracker,
    attemptedStarts,
    startedCalls,
    promptCalls,
    alertCalls,
    getSnapshot: () => snapshot,
    setUsage: (u: ProviderUsage[]) => {
      usageList = u;
      rebuildSnapshot();
    },
    setCoordinatorStatus: (status: AgentStatus) => {
      const p = panes.get(paneId)!;
      p.status = status;
      rebuildSnapshot();
    },
    setPendingNotice: (v: boolean) => {
      pendingNotice = v;
    },
    advanceTime: (ms: number) => {
      currentNow += ms;
      rebuildSnapshot();
    },
    setNextLaunchError: (err: Error) => {
      nextLaunchError = err;
    },
    setNextReadyError: (err: Error) => {
      nextReadyError = err;
    },
    runtime,
    rebuildSnapshot,
  };
}

describe("coordinator rotation runtime with isolated Registry and Herdr doubles", () => {
  it("auto-rotates only at an idle boundary and fails over codex -> claude on underFloor", async () => {
    const lowCodex = usage("codex", [win("primary", 6, 3 * HR, 300), win("secondary", 6, 5 * DAY, 10080)]);
    const healthyClaude = usage("claude", [win("five_hour", 85, 4 * HR, 300), win("seven_day", 80, 5 * DAY, 10080)]);
    const tightAgy = usage("agy", [win("gemini:five_hour", 20, 4 * HR, 300), win("gemini:weekly", 50, 5 * DAY, 10080)]);

    const h = createHarness({
      kind: "codex",
      usage: [lowCodex, healthyClaude, tightAgy],
      initialStatus: "working",
    });

    // While working -> does not rotate
    await Promise.all(h.runtime.checkRotations(h.getSnapshot(), NOW));
    expect(h.startedCalls).toHaveLength(0);

    // While idle with pending worker notice -> does not rotate
    h.setCoordinatorStatus("idle");
    h.setPendingNotice(true);
    await Promise.all(h.runtime.checkRotations(h.getSnapshot(), NOW));
    expect(h.startedCalls).toHaveLength(0);

    // Idle boundary with notice cleared -> fails over to claude
    h.setPendingNotice(false);
    await Promise.all(h.runtime.checkRotations(h.getSnapshot(), NOW));

    expect(h.startedCalls).toHaveLength(1);
    expect(h.startedCalls[0]).toMatchObject({
      pane: h.paneId,
      kind: "claude",
      name: "coord-demo-r1",
    });
    expect(h.startedCalls[0]!.args).toEqual([
      "--model",
      "opus",
      "--effort",
      "high",
      "--autocompact",
      "200000",
      ...roleContextArgs("claude", "coordinator"),
    ]);

    // Rebound coordinator_id to new claude row and delivered SQLite handoff boot prompt
    const ws = h.reg.getWorkstream(h.wsId)!;
    const newOrch = h.getSnapshot().agents.find((a) => a.id === ws.coordinator_id)!;
    expect(newOrch.kind).toBe("claude");
    expect(newOrch.herdr?.paneId).toBe(h.paneId);
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]!.text).toContain("Session rotated");
    expect(h.promptCalls[0]!.text).toContain("Stabilize usage");

    // Cooldown prevents re-rotating immediately even if claude becomes unhealthy
    h.setUsage([
      lowCodex,
      usage("claude", [], { updatedAt: null, authError: "claude: expired" }),
      usage("agy", [win("gemini:five_hour", 95, 4 * HR, 300), win("gemini:weekly", 95, 5 * DAY, 10080)]),
    ]);
    await Promise.all(h.runtime.checkRotations(h.getSnapshot(), NOW + 5 * MIN));
    expect(h.startedCalls).toHaveLength(1);
  });

  it("allocates a fresh pane with AGY_CLI_AUTO_COMPACT_OVERRIDE when failing over from codex to agy", async () => {
    const brokenCodex = usage("codex", [], { updatedAt: null, authError: "codex: please log in" });
    const exhaustedClaude = usage("claude", [win("five_hour", 4, 4 * HR, 300), win("seven_day", 50, 5 * DAY, 10080)]);
    const healthyAgy = usage("agy", [win("gemini:five_hour", 90, 4 * HR, 300), win("gemini:weekly", 90, 5 * DAY, 10080)]);

    const h = createHarness({
      kind: "codex",
      usage: [brokenCodex, exhaustedClaude, healthyAgy],
    });

    const result = await h.runtime.rotate(h.wsId, { reason: "manual rotation", automatic: false });
    expect(result.pane).toBe("w1:p2");
    expect(result.rotated).toContain("rotated agy-cli coordinator in w1:p2");
    expect(h.paneEnvMap.get("w1:p2")).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "200000" });
    expect(h.attemptedStarts.map((s) => s.name)).toEqual(["coord-demo", "coord-demo-r1"]);
    expect(h.startedCalls[0]).toMatchObject({
      pane: "w1:p2",
      kind: "agy",
      name: "coord-demo-r1",
      args: ["--model", "gemini-4-neon-high"],
    });
    expect(h.promptCalls[0]!.pane).toBe("w1:p2");
    expect(h.promptCalls[0]!.text).toContain("in herdr pane w1:p2");

    const ws = h.reg.getWorkstream(h.wsId)!;
    const newOrch = h.getSnapshot().agents.find((a) => a.id === ws.coordinator_id)!;
    expect(newOrch.kind).toBe("agy");
    expect(newOrch.herdr?.paneId).toBe("w1:p2");
  });

  it("handles manual restart stickiness (healthy) and fallback (no healthy alternative)", async () => {
    const healthyCodex = usage("codex", [win("primary", 70, 4 * HR, 300), win("secondary", 50, 6 * DAY, 10080)]);
    const higherScoreClaude = usage("claude", [win("five_hour", 95, 4 * HR, 300), win("seven_day", 10, 1 * HR, 10080)]);

    const h = createHarness({
      kind: "codex",
      usage: [healthyCodex, higherScoreClaude],
    });

    // Healthy -> manual rotate stays on codex
    const stickyRes = await h.runtime.rotate(h.wsId, { reason: "manual rotation", automatic: false });
    expect(stickyRes.rotated).toContain("rotated codex coordinator in w1:p1");
    expect(h.startedCalls[0]!.kind).toBe("codex");

    // Unhealthy with no healthy alternative -> manual rotate stays on codex
    const h2 = createHarness({
      kind: "codex",
      usage: [
        usage("codex", [win("primary", 4, 3 * HR, 300), win("secondary", 4, 5 * DAY, 10080)]),
        usage("claude", [win("five_hour", 7, 3 * HR, 300), win("seven_day", 7, 5 * DAY, 10080)]),
        usage("agy", [win("gemini:five_hour", 3, 3 * HR, 300), win("gemini:weekly", 3, 5 * DAY, 10080)]),
      ],
    });
    const noAltRes = await h2.runtime.rotate(h2.wsId, { reason: "manual rotation", automatic: false });
    expect(noAltRes.rotated).toContain("rotated codex coordinator in w1:p1");
    expect(h2.startedCalls[0]!.kind).toBe("codex");
  });

  it("rolls back to the previous provider and session when cross-provider failover fails after reset", async () => {
    const lowCodex = usage("codex", [win("primary", 5, 3 * HR, 300), win("secondary", 5, 5 * DAY, 10080)]);
    const healthyClaude = usage("claude", [win("five_hour", 85, 4 * HR, 300), win("seven_day", 80, 5 * DAY, 10080)]);

    const h = createHarness({
      kind: "codex",
      usage: [lowCodex, healthyClaude],
    });

    // Fail the fresh claude launch after /exit has reset w1:p1 to shell.
    h.setNextLaunchError(new HerdrError("timeout", "claude launch timed out"));

    await expect(h.runtime.rotate(h.wsId, { automatic: true })).rejects.toThrow(/resumed the previous codex session/);

    // Attempt 1 tried claude; rollback resumed previous codex session with its verified sid in w1:p1.
    expect(h.startedCalls).toHaveLength(2);
    expect(h.startedCalls[0]!.kind).toBe("claude");
    expect(h.startedCalls[1]).toMatchObject({
      pane: h.paneId,
      kind: "codex",
      args: coordinatorReviveArgs("codex", h.sidOld, 200_000),
    });
    const ws = h.reg.getWorkstream(h.wsId)!;
    const restored = h.getSnapshot().agents.find((a) => a.id === ws.coordinator_id)!;
    expect(restored.kind).toBe("codex");
    expect(restored.herdr?.paneId).toBe(h.paneId);
    expect(h.alertCalls).toHaveLength(1);
    expect(h.alertCalls[0]).toContain("Coordinator rotation in w1:p1 failed");
  });

  it("uses roleDefaults.coordinator.agy.model pool eligibility during runtime rotation", async () => {
    const agyMixed = usage("agy", [
      win("gemini:five_hour", 4, 3 * HR, 300),
      win("gemini:weekly", 4, 5 * DAY, 10080),
      win("other:five_hour", 90, 4 * HR, 300),
      win("other:weekly", 90, 5 * DAY, 10080),
    ]);
    const lowCodex = usage("codex", [win("primary", 5, 3 * HR, 300), win("secondary", 5, 5 * DAY, 10080)]);
    const tightClaude = usage("claude", [win("five_hour", 20, 4 * HR, 300), win("seven_day", 60, 5 * DAY, 10080)]);

    const customDefaults: RoleDefaults = {
      ...ROLE_DEFAULTS,
      coordinator: {
        ...ROLE_DEFAULTS.coordinator,
        agy: { model: "claude-opus-5-5-high", compactAt: 200_000 },
      },
    };
    const h = createHarness({
      kind: "codex",
      usage: [lowCodex, tightClaude, agyMixed],
      roleDefaults: customDefaults,
    });

    await Promise.all(h.runtime.checkRotations(h.getSnapshot(), NOW));
    expect(h.startedCalls).toHaveLength(1);
    expect(h.startedCalls[0]).toMatchObject({
      pane: "w1:p2",
      kind: "agy",
      args: ["--model", "claude-opus-5-5-high"],
    });
  });
});
