import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { openTarget } from "../server/open.ts";
import { Registry, RegistryError, applyRegistry } from "../server/registry.ts";
import {
  allSessionsGroups,
  dropSuperseded,
  extraBlockedDispatchAlerts,
  filterVisibleHelpers,
  isCurrent,
  isHiddenHelper,
  isNativeSubagent,
  NOT_LINKED_RECENT_MS,
  suggestions,
  workerSummary,
  workstreamWorkerStatus,
} from "../shared/following.ts";
import { placeIndex } from "../shared/places.ts";
import { buildForest } from "../shared/tree.ts";
import type { AgentView, IdeaView, WorkstreamView } from "../shared/types.ts";
import { alertLines, Alerts } from "../web/src/Alerts.tsx";
import { Following, WorkstreamCard, type WorkstreamActions } from "../web/src/Following.tsx";
import { IdeaMap } from "../web/src/IdeaMap.tsx";
import { partitionSubagents } from "../web/src/subagentFold.ts";
import { eligibleThreadCandidates } from "../web/src/threadCandidates.ts";
import { BlockedDispatchAlerts, WorkstreamWorkerList } from "../web/src/WorkerVisibility.tsx";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

const NOOP_ACTIONS: WorkstreamActions = {
  create: async () => true,
  rename: () => {},
  setMain: () => {},
  addThread: () => {},
  removeThread: () => {},
  remove: () => {},
};

function makeIdea(id: string, workstreamId: string, name = id): IdeaView {
  return {
    id,
    workstreamId,
    parentId: null,
    name,
    description: "",
    status: "open",
    pending: null,
    latestFinding: null,
    rationale: null,
    pendingReason: null,
    proposedBy: null,
    proposedAt: null,
    hasPlan: false,
  };
}

