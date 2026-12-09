// Regression tests for PR #82 Round 4 review findings:
// 1. Move -> rotate -> recover with the original pane still open and holding the base launch name.
// 2. Recovery honors rejected agy identities and requires a unique current Codex match across scans
//    even when reconcile retained an earlier Codex session ID.
// 3. Recovery rejects contradictory identity evidence (and never matches Codex on raw herdr.agentSession)
//    when a pane occupant changes between waitReady and refresh.
// 4. An unreadable previous coordinator pane (missed agent + failed foreground process read) refuses
//    replacement rather than starting a second coordinator.
// 5. An older stopped coordinator bound on a workstream (past 24h and 100-row cutoffs) is retained in
//    the snapshot so its provider and old pane are preserved, separately from a workstream with none.
// 6. Pane reuse rejects busy shells (foreground editors like vim/nvim) and shells in a different cwd.
// 7. A previous coordinator pane in an advisory-board tab (or non-coordinator tab / other workspace)
//    is not reused; replacement lands in the selected workspace's "coordinator" tab.

import { describe, expect, it, vi } from "vitest";
import {
  COORDINATOR_TAB_LABEL,
  coordinatorPane,
  CoordinatorStillRunningError,
  placeAndStartCoordinator,
  previousCoordinatorOf,
  type CoordinatorPaneInput,
  type CoordinatorPaneOps,
} from "../server/coordinatorPlacement.ts";
import {
  findRestoredCoordinator,
  restorableSession,
  restoreAndRebindCoordinator,
  rotationLaunchBaseName,
  type RestoreAfterFailedRotationOps,
} from "../server/coordinatorRestore.ts";
import { retryWorkerName, startWorkerWithRetries } from "../server/dispatch.ts";
import { HerdrError } from "../server/herdr.ts";
import { applyRegistry, Registry } from "../server/registry.ts";
import { finalizeKeys, herdrAgentToView, stoppedHerdrView } from "../server/snapshot.ts";
import { effectiveCoordinatorKind } from "../web/src/coordinatorKind.ts";
import { view } from "./helpers.ts";

const T0 = 1_800_400_000_000;
const SID_A = "00000000-0000-4000-8000-000000000101";
const SID_B = "00000000-0000-4000-8000-000000000102";
const SID_AGY_REJECTED = "00000000-0000-4000-8000-000000000199";

interface FakePane {
  pane_id: string;
  tab_id: string;
  agent: string | null;
  name?: string | null;
  session?: string | null;
  programs?: string[] | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
}

function makeOps(opts: {
  workspaces?: { workspace_id: string; label?: string | null }[];
  tabs?: { tab_id: string; workspace_id: string; label: string }[];
  panes?: FakePane[];
  getAgentError?: Error;
  foregroundErrorPanes?: Set<string>;
  paneEnv?: CoordinatorPaneOps["paneEnv"];
}) {
  const workspaces = opts.workspaces ?? [{ workspace_id: "w6", label: "Demo" }];
  const tabs = opts.tabs ?? [
    { tab_id: "w6:t1", workspace_id: "w6", label: COORDINATOR_TAB_LABEL },
    { tab_id: "w6:t5", workspace_id: "w6", label: "workers" },
    { tab_id: "w6:t9", workspace_id: "w6", label: "advisory-board" },
  ];
  const panes = opts.panes ?? [];
  let splitSeq = 0;
  const calls = {
    createTab: [] as { workspaceId: string; label: string; cwd: string | null; env: Record<string, string> }[],
    split: [] as { paneId: string; cwd: string | null; env: Record<string, string> }[],
  };
  const ops: CoordinatorPaneOps = {
    listWorkspaces: async () => workspaces,
    listTabs: async (ws) => tabs.filter((t) => ws === null || t.workspace_id === ws),
    listPanes: async (ws) =>
      panes
        .filter((p) => ws === null || p.pane_id.startsWith(`${ws}:`))
        .map((p) => ({
          pane_id: p.pane_id,
          tab_id: p.tab_id,
          agent: p.agent,
          cwd: p.cwd === undefined ? "/repo" : p.cwd,
          foreground_cwd: p.foreground_cwd,
        })),
    getAgent: async (id) => {
      if (opts.getAgentError) throw opts.getAgentError;
      const p = panes.find((x) => x.pane_id === id);
      if (!p?.agent) return null;
      return { agent: p.agent, name: p.name ?? null, agent_session: p.session ? { value: p.session } : null };
    },
    foregroundPrograms: async (id) => {
      if (opts.foregroundErrorPanes?.has(id)) throw new Error("process_info failed");
      const p = panes.find((x) => x.pane_id === id);
      return p ? (p.programs === undefined ? ["-zsh"] : p.programs) : null;
    },
    ...(opts.paneEnv ? { paneEnv: opts.paneEnv } : {}),
    createTab: async (workspaceId, label, cwd, env) => {
      calls.createTab.push({ workspaceId, label, cwd, env });
      return { root_pane: { pane_id: `${workspaceId}:pNEWTAB` } };
    },
    splitTargetPane: async (paneId, cwd, env) => {
      splitSeq++;
      calls.split.push({ paneId, cwd, env });
      return { pane_id: `w6:pSPLIT${splitSeq}` };
    },
    createWorkspacePane: async () => "w9:p1",
  };
  return { ops, calls };
}

