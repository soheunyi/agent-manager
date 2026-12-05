// Step 6 dispatch core tests: pure decision rules, handoff builder, launch args,
// workers tab placement, queue draining, and fake-executor dispatch runner.

import { describe, expect, it } from "vitest";
import {
  buildDispatchPrompt,
  buildHandoff,
  decideDispatch,
  DEFAULT_AGY_MODEL,
  DEFAULT_DISPATCH_CAP,
  DEFAULT_WARM_WINDOW_MS,
  DispatchCoordinator,
  DispatchError,
  DispatchQueue,
  isSlotAvailable,
  parseLaunchArgs,
  slotIdentity,
  splitWorkerPaneInTab,
  WORKERS_TAB_LABEL,
  workerLaunchArgs,
  type AssignWorkerInput,
  type DispatchExecutor,
  type DispatchSlot,
  type HerdrTabOps,
  type SplitWorkerPaneInput,
  type StartInPaneInput,
} from "../server/dispatch.ts";
import type { ProviderUsage } from "../shared/types.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function usageOf(
  provider: ProviderUsage["provider"],
  headroom: number | null,
  opts?: { stale?: boolean; authError?: string | null },
): ProviderUsage {
  return {
    provider,
    plan: "pro",
    windows: headroom === null ? [] : [{ name: "five_hour", usedPercent: 100 - headroom, resetsAt: NOW + 3600_000, windowMinutes: 300 }],
    updatedAt: NOW - 10_000,
    stale: opts?.stale ?? false,
    headroom,
    note: null,
    authError: opts?.authError ?? null,
  };
}

function healthyUsage(): ProviderUsage[] {
  return [usageOf("claude", 70), usageOf("codex", 60), usageOf("agy", 80)];
}

function slot(partial: Partial<DispatchSlot> & Pick<DispatchSlot, "pane">): DispatchSlot {
  return {
    state: "idle",
    idleSince: NOW - 2 * MIN,
    kind: "claude",
    model: null,
    lastTask: { id: "t-prev", label: "prev-task", idea: "idea-1" },
    sessionId: `sess-${partial.pane}`,
    ...partial,
  };
}

function makeFakeExecutor() {
  const calls: {
    splits: SplitWorkerPaneInput[];
    starts: StartInPaneInput[];
    prompts: { paneId: string; text: string }[];
    assigns: AssignWorkerInput[];
  } = { splits: [], starts: [], prompts: [], assigns: [] };
  let splitSeq = 0;

  const executor: DispatchExecutor = {
    async splitWorkerPane(input) {
      calls.splits.push(input);
      return { paneId: `w1:pw${++splitSeq}` };
    },
    async startInPane(input) {
      calls.starts.push(input);
      return { paneId: input.paneId, agentId: `agent-${input.paneId}`, sessionId: `sess-${input.paneId}-${calls.starts.length}` };
    },
    async prompt(paneId, text) {
      calls.prompts.push({ paneId, text });
    },
    async assign(input) {
      calls.assigns.push(input);
    },
  };

  return { executor, calls };
}

describe("launch args and slot identity", () => {
  it("parses kind and model from string or argv launch args", () => {
    expect(parseLaunchArgs(["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"])).toEqual({
      kind: null,
      model: "gemini-4-hydrogen-high",
    });
    expect(parseLaunchArgs("agy --model gemini-4-hydrogen-medium --mode accept-edits")).toEqual({
      kind: "agy",
      model: "gemini-4-hydrogen-medium",
    });
    expect(parseLaunchArgs("codex -m=gpt-5.3-codex")).toEqual({
      kind: "codex",
      model: "gpt-5.3-codex",
    });
    expect(parseLaunchArgs("/usr/local/bin/claude --model=claude-sonnet-4-6")).toEqual({
      kind: "claude",
      model: "claude-sonnet-4-6",
    });
  });

  it("derives slot kind and model from launchArgs with fallback to explicit fields", () => {
    const s = slot({
      pane: "w8:p4",
      kind: undefined,
      model: "fallback-model",
      launchArgs: "agy --model gemini-4-hydrogen-high --mode accept-edits",
    });
    expect(slotIdentity(s)).toEqual({ kind: "agy", model: "gemini-4-hydrogen-high" });
  });

  it("builds workerLaunchArgs matching agy defaults and optional model for claude/codex", () => {
    expect(workerLaunchArgs("agy", null)).toEqual(["--model", DEFAULT_AGY_MODEL, "--mode", "accept-edits"]);
    expect(workerLaunchArgs("agy", "gemini-4-hydrogen-high")).toEqual(["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"]);
    expect(workerLaunchArgs("claude", "opus")).toEqual(["--model", "opus"]);
    expect(workerLaunchArgs("codex", null)).toEqual([]);
  });
});