function makeFixture() {
  const ws: WorkstreamView = {
    id: "W1",
    name: "Identity",
    mainId: "M1",
    threadIds: ["M1", "I_THREAD"],
    orchestratorId: "O1",
  };
  const idea1 = makeIdea("IDEA1", ws.id, "Visibility");
  const main: AgentView = {
    ...view({
      key: "codex-app:main-1",
      source: "codex-app",
      kind: "codex",
      id: "M1",
      title: "Main Codex thread",
      role: "user-interface",
      lastActivityAt: T0 - 10_000,
      queued: 4,
    }),
  };
  const ideaThread: AgentView = {
    ...herdrView("w1:p2", "claude", "sess-idea"),
    id: "I_THREAD",
    title: "Idea thread",
    ideaId: idea1.id,
    lastActivityAt: T0 - 20_000,
  };
  const orch: AgentView = {
    ...herdrView("w1:p1", "claude", "sess-orch"),
    id: "O1",
    title: "Orchestrator",
    role: "orchestrator",
    status: "idle",
    lastActivityAt: T0 - 30_000,
  };
  const dispatchedWorking1: AgentView = {
    ...herdrView("w8:p1", "codex", "sess-dw1"),
    id: "DW1",
    title: "Dispatched worker 1",
    status: "working",
    ideaId: idea1.id,
    ideaLabel: "builder",
    dispatch: { by: "server", at: T0 - 5_000, task: "Implement UI" },
    lastActivityAt: T0 - 2_000,
  };
  const dispatchedWorking2: AgentView = {
    ...herdrView("w8:p2", "claude", "sess-dw2"),
    id: "DW2",
    title: "Dispatched worker 2",
    status: "working",
    ideaId: ws.id,
    ideaLabel: "reviewer",
    dispatch: { by: "server", at: T0 - 4_000, task: "Review diff" },
    lastActivityAt: T0 - 1_000,
  };
  const codexChild: AgentView = view({
    key: "codex-app:spawn-1",
    source: "codex-app",
    kind: "codex",
    id: "CS1",
    title: "Codex spawn helper",
    status: "active",
    parentKey: main.key,
    parentSource: "codex-spawn",
    nativeRole: "explorer",
    lastActivityAt: T0 - 1_000,
  });
  const claudeSub: AgentView = view({
    key: "claude-subagent:sess-idea:sub1",
    source: "claude-subagent",
    kind: "claude",
    id: "CL1",
    title: "Claude subagent helper",
    status: "active",
    parentKey: ideaThread.key,
    parentSource: "claude-subagent",
    lastActivityAt: T0 - 1_500,
  });
  const orphanClaudeSub: AgentView = view({
    key: "claude-subagent:gone:sub2",
    source: "claude-subagent",
    kind: "claude",
    id: "CL2",
    title: "Orphan Claude subagent",
    status: "done",
    parentKey: null,
    parentSource: null,
    lastActivityAt: T0 - 2_500,
  });
  const unlinkedDispatched: AgentView = {
    ...herdrView("w8:p9", "agy", "sess-dw-unlinked"),
    id: "DW_UNLINKED",
    title: "Unlinked dispatched worker",
    status: "idle",
    dispatch: { by: "server", at: T0 - 3_000, task: "Background check" },
    lastActivityAt: T0 - 500,
  };
  const normalLiveHerdr: AgentView = {
    ...herdrView("w2:p4", "codex", "sess-normal"),
    id: "NORM1",
    title: "Normal user herdr pane",
    role: "user-interface",
    lastActivityAt: T0 - 6_000,
  };
  const agyChild: AgentView = view({
    key: "agy-app:agy-child",
    source: "agy-app",
    kind: "agy",
    id: "AGY_C",
    title: "Agy child thread",
    status: "idle",
    parentKey: main.key,
    parentSource: "agy-parent",
    lastActivityAt: T0 - 8_000,
  });
  const agents = [
    main,
    ideaThread,
    orch,
    dispatchedWorking1,
    dispatchedWorking2,
    codexChild,
    claudeSub,
    orphanClaudeSub,
    unlinkedDispatched,
    normalLiveHerdr,
    agyChild,
  ];
  return {
    ws,
    idea1,
    main,
    ideaThread,
    orch,
    dispatchedWorking1,
    dispatchedWorking2,
    codexChild,
    claudeSub,
    orphanClaudeSub,
    unlinkedDispatched,
    normalLiveHerdr,
    agyChild,
    agents,
  };
}