function input(previous: CoordinatorPaneInput["previous"], cwd: string | null = "/repo", env: Record<string, string> = {}): CoordinatorPaneInput {
  return { workspaceId: "w6", workspaceName: "Demo", cwd, env, previous };
}

describe("Finding 1: move -> rotate -> recover with original pane still holding base name", () => {
  it("keeps a moved coordinator rotatable and recoverable while the old workers-tab pane stays open", async () => {
    // Track stale terminal launch names per pane, just as Herdr retains them after exit.
    const terminalNames = new Map<string, string>([["w6:pW", "coord-demo"]]);
    const launchInHerdr = async (paneId: string, candidate: string) => {
      for (const [holderPane, heldName] of terminalNames) {
        if (heldName === candidate) {
          throw new HerdrError(
            "agent_name_taken",
            `agent name ${candidate} is already used; candidates: terminal_id=t pane_id=${holderPane} workspace_id=w6`,
          );
        }
      }
      terminalNames.set(paneId, candidate);
    };

    // Step 1: Move stopped coordinator from legacy workers tab (w6:pW) to coordinator tab (w6:pE).
    const { ops } = makeOps({
      panes: [
        { pane_id: "w6:pW", tab_id: "w6:t5", agent: null },
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null },
      ],
    });
    const moved = await placeAndStartCoordinator(
      {
        ...ops,
        waitForShell: (fn) => fn(),
        startAgent: launchInHerdr,
      },
      {
        ...input({ pane: "w6:pW", kind: "codex", name: "coord-demo", session: SID_A }),
        baseName: "coord-demo",
      },
    );
    expect(moved.pane).toBe("w6:pE");
    expect(moved.name).toBe(retryWorkerName("coord-demo", 1)); // coord-demo-r1
    expect(terminalNames.get("w6:pW")).toBe("coord-demo"); // original pane still open & holding base name

    // Step 2: Rotate in place on w6:pE (w6:pW STILL holds coord-demo, w6:pE holds coord-demo-r1).
    const rotateBase = rotationLaunchBaseName("demo", moved.name);
    expect(rotateBase).toBe("coord-demo-r1");
    const rotatedName = await startWorkerWithRetries(
      (candidate) => launchInHerdr(moved.pane, candidate),
      rotateBase,
      moved.pane,
      (fn) => fn(),
    );
    expect(rotatedName).toBe("coord-demo-r2");

    // Step 3: Next rotation fails after reset and triggers rollback on w6:pE (w6:pW STILL holds coord-demo,
    // w6:pE holds coord-demo-r2). Recovery must succeed using the verified pre-reset launch name.
    const rollbackBase = rotationLaunchBaseName("demo", rotatedName);
    expect(rollbackBase).toBe("coord-demo-r2");
    let coordBinding = "old-coord-row";
    let resumedName = "";
    const restoreOps: RestoreAfterFailedRotationOps = {
      getAgent: async () => null,
      foregroundPrograms: async () => ["-zsh"],
      startAgent: async (paneId, candidate) => {
        await launchInHerdr(paneId, candidate);
        resumedName = candidate;
      },
      waitReady: async () => {},
      waitForShell: (fn) => fn(),
      getCoordinatorId: () => coordBinding,
      refresh: async () => [
        {
          id: "restored-coord-row",
          kind: "codex",
          location: { kind: "herdr", paneId: moved.pane },
          herdr: { paneId: moved.pane, name: resumedName, agentSession: null },
        },
      ],
      setCoordinator: (id) => {
        coordBinding = id;
      },
      pause: async () => {},
    };
    const recovered = await restoreAndRebindCoordinator(restoreOps, {
      previousId: "old-coord-row",
      pane: moved.pane,
      kind: "codex",
      baseName: rollbackBase,
      sid: SID_A,
      args: ["resume", SID_A],
    });
    expect(resumedName).toBe("coord-demo-r3");
    expect(recovered.restored).toBe(true);
    expect(recovered.reboundTo).toBe("restored-coord-row");
    expect(coordBinding).toBe("restored-coord-row");
  });
});

