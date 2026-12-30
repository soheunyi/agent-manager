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
import { chatOf, IdeaInspector } from "../web/src/IdeaMap.tsx";
import { chatOptions } from "../web/src/overview/ideaChat.ts";
import { activeRows, needsOf, strayNeeds, type World } from "../web/src/overview/model.ts";
import { NeedDock, type NeedActions } from "../web/src/overview/NeedDock.tsx";
import { OverviewShell } from "../web/src/overview/OverviewShell.tsx";
import { sessionGroups } from "../web/src/overview/sessions.ts";
import { SessionSheet } from "../web/src/overview/SessionSheet.tsx";
import { streamRow } from "../web/src/overview/streams.ts";
import { eligibleThreadCandidates } from "../web/src/threadCandidates.ts";
import { herdrView, view } from "./helpers.ts";

const T0 = 1_800_000_000_000;

const worldOf = (agents: AgentView[], workstreams: WorkstreamView[], ideas: IdeaView[]): World =>
  ({ agents, workstreams, ideas, places: placeIndex(agents, workstreams, ideas), held: [], now: T0 });

/** The rows of All sessions. `helpers` is the view "Subagents". */
const sessionRows = (world: World, helpers: boolean) =>
  sessionGroups({ generatedAt: T0, agents: world.agents, health: [] }, world, helpers).flatMap((g) => g.rows).filter((r) => r.helper === helpers);

const page = (world: World, section: "workstreams" | "sessions"): string => renderToStaticMarkup(createElement(OverviewShell, {
  snapshot: { generatedAt: T0, agents: world.agents, workstreams: world.workstreams, ideas: world.ideas, health: [] },
  places: world.places, now: T0, lost: false, section, onSection: () => {}, flash: () => {}, renderOpen: () => null, children: null,
}));

