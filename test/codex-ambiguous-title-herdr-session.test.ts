import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsage, Snapshot } from "../shared/types.ts";
import { codexPaneSession, codexThreadNames } from "../server/codexThreads.ts";
import {
  captureCoordinatorSession,
  freshCoordinatorId,
  replaceCoordinatorSession,
  stillOwnsPreviousSession,
} from "../server/coordinatorHandoff.ts";
import { coordinatorPaneOccupant } from "../server/coordinatorPlacement.ts";
import {
  coordinatorCodexThread,
  findRestoredCoordinator,
  restorableSession,
  restoreAndRebindCoordinator,
  rotationLaunchBaseName,
  type RestoreAfterFailedRotationOps,
} from "../server/coordinatorRestore.ts";
import { CoordinatorRotationTracker } from "../server/coordinatorRotation.ts";
import { createCoordinatorRotationRuntime } from "../server/coordinatorRotationRuntime.ts";
import { HerdrError, type HerdrAgent } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { emptyRoleDefaults } from "../server/roleDefaults.ts";
import { RotationPanes } from "../server/rotationHandoff.ts";
import { resolveLiveHerdrPaneSession } from "../server/routerActions.ts";
import { finalizeKeys, herdrAgentToView } from "../server/snapshot.ts";
import { view } from "./helpers.ts";

const T0 = 1_800_400_000_000;
const PANE = "w8:pP";
const TITLE = "Coordinate Agent Manager workstream";
const TERM_TITLE = `${TITLE} | agent_manager`;
const SID_1 = "01a24d67-e437-77b2-b38b-3a6a7bb5ef6e";
const SID_2 = "01a24e50-9e63-7da0-859e-f5a085b0f113";
const SID_3 = "01a24e98-f265-7db1-9cf3-6dc7b94a2b10";
const SID_4 = "01a259e9-2c43-70e1-a761-d1e041a4f8fa";
const SID_5 = "01a259ff-1111-7000-8000-000000000005";
const SID_OTHER = "01a25990-7244-79a0-9b6c-5bc4492932f7";
const SID_UNINDEXED = "01a259ff-9999-7000-8000-000000000099";

const FOUR_SAME_TITLE_NAMES = new Map<string, string>([
  [SID_1, TITLE],
  [SID_2, TITLE],
  [SID_3, TITLE],
  [SID_4, TITLE],
  [SID_OTHER, "Fix PR #79 findings"],
]);

const registries: Registry[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const reg of registries.splice(0)) reg.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function herdrCodexSession(value: string, overrides: Partial<NonNullable<HerdrAgent["agent_session"]>> = {}) {
  return {
    agent: "codex",
    kind: "id",
    source: "herdr:codex",
    value,
    ...overrides,
  };
}

function makeCodexAgent(overrides: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: PANE,
    workspace_id: "w8",
    tab_id: "w8:t1",
    agent: "codex",
    agent_status: "idle",
    interactive_ready: true,
    launch_pending: false,
    cwd: "/repo",
    focused: false,
    name: "coord-agent-manager",
    terminal_title_stripped: TERM_TITLE,
    agent_session: herdrCodexSession(SID_4),
    ...overrides,
  };
}

function reconcileLive(agents: readonly HerdrAgent[], names: ReadonlyMap<string, string>) {
  const reg = new Registry(":memory:");
  registries.push(reg);
  const raw = agents.map(herdrAgentToView);
  const rows = reg.reconcile(raw, T0, true, { codexNames: names });
  const finalized = finalizeKeys(raw, rows);
  return { reg, views: applyRegistry(finalized.views, finalized.rows) };
}

function weeklyUsage(provider: ProviderUsage["provider"], remaining: number): ProviderUsage {
  const week = 7 * 24 * 60;
  return {
    provider,
    updatedAt: T0,
    stale: false,
    headroom: remaining,
    plan: null,
    note: null,
    windows: [{ name: "weekly", usedPercent: 100 - remaining, resetsAt: T0 + week * 60_000, windowMinutes: week }],
  };
}