describe("handoff builder", () => {
  it("builds handoff from final summary and supplied git diff --stat text", () => {
    const handoff = buildHandoff({
      summary: "Implemented parser and fixed edge cases.",
      diffStat: " server/dispatch.ts | 42 ++++++++++++++++++++++++++++++++++++++++++\n 1 file changed, 42 insertions(+)",
      fromLabel: "builder-1",
      fromPane: "w8:p4",
      fromSession: "sess-1",
      reason: "cold follow-up (>= 15 min)",
    });

    expect(handoff).toContain('label "builder-1", pane w8:p4, session sess-1');
    expect(handoff).toContain("[cold follow-up (>= 15 min)]");
    expect(handoff).toContain("Implemented parser and fixed edge cases.");
    expect(handoff).toContain("Changed files (git diff --stat):");
    expect(handoff).toContain("server/dispatch.ts | 42");
  });

  it("handles missing summary/diffStat gracefully and appends handoff to brief", () => {
    const empty = buildHandoff({});
    expect(empty).toContain("(no final summary recorded)");
    expect(empty).toContain("(no changed files reported)");

    expect(buildDispatchPrompt("Check tests", null)).toBe("Check tests");
    expect(buildDispatchPrompt("Check tests", empty)).toBe(`Check tests\n\n${empty}`);
  });
});