describe("worker visibility: defaults and Show subagents reveal", () => {
  it("identifies a.dispatch workers and native subagents (codex-spawn, claude-subagent) as hidden helpers", () => {
    const f = makeFixture();
    expect(isNativeSubagent(f.codexChild)).toBe(true);
    expect(isNativeSubagent(f.claudeSub)).toBe(true);
    expect(isNativeSubagent(f.orphanClaudeSub)).toBe(true);
    expect(isNativeSubagent(f.agyChild)).toBe(false);
    expect(isNativeSubagent(f.dispatchedWorking1)).toBe(false);

    expect(isHiddenHelper(f.dispatchedWorking1)).toBe(true);
    expect(isHiddenHelper(f.unlinkedDispatched)).toBe(true);
    expect(isHiddenHelper(f.codexChild)).toBe(true);
    expect(isHiddenHelper(f.claudeSub)).toBe(true);
    expect(isHiddenHelper(f.orphanClaudeSub)).toBe(true);

    expect(isHiddenHelper(f.main)).toBe(false);
    expect(isHiddenHelper(f.ideaThread)).toBe(false);
    expect(isHiddenHelper(f.orch)).toBe(false);
    expect(isHiddenHelper(f.normalLiveHerdr)).toBe(false);
    expect(isHiddenHelper(f.agyChild)).toBe(false);
  });

  it("hides a.dispatch and native subagents by default in both Following and All sessions, and reveals them when toggled", () => {
    const f = makeFixture();

    const defaultVisible = filterVisibleHelpers(f.agents, false).map((a) => a.id);
    expect(defaultVisible).not.toContain(f.dispatchedWorking1.id);
    expect(defaultVisible).not.toContain(f.dispatchedWorking2.id);
    expect(defaultVisible).not.toContain(f.unlinkedDispatched.id);
    expect(defaultVisible).not.toContain(f.codexChild.id);
    expect(defaultVisible).not.toContain(f.claudeSub.id);
    expect(defaultVisible).not.toContain(f.orphanClaudeSub.id);
    expect(defaultVisible).toEqual(
      expect.arrayContaining([f.main.id, f.ideaThread.id, f.orch.id, f.normalLiveHerdr.id, f.agyChild.id]),
    );

    const revealed = filterVisibleHelpers(f.agents, true).map((a) => a.id);
    expect(revealed).toHaveLength(f.agents.length);

    // All sessions grouping: hidden by default, revealed when showHelpers=true.
    const allDefault = allSessionsGroups({
      agents: f.agents,
      workstreams: [f.ws],
      ideas: [f.idea1],
      query: "",
      showRecent: false,
      showHelpers: false,
      now: T0,
    });
    const defaultIds = allDefault.groups.flatMap((g) => g.agents.map((a) => a.id));
    expect(defaultIds).toEqual(expect.arrayContaining([f.main.id, f.ideaThread.id, f.orch.id, f.normalLiveHerdr.id, f.agyChild.id]));
    expect(defaultIds).not.toContain(f.dispatchedWorking1.id);
    expect(defaultIds).not.toContain(f.dispatchedWorking2.id);
    expect(defaultIds).not.toContain(f.unlinkedDispatched.id);
    expect(defaultIds).not.toContain(f.codexChild.id);
    expect(defaultIds).not.toContain(f.claudeSub.id);
    expect(defaultIds).not.toContain(f.orphanClaudeSub.id);

    const allRevealed = allSessionsGroups({
      agents: f.agents,
      workstreams: [f.ws],
      ideas: [f.idea1],
      query: "",
      showRecent: false,
      showHelpers: true,
      now: T0,
    });
    const revealedIds = allRevealed.groups.flatMap((g) => g.agents.map((a) => a.id));
    expect(revealedIds).toEqual(expect.arrayContaining(f.agents.map((a) => a.id)));
  });

  it("renders Following and expanded WorkstreamCard with helpers hidden by default and reveals them when showSubagents is true", () => {
    const f = makeFixture();
    const unlinkedChild: AgentView = view({
      key: "claude-subagent:sess-normal:sub",
      source: "claude-subagent",
      kind: "claude",
      id: "CL_NORM",
      title: "Normal thread subagent",
      status: "active",
      parentKey: f.normalLiveHerdr.key,
      parentSource: "claude-subagent",
      lastActivityAt: T0 - 500,
    });
    const all = [...f.agents, unlinkedChild];
    const baseProps = {
      agents: all,
      now: T0,
      query: "",
      missing: 0,
      unavailable: [],
      workstreams: [f.ws],
      actions: NOOP_ACTIONS,
      ideas: [f.idea1],
      rootFindings: {},
      flash: () => {},
      renderOpen: (a: AgentView) => createElement("button", { type: "button" }, `Open ${a.title}`),
      renderTimeline: () => null,
      renderWorker: (node: { agent: AgentView; children: unknown[] }) =>
        createElement("li", { key: node.agent.key }, node.agent.title),
    };

    const emptyPage = renderToStaticMarkup(createElement(Following, { ...baseProps, agents: [], workstreams: [] }));
    expect(emptyPage).toContain(">New workstream</button>");
    const unassigned = view({ id: "available", key: "codex-app:new", source: "codex-app", title: "My new chat" });
    const created = { ...f.ws, id: "empty", name: "New project", mainId: null, orchestratorId: null, threadIds: [] };
    const pageWithNewChat = renderToStaticMarkup(createElement(Following, {
      ...baseProps, agents: [...all, unassigned], workstreams: [f.ws, created],
    }));
    const picker = pageWithNewChat.match(/<select[^>]*aria-label="Attach Main chat to New project"[^>]*>(.*?)<\/select>/s)?.[1];
    expect(picker).toContain("My new chat");
    expect(picker).not.toContain(f.main.title);

    const htmlDefault = renderToStaticMarkup(createElement(Following, { ...baseProps, showSubagents: false }));
    expect(htmlDefault).toContain("Show subagents");
    expect(htmlDefault).toContain("Normal user herdr pane");
    expect(htmlDefault).not.toContain("Normal thread subagent");
    expect(htmlDefault).not.toContain("Dispatched worker 1");
    expect(htmlDefault).not.toContain("Codex spawn helper");
    expect(htmlDefault).not.toContain("Unlinked dispatched worker");

    const htmlRevealed = renderToStaticMarkup(createElement(Following, { ...baseProps, showSubagents: true }));
    expect(htmlRevealed).toContain("Normal thread subagent");
    // Even when revealed, helpers are never suggested in "Threads in no workstream" / WorkstreamPicker.
    expect(htmlRevealed).not.toContain("Unlinked dispatched worker");

    // Expanded WorkstreamCard hides dispatched workers & native subagents by default, reveals when toggled.
    const cardDefault = renderToStaticMarkup(
      createElement(WorkstreamCard, {
        ...baseProps,
        ws: f.ws,
        roots: buildForest(filterVisibleHelpers(all, false)),
        expanded: true,
        onToggle: () => {},
        expandedParents: new Set<string>(),
        showAllSubagents: false,
        onToggleParent: () => {},
      }),
    );
    expect(cardDefault).toContain("Main Codex thread");
    expect(cardDefault).toContain("Orchestrator");
    expect(cardDefault).not.toContain("Dispatched worker 1");
    expect(cardDefault).not.toContain("Codex spawn helper");
    expect(cardDefault).not.toContain("Claude subagent helper");

    const cardRevealed = renderToStaticMarkup(
      createElement(WorkstreamCard, {
        ...baseProps,
        ws: f.ws,
        roots: buildForest(filterVisibleHelpers(all, true)),
        expanded: true,
        onToggle: () => {},
        expandedParents: new Set<string>(),
        showAllSubagents: true,
        onToggleParent: () => {},
      }),
    );
    expect(cardRevealed).toContain("Dispatched worker 1");
    expect(cardRevealed).toContain("Codex spawn helper");
    expect(cardRevealed).toContain("Claude subagent helper");
  });
});