describe("Finding 2: recovery honors rejected agy identities and re-verifies Codex title uniqueness", () => {
  it("refuses to resume an agy pane whose raw session ID was rejected by reconcile", () => {
    const reg = new Registry(":memory:");
    try {
      const raw = herdrAgentToView({
        pane_id: "w6:pE",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "agy",
        agent_status: "idle",
        focused: false,
        name: "coord-demo",
        cwd: "/repo",
        agent_session: { value: SID_AGY_REJECTED },
      });
      const rows = reg.reconcile([raw], T0, true, {
        verifyAgySession: () => "rejected",
      });
      const { views } = finalizeKeys([raw], rows);
      const current = views[0]!;
      expect(current.session).toBeNull();
      expect(current.sessionUnknown).toBe(true);
      expect(current.herdr?.agentSession).toBe(SID_AGY_REJECTED);
      expect(restorableSession(current, new Map(), views)).toBeNull();
    } finally {
      reg.close();
    }
  });

  it("refuses to resume a retained Codex session ID when a second thread with the same title appears on a later scan", () => {
    const reg = new Registry(":memory:");
    try {
      // Scan 1: unique title resolves thread A on w6:pE.
      const namesScan1 = new Map<string, string>([[SID_A, "Shared demo title"]]);
      const raw1 = herdrAgentToView({
        pane_id: "w6:pE",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        name: "coord-demo",
        terminal_title_stripped: "Shared demo title | repo",
        agent_session: null,
      });
      const rows1 = reg.reconcile([raw1], T0, true, { codexNames: namesScan1 });
      const finalized1 = finalizeKeys([raw1], rows1);
      expect(finalized1.views[0]?.session?.id).toBe(SID_A);
      expect(restorableSession(finalized1.views[0]!, namesScan1, finalized1.views)).toBe(SID_A);

      // Between scans, the pane switches to thread B which shares the exact same indexed title.
      // Reconcile gets `ambiguous` from codexPaneSession and retains thread A on the live pane row.
      const namesScan2 = new Map<string, string>([
        [SID_A, "Shared demo title"],
        [SID_B, "Shared demo title"],
      ]);
      const raw2 = herdrAgentToView({
        pane_id: "w6:pE",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        name: "coord-demo",
        terminal_title_stripped: "Shared demo title | repo",
        agent_session: { value: SID_B },
      });
      const rows2 = reg.reconcile([raw2], T0 + 5000, true, { codexNames: namesScan2 });
      const finalized2 = finalizeKeys([raw2], rows2);
      const current2 = finalized2.views[0]!;
      expect(current2.session?.id).toBe(SID_A); // retained by reconcile
      // Recovery must NOT bypass uniqueness and resume stale thread A.
      expect(restorableSession(current2, namesScan2, finalized2.views)).toBeNull();
    } finally {
      reg.close();
    }
  });
});