describe("decideDispatch: core plan rules", () => {
  it("always starts a fresh session for a new task, even when an identical slot finished 1 minute ago", () => {
    const slots = [
      slot({
        pane: "w8:p4",
        state: "idle",
        idleSince: NOW - 1 * MIN,
        launchArgs: ["claude", "--model", "sonnet"],
      }),
    ];
    const d = decideDispatch({
      slots,
      request: { brief: "New independent task", idea: "idea-2", label: "reviewer", kind: "claude", model: "sonnet" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(d).toEqual({
      action: "fresh-session",
      pane: "w8:p4",
      kind: "claude",
      model: "sonnet",
    });
  });

  it("enforces availability before allocation: never opens a new slot while any dispatch slot is free", () => {
    // Only free slot runs codex while request asks for claude; below cap (2 < 6) must still reuse free pane in place.
    const slots = [
      slot({ pane: "w8:p1", state: "working", idleSince: null, kind: "claude" }),
      slot({ pane: "w8:p2", state: "done", idleSince: NOW - 20 * MIN, kind: "codex" }),
    ];
    const d = decideDispatch({
      slots,
      request: { brief: "Audit API", idea: "idea-1", label: "auditor", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(d).toEqual({
      action: "fresh-session",
      pane: "w8:p2",
      kind: "claude",
      model: null,
    });
  });

  it("ignores busy, blocked, stopped, unfinished-turn, waiting-message, and non-dispatch-started slots", () => {
    const slots = [
      slot({ pane: "w8:p1", state: "working", idleSince: null }),
      slot({ pane: "w8:p2", state: "blocked", idleSince: NOW - 5 * MIN }),
      slot({ pane: "w8:p3", state: "idle", idleSince: NOW - 5 * MIN, turnEnded: false }),
      slot({ pane: "w8:p4", state: "idle", idleSince: NOW - 5 * MIN, waitingMessage: true }),
      slot({ pane: "w8:p5", state: "idle", idleSince: NOW - 5 * MIN, dispatchStarted: false }),
      slot({ pane: "w8:p6", state: "stopped", idleSince: NOW - 5 * MIN }),
    ];
    expect(slots.filter(isSlotAvailable)).toEqual([]);

    // 5 live dispatch slots (< cap 6; p5 non-dispatch and p6 stopped do not block allocation) -> new-slot
    const d = decideDispatch({
      slots,
      request: { brief: "Build feature", idea: "idea-1", label: "builder", kind: "agy" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(d).toEqual({
      action: "new-slot",
      kind: "agy",
      model: null,
    });
  });

  it("reuses chat for a warm follow-up (< 15 min) when available, idle/done, turn ended, and no mismatch", () => {
    const slots = [
      slot({
        pane: "w8:p4",
        state: "done",
        idleSince: NOW - (DEFAULT_WARM_WINDOW_MS - 1000),
        launchArgs: "agy --model gemini-4-hydrogen-medium --mode accept-edits",
        lastTask: { id: "t-1", label: "step6" },
        sessionId: "conv-123",
      }),
    ];

    const byLabel = decideDispatch({
      slots,
      request: { brief: "Fix one more edge case", idea: "idea-1", label: "step6", followUp: "step6" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(byLabel).toEqual({
      action: "reuse-chat",
      pane: "w8:p4",
      kind: "agy",
      model: "gemini-4-hydrogen-medium",
    });

    const bySession = decideDispatch({
      slots,
      request: {
        brief: "Fix one more edge case",
        idea: "idea-1",
        label: "step6",
        followUp: { sessionId: "conv-123" },
        kind: "agy",
        model: "gemini-4-hydrogen-medium",
      },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(bySession.action).toBe("reuse-chat");
  });

  it("uses fresh-session with handoff for a cold follow-up (>= 15 min)", () => {
    const slots = [
      slot({
        pane: "w8:p4",
        state: "idle",
        idleSince: NOW - DEFAULT_WARM_WINDOW_MS, // exactly 15 min -> cold
        launchArgs: "claude --model sonnet",
        lastTask: { id: "t-1", label: "builder-1" },
        sessionId: "sess-old",
        lastSummary: "Added auth middleware.",
        lastDiffStat: " server/auth.ts | 18 ++++++++++++++++++\n 1 file changed, 18 insertions(+)",
      }),
    ];

    const d = decideDispatch({
      slots,
      request: {
        brief: "Add rate limiting to auth middleware",
        idea: "idea-1",
        label: "builder-1",
        followUp: "builder-1",
        kind: "claude",
        model: "sonnet",
      },
      usage: healthyUsage(),
      now: NOW,
    });

    expect(d.action).toBe("fresh-session");
    if (d.action !== "fresh-session") throw new Error("expected fresh-session");
    expect(d.pane).toBe("w8:p4");
    expect(d.kind).toBe("claude");
    expect(d.model).toBe("sonnet");
    expect(d.handoff).toContain("Added auth middleware.");
    expect(d.handoff).toContain("server/auth.ts | 18");
  });

  it("uses fresh-session in another free slot (or new-slot below cap) with handoff when follow-up worker is busy", () => {
    const busyTarget = slot({
      pane: "w8:p1",
      state: "working",
      idleSince: null,
      kind: "claude",
      lastTask: { id: "t-1", label: "worker-1" },
      lastSummary: "Drafted schema.",
      lastDiffStat: " server/schema.sql | 10 ++++++++++",
    });
    const freeOther = slot({
      pane: "w8:p2",
      state: "idle",
      idleSince: NOW - 30 * MIN,
      kind: "claude",
      lastTask: { id: "t-0", label: "old" },
    });

    const intoFree = decideDispatch({
      slots: [busyTarget, freeOther],
      request: { brief: "Follow up", idea: "idea-1", label: "worker-1-b", followUp: "worker-1", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(intoFree.action).toBe("fresh-session");
    if (intoFree.action !== "fresh-session") throw new Error("expected fresh-session");
    expect(intoFree.pane).toBe("w8:p2");
    expect(intoFree.handoff).toContain("Drafted schema.");
    expect(intoFree.handoff).toContain("server/schema.sql | 10");

    const intoNewSlot = decideDispatch({
      slots: [busyTarget],
      request: {
        brief: "Follow up",
        idea: "idea-1",
        label: "worker-1-b",
        followUp: { pane: "w8:p1", summary: "Override summary", diffStat: " file.ts | 2 +-" },
        kind: "claude",
      },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(intoNewSlot.action).toBe("new-slot");
    if (intoNewSlot.action !== "new-slot") throw new Error("expected new-slot");
    expect(intoNewSlot.handoff).toContain("Override summary");
    expect(intoNewSlot.handoff).toContain("file.ts | 2 +-");
  });

  it("restarts mismatched model in place in the same pane (for new tasks and warm follow-ups)", () => {
    const warmSlot = slot({
      pane: "w8:p8",
      state: "idle",
      idleSince: NOW - 3 * MIN,
      launchArgs: "agy --model gemini-4-hydrogen-medium --mode accept-edits",
      lastTask: { id: "t-1", label: "research" },
      lastSummary: "Initial findings ready.",
      lastDiffStat: " docs/notes.md | 5 +++++",
    });

    const newTaskMismatch = decideDispatch({
      slots: [warmSlot],
      request: { brief: "Deep audit", idea: "idea-1", label: "audit", kind: "agy", model: "gemini-4-hydrogen-high" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(newTaskMismatch).toEqual({
      action: "fresh-session",
      pane: "w8:p8",
      kind: "agy",
      model: "gemini-4-hydrogen-high",
    });

    const warmFollowUpMismatch = decideDispatch({
      slots: [warmSlot],
      request: {
        brief: "Now go deeper with high tier",
        idea: "idea-1",
        label: "research",
        followUp: "research",
        kind: "agy",
        model: "gemini-4-hydrogen-high",
      },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(warmFollowUpMismatch.action).toBe("fresh-session");
    if (warmFollowUpMismatch.action !== "fresh-session") throw new Error("expected fresh-session");
    expect(warmFollowUpMismatch.pane).toBe("w8:p8");
    expect(warmFollowUpMismatch.model).toBe("gemini-4-hydrogen-high");
    expect(warmFollowUpMismatch.handoff).toContain("Initial findings ready.");
  });

  it("overrides asked provider when under 10% headroom, preferring highest headroom and clearing provider-specific model", () => {
    const slots = [slot({ pane: "w8:p1", state: "working", idleSince: null, kind: "claude" })];
    const usage = [usageOf("claude", 9), usageOf("codex", 85), usageOf("agy", 40)];

    const overridden = decideDispatch({
      slots,
      request: { brief: "Implement fix", idea: "idea-1", label: "fix", kind: "claude", model: "opus" },
      usage,
      now: NOW,
    });
    expect(overridden).toEqual({
      action: "new-slot",
      kind: "codex",
      model: null,
    });

    // At exactly 10%, keep the asked provider.
    const atTen = decideDispatch({
      slots,
      request: { brief: "Implement fix", idea: "idea-1", label: "fix", kind: "claude", model: "opus" },
      usage: [usageOf("claude", 10), usageOf("codex", 85), usageOf("agy", 40)],
      now: NOW,
    });
    expect(atTen).toEqual({
      action: "new-slot",
      kind: "claude",
      model: "opus",
    });

    // Stale or null headroom does not trigger <10% override on asked provider.
    const staleAsked = decideDispatch({
      slots,
      request: { brief: "Implement fix", idea: "idea-1", label: "fix", kind: "claude", model: "opus" },
      usage: [usageOf("claude", 2, { stale: true }), usageOf("codex", 85)],
      now: NOW,
    });
    expect(staleAsked).toEqual({
      action: "new-slot",
      kind: "claude",
      model: "opus",
    });
  });

  it("never selects a provider with an authError (even for warm follow-up or highest headroom)", () => {
    const usage = [
      usageOf("claude", 90, { authError: "claude: please login" }),
      usageOf("codex", 95, { authError: "codex: token expired" }),
      usageOf("agy", 35),
    ];

    const newTask = decideDispatch({
      slots: [],
      request: { brief: "Run tests", idea: "idea-1", label: "tester", kind: "claude", model: "sonnet" },
      usage,
      now: NOW,
    });
    expect(newTask).toEqual({ action: "new-slot", kind: "agy", model: null });

    // Warm follow-up on a claude slot when claude now has authError must not reuse-chat; switches to agy with handoff.
    const warmClaude = slot({
      pane: "w8:p1",
      state: "idle",
      idleSince: NOW - 2 * MIN,
      kind: "claude",
      lastTask: { id: "t-1", label: "tester" },
      lastSummary: "Halfway done.",
    });
    const followUpAuth = decideDispatch({
      slots: [warmClaude],
      request: { brief: "Finish tests", idea: "idea-1", label: "tester", followUp: "tester" },
      usage,
      now: NOW,
    });
    expect(followUpAuth.action).toBe("fresh-session");
    if (followUpAuth.action !== "fresh-session") throw new Error("expected fresh-session");
    expect(followUpAuth.kind).toBe("agy");
    expect(followUpAuth.handoff).toContain("Halfway done.");

    // All providers have authError -> throws DispatchError.
    expect(() =>
      decideDispatch({
        slots: [],
        request: { brief: "Run tests", idea: "idea-1", label: "tester" },
        usage: [
          usageOf("claude", 90, { authError: "claude: sign in" }),
          usageOf("codex", 80, { authError: "codex: sign in" }),
          usageOf("agy", 70, { authError: "agy: sign in" }),
        ],
        now: NOW,
      }),
    ).toThrowError(DispatchError);
  });

  it("queues when at cap=6 and no slot is free, but uses an idle slot even at cap=6", () => {
    const sixBusy = Array.from({ length: DEFAULT_DISPATCH_CAP }, (_, i) =>
      slot({ pane: `w8:p${i + 1}`, state: i === 5 ? "blocked" : "working", idleSince: null }),
    );
    const queued = decideDispatch({
      slots: sixBusy,
      request: { brief: "Seventh task", idea: "idea-1", label: "w7", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(queued.action).toBe("queue");

    const fiveBusyOneFree = [
      ...sixBusy.slice(0, 5),
      slot({ pane: "w8:p6", state: "idle", idleSince: NOW - 20 * MIN, kind: "claude" }),
    ];
    const reusedAtCap = decideDispatch({
      slots: fiveBusyOneFree,
      request: { brief: "Use free 6th slot", idea: "idea-1", label: "w6", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(reusedAtCap).toEqual({
      action: "fresh-session",
      pane: "w8:p6",
      kind: "claude",
      model: null,
    });
  });
});

describe("workers tab placement (fake herdr ops)", () => {
  it("creates workers tab without stealing focus, reuses free pane, and splits occupied workers tab", async () => {
    const calls: string[] = [];
    let tabs = [{ tab_id: "t-main", workspace_id: "ws-1", label: "main" }];
    let panes: { pane_id: string; tab_id: string; agent: string | null }[] = [
      { pane_id: "w1:p1", tab_id: "t-main", agent: "claude" },
    ];
    let splitSeq = 0;

    const herdr: HerdrTabOps = {
      async listWorkspaces() {
        return [{ workspace_id: "ws-1", label: "AM" }];
      },
      async createWorkspace() {
        throw new Error("should not create workspace");
      },
      async listTabs() {
        return tabs;
      },
      async createTab(workspaceId, label, _cwd, focus) {
        calls.push(`createTab:${label}:focus=${focus}`);
        const tab = { tab_id: "t-workers", workspace_id: workspaceId!, label: label! };
        tabs = [...tabs, tab];
        const root = { pane_id: "w1:pw1", tab_id: tab.tab_id, agent: null };
        panes = [...panes, root];
        return { tab, root_pane: root };
      },
      async listPanes() {
        return panes;
      },
      async splitTargetPane(paneId, _cwd, direction, focus) {
        calls.push(`split:${paneId}:${direction}:focus=${focus}`);
        const created = { pane_id: `w1:pw${++splitSeq + 1}`, tab_id: "t-workers", agent: null };
        panes = [...panes, created];
        return created;
      },
    };

    const claimed = new Set<string>();
    // 1. Creates "workers" tab and claims its root pane.
    const first = await splitWorkerPaneInTab(herdr, { workspaceId: "ws-1", cwd: "/repo", claimedPanes: claimed });
    expect(first).toEqual({ paneId: "w1:pw1", tabId: "t-workers", workspaceId: "ws-1", createdTab: true });

    // 2. If w1:pw1 is still free and unclaimed, reuses it; since claimed holds w1:pw1, it splits w1:pw1.
    const second = await splitWorkerPaneInTab(herdr, { workspaceId: "ws-1", cwd: "/repo", claimedPanes: claimed });
    expect(second).toEqual({ paneId: "w1:pw2", tabId: "t-workers", workspaceId: "ws-1", createdTab: false });

    // 3. An unclaimed free shell pane in the workers tab is reused before splitting.
    panes.push({ pane_id: "w1:pw-shell", tab_id: "t-workers", agent: null });
    const third = await splitWorkerPaneInTab(herdr, { workspaceId: "ws-1", cwd: "/repo", claimedPanes: claimed });
    expect(third.paneId).toBe("w1:pw-shell");
    expect(calls).toEqual([`createTab:${WORKERS_TAB_LABEL}:focus=false`, "split:w1:pw1:right:focus=false"]);
  });
});

describe("DispatchQueue, DispatchCoordinator, and queue draining (fake executor)", () => {
  it("executes reuse-chat, fresh-session, and new-slot through the executor abstraction", async () => {
    const { executor, calls } = makeFakeExecutor();
    const coordinator = new DispatchCoordinator(executor);

    // 1. new-slot when no slots exist (at T = NOW - 10m)
    const t1 = NOW - 10 * MIN;
    const r1 = await coordinator.dispatch({
      workstreamId: "ws-1",
      workspaceId: "herdr-ws-1",
      cwd: "/repo",
      slots: [],
      request: { brief: "Task 1", idea: "idea-1", label: "step1", kind: "agy", model: "gemini-4-hydrogen-high" },
      usage: healthyUsage(),
      now: t1,
    });
    expect(r1.status).toBe("dispatched");
    expect(r1.decision.action).toBe("new-slot");
    expect(calls.splits).toHaveLength(1);
    expect(calls.splits[0]?.tabLabel).toBe(WORKERS_TAB_LABEL);
    expect(calls.starts[0]).toMatchObject({
      paneId: "w1:pw1",
      kind: "agy",
      model: "gemini-4-hydrogen-high",
      args: ["--model", "gemini-4-hydrogen-high", "--mode", "accept-edits"],
      replaceExisting: false,
      provenance: "dispatch",
    });
    expect(calls.assigns[0]).toMatchObject({ paneId: "w1:pw1", workstreamId: "ws-1", ideaId: "idea-1", label: "step1", provenance: "dispatch" });
    expect(calls.prompts[0]).toEqual({ paneId: "w1:pw1", text: "Task 1" });

    // 2. Fresh observation shows w1:pw1 finished at NOW - 2m (after t1) -> releases reservation; warm follow-up reuses chat
    const warmSlots = [slot({ pane: "w1:pw1", state: "idle", idleSince: NOW - 2 * MIN, kind: "agy", model: "gemini-4-hydrogen-high", lastTask: { label: "step1" } })];
    const r2 = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: warmSlots,
      request: { brief: "Follow-up 1", idea: "idea-1", label: "step1", followUp: "step1" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(r2.status).toBe("dispatched");
    expect(r2.decision.action).toBe("reuse-chat");
    expect(calls.splits).toHaveLength(1);
    expect(calls.starts).toHaveLength(1);
    expect(calls.prompts[1]).toEqual({ paneId: "w1:pw1", text: "Follow-up 1" });

    // 3. Fresh observation shows w1:pw1 finished Follow-up 1 at NOW + 1m, then sits cold for 20m -> fresh-session + handoff
    const t3 = NOW + 21 * MIN;
    const coldSlots = [
      slot({
        pane: "w1:pw1",
        state: "idle",
        idleSince: NOW + 1 * MIN,
        kind: "agy",
        model: "gemini-4-hydrogen-high",
        lastTask: { label: "step1" },
        lastSummary: "Done part 1",
        lastDiffStat: " a.ts | 4 ++++",
      }),
    ];
    const r3 = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: coldSlots,
      request: { brief: "Follow-up 2", idea: "idea-1", label: "step1", followUp: "step1" },
      usage: healthyUsage(),
      now: t3,
    });
    expect(r3.status).toBe("dispatched");
    expect(r3.decision.action).toBe("fresh-session");
    expect(calls.splits).toHaveLength(1);
    expect(calls.starts[1]).toMatchObject({ paneId: "w1:pw1", replaceExisting: true });
    expect(calls.prompts[2]?.text).toContain("Follow-up 2");
    expect(calls.prompts[2]?.text).toContain("Done part 1");
    expect(calls.prompts[2]?.text).toContain("a.ts | 4 ++++");
  });

  it("queues at cap=6 and drains FIFO as slots free up without double-booking", async () => {
    const { executor, calls } = makeFakeExecutor();
    const queue = new DispatchQueue();
    const coordinator = new DispatchCoordinator(executor, queue);

    const sixBusy: DispatchSlot[] = Array.from({ length: 6 }, (_, i) =>
      slot({ pane: `w8:p${i + 1}`, state: "working", idleSince: null, kind: "claude" }),
    );

    const q1 = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: sixBusy,
      request: { brief: "Queued 1", idea: "idea-1", label: "q1", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    const q2 = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: sixBusy,
      request: {
        brief: "Queued follow-up 2",
        idea: "idea-2",
        label: "q2",
        followUp: { pane: "w8:p1", summary: "Part A", diffStat: " x.ts | 1 +" },
        kind: "claude",
      },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(q1.status).toBe("queued");
    expect(q2.status).toBe("queued");
    expect(queue.size("ws-1")).toBe(2);
    expect(calls.starts).toHaveLength(0);

    // Nothing drains while all 6 remain busy.
    const emptyDrain = await coordinator.drain({
      workstreamId: "ws-1",
      slots: sixBusy,
      usage: healthyUsage(),
      now: NOW + 10_000,
    });
    expect(emptyDrain.dispatched).toHaveLength(0);
    expect(emptyDrain.remaining).toBe(2);

    // Two slots free up (p2 and p4); both queued items drain into distinct panes with current usage.
    const twoFree = sixBusy.map((s) =>
      s.pane === "w8:p2" || s.pane === "w8:p4" ? { ...s, state: "idle", idleSince: NOW + 5_000 } : s,
    );
    const drained = await coordinator.drain({
      workstreamId: "ws-1",
      slots: twoFree,
      usage: [usageOf("claude", 5), usageOf("codex", 90), usageOf("agy", 40)], // claude dropped <10% while queued!
      now: NOW + 20_000,
    });

    expect(drained.failed).toBeNull();
    expect(drained.remaining).toBe(0);
    expect(drained.dispatched).toHaveLength(2);
    const panesUsed = new Set(drained.dispatched.map((d) => d.paneId));
    expect(panesUsed).toEqual(new Set(["w8:p2", "w8:p4"]));
    // Usage rule re-evaluated on drain: overridden to codex!
    expect(drained.dispatched[0]?.decision.kind).toBe("codex");
    expect(drained.dispatched[1]?.decision.kind).toBe("codex");
    // Second queued item preserved its follow-up handoff.
    expect(calls.prompts[1]?.text).toContain("Queued follow-up 2");
    expect(calls.prompts[1]?.text).toContain("Part A");
    expect(calls.prompts[1]?.text).toContain("x.ts | 1 +");
  });

  it("handles partial failure conservatively on existing pane until fresh recovery observation", async () => {
    let shouldFail = true;
    const { executor } = makeFakeExecutor();
    const flakyExecutor: DispatchExecutor = {
      ...executor,
      async prompt(paneId, text) {
        if (shouldFail) throw new Error("herdr socket down");
        return executor.prompt(paneId, text);
      },
    };
    const coordinator = new DispatchCoordinator(flakyExecutor);
    const sixBusy = Array.from({ length: 6 }, (_, i) =>
      slot({ pane: `w8:p${i + 1}`, state: "working", idleSince: null, kind: "claude" }),
    );
    await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: sixBusy,
      request: { brief: "Queued task", idea: "idea-1", label: "q1", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });

    const oneFree = sixBusy.map((s) => (s.pane === "w8:p1" ? { ...s, state: "idle", idleSince: NOW } : s));
    const failedDrain = await coordinator.drain({
      workstreamId: "ws-1",
      slots: oneFree,
      usage: healthyUsage(),
      now: NOW + 1000,
    });
    expect(failedDrain.dispatched).toHaveLength(0);
    expect(failedDrain.failed?.error).toBe("herdr socket down");
    expect(failedDrain.remaining).toBe(1);
    expect(coordinator.reservations("ws-1")[0]?.status).toBe("failed_occupied");

    // Even after executor recovers, repeating the stale snapshot (w8:p1 idleSince === NOW) keeps w8:p1 reserved.
    shouldFail = false;
    const stillStale = await coordinator.drain({
      workstreamId: "ws-1",
      slots: oneFree,
      usage: healthyUsage(),
      now: NOW + 2000,
    });
    expect(stillStale.dispatched).toHaveLength(0);
    expect(stillStale.remaining).toBe(1);

    // Fresh observation shows w8:p1 recovered with a post-failure turn end -> releases reservation and drains!
    const freshRecovered = sixBusy.map((s) =>
      s.pane === "w8:p1" ? { ...s, state: "idle", idleSince: NOW + 2500 } : s,
    );
    const recovered = await coordinator.drain({
      workstreamId: "ws-1",
      slots: freshRecovered,
      usage: healthyUsage(),
      now: NOW + 3000,
    });
    expect(recovered.failed).toBeNull();
    expect(recovered.dispatched).toHaveLength(1);
    expect(recovered.remaining).toBe(0);
  });

  it("handles split-then-start partial failure conservatively without exceeding cap=6", async () => {
    let splitSeq = 0;
    let failStart = true;
    const prompts: { paneId: string; text: string }[] = [];

    const executor: DispatchExecutor = {
      async splitWorkerPane() {
        return { paneId: `w1:pw${++splitSeq}` };
      },
      async startInPane() {
        if (failStart) throw new Error("agent binary exited during startup");
      },
      async assign() {},
      async prompt(paneId, text) {
        prompts.push({ paneId, text });
      },
    };

    const coordinator = new DispatchCoordinator(executor);
    const fiveWorking = Array.from({ length: 5 }, (_, i) =>
      slot({ pane: `w8:p${i + 1}`, state: "working", idleSince: null, kind: "claude" }),
    );

    // Split succeeds (w1:pw1), startInPane fails -> conservative failed_occupied reservation kept for w1:pw1.
    await expect(
      coordinator.dispatch({
        workstreamId: "ws-1",
        slots: fiveWorking,
        request: { brief: "Task 6", idea: "idea-1", label: "t6", kind: "claude" },
        usage: healthyUsage(),
        now: NOW,
      }),
    ).rejects.toThrow("agent binary exited during startup");

    expect(splitSeq).toBe(1);
    expect(coordinator.reservations("ws-1")).toHaveLength(1);
    expect(coordinator.reservations("ws-1")[0]).toMatchObject({
      pane: "w1:pw1",
      status: "failed_occupied",
      isNewSlot: true,
    });

    // Next arrival passes the stale 5-slot snapshot: conservative reservation counts w1:pw1 toward cap=6 -> queues!
    failStart = false;
    const seventh = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: fiveWorking,
      request: { brief: "Task 7", idea: "idea-1", label: "t7", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 500,
    });
    expect(seventh.status).toBe("queued");
    expect(splitSeq).toBe(1);
    expect(prompts).toHaveLength(0);

    // Explicit release (e.g. after closing broken pane) or fresh stopped observation frees the slot to drain.
    expect(coordinator.release("ws-1", "w1:pw1")).toBe(true);
    const drained = await coordinator.drain({
      workstreamId: "ws-1",
      slots: fiveWorking,
      usage: healthyUsage(),
      now: NOW + 1000,
    });
    expect(drained.dispatched).toHaveLength(1);
    expect(drained.dispatched[0]?.paneId).toBe("w1:pw2");
  });

  it("serializes simultaneous arrivals with one slot free and respects stale snapshots after awaiting", async () => {
    const prompts: { paneId: string; text: string }[] = [];
    const startedPanes: string[] = [];
    const splitPanes: string[] = [];
    let splitSeq = 0;

    let gateFirstStart!: () => void;
    const firstStartPaused = new Promise<void>((resolve) => {
      gateFirstStart = resolve;
    });
    let releaseFirstStart!: () => void;
    const firstStartGate = new Promise<void>((resolve) => {
      releaseFirstStart = resolve;
    });

    const executor: DispatchExecutor = {
      async splitWorkerPane() {
        const paneId = `w1:pw${++splitSeq}`;
        splitPanes.push(paneId);
        return { paneId };
      },
      async startInPane(input) {
        startedPanes.push(input.paneId);
        if (startedPanes.length === 1) {
          gateFirstStart();
          await firstStartGate;
        }
      },
      async assign() {},
      async prompt(paneId, text) {
        prompts.push({ paneId, text });
      },
    };

    const coordinator = new DispatchCoordinator(executor);
    // 1 free slot (w8:p1) and 1 working slot (w8:p2), well below cap=6.
    const staleSnapshot: DispatchSlot[] = [
      slot({ pane: "w8:p1", state: "idle", idleSince: NOW - 10 * MIN, kind: "claude" }),
      slot({ pane: "w8:p2", state: "working", idleSince: null, kind: "claude" }),
    ];

    const pA = coordinator.dispatch({
      workstreamId: "ws-1",
      slots: staleSnapshot,
      request: { brief: "Arrival A", idea: "idea-1", label: "a", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    await firstStartPaused;

    // Launch Arrival B while Arrival A is still suspended mid-executor with the exact same stale snapshot.
    const pB = coordinator.dispatch({
      workstreamId: "ws-1",
      slots: staleSnapshot,
      request: { brief: "Arrival B", idea: "idea-1", label: "b", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 10,
    });

    releaseFirstStart();
    const [resA, resB] = await Promise.all([pA, pB]);

    expect(resA).toMatchObject({ status: "dispatched", paneId: "w8:p1", decision: { action: "fresh-session" } });
    expect(resB).toMatchObject({ status: "dispatched", paneId: "w1:pw1", decision: { action: "new-slot" } });
    expect(startedPanes).toEqual(["w8:p1", "w1:pw1"]);
    expect(splitPanes).toEqual(["w1:pw1"]);
    expect(prompts).toEqual([
      { paneId: "w8:p1", text: "Arrival A" },
      { paneId: "w1:pw1", text: "Arrival B" },
    ]);

    // Even AFTER both awaited, a third call passing the same stale snapshot still sees w8:p1 & w1:pw1 busy.
    const resC = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: staleSnapshot,
      request: { brief: "Arrival C", idea: "idea-1", label: "c", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 20,
    });
    expect(resC).toMatchObject({ status: "dispatched", paneId: "w1:pw2", decision: { action: "new-slot" } });

    // A fresh snapshot showing w8:p1 went working -> idle releases w8:p1's reservation while keeping w1:pw1/w1:pw2.
    const workingSeen = [
      slot({ pane: "w8:p1", state: "working", idleSince: null, kind: "claude" }),
      slot({ pane: "w8:p2", state: "working", idleSince: null, kind: "claude" }),
    ];
    coordinator.reconcile("ws-1", workingSeen);
    const finishedFresh = [
      slot({ pane: "w8:p1", state: "idle", idleSince: NOW + 5_000, kind: "claude" }),
      slot({ pane: "w8:p2", state: "working", idleSince: null, kind: "claude" }),
    ];
    const resD = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: finishedFresh,
      request: { brief: "Arrival D", idea: "idea-1", label: "d", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 10_000,
    });
    expect(resD).toMatchObject({ status: "dispatched", paneId: "w8:p1", decision: { action: "fresh-session" } });
  });

  it("prevents competing allocations near cap=6 from exceeding six slots on stale snapshots", async () => {
    let splitSeq = 0;
    let releaseSplits!: () => void;
    const splitBarrier = new Promise<void>((resolve) => {
      releaseSplits = resolve;
    });
    let firstEnteredSplit!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      firstEnteredSplit = resolve;
    });

    const { executor, calls } = makeFakeExecutor();
    const gatedExecutor: DispatchExecutor = {
      ...executor,
      async splitWorkerPane(input) {
        splitSeq++;
        if (splitSeq === 1) {
          firstEnteredSplit();
          await splitBarrier;
        }
        return executor.splitWorkerPane(input);
      },
    };

    const coordinator = new DispatchCoordinator(gatedExecutor);
    const fiveWorking = Array.from({ length: 5 }, (_, i) =>
      slot({ pane: `w8:p${i + 1}`, state: "working", idleSince: null, kind: "claude" }),
    );

    const p1 = coordinator.dispatch({
      workstreamId: "ws-1",
      slots: fiveWorking,
      request: { brief: "Sixth task", idea: "idea-1", label: "t6", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    await enteredPromise;

    const p2 = coordinator.dispatch({
      workstreamId: "ws-1",
      slots: fiveWorking,
      request: { brief: "Seventh task", idea: "idea-1", label: "t7", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 10,
    });
    const p3 = coordinator.dispatch({
      workstreamId: "ws-1",
      slots: fiveWorking,
      request: { brief: "Eighth task", idea: "idea-1", label: "t8", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 20,
    });

    releaseSplits();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(r1).toMatchObject({ status: "dispatched", paneId: "w1:pw1", decision: { action: "new-slot" } });
    expect(r2.status).toBe("queued");
    expect(r3.status).toBe("queued");
    expect(calls.splits).toHaveLength(1);
    expect(coordinator.queue.size("ws-1")).toBe(2);
  });

  it("serializes concurrent drains of one queue head so it is prompted exactly once", async () => {
    const prompts: { paneId: string; text: string }[] = [];
    let firstDrainInStart!: () => void;
    const inStartPromise = new Promise<void>((resolve) => {
      firstDrainInStart = resolve;
    });
    let releaseStart!: () => void;
    const startBarrier = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let startCount = 0;

    const { executor } = makeFakeExecutor();
    const gatedExecutor: DispatchExecutor = {
      ...executor,
      async startInPane(input) {
        startCount++;
        if (startCount === 1) {
          firstDrainInStart();
          await startBarrier;
        }
        return executor.startInPane(input);
      },
      async prompt(paneId, text) {
        prompts.push({ paneId, text });
      },
    };

    const coordinator = new DispatchCoordinator(gatedExecutor);
    const sixBusy = Array.from({ length: 6 }, (_, i) =>
      slot({ pane: `w8:p${i + 1}`, state: "working", idleSince: null, kind: "claude" }),
    );
    await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: sixBusy,
      request: { brief: "Only queued item", idea: "idea-1", label: "q1", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });

    // Two slots free up, but there is only ONE queued item; two concurrent drains race on the same queue head.
    const twoFree = sixBusy.map((s) =>
      s.pane === "w8:p1" || s.pane === "w8:p2" ? { ...s, state: "idle", idleSince: NOW + 1000 } : s,
    );

    const d1 = coordinator.drain({
      workstreamId: "ws-1",
      slots: twoFree,
      usage: healthyUsage(),
      now: NOW + 2000,
    });
    await inStartPromise;

    const d2 = coordinator.drain({
      workstreamId: "ws-1",
      slots: twoFree,
      usage: healthyUsage(),
      now: NOW + 2005,
    });

    releaseStart();
    const [res1, res2] = await Promise.all([d1, d2]);

    expect(res1.dispatched).toHaveLength(1);
    expect(res2.dispatched).toHaveLength(0);
    expect(res1.remaining).toBe(0);
    expect(res2.remaining).toBe(0);
    expect(prompts).toEqual([{ paneId: "w8:p1", text: "Only queued item" }]);
  });

  it("keeps reservation active when snapshot repeats exact baseline idleSince even at same now", async () => {
    const { executor, calls } = makeFakeExecutor();
    const coordinator = new DispatchCoordinator(executor);
    const initial = [slot({ pane: "w8:p1", state: "idle", idleSince: NOW, kind: "claude" })];

    const r1 = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: initial,
      request: { brief: "First task", idea: "idea-1", label: "t1", kind: "claude" },
      usage: healthyUsage(),
      now: NOW,
    });
    expect(r1.status).toBe("dispatched");
    expect(r1.decision.action).toBe("fresh-session");

    // Stale snapshot still reports idleSince === NOW -> must NOT reuse w8:p1.
    const r2 = await coordinator.dispatch({
      workstreamId: "ws-1",
      slots: initial,
      request: { brief: "Second task", idea: "idea-1", label: "t2", kind: "claude" },
      usage: healthyUsage(),
      now: NOW + 50,
    });
    expect(r2).toMatchObject({ status: "dispatched", paneId: "w1:pw1", decision: { action: "new-slot" } });
    expect(calls.prompts.map((p) => p.paneId)).toEqual(["w8:p1", "w1:pw1"]);
  });
});