describe("worker visibility: picker exclusion and server addThread contract", () => {
  it("never offers dispatched workers or native subagents in Set idea agent, Change Main, or suggestions even when revealed", () => {
    const f = makeFixture();
    const revealedAgents: AgentView[] = [
      ...f.agents,
      {
        ...herdrView("w8:p10", "codex", "sess-dw-ui"),
        id: "DW_UI",
        title: "Dispatched with UI role",
        role: "user-interface",
        dispatch: { by: "server", at: T0 },
        lastActivityAt: T0,
      },
      view({
        key: "codex-app:spawn-ui",
        source: "codex-app",
        kind: "codex",
        id: "CS_UI",
        title: "Codex spawn with UI role",
        role: "user-interface",
        parentKey: f.main.key,
        parentSource: "codex-spawn",
        lastActivityAt: T0,
      }),
    ];

    const forIdea = eligibleThreadCandidates(f.idea1.id, null, f.ws, revealedAgents);
    const forMain = eligibleThreadCandidates(null, f.main.id, f.ws, revealedAgents);
    for (const list of [forIdea, forMain]) {
      const ids = list.map((a) => a.id);
      expect(ids).toContain(f.normalLiveHerdr.id);
      expect(ids).not.toContain(f.dispatchedWorking1.id);
      expect(ids).not.toContain(f.dispatchedWorking2.id);
      expect(ids).not.toContain(f.unlinkedDispatched.id);
      expect(ids).not.toContain("DW_UI");
      expect(ids).not.toContain(f.codexChild.id);
      expect(ids).not.toContain("CS_UI");
      expect(ids).not.toContain(f.claudeSub.id);
      expect(ids).not.toContain(f.orphanClaudeSub.id);
    }

    const suggestedIds = suggestions(revealedAgents).map((a) => a.id);
    expect(suggestedIds).toContain(f.normalLiveHerdr.id);
    expect(suggestedIds).not.toContain("DW_UI");
    expect(suggestedIds).not.toContain("CS_UI");
    expect(suggestedIds).not.toContain(f.unlinkedDispatched.id);

    // IdeaMap does not treat a dispatched worker assigned to an idea as the idea's thread.
    const mapHtml = renderToStaticMarkup(
      createElement(IdeaMap, {
        ws: f.ws,
        ideas: [makeIdea("IDEA_ONLY_WORKER", f.ws.id, "Worker-only idea")],
        rootFinding: null,
        members: [],
        allAgents: [
          f.main,
          f.orch,
          { ...f.dispatchedWorking1, ideaId: "IDEA_ONLY_WORKER", role: "unassigned" },
        ],
        workstreams: [f.ws],
        now: T0,
        flash: () => {},
        renderOpen: (a) => createElement("button", { type: "button" }, a.title),
      }),
    );
    expect(mapHtml).toContain("no thread yet");
    expect(mapHtml).not.toContain("Dispatched worker 1");
  });

  it("enforces the shared Registry dispatch_workers contract and rejects addThread with 409", () => {
    const reg = new Registry(":memory:");
    const mainV = herdrView("w1:p1", "claude", "sess-main");
    const workerV = herdrView("w8:p1", "codex", "sess-worker");
    const rows = reg.reconcile([mainV, workerV], T0, true);
    const mainId = rows.get(mainV.key)!.id;
    const workerId = rows.get(workerV.key)!.id;
    const ws = reg.createWorkstream("Dispatch WS", mainId, T0);

    const row = reg.markDispatched(workerId, ws.id, "builder", "Build UI", T0);
    expect(row).toMatchObject({
      agent_id: workerId,
      workstream_id: ws.id,
      label: "builder",
      task: "Build UI",
      started_at: T0,
      last_task_at: T0,
      closed_at: null,
    });
    expect(reg.dispatchedWorkers(ws.id)).toHaveLength(1);

    const [appliedMain, appliedWorker] = applyRegistry([mainV, workerV], rows, reg);
    expect(appliedMain!.dispatch).toBeUndefined();
    expect(appliedWorker!.dispatch).toEqual({ by: "server", at: T0, task: "Build UI" });

    try {
      reg.addThread(ws.id, workerId, T0 + 10);
      expect.unreachable("addThread must reject dispatched workers");
    } catch (err) {
      expect(err).toBeInstanceOf(RegistryError);
      expect((err as RegistryError).status).toBe(409);
      expect((err as RegistryError).message).toBe("a dispatched worker cannot be Main or an idea's thread");
    }

    reg.closeDispatched(workerId, T0 + 50);
    expect(reg.dispatchedWorkers(ws.id)).toEqual([]);
    const [, afterClose] = applyRegistry([mainV, workerV], rows, reg);
    expect(afterClose!.dispatch).toBeUndefined();
  });
});