describe("Finding 3: recovery rejects contradictory occupant identity after readiness", () => {
  it("does not match or rebind a Codex occupant whose name and reconciled session differ despite a leaked raw herdr session", async () => {
    const contradictoryOccupant = {
      id: "wrong-agent-row",
      kind: "codex",
      location: { kind: "herdr", paneId: "w6:pE" },
      session: { id: SID_B },
      herdr: { paneId: "w6:pE", name: "other-codex-agent", agentSession: SID_A },
    };
    expect(findRestoredCoordinator([contradictoryOccupant], "w6:pE", "codex", "coord-demo", SID_A)).toBeUndefined();

    // Even without a name or reconciled session, Codex must never match solely on raw herdr.agentSession.
    const leakedRawOnly = {
      id: "leaked-raw-row",
      kind: "codex",
      location: { kind: "herdr", paneId: "w6:pE" },
      session: null,
      herdr: { paneId: "w6:pE", name: null, agentSession: SID_A },
    };
    expect(findRestoredCoordinator([leakedRawOnly], "w6:pE", "codex", "coord-demo", SID_A)).toBeUndefined();

    // End-to-end: occupant changes between waitReady and refresh -> no rebind, restored: false.
    const setCoordinator = vi.fn();
    const res = await restoreAndRebindCoordinator(
      {
        getAgent: async () => null,
        foregroundPrograms: async () => ["-zsh"],
        startAgent: async () => {},
        waitReady: async () => {},
        waitForShell: (fn) => fn(),
        getCoordinatorId: () => "old-coord-row",
        refresh: async () => [contradictoryOccupant],
        setCoordinator,
        pause: async () => {},
        maxRefreshAttempts: 2,
      },
      {
        previousId: "old-coord-row",
        pane: "w6:pE",
        kind: "codex",
        baseName: "coord-demo",
        sid: SID_A,
        args: ["resume", SID_A],
      },
    );
    expect(res.restored).toBe(false);
    expect(res.reboundTo).toBeNull();
    expect(setCoordinator).not.toHaveBeenCalled();
  });

  it("rejects non-Codex occupants with contradictory launch name or session ID", () => {
    const wrongName = {
      id: "wrong-claude",
      kind: "claude",
      location: { kind: "herdr", paneId: "w6:pE" },
      session: { id: SID_A },
      herdr: { paneId: "w6:pE", name: "different-name", agentSession: SID_A },
    };
    const wrongSession = {
      id: "wrong-session",
      kind: "claude",
      location: { kind: "herdr", paneId: "w6:pE" },
      session: { id: SID_B },
      herdr: { paneId: "w6:pE", name: "coord-demo", agentSession: SID_B },
    };
    expect(findRestoredCoordinator([wrongName, wrongSession], "w6:pE", "claude", "coord-demo", SID_A)).toBeUndefined();
  });
});

describe("Finding 4: unreadable previous coordinator pane refuses replacement", () => {
  it("refuses when Herdr misses the previous agent and process inspection fails", async () => {
    const { ops, calls } = makeOps({
      panes: [
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null, programs: null },
        { pane_id: "w6:pFREE", tab_id: "w6:t1", agent: null, programs: ["-zsh"] },
      ],
    });
    await expect(
      coordinatorPane(
        ops,
        input({ pane: "w6:pE", kind: "codex", name: "custom-coord-r2", session: null }),
      ),
    ).rejects.toBeInstanceOf(CoordinatorStillRunningError);
    expect(calls.split).toEqual([]);
    expect(calls.createTab).toEqual([]);

    // Same when getAgent AND foregroundPrograms both throw.
    const errCase = makeOps({
      panes: [{ pane_id: "w6:pE", tab_id: "w6:t1", agent: null }],
      getAgentError: new Error("herdr agent.get failed"),
      foregroundErrorPanes: new Set(["w6:pE"]),
    });
    await expect(
      coordinatorPane(
        errCase.ops,
        input({ pane: "w6:pE", kind: "codex", name: "custom-coord-r2", session: null }),
      ),
    ).rejects.toBeInstanceOf(CoordinatorStillRunningError);
    expect(errCase.calls.split).toEqual([]);
  });
});