describe("issue #116: ambiguous-title Codex thread disambiguation via herdr:codex", () => {
  it("resolves w8:pP through codexPaneSession -> coordinatorCodexThread -> restorableSession and reconcile when herdr:codex matches one of four same-title threads", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "am-116-idx-"));
    tempDirs.push(dir);
    const idxFile = path.join(dir, "session_index.jsonl");
    fs.writeFileSync(
      idxFile,
      [
        JSON.stringify({ id: SID_1, thread_name: TITLE }),
        JSON.stringify({ id: SID_2, thread_name: TITLE }),
        JSON.stringify({ id: SID_3, thread_name: TITLE }),
        JSON.stringify({ id: SID_4, thread_name: TITLE }),
        JSON.stringify({ id: SID_OTHER, thread_name: "Fix PR #79 findings" }),
      ].join("\n"),
    );
    const names = codexThreadNames(idxFile);
    const rawAgent = makeCodexAgent();
    const rawView = herdrAgentToView(rawAgent);

    expect(codexPaneSession(rawView, [rawView], names)).toEqual({
      status: "matched",
      sessionId: SID_4,
      title: TITLE,
    });
    expect(coordinatorCodexThread(rawView, names, [rawView])).toEqual({
      status: "matched",
      sessionId: SID_4,
      title: TITLE,
    });
    expect(restorableSession(rawView, names, [rawView])).toBe(SID_4);

    const { views } = reconcileLive([rawAgent], names);
    const reconciled = views[0]!;
    expect(reconciled.key).toBe(`codex:${SID_4}`);
    expect(reconciled.session).toEqual({ product: "codex", id: SID_4 });
    expect(reconciled.sessionUnknown).toBe(false);
    expect(restorableSession(reconciled, names, views)).toBe(SID_4);

    expect(coordinatorPaneOccupant(PANE, [rawAgent], names)?.verifiedSessionId).toBe(SID_4);
    expect(resolveLiveHerdrPaneSession(PANE, [rawAgent], names)).toEqual({
      kind: "codex",
      sessionId: SID_4,
    });
  });

  it("preserves existing unique-title behavior even with absent or untrusted daemon session", () => {
    const uniqueNames = new Map<string, string>([
      [SID_1, "Unique Coordinator Thread"],
      [SID_OTHER, "Other Thread"],
    ]);
    const noSession = herdrAgentToView(
      makeCodexAgent({ terminal_title_stripped: "Unique Coordinator Thread | agent_manager", agent_session: null }),
    );
    const leakedSession = herdrAgentToView(
      makeCodexAgent({
        terminal_title_stripped: "Unique Coordinator Thread | agent_manager",
        agent_session: { value: SID_OTHER },
      }),
    );

    expect(codexPaneSession(noSession, [noSession], uniqueNames)).toEqual({
      status: "matched",
      sessionId: SID_1,
      title: "Unique Coordinator Thread",
    });
    expect(codexPaneSession(leakedSession, [leakedSession], uniqueNames)).toEqual({
      status: "matched",
      sessionId: SID_1,
      title: "Unique Coordinator Thread",
    });
    expect(restorableSession(leakedSession, uniqueNames, [leakedSession])).toBe(SID_1);
  });

  it("fails closed on missing, wrong-source, wrong-kind, wrong-agent, or non-candidate herdr sessions", () => {
    const cases: Array<{ label: string; agent: HerdrAgent; expectedStatus: "ambiguous" | "mismatch" }> = [
      { label: "missing agent_session", agent: makeCodexAgent({ agent_session: null }), expectedStatus: "ambiguous" },
      { label: "blank agent_session", agent: makeCodexAgent({ agent_session: herdrCodexSession("   ") }), expectedStatus: "ambiguous" },
      { label: "missing source (legacy daemon)", agent: makeCodexAgent({ agent_session: { value: SID_4 } }), expectedStatus: "ambiguous" },
      { label: "wrong source herdr:claude", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_4, { source: "herdr:claude" }) }), expectedStatus: "ambiguous" },
      { label: "wrong agent field", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_4, { agent: "claude" }) }), expectedStatus: "ambiguous" },
      { label: "path kind instead of id", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_4, { kind: "path" }) }), expectedStatus: "ambiguous" },
      { label: "indexed under a different title", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_OTHER) }), expectedStatus: "mismatch" },
      { label: "unindexed ID outside candidates", agent: makeCodexAgent({ agent_session: herdrCodexSession(SID_UNINDEXED) }), expectedStatus: "ambiguous" },
    ];

    for (const c of cases) {
      const v = herdrAgentToView(c.agent);
      expect(codexPaneSession(v, [v], FOUR_SAME_TITLE_NAMES).status, c.label).toBe(c.expectedStatus);
      expect(coordinatorCodexThread(v, FOUR_SAME_TITLE_NAMES, [v]).status, c.label).toBe(c.expectedStatus);
      expect(restorableSession(v, FOUR_SAME_TITLE_NAMES, [v]), c.label).toBeNull();
      expect(() => captureCoordinatorSession({ ...v, id: "row-1" }, "Agent Manager", FOUR_SAME_TITLE_NAMES, [v]), c.label).toThrow(/could not verify/);

      const { views } = reconcileLive([c.agent], FOUR_SAME_TITLE_NAMES);
      expect(views[0]!.key, c.label).toBe(`pane:${PANE}`);
      expect(views[0]!.session, c.label).toBeNull();
      expect(views[0]!.sessionUnknown, c.label).toBe(true);
      expect(resolveLiveHerdrPaneSession(PANE, [c.agent], FOUR_SAME_TITLE_NAMES).sessionId, c.label).toBeNull();
    }
  });

  it("fails closed on twin live panes unless each twin holds a distinct verified candidate in the index", () => {
    const p1 = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pP", agent_session: herdrCodexSession(SID_4) }));
    const p2Missing = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pQ", name: "wrk-2", agent_session: null }));
    expect(codexPaneSession(p1, [p1, p2Missing], FOUR_SAME_TITLE_NAMES).status).toBe("ambiguous");
    expect(restorableSession(p1, FOUR_SAME_TITLE_NAMES, [p1, p2Missing])).toBeNull();

    const p2DupId = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pQ", name: "wrk-2", agent_session: herdrCodexSession(SID_4) }));
    expect(codexPaneSession(p1, [p1, p2DupId], FOUR_SAME_TITLE_NAMES).status).toBe("ambiguous");
    expect(restorableSession(p1, FOUR_SAME_TITLE_NAMES, [p1, p2DupId])).toBeNull();

    // Even on a different title, a duplicate live herdr:codex session ID fails closed.
    const p2DiffTitleDupId = herdrAgentToView(
      makeCodexAgent({
        pane_id: "w8:pQ",
        name: "wrk-2",
        terminal_title_stripped: "Fix PR #79 findings | agent_manager",
        agent_session: herdrCodexSession(SID_4),
      }),
    );
    expect(codexPaneSession(p1, [p1, p2DiffTitleDupId], FOUR_SAME_TITLE_NAMES).status).toBe("ambiguous");
    expect(restorableSession(p1, FOUR_SAME_TITLE_NAMES, [p1, p2DiffTitleDupId])).toBeNull();

    // Single indexed thread shared by two live panes still fails closed even with herdr:codex.
    const singleIndex = new Map<string, string>([[SID_4, TITLE]]);
    const p2Twin = herdrAgentToView(makeCodexAgent({ pane_id: "w8:pQ", name: "wrk-2", agent_session: herdrCodexSession(SID_3) }));
    expect(codexPaneSession(p1, [p1, p2Twin], singleIndex).status).toBe("ambiguous");
    expect(restorableSession(p1, singleIndex, [p1, p2Twin])).toBeNull();

    // Two live panes sharing the 4-candidate title with distinct verified herdr:codex IDs resolve independently.
    expect(codexPaneSession(p1, [p1, p2Twin], FOUR_SAME_TITLE_NAMES)).toEqual({
      status: "matched",
      sessionId: SID_4,
      title: TITLE,
    });
    expect(codexPaneSession(p2Twin, [p1, p2Twin], FOUR_SAME_TITLE_NAMES)).toEqual({
      status: "matched",
      sessionId: SID_3,
      title: TITLE,
    });
  });

  it("preserves identity and lifetime guards (stopped, sessionUnknown, retained mismatch, placeholder terminal title)", () => {
    const verified = herdrAgentToView(makeCodexAgent());

    expect(restorableSession({ ...verified, stopped: { paneId: PANE, agentSession: SID_4, stoppedAt: T0 } }, FOUR_SAME_TITLE_NAMES, [verified])).toBeNull();
    expect(restorableSession({ ...verified, sessionUnknown: true, session: { id: SID_4 } }, FOUR_SAME_TITLE_NAMES, [verified])).toBeNull();
    expect(restorableSession({ ...verified, session: { id: SID_1 } }, FOUR_SAME_TITLE_NAMES, [verified])).toBeNull();

    // Launch name alone cannot corroborate a Codex thread ID when terminalTitle is missing or a pane placeholder.
    for (const badTitle of [undefined, "", PANE, `herdr:${PANE}`]) {
      const noTerm = {
        ...verified,
        herdr: { ...verified.herdr!, terminalTitle: badTitle },
      };
      expect(coordinatorCodexThread(noTerm, FOUR_SAME_TITLE_NAMES, [noTerm]).status).toBe("none");
      expect(restorableSession(noTerm, FOUR_SAME_TITLE_NAMES, [noTerm])).toBeNull();
    }
  });
});