describe("worker visibility: compact status line, counts, and read-only worker list", () => {
  it("formats compact worker counts, omits unavailable queue counts, and never conflates inbox queued count", () => {
    const f = makeFixture();
    // Main has queued=4 (inbox count), and dispatchedWorking1 gets queued=3 (also inbox count): must NEVER appear as dispatch queue!
    const agentsWithInbox = f.agents.map((a) =>
      a.id === f.dispatchedWorking1.id ? { ...a, queued: 3 } : a,
    );
    const places = placeIndex(agentsWithInbox, [f.ws], [f.idea1]);

    const withoutBacklog = workstreamWorkerStatus(f.ws.id, agentsWithInbox, places);
    expect(withoutBacklog.working).toBe(2);
    expect(withoutBacklog.queued).toBeNull();
    expect(withoutBacklog.text).toBe("2 working");

    const withBacklog = workstreamWorkerStatus(f.ws.id, agentsWithInbox, places, 1);
    expect(withBacklog.queued).toBe(1);
    expect(withBacklog.text).toBe("2 working, 1 queued");

    const emptyWs: WorkstreamView = { id: "W_EMPTY", name: "Empty", mainId: null, threadIds: [] };
    const emptyPlaces = placeIndex(agentsWithInbox, [f.ws, emptyWs], [f.idea1]);
    expect(workstreamWorkerStatus(emptyWs.id, agentsWithInbox, emptyPlaces).text).toBe("No workers");
  });

  it("renders ONE compact worker status line per workstream and a strictly read-only worker list", () => {
    const f = makeFixture();
    const html = renderToStaticMarkup(
      createElement(Following, {
        agents: f.agents,
        now: T0,
        query: "",
        missing: 0,
        unavailable: [],
        workstreams: [f.ws],
        actions: NOOP_ACTIONS,
        ideas: [f.idea1],
        rootFindings: {},
        flash: () => {},
        showSubagents: false,
        dispatchQueued: { [f.ws.id]: 1 },
        renderOpen: (a) => createElement("button", { type: "button" }, a.title),
        renderTimeline: () => null,
        renderWorker: (node) => createElement("li", { key: node.agent.key }, node.agent.title),
      }),
    );

    // Exactly one compact worker status line button on the workstream card.
    const matches = html.match(/class="worker-status-line/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(html).toContain("2 working, 1 queued");
    // Desktop inbox count on Main stays as "4 messages waiting", never conflated into dispatch backlog.
    expect(html).toContain("4 messages waiting");

    // Read-only worker list rendering contains worker details without interactive inputs or action buttons.
    const places = placeIndex(f.agents, [f.ws], [f.idea1]);
    const status = workstreamWorkerStatus(f.ws.id, f.agents, places, 1);
    const listHtml = renderToStaticMarkup(
      createElement(WorkstreamWorkerList, {
        workers: status.workers,
        ideas: [f.idea1],
        now: T0,
      }),
    );
    expect(listHtml).toContain("Workers (2)");
    expect(listHtml).toContain("Read-only");
    expect(listHtml).toContain("Dispatched worker 1");
    expect(listHtml).toContain("builder");
    expect(listHtml).toContain("w8:p1");
    expect(listHtml).not.toMatch(/<(input|select|textarea|button)\b/);
  });
});

describe("worker visibility: blocked dispatched worker page banner", () => {
  it("surfaces blocked dispatched workers even when hidden, with Go to pane targeting the worker pane", () => {
    const f = makeFixture();
    const blockedPlaced: AgentView = {
      ...f.dispatchedWorking1,
      status: "blocked",
      herdr: { ...f.dispatchedWorking1.herdr!, paneId: "w8:p3" },
    };
    const blockedUnlinked: AgentView = {
      ...f.unlinkedDispatched,
      status: "blocked",
      herdr: { ...f.unlinkedDispatched.herdr!, paneId: "w8:p9" },
    };
    const agents = f.agents.map((a) =>
      a.id === blockedPlaced.id ? blockedPlaced : a.id === blockedUnlinked.id ? blockedUnlinked : a,
    );

    // Workers remain hidden from Following/All sessions by default.
    expect(filterVisibleHelpers(agents, false).map((a) => a.id)).not.toContain(blockedPlaced.id);
    expect(filterVisibleHelpers(agents, false).map((a) => a.id)).not.toContain(blockedUnlinked.id);

    const places = placeIndex(agents, [f.ws], [f.idea1]);
    // Placed blocked worker surfaces via Alerts with Go to pane pointing at its pane.
    const alerts = alertLines(agents, [f.ws], places);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.agent?.id).toBe(blockedPlaced.id);
    expect(alerts[0]!.text).toContain("w8:p3");
    expect(alerts[0]!.text).toContain("builder");

    const alertsHtml = renderToStaticMarkup(
      createElement(Alerts, { agents, workstreams: [f.ws], places, flash: () => {} }),
    );
    expect(alertsHtml).toContain("Go to pane");
    expect(alertsHtml).toContain("w8:p3");

    // Unlinked blocked dispatched worker also surfaces via BlockedDispatchAlerts with Go to pane.
    const extra = extraBlockedDispatchAlerts(agents, places);
    expect(extra.map((a) => a.id)).toEqual([blockedUnlinked.id]);
    const extraHtml = renderToStaticMarkup(
      createElement(BlockedDispatchAlerts, { agents, places, flash: () => {} }),
    );
    expect(extraHtml).toContain("Go to pane");
    expect(extraHtml).toContain("w8:p9");

    // Existing focus-pane target resolution opens the exact herdr pane for both workers.
    const byKey = new Map(agents.map((a) => [a.key, a]));
    expect(openTarget(blockedPlaced, byKey)).toEqual({ kind: "herdr", paneId: "w8:p3" });
    expect(openTarget(blockedUnlinked, byKey)).toEqual({ kind: "herdr", paneId: "w8:p9" });
  });
});