describe("Finding 5: aged-out bound stopped coordinator keeps its provider and last pane", () => {
  it("retains a bound Codex coordinator past the 24h and 100-row cutoffs while a workstream without one defaults to claude", () => {
    const reg = new Registry(":memory:");
    try {
      const mainA = view({ key: "codex-app:main-a", source: "codex-app", projects: ["/repo"], app: { id: "main-a", model: null } });
      const mainB = view({ key: "codex-app:main-b", source: "codex-app", projects: ["/repo"], app: { id: "main-b", model: null } });
      const oldCodexRaw = herdrAgentToView({
        pane_id: "w6:pOLD",
        workspace_id: "w6",
        tab_id: "w6:t1",
        agent: "codex",
        agent_status: "idle",
        focused: false,
        name: "coord-alpha",
        terminal_title_stripped: "Alpha coordinator | repo",
        agent_session: null,
      });
      const codexNames = new Map([[SID_A, "Alpha coordinator"]]);
      const rows0 = reg.reconcile([mainA, mainB, oldCodexRaw], T0, true, { codexNames });
      const applied0 = applyRegistry(finalizeKeys([mainA, mainB, oldCodexRaw], rows0).views, finalizeKeys([mainA, mainB, oldCodexRaw], rows0).rows);
      const wsA = reg.createWorkstream("Alpha", applied0.find((a) => a.key === "codex-app:main-a")!.id, T0);
      const wsB = reg.createWorkstream("Beta", applied0.find((a) => a.key === "codex-app:main-b")!.id, T0);
      const oldCodexId = applied0.find((a) => a.source === "herdr")!.id;
      reg.setCoordinator(wsA.id, oldCodexId);

      // Old Codex coordinator stops at T0 + 1000.
      reg.reconcile([mainA, mainB], T0 + 1000, true, { codexNames });

      // 48 hours later AND 105 newer stopped agents push oldCodexId past both the 24h window and 100-row limit.
      const now = T0 + 48 * 3600_000;
      for (let i = 0; i < 105; i++) {
        const w = herdrAgentToView({
          pane_id: `w9:p${i}`,
          workspace_id: "w9",
          tab_id: "w9:t5",
          agent: "claude",
          agent_status: "idle",
          focused: false,
          name: `wrk-${i}`,
          agent_session: { value: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}` },
        });
        reg.reconcile([mainA, mainB, w], now - 2000 + i * 10, true, { codexNames });
      }
      const liveRows = reg.reconcile([mainA, mainB], now, true, { codexNames });

      // Confirm recentlyStoppedHerdr alone dropped oldCodexId.
      const recentOnly = reg.recentlyStoppedHerdr(now - 24 * 3600_000);
      expect(recentOnly.some((r) => r.id === oldCodexId)).toBe(false);

      // retainedStoppedHerdr preserves oldCodexId because wsA.coordinator_id still points to it.
      const liveIds = new Set([...liveRows.values()].map((r) => r.id));
      const retained = reg.retainedStoppedHerdr(now - 24 * 3600_000, liveIds);
      const stoppedViews = retained.map((r) => {
        const v = stoppedHerdrView(r);
        liveRows.set(v.key, r);
        return v;
      });
      const finalized = finalizeKeys([mainA, mainB, ...stoppedViews], liveRows);
      const agents = applyRegistry(finalized.views, finalized.rows);

      const wsACurrent = reg.getWorkstream(wsA.id)!;
      const wsBCurrent = reg.getWorkstream(wsB.id)!;
      const orchA = agents.find((a) => a.id === wsACurrent.coordinator_id) ?? null;
      const orchB = agents.find((a) => a.id === wsBCurrent.coordinator_id) ?? null;

      expect(orchA).not.toBeNull();
      expect(effectiveCoordinatorKind(null, wsA.id, orchA)).toBe("codex");
      expect(previousCoordinatorOf(orchA)).toEqual({
        pane: "w6:pOLD",
        kind: "codex",
        name: "coord-alpha",
        session: SID_A,
      });

      // A workstream that has never had a coordinator still defaults to claude.
      expect(orchB).toBeNull();
      expect(effectiveCoordinatorKind(null, wsB.id, orchB)).toBe("claude");
    } finally {
      reg.close();
    }
  });
});

describe("Finding 6: pane reuse rejects busy shells and wrong working directories", () => {
  it("skips a pane running a foreground editor and selects the next idle shell in the coordinator tab", async () => {
    const { ops, calls } = makeOps({
      panes: [
        { pane_id: "w6:pEDIT", tab_id: "w6:t1", agent: null, programs: ["vim"], cwd: "/repo" },
        { pane_id: "w6:pIDLE", tab_id: "w6:t1", agent: null, programs: ["-zsh"], cwd: "/repo" },
      ],
    });
    const pick = await coordinatorPane(
      ops,
      input({ pane: "w6:pEDIT", kind: "codex", name: "coord-demo", session: null }),
    );
    expect(pick).toMatchObject({ pane: "w6:pIDLE", reused: true, staleNamePanes: ["w6:pEDIT"] });
    expect(calls.split).toEqual([]);
  });

  it("does not reuse an idle shell in a different project directory and splits a fresh pane in the requested cwd", async () => {
    const { ops, calls } = makeOps({
      panes: [
        { pane_id: "w6:pE", tab_id: "w6:t1", agent: null, programs: ["-zsh"], cwd: "/repo", foreground_cwd: "/other-project" },
        { pane_id: "w6:p2", tab_id: "w6:t1", agent: null, programs: ["-zsh"], cwd: "/another-project" },
      ],
    });
    const pick = await coordinatorPane(
      ops,
      input({ pane: "w6:pE", kind: "codex", name: "coord-demo", session: null }, "/repo"),
    );
    expect(pick).toMatchObject({ pane: "w6:pSPLIT1", reused: false, staleNamePanes: ["w6:pE"] });
    expect(calls.split).toEqual([{ paneId: "w6:pE", cwd: "/repo", env: {} }]);
  });
});

describe("Finding 7: previous pane must belong to the selected workspace's coordinator tab", () => {
  it("does not reuse a legacy coordinator pane in the advisory-board tab", async () => {
    const { ops, calls } = makeOps({
      panes: [
        { pane_id: "w6:pADV", tab_id: "w6:t9", agent: null, programs: ["-zsh"], cwd: "/repo" },
        { pane_id: "w6:pCOORD", tab_id: "w6:t1", agent: null, programs: ["-zsh"], cwd: "/repo" },
      ],
    });
    const pick = await coordinatorPane(
      ops,
      input({ pane: "w6:pADV", kind: "codex", name: "coord-demo", session: SID_A }),
    );
    expect(pick).toMatchObject({ pane: "w6:pCOORD", reused: true, staleNamePanes: ["w6:pADV"] });
    expect(calls.createTab).toEqual([]);
  });

  it("creates a coordinator tab when the previous pane sits in advisory-board and no coordinator tab exists yet", async () => {
    const { ops, calls } = makeOps({
      tabs: [{ tab_id: "w6:t9", workspace_id: "w6", label: "advisory-board" }],
      panes: [{ pane_id: "w6:pADV", tab_id: "w6:t9", agent: null, programs: ["-zsh"], cwd: "/repo" }],
    });
    const pick = await coordinatorPane(
      ops,
      input({ pane: "w6:pADV", kind: "codex", name: "coord-demo", session: SID_A }),
    );
    expect(pick).toMatchObject({ pane: "w6:pNEWTAB", reused: false, staleNamePanes: ["w6:pADV"] });
    expect(calls.createTab).toEqual([{ workspaceId: "w6", label: COORDINATOR_TAB_LABEL, cwd: "/repo", env: {} }]);
  });
});