const sheetOf = (agent: AgentView, world: World): string =>
  renderToStaticMarkup(createElement(SessionSheet, { agent, world, projects: world.workstreams, flash: () => {}, onClose: () => {} }));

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
    coordinatorId: "O1",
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
    title: "Coordinator",
    role: "coordinator",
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

  it("hides a.dispatch and native subagents by default in the shared helper filter and All sessions groups, and reveals them when toggled", () => {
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

  it("lists native subagents in All sessions only when asked, and never offers a helper as a chat", () => {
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
    const world = worldOf(all, [f.ws], [f.idea1]);

    expect(page(worldOf([], [], []), "workstreams")).toContain("Start a project");
    expect(page(world, "workstreams")).toContain('aria-label="New project"');
    const unassigned = view({ id: "available", key: "codex-app:new", source: "codex-app", title: "My new chat" });
    const created = { ...f.ws, id: "empty", name: "New project", mainId: null, coordinatorId: null, threadIds: [] };
    const details = renderToStaticMarkup(createElement(IdeaInspector, {
      nodeId: created.id, ws: created, ideas: [], members: [], allAgents: [...all, unassigned], workstreams: [f.ws, created],
      rootFinding: null, now: T0, flash: () => {}, renderOpen: () => null,
    }));
    const picker = details.match(/<select[^>]*aria-label="Change Main"[^>]*>(.*?)<\/select>/s)?.[1];
    expect(picker).toContain("My new chat");
    expect(picker).not.toContain(f.main.title);

    const htmlDefault = page(world, "sessions");
    expect(htmlDefault).toContain("Subagents");
    expect(htmlDefault).toContain("Normal user herdr pane");
    expect(htmlDefault).not.toContain("Normal thread subagent");
    expect(htmlDefault).not.toContain("Codex spawn helper");
    expect(htmlDefault).not.toContain("Claude subagent helper");
    const byDefault = sessionRows(world, false).map((r) => r.agent?.id);
    expect(byDefault).toEqual(expect.arrayContaining([f.main.id, f.orch.id, f.normalLiveHerdr.id]));
    // A worker has a task of its own, so it stands in its project by that task.
    expect(sessionRows(world, false).find((r) => r.agent?.id === f.dispatchedWorking1.id)).toMatchObject({ title: "Implement UI", place: "Visibility" });

    const titles = sessionRows(world, true).map((r) => r.title);
    expect(titles).toContain("Normal thread subagent");
    expect(titles).toContain("Codex spawn helper");
    expect(titles).toContain("Claude subagent helper");
    expect(titles).toContain("Orphan Claude subagent");

    // Nobody can choose a helper or a worker as the chat of an agent.
    const offered = chatOptions(f.idea1.id, null, f.ws, world).map((o) => o.agent.id);
    expect(offered).toContain(f.normalLiveHerdr.id);
    for (const helper of [f.dispatchedWorking1, f.unlinkedDispatched, f.codexChild, f.claudeSub, unlinkedChild]) expect(offered).not.toContain(helper.id);

    // The project's own page shows who works there, without the helpers that an app starts for itself.
    const active = activeRows(f.ws, world).map((r) => r.agent.id);
    expect(active).toEqual(expect.arrayContaining([f.dispatchedWorking1.id, f.dispatchedWorking2.id]));
    expect(active).not.toContain(f.codexChild.id);
    expect(active).not.toContain(f.claudeSub.id);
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

    // A dispatched worker assigned to an agent is not taken for the agent's connected chat.
    const only = makeIdea("IDEA_ONLY_WORKER", f.ws.id, "Worker-only idea");
    const members = [f.main, f.orch, { ...f.dispatchedWorking1, ideaId: only.id, role: "unassigned" as const }];
    expect(chatOf(only.id, f.ws, members)).toBeNull();
    const details = renderToStaticMarkup(createElement(IdeaInspector, {
      nodeId: only.id, ws: f.ws, ideas: [only], rootFinding: null, members: [], allAgents: members, workstreams: [f.ws],
      now: T0, flash: () => {}, renderOpen: (a) => createElement("button", { type: "button" }, a.title),
    }));
    expect(details).toContain("Set connected chat…");
    expect(details).not.toContain("Dispatched worker 1");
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

  it("counts the workers once per project, and lists them without anything to change", () => {
    const f = makeFixture();
    const world = worldOf(f.agents, [f.ws], [f.idea1]);
    // Main holds 4 messages in its inbox. They are never counted as work.
    expect(streamRow(f.ws, world, null, null)).toMatchObject({ mark: "work", note: "2 working" });
    const html = page(world, "workstreams");
    expect(html.match(/2 working/g)).toHaveLength(1);

    const list = html.match(/<div class="ov-running".*?<\/div>/s)?.[0];
    expect(list).toContain('aria-label="Working now"');
    expect(list).toContain("Dispatched worker 1");
    expect(list).toContain("for Visibility");
    expect(list).toContain("Dispatched worker 2");
    expect(list).not.toMatch(/<(input|select|textarea)\b/);
    // Its role and pane are in its sheet.
    expect(sheetOf(f.dispatchedWorking1, world)).toContain("Codex · herdr · pane w8:p1 · builder");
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

    // Workers are helpers, which the pickers leave out.
    expect(filterVisibleHelpers(agents, false).map((a) => a.id)).not.toContain(blockedPlaced.id);
    expect(filterVisibleHelpers(agents, false).map((a) => a.id)).not.toContain(blockedUnlinked.id);

    const places = placeIndex(agents, [f.ws], [f.idea1]);
    const world = worldOf(agents, [f.ws], [f.idea1]);
    const dock = (needs: ReturnType<typeof needsOf>) =>
      renderToStaticMarkup(createElement(NeedDock, { needs, notices: [], act: {} as NeedActions, inIdea: false, room: 3 }));
    // The placed worker waits in its project, with a way to its pane.
    const placed = needsOf(f.ws, world);
    expect(placed.map((n) => n.id)).toEqual([`agent:${blockedPlaced.key}`]);
    expect(dock(placed)).toContain("Worker stopped for permission");
    expect(dock(placed)).toContain("Implement UI");
    expect(dock(placed)).toContain("Go to pane");
    expect(sheetOf(blockedPlaced, world)).toContain("pane w8:p3 · builder");

    // The unlinked one belongs to no project, so every project shows it.
    const extra = extraBlockedDispatchAlerts(agents, places);
    expect(extra.map((a) => a.id)).toEqual([blockedUnlinked.id]);
    const stray = strayNeeds(world);
    expect(stray.map((n) => n.id)).toEqual([`agent:${blockedUnlinked.key}`]);
    expect(dock(stray)).toContain("Go to pane");
    expect(sheetOf(blockedUnlinked, world)).toContain("pane w8:p9");

    // Existing focus-pane target resolution opens the exact herdr pane for both workers.
    const byKey = new Map(agents.map((a) => [a.key, a]));
    expect(openTarget(blockedPlaced, byKey)).toEqual({ kind: "herdr", paneId: "w8:p3" });
    expect(openTarget(blockedUnlinked, byKey)).toEqual({ kind: "herdr", paneId: "w8:p9" });
  });
});

describe("worker visibility: normal thread regressions", () => {
  it("preserves workerSummary, the rows of a chat's helpers, dropSuperseded, isCurrent, and normal picker candidates", () => {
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
    const workingSub = view({ key: "s1", id: "s1", source: "herdr", status: "working", parentKey: "p", parentSource: "codex-spawn" });
    const doneSub = view({ key: "s2", id: "s2", status: "done", parentKey: "p", parentSource: "claude-subagent" });
    const world = worldOf([parent, declaredChild, workingSub, doneSub], [], []);
    expect(sessionRows(world, false).map((r) => r.key).sort()).toEqual(["p", "w"]);
    expect(sessionRows(world, true).map((r) => [r.key, r.state === "work"])).toEqual([["s1", true], ["s2", false]]);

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