describe("worker visibility: normal thread regressions", () => {
  it("preserves workerSummary, partitionSubagents, dropSuperseded, isCurrent, and normal picker candidates", () => {
    const agents = [
      view({ key: "ui", role: "user-interface" }),
      { ...herdrView("w1:p1", "codex"), parentKey: "ui", status: "working" as const },
      { ...herdrView("w1:p2", "claude"), parentKey: "ui", status: "blocked" as const },
      view({ key: "codex-app:c", source: "codex-app", parentKey: "ui", status: "active" }),
      view({ key: "agy-app:a", source: "agy-app", parentKey: "ui", status: "working" }),
    ];
    const [root] = buildForest(agents);
    expect(workerSummary(root!)).toEqual({ working: 2, needsInput: 1, seenRecently: 1, total: 4 });

    const parent = view({ key: "p", id: "p", status: "idle" });
    const declaredChild = view({ key: "w", id: "w", status: "idle", parentKey: "p", parentSource: "declared" });
    const workingSub = view({ key: "s1", id: "s1", status: "working", parentKey: "p", parentSource: "codex-spawn" });
    const doneSub = view({ key: "s2", id: "s2", status: "done", parentKey: "p", parentSource: "claude-subagent" });
    const [foldRoot] = buildForest([parent, declaredChild, workingSub, doneSub]);
    const part = partitionSubagents(foldRoot!);
    expect(part.visible.map((n) => n.agent.key)).toEqual(["s1", "w"]);
    expect(part.folded.map((n) => n.agent.key)).toEqual(["s2"]);

    expect(isCurrent(view({ key: "recent-app", lastActivityAt: T0 - NOT_LINKED_RECENT_MS + 100 }), T0)).toBe(true);
    expect(isCurrent(view({ key: "old-app", lastActivityAt: T0 - NOT_LINKED_RECENT_MS - 100 }), T0)).toBe(false);

    const live = { ...herdrView("w6:p1", "claude"), parentKey: "ui" };
    const stoppedOld = view({
      key: "stopped-old",
      source: "herdr",
      status: "stopped",
      parentKey: "ui",
      stopped: { paneId: "w6:p1", agentSession: null, stoppedAt: 1 },
    });
    expect(dropSuperseded([live, stoppedOld]).map((a) => a.key)).toEqual([live.key]);
  });
});