describe("issue #116: real coordinator handoff and rotation runtime with four same-title threads", () => {
  function setupRotationHarness(initialTitle = TERM_TITLE) {
    const reg = new Registry(":memory:");
    registries.push(reg);
    const names = new Map(FOUR_SAME_TITLE_NAMES);
    const guard = new RotationPanes();
    const mainRaw = view({ source: "codex-app", key: "codex-app:main", projects: ["/repo"], app: { id: "main", model: null } });
    const panes = new Map<string, HerdrAgent>([
      [PANE, makeCodexAgent({ terminal_title_stripped: initialTitle })],
    ]);

    const reconcile = () => {
      const live = [...panes.values()].filter((p) => p.agent);
      const raw = [mainRaw, ...live.map(herdrAgentToView)];
      const rows = reg.reconcile(raw, T0, true, { codexNames: names });
      const final = finalizeKeys(raw, rows);
      return applyRegistry(final.views, final.rows);
    };

    const [main, coord] = reconcile();
    const ws = reg.createWorkstream("Agent Manager", main!.id, T0);
    reg.setCoordinator(ws.id, coord!.id);

    const snapshot: Snapshot = {
      generatedAt: T0,
      agents: [],
      health: [],
      usage: [weeklyUsage("codex", 80)],
    };
    const refresh = async () => {
      snapshot.agents = reconcile();
      snapshot.workstreams = [
        {
          id: ws.id,
          name: ws.name,
          mainId: main!.id,
          threadIds: [],
          coordinatorId: reg.getWorkstream(ws.id)!.coordinator_id,
        },
      ];
    };

    const usedNames = new Set<string>(["coord-agent-manager"]);
    const startCalls: Array<{ pane: string; name: string; kind: string; args: string[] }> = [];
    const promptCalls: Array<{ pane: string; text: string }> = [];
    let nextLaunchBehavior: ((pane: string, name: string, kind: string, args: string[]) => Promise<void>) | null = null;

    const runtime = createCoordinatorRotationRuntime({
      registry: reg,
      getSnapshot: () => snapshot,
      refresh,
      rotationPanes: guard,
      rotationTracker: new CoordinatorRotationTracker(),
      roleDefaults: emptyRoleDefaults(),
      codexThreadNames: () => names,
      codexThreadLoaded: async () => false,
      hasPendingNotice: () => false,
      isNoticeDelivering: () => false,
      isCoordinatorStarting: () => false,
      alertMain: async () => {},
      places: undefined,
      now: () => T0,
      pause: async () => {},
      herdr: {
        listAgents: async () => [...panes.values()].filter((p) => p.agent),
        getAgent: async (p) => {
          const cur = panes.get(p);
          return cur?.agent ? cur : null;
        },
        foregroundPrograms: async (p) => [panes.get(p)?.agent ?? "zsh"],
        startAgent: async (pane, name, kind, args) => {
          startCalls.push({ pane, name, kind, args });
          if (usedNames.has(name)) {
            throw new HerdrError("agent_name_taken", `already used; candidates: pane_id=${pane}`);
          }
          usedNames.add(name);
          if (nextLaunchBehavior) {
            const fn = nextLaunchBehavior;
            nextLaunchBehavior = null;
            return fn(pane, name, kind, args);
          }
          const launchedSid = args[0] === "resume" && args[1] ? args[1] : SID_5;
          // Fresh Codex session starts and gets the same title in index.
          names.set(launchedSid, TITLE);
          panes.set(pane, makeCodexAgent({
            pane_id: pane,
            name,
            agent: kind,
            terminal_title_stripped: TERM_TITLE,
            agent_session: herdrCodexSession(launchedSid),
          }));
        },
        waitForAgentReady: async () => {},
        promptAgent: async (pane, text) => {
          promptCalls.push({ pane, text });
        },
        coordinatorPaneOps: {
          listWorkspaces: async () => [{ workspace_id: "w8", label: "Agent Manager" }],
          listTabs: async () => [{ workspace_id: "w8", tab_id: "w8:t1", label: "coordinator" }],
          listPanes: async () => [...panes.values()],
          getAgent: async (p) => {
            const cur = panes.get(p);
            return cur?.agent ? coordinatorPaneOccupant(p, [cur], names) : null;
          },
          foregroundPrograms: async (p) => [panes.get(p)?.agent ?? "zsh"],
          createTab: async () => { throw new Error("unexpected createTab"); },
          splitTargetPane: async () => { throw new Error("unexpected split"); },
          createWorkspacePane: async () => { throw new Error("unexpected createWorkspacePane"); },
        },
        resetOptions: {
          getPane: async (p) => {
            const cur = panes.get(p);
            return cur ? { ...cur, terminal_id: "term-1" } : null;
          },
          getPaneProcessInfo: async (p) => ({
            pane_id: p,
            foreground_processes: [{ pid: 42, name: panes.get(p)?.agent ?? "zsh" }],
          }),
          sendPaneText: async () => {},
          sendPaneKeys: async (p, keys) => {
            if (keys.includes("enter")) {
              panes.set(p, { ...panes.get(p)!, agent: null, terminal_title_stripped: null, agent_session: null });
            }
          },
          sleep: async () => {},
        },
        waitForShell: (launch) => launch(),
      },
    });

    return {
      reg,
      ws,
      coord: coord!,
      names,
      panes,
      snapshot,
      refresh,
      runtime,
      startCalls,
      promptCalls,
      setNextLaunchBehavior: (fn: typeof nextLaunchBehavior) => {
        nextLaunchBehavior = fn;
      },
    };
  }

  it("rotates w8:pP through the real coordinator rotation runtime and rebinds to the new same-title thread", async () => {
    const h = setupRotationHarness();
    await h.refresh();

    const result = await h.runtime.rotate(h.ws.id, { reason: "manual test rotation" });
    expect(result.pane).toBe(PANE);
    const bound = h.reg.get(h.reg.getWorkstream(h.ws.id)!.coordinator_id!)!;
    expect(bound.id).not.toBe(h.coord.id);
    expect(bound.agent_session).toBe(SID_5);
    expect(bound.title).toBe("coord-agent-manager-r1");
    expect(bound.session_unknown).toBe(0);
    expect(h.promptCalls).toHaveLength(1);
    expect(h.promptCalls[0]!.text).toContain("Session rotated (manual test rotation)");
  });

  it("recovers and resumes the verified w8:pP session SID_4 when fresh launch fails after /exit", async () => {
    const h = setupRotationHarness();
    await h.refresh();

    h.setNextLaunchBehavior(async () => {
      throw new HerdrError("launch_failed", "codex exited during startup");
    });

    await expect(h.runtime.rotate(h.ws.id, { reason: "failing rotation" })).rejects.toThrow(
      new RegExp(`resumed the previous codex session ${SID_4} in ${PANE}$`),
    );
    const resumed = h.reg.get(h.reg.getWorkstream(h.ws.id)!.coordinator_id!)!;
    expect(resumed.agent_session).toBe(SID_4);
    expect(resumed.pane_id).toBe(PANE);
    expect(resumed.ended_at).toBeNull();
    expect(h.startCalls.some((c) => c.args.includes("resume") && c.args.includes(SID_4))).toBe(true);
    expect(h.promptCalls).toHaveLength(0);
  });

  it("refuses /exit in replaceCoordinatorSession when a same-title thread switch is detected between agent.list and pane.get or within herdr:codex", async () => {
    const { views } = reconcileLive([makeCodexAgent()], FOUR_SAME_TITLE_NAMES);
    const previous = captureCoordinatorSession(views[0]!, "Agent Manager", FOUR_SAME_TITLE_NAMES, views);
    expect(previous.sid).toBe(SID_4);

    let agent = makeCodexAgent();
    let pane = { ...agent, terminal_id: "term-1" };
    const sendText = vi.fn(async () => {});
    const sendKeys = vi.fn(async () => {});
    const replace = vi.fn(async () => {});
    const recover = vi.fn(async () => "should not recover");

    // Case 1: pane.get sees a switch to same-title SID_1 while agent.list still saw SID_4.
    pane = { ...agent, terminal_id: "term-1", agent_session: herdrCodexSession(SID_1) };
    await expect(
      replaceCoordinatorSession(previous, {
        listAgents: async () => [agent],
        codexNames: () => FOUR_SAME_TITLE_NAMES,
        ownsPrevious: () => true,
        replace,
        recover,
        resetOptions: {
          getPane: async () => pane,
          getPaneProcessInfo: async () => ({ pane_id: PANE, foreground_processes: [{ pid: 42, name: "codex" }] }),
          sendPaneText: sendText,
          sendPaneKeys: sendKeys,
        },
      }),
    ).rejects.toThrow(/session changed/);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();

    // Case 2: both agent.list and pane.get now see same-title SID_1 (not SID_4).
    agent = makeCodexAgent({ agent_session: herdrCodexSession(SID_1) });
    pane = { ...agent, terminal_id: "term-1" };
    await expect(
      replaceCoordinatorSession(previous, {
        listAgents: async () => [agent],
        codexNames: () => FOUR_SAME_TITLE_NAMES,
        ownsPrevious: () => true,
        replace,
        recover,
        resetOptions: {
          getPane: async () => pane,
          getPaneProcessInfo: async () => ({ pane_id: PANE, foreground_processes: [{ pid: 42, name: "codex" }] }),
          sendPaneText: sendText,
          sendPaneKeys: sendKeys,
        },
      }),
    ).rejects.toThrow(/session changed/);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("guards freshCoordinatorId against stale previous.sid and accepts a new verified same-title session", () => {
    const { reg, views } = reconcileLive([makeCodexAgent()], FOUR_SAME_TITLE_NAMES);
    const original = views[0]!;
    const previous = captureCoordinatorSession(original, "Agent Manager", FOUR_SAME_TITLE_NAMES, views);
    expect(stillOwnsPreviousSession(previous, reg.get(original.id))).toBe(true);

    // Simulate pane reset and a fresh Codex session that also gets the same title.
    reg.reconcile([], T0 + 1000, true, { codexNames: FOUR_SAME_TITLE_NAMES });
    const freshNames = new Map(FOUR_SAME_TITLE_NAMES).set(SID_5, TITLE);
    const freshLive = makeCodexAgent({ name: "coord-agent-manager-r1", agent_session: herdrCodexSession(SID_5) });
    const freshRaw = herdrAgentToView(freshLive);
    const rows2 = reg.reconcile([freshRaw], T0 + 2000, true, { codexNames: freshNames });
    const fin2 = finalizeKeys([freshRaw], rows2);
    const freshViews = applyRegistry(fin2.views, fin2.rows);
    const candidate = freshViews[0]!;

    expect(freshCoordinatorId(previous, "coord-agent-manager-r1", candidate, freshLive, () => freshNames, freshViews)).toBe(
      candidate.id,
    );
    // Rejects if live still reports previous.sid even under herdr:codex.
    expect(
      freshCoordinatorId(
        previous,
        "coord-agent-manager-r1",
        candidate,
        { ...freshLive, agent_session: herdrCodexSession(SID_4) },
        () => freshNames,
        freshViews,
      ),
    ).toBeNull();
    // Rejects if live lacks herdr:codex source under ambiguous title.
    expect(
      freshCoordinatorId(
        previous,
        "coord-agent-manager-r1",
        candidate,
        { ...freshLive, agent_session: { value: SID_5 } },
        () => freshNames,
        freshViews,
      ),
    ).toBeNull();
  });

  it("keeps unique coord-<ws>-<tag> names compatible with rotationLaunchBaseName and resume recovery", async () => {
    const uniqueName = "coord-agent-manager-s9x";
    const base = rotationLaunchBaseName("Agent Manager", uniqueName);
    expect(base).toBe(uniqueName);

    let binding = "old-row";
    let launched = "";
    const ops: RestoreAfterFailedRotationOps = {
      getAgent: async () => null,
      foregroundPrograms: async () => ["-zsh"],
      startAgent: async (_pane, name) => {
        if (name === uniqueName) throw new HerdrError("agent_name_taken", `pane_id=${PANE}`);
        launched = name;
      },
      waitReady: async () => {},
      waitForShell: (fn) => fn(),
      getCoordinatorId: () => binding,
      refresh: async () => [
        {
          id: "resumed-row",
          kind: "codex",
          location: { kind: "herdr", paneId: PANE },
          session: { id: SID_4 },
          herdr: { paneId: PANE, name: launched, agentSession: SID_4 },
        },
      ],
      setCoordinator: (id) => {
        binding = id;
      },
    };
    const res = await restoreAndRebindCoordinator(ops, {
      previousId: "old-row",
      pane: PANE,
      kind: "codex",
      baseName: base,
      sid: SID_4,
      args: ["resume", SID_4],
    });
    expect(launched).toBe(`${uniqueName}-r1`);
    expect(res).toMatchObject({ restored: true, reboundTo: "resumed-row" });
    expect(findRestoredCoordinator(await ops.refresh(), PANE, "codex", launched, SID_4)?.id).toBe("resumed-row");
  });
});
