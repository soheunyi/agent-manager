// Deterministic synthetic fixture datasets for the M1a fixture-only preview.
// Contains zero personal data, zero real home paths, and zero real tokens.

import {
  BOARD_PRESET_ROLES,
  type AgentView,
  type BoardMessageView,
  type BoardReadView,
  type BoardSeatView,
  type BoardTopicDetailView,
  type BoardTopicView,
  type FindingView,
  type IdeaDetail,
  type IdeaView,
  type MessageView,
  type PeerEdgeCursorView,
  type PeerExchangeView,
  type ProviderUsage,
  type Snapshot,
  type TodoView,
  type TranscriptMessageView,
  type WorkstreamView,
} from "../../../shared/types.ts";
import type { TimelineResponse } from "../../../shared/timeline.ts";

export interface FixtureDataset {
  name: string;
  snapshot: Snapshot;
  details: Record<string, IdeaDetail>;
  findings: Record<string, FindingView[]>;
  messages: Record<string, MessageView[]>;
  outputs: Record<string, string>;
  timeline: TimelineResponse;
  boards: Record<string, BoardReadView>;
  boardTopics: Record<string, BoardTopicDetailView>;
  todos?: TodoView[];
  transcripts?: TranscriptMessageView[];
  readCursors?: Record<string, { humanSeenNew: boolean; humanSeenSeq: number }>;
  peerExchanges?: PeerExchangeView[];
  peerEdgeCursors?: PeerEdgeCursorView[];
}

const BASE_TIME = Date.UTC(2026, 11, 5, 16, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

function baseAgent(partial: Partial<AgentView> & Pick<AgentView, "id" | "key" | "source" | "kind" | "title" | "status">): AgentView {
  return {
    projects: ["/workspace/demo-repo"],
    lastActivityAt: BASE_TIME - 4 * MIN,
    firstSeenAt: BASE_TIME - 2 * HOUR,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...partial,
  };
}

function buildWide30Ideas(wsId: string): IdeaView[] {
  const ideas: IdeaView[] = [];
  const branchNames = [
    "Data Ingestion Pipeline",
    "Layout Engine Tuning",
    "Keyboard Navigation Matrix",
    "Snapshot Diff Stability",
    "Narrow Screen Ergonomics",
  ];
  for (let b = 0; b < branchNames.length; b++) {
    const branchId = `idea-w30-b${b + 1}`;
    ideas.push({
      id: branchId,
      workstreamId: wsId,
      parentId: null,
      name: branchNames[b]!,
      description: `Synthetic branch ${b + 1} for 30-leaf map verification.`,
      status: b === 0 ? "active" : "open",
      pending: null,
      latestFinding:
        b === 0
          ? { text: "All six ingestion leaves verified under synthetic load.", at: BASE_TIME - 18 * MIN, by: "ag-w30-orch" }
          : null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    });
    for (let l = 0; l < 6; l++) {
      const leafId = `idea-w30-b${b + 1}-l${l + 1}`;
      ideas.push({
        id: leafId,
        workstreamId: wsId,
        parentId: branchId,
        name: `Leaf ${b + 1}.${l + 1}: Check case ${b * 6 + l + 1}`,
        description: `Synthetic leaf node ${b * 6 + l + 1} of 30.`,
        status: l === 0 ? "active" : "open",
        pending: b === 4 && l === 5 ? "new" : null,
        latestFinding: null,
        rationale: b === 4 && l === 5 ? "Proposed to verify mobile inspector scrolling at the 30th leaf." : null,
        pendingReason: null,
        proposedBy: b === 4 && l === 5 ? "ag-w30-orch" : null,
        proposedAt: b === 4 && l === 5 ? BASE_TIME - 12 * MIN : null,
        hasPlan: b === 4 && l === 5,
      });
    }
  }
  return ideas;
}

export function buildDefaultM1aDataset(name = "default"): FixtureDataset {
  const wsOrdinary: WorkstreamView = {
    id: "ws-ordinary",
    name: "Atlas Shell Workspace",
    mainId: "ag-ord-main",
    threadIds: ["ag-ord-main", "ag-ord-idea-ui"],
    coordinatorId: "ag-ord-orch",
  };
  const wsPending: WorkstreamView = {
    id: "ws-pending",
    name: "Pending Approvals Queue",
    mainId: "ag-pend-main",
    threadIds: ["ag-pend-main"],
    coordinatorId: "ag-pend-orch",
  };
  const wsDoneDesc: WorkstreamView = {
    id: "ws-done-desc",
    name: "Done Parent With Open Child",
    mainId: "ag-dd-main",
    threadIds: ["ag-dd-main"],
    coordinatorId: "ag-dd-orch",
  };
  const wsWide30: WorkstreamView = {
    id: "ws-wide-30",
    name: "Wide 30-Leaf Stress Map",
    mainId: "ag-w30-main",
    threadIds: ["ag-w30-main"],
    coordinatorId: "ag-w30-orch",
  };

  const agents: AgentView[] = [
    // Workstream 1: Ordinary (Main, linked idea thread, coordinator, working worker, blocked worker, advisor seats)
    baseAgent({
      id: "ag-ord-main",
      key: "agy-app:fixture-ord-main",
      session: { product: "agy-app", id: "fixture-ord-main" },
      location: { kind: "app", source: "agy-app" },
      source: "agy-app",
      kind: "agy",
      title: "Atlas Shell Main Chat",
      status: "idle",
      lastActivityAt: BASE_TIME - 3 * MIN,
      task: { text: "Coordinate M1a 3-column shell preview", at: BASE_TIME - 10 * MIN, by: "ag-ord-main" },
      app: { id: "fixture-ord-main", model: "gemini-4-neon-high" },
    }),
    baseAgent({
      id: "ag-ord-idea-ui",
      key: "claude-app:local_fixture_ui",
      session: { product: "claude-app", id: "local_fixture_ui" },
      location: { kind: "app", source: "claude-app" },
      source: "claude-app",
      kind: "claude",
      title: "Responsive Inspector Design",
      status: "active",
      ideaId: "idea-ord-inspector",
      queued: 2,
      lastActivityAt: BASE_TIME - 2 * MIN,
      task: { text: "Verify ResizeObserver docked/overlay/sheet states", at: BASE_TIME - 8 * MIN, by: "ag-ord-idea-ui" },
      app: { id: "local_fixture_ui", model: "claude-opus-5-5", cliSessionId: "cli-fixture-ui" },
    }),
    baseAgent({
      id: "ag-ord-orch",
      key: "codex:fixture-ord-orch",
      session: { product: "codex", id: "fixture-ord-orch" },
      location: { kind: "herdr", paneId: "w1:p1" },
      source: "herdr",
      kind: "codex",
      title: "Atlas Shell Coordinator",
      status: "idle",
      role: "coordinator",
      herdr: {
        paneId: "w1:p1",
        workspaceId: "w1",
        tabId: "w1:t1",
        name: "orch-atlas",
        focused: false,
        agentSession: "fixture-ord-orch",
      },
    }),
    baseAgent({
      id: "ag-ord-worker-1",
      key: "codex:fixture-ord-w1",
      session: { product: "codex", id: "fixture-ord-w1" },
      location: { kind: "herdr", paneId: "w1:p2" },
      source: "herdr",
      kind: "codex",
      title: "wrk-layout-audit",
      status: "working",
      role: "executor",
      ideaId: "idea-ord-inspector",
      ideaLabel: "layout-auditor",
      task: { text: "Measure 360px and 900px overflow bounds", at: BASE_TIME - 5 * MIN, by: "ag-ord-worker-1" },
      dispatch: { by: "server", at: BASE_TIME - 14 * MIN, task: "Audit responsive breakpoints" },
      herdr: {
        paneId: "w1:p2",
        workspaceId: "w1",
        tabId: "w1:t2",
        name: "wrk-layout-audit",
        focused: false,
        agentSession: "fixture-ord-w1",
      },
    }),
    baseAgent({
      id: "ag-ord-worker-2",
      key: "claude:fixture-ord-w2",
      session: { product: "claude", id: "fixture-ord-w2" },
      location: { kind: "herdr", paneId: "w1:p3" },
      source: "herdr",
      kind: "claude",
      title: "wrk-accessibility-check",
      status: "blocked",
      role: "executor",
      ideaId: "idea-ord-rail",
      ideaLabel: "a11y-reviewer",
      task: { text: "Awaiting synthetic command approval in fixture", at: BASE_TIME - 1 * MIN, by: "ag-ord-worker-2" },
      dispatch: { by: "server", at: BASE_TIME - 12 * MIN, task: "Verify keyboard focus order" },
      herdr: {
        paneId: "w1:p3",
        workspaceId: "w1",
        tabId: "w1:t2",
        name: "wrk-accessibility-check",
        focused: false,
        agentSession: "fixture-ord-w2",
      },
    }),
    baseAgent({
      id: "ag-ord-adv-1",
      key: "claude:fixture-adv-skeptic",
      session: { product: "claude", id: "fixture-adv-skeptic" },
      location: { kind: "herdr", paneId: "w1:p9" },
      source: "herdr",
      kind: "claude",
      title: "Skeptic Advisor",
      status: "idle",
      herdr: {
        paneId: "w1:p9",
        workspaceId: "w1",
        tabId: "w1:t3",
        name: "adv-skeptic",
        focused: false,
        agentSession: "fixture-adv-skeptic",
      },
    }),

    // Workstream 2: Pending Approvals
    baseAgent({
      id: "ag-pend-main",
      key: "claude-app:local_fixture_pend",
      session: { product: "claude-app", id: "local_fixture_pend" },
      location: { kind: "app", source: "claude-app" },
      source: "claude-app",
      kind: "claude",
      title: "Approvals Main Thread",
      status: "active",
      lastActivityAt: BASE_TIME - 6 * MIN,
      app: { id: "local_fixture_pend", model: "claude-sonnet-4-6" },
    }),
    baseAgent({
      id: "ag-pend-orch",
      key: "codex:fixture-pend-orch",
      session: { product: "codex", id: "fixture-pend-orch" },
      location: { kind: "herdr", paneId: "w2:p1" },
      source: "herdr",
      kind: "codex",
      title: "Approvals Coordinator",
      status: "idle",
      role: "coordinator",
      herdr: {
        paneId: "w2:p1",
        workspaceId: "w2",
        tabId: "w2:t1",
        name: "orch-approvals",
        focused: false,
        agentSession: "fixture-pend-orch",
      },
    }),

    // Workstream 3: Done parent with open descendant
    baseAgent({
      id: "ag-dd-main",
      key: "codex-app:fixture-dd-main",
      session: { product: "codex-app", id: "fixture-dd-main" },
      location: { kind: "app", source: "codex-app" },
      source: "codex-app",
      kind: "codex",
      title: "Lineage Follow-ups Main",
      status: "active",
      lastActivityAt: BASE_TIME - 11 * MIN,
      app: { id: "fixture-dd-main", model: "gpt-6.2-astra" },
    }),
    baseAgent({
      id: "ag-dd-orch",
      key: "codex:fixture-dd-orch",
      session: { product: "codex", id: "fixture-dd-orch" },
      location: { kind: "herdr", paneId: "w3:p1" },
      source: "herdr",
      kind: "codex",
      title: "Lineage Coordinator",
      status: "idle",
      role: "coordinator",
      herdr: {
        paneId: "w3:p1",
        workspaceId: "w3",
        tabId: "w3:t1",
        name: "orch-lineage",
        focused: false,
        agentSession: "fixture-dd-orch",
      },
    }),

    // Workstream 4: 30-leaf stress map
    baseAgent({
      id: "ag-w30-main",
      key: "agy-app:fixture-w30-main",
      session: { product: "agy-app", id: "fixture-w30-main" },
      location: { kind: "app", source: "agy-app" },
      source: "agy-app",
      kind: "agy",
      title: "30-Leaf Stress Main",
      status: "idle",
      lastActivityAt: BASE_TIME - 15 * MIN,
      app: { id: "fixture-w30-main", model: "gemini-4-neon-high" },
    }),
    baseAgent({
      id: "ag-w30-orch",
      key: "codex:fixture-w30-orch",
      session: { product: "codex", id: "fixture-w30-orch" },
      location: { kind: "herdr", paneId: "w4:p1" },
      source: "herdr",
      kind: "codex",
      title: "Stress Map Coordinator",
      status: "idle",
      role: "coordinator",
      herdr: {
        paneId: "w4:p1",
        workspaceId: "w4",
        tabId: "w4:t1",
        name: "orch-w30",
        focused: false,
        agentSession: "fixture-w30-orch",
      },
    }),

    // Unlinked session for "Not linked" & thread picker
    baseAgent({
      id: "ag-unlinked-1",
      key: "codex-app:fixture-unlinked-1",
      session: { product: "codex-app", id: "fixture-unlinked-1" },
      location: { kind: "app", source: "codex-app" },
      source: "codex-app",
      kind: "codex",
      title: "Unlinked Scratchpad Thread",
      status: "active",
      lastActivityAt: BASE_TIME - 7 * MIN,
      projects: ["/workspace/scratch"],
      app: { id: "fixture-unlinked-1", model: "gpt-6.2-sol" },
    }),
  ];

  const ideas: IdeaView[] = [
    // Ordinary workstream ideas
    {
      id: "idea-ord-inspector",
      workstreamId: wsOrdinary.id,
      parentId: null,
      name: "Center-Width-Aware Inspector",
      description: "Dock only when the center column is wide enough; overlay or sheet otherwise.",
      status: "active",
      pending: null,
      latestFinding: {
        text: "ResizeObserver transitions cleanly between docked, overlay, and narrow sheet.",
        at: BASE_TIME - 9 * MIN,
        by: "ag-ord-orch",
      },
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: true,
    },
    {
      id: "idea-ord-rail",
      workstreamId: wsOrdinary.id,
      parentId: "idea-ord-inspector",
      name: "Left Rail & Full-Width Fallback",
      description: "Mirror AM workstreams and canonical idea hierarchy with one-click fallback.",
      status: "open",
      pending: null,
      latestFinding: null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    },
    {
      id: "idea-ord-done-leaf",
      workstreamId: wsOrdinary.id,
      parentId: null,
      name: "Initial Color Palette Audit",
      description: "Completed light/dark warm paper tokens.",
      status: "done",
      pending: null,
      latestFinding: { text: "Contrast passes across light and dark modes.", at: BASE_TIME - 2 * HOUR, by: "ag-ord-orch" },
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    },

    // Pending approvals workstream ideas
    {
      id: "idea-pend-new",
      workstreamId: wsPending.id,
      parentId: null,
      name: "Add Keyboard Focus Trap Guard",
      description: "Keep Escape and Tab predictable across narrow-screen drawers.",
      status: "open",
      pending: "new",
      latestFinding: null,
      rationale: "Prevents narrow-screen overlays from losing keyboard focus back to hidden map nodes.",
      pendingReason: null,
      proposedBy: "ag-pend-orch",
      proposedAt: BASE_TIME - 14 * MIN,
      hasPlan: true,
    },
    {
      id: "idea-pend-done",
      workstreamId: wsPending.id,
      parentId: null,
      name: "Fixture Network Isolation Check",
      description: "Assert zero fetch/EventSource requests leave fixture mode.",
      status: "active",
      pending: "done",
      latestFinding: { text: "Verified zero live API calls in automated run.", at: BASE_TIME - 22 * MIN, by: "ag-pend-orch" },
      rationale: null,
      pendingReason: "All synthetic isolation assertions passed; ready to mark done.",
      proposedBy: "ag-pend-orch",
      proposedAt: BASE_TIME - 20 * MIN,
      hasPlan: false,
    },
    {
      id: "idea-pend-drop",
      workstreamId: wsPending.id,
      parentId: null,
      name: "Legacy Python Sidecar Launcher",
      description: "Superseded by native single-store Node/TS rebuild.",
      status: "open",
      pending: "dropped",
      latestFinding: null,
      rationale: null,
      pendingReason: "Superseded by the native Node/TS + React single-store decision.",
      proposedBy: "ag-pend-orch",
      proposedAt: BASE_TIME - 25 * MIN,
      hasPlan: false,
    },

    // Done parent with open descendant
    {
      id: "idea-dd-parent",
      workstreamId: wsDoneDesc.id,
      parentId: null,
      name: "Phase 1 Prototype (Done Parent)",
      description: "Parent is marked done, but a child task remains open so the path stays visible.",
      status: "done",
      pending: null,
      latestFinding: { text: "Core baseline shipped; follow-up remains open.", at: BASE_TIME - 90 * MIN, by: "ag-dd-orch" },
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    },
    {
      id: "idea-dd-open-child",
      workstreamId: wsDoneDesc.id,
      parentId: "idea-dd-parent",
      name: "Regression Check on Mobile Sheet (Open Child)",
      description: "Open descendant under a done parent; must stay visible even when Hide done is active.",
      status: "open",
      pending: null,
      latestFinding: null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    },
    {
      id: "idea-dd-done-leaf",
      workstreamId: wsDoneDesc.id,
      parentId: "idea-dd-parent",
      name: "Archived Scratch Experiment (Done Leaf)",
      description: "Hidden until Show done is enabled.",
      status: "done",
      pending: null,
      latestFinding: null,
      rationale: null,
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
      hasPlan: false,
    },

    // 30-leaf wide map
    ...buildWide30Ideas(wsWide30.id),
  ];

  const usage: ProviderUsage[] = [
    {
      provider: "claude",
      plan: "max",
      windows: [
        { name: "five_hour", usedPercent: 18, resetsAt: BASE_TIME + 3 * HOUR, windowMinutes: 300 },
        { name: "seven_day", usedPercent: 84, resetsAt: BASE_TIME + 48 * HOUR, windowMinutes: 10080 },
      ],
      updatedAt: BASE_TIME - 2 * MIN,
      stale: false,
      headroom: 16,
      note: null,
      authError: null,
    },
    {
      provider: "codex",
      plan: "pro",
      windows: [{ name: "primary", usedPercent: 52, resetsAt: BASE_TIME + 72 * HOUR, windowMinutes: 10080 }],
      updatedAt: BASE_TIME - 2 * MIN,
      stale: false,
      headroom: 48,
      note: null,
      authError: null,
    },
    {
      provider: "agy",
      plan: null,
      windows: [
        { name: "gemini:five_hour", usedPercent: 25, resetsAt: BASE_TIME + 2 * HOUR, windowMinutes: 300 },
        { name: "gemini:weekly", usedPercent: 45, resetsAt: BASE_TIME + 96 * HOUR, windowMinutes: 10080 },
      ],
      updatedAt: BASE_TIME - 2 * MIN,
      stale: false,
      headroom: 55,
      note: "Fixture synthetic quota",
      authError: null,
    },
  ];

  const boardId = "board-ord";
  const seat1: BoardSeatView = {
    id: "seat-ord-skeptic",
    boardId,
    workstreamId: wsOrdinary.id,
    name: "skeptic",
    label: "Skeptic",
    roleText: BOARD_PRESET_ROLES[0]!.roleText,
    kind: "claude",
    model: "opus",
    paneId: "w1:p9",
    agentId: "ag-ord-adv-1",
    position: 0,
    active: true,
    state: "idle",
    lastSeenMessageId: "bmsg-2",
    lastRepliedAt: BASE_TIME - 25 * MIN,
    createdAt: BASE_TIME - 2 * HOUR,
    updatedAt: BASE_TIME - 25 * MIN,
  };
  const topic1: BoardTopicView = {
    id: "btopic-ord-1",
    boardId,
    workstreamId: wsOrdinary.id,
    title: "Should inspector dock below 780px center width?",
    mode: "around",
    flowState: "waiting_user",
    activeRoundId: null,
    activeSeatId: null,
    chainCount: 0,
    archived: false,
    createdAt: BASE_TIME - 50 * MIN,
    updatedAt: BASE_TIME - 25 * MIN,
    lastMessageAt: BASE_TIME - 25 * MIN,
    messageCount: 2,
  };
  const boardMessages: BoardMessageView[] = [
    {
      id: "bmsg-1",
      boardId,
      topicId: topic1.id,
      roundId: "bround-1",
      requestId: null,
      speakerType: "user",
      seatId: null,
      seatName: null,
      seatLabel: null,
      text: "Check whether docking a 390px inspector inside a 3-column laptop layout cramps the map.",
      kind: "say",
      stance: null,
      replyToMessageId: null,
      askedSeatIds: [],
      createdAt: BASE_TIME - 30 * MIN,
    },
    {
      id: "bmsg-2",
      boardId,
      topicId: topic1.id,
      roundId: "bround-1",
      requestId: "breq-1",
      speakerType: "seat",
      seatId: seat1.id,
      seatName: seat1.name,
      seatLabel: seat1.label,
      text: "Overlay below 780px center width keeps the React Flow canvas readable without horizontal clipping.",
      kind: "around",
      stance: "held",
      replyToMessageId: "bmsg-1",
      askedSeatIds: [],
      createdAt: BASE_TIME - 25 * MIN,
    },
  ];
  const boardRead: BoardReadView = {
    board: { id: boardId, workstreamId: wsOrdinary.id, createdAt: BASE_TIME - 2 * HOUR, updatedAt: BASE_TIME - 25 * MIN },
    workstreamId: wsOrdinary.id,
    presets: BOARD_PRESET_ROLES,
    seats: [seat1],
    topics: [topic1],
    activeTopic: topic1,
    messages: boardMessages,
    thoughts: [],
    activeRound: null,
    openRequests: [],
    roundRequests: [],
  };
  const boardTopicDetail: BoardTopicDetailView = {
    board: boardRead.board!,
    topic: topic1,
    seats: [seat1],
    messages: boardMessages,
    thoughts: [],
    activeRound: null,
    openRequests: [],
    roundRequests: [],
    rounds: [
      {
        id: "bround-1",
        boardId,
        topicId: topic1.id,
        mode: "around",
        triggerMessageId: "bmsg-1",
        status: "completed",
        turnCount: 1,
        createdAt: BASE_TIME - 30 * MIN,
        completedAt: BASE_TIME - 25 * MIN,
      },
    ],
  };

  const snapshot: Snapshot = {
    localMachine: "studio-mac",
    generatedAt: BASE_TIME,
    agents,
    health: [
      { source: "herdr", ok: true, error: null, count: 7 },
      { source: "claude-app", ok: true, error: null, count: 2 },
      { source: "codex-app", ok: true, error: null, count: 2 },
      { source: "agy-app", ok: true, error: null, count: 2 },
      { source: "registry", ok: true, error: null, count: agents.length },
    ],
    workstreams: [wsOrdinary, wsPending, wsDoneDesc, wsWide30],
    ideas,
    rootFindings: {
      [wsOrdinary.id]: {
        text: "Fixture-only M1a shell preview ready for breakpoint audit.",
        at: BASE_TIME - 16 * MIN,
        by: "ag-ord-orch",
      },
    },
    usage,
    boards: [boardRead.board!],
    boardSeats: [seat1],
    boardTopics: [topic1],
  };

  const details: Record<string, IdeaDetail> = {
    "idea-ord-inspector": {
      id: "idea-ord-inspector",
      name: "Center-Width-Aware Inspector",
      description: "Dock only when the center column is wide enough; overlay or sheet otherwise.",
      rationale: null,
      plan: "1. Observe .idea-layout width with ResizeObserver.\n2. Dock at >= 780px, overlay 520..779px, sheet < 520px.",
      pendingReason: null,
      proposedBy: null,
      proposedAt: null,
    },
    "idea-pend-new": {
      id: "idea-pend-new",
      name: "Add Keyboard Focus Trap Guard",
      description: "Keep Escape and Tab predictable across narrow-screen drawers.",
      rationale: "Prevents narrow-screen overlays from losing keyboard focus back to hidden map nodes.",
      plan: "## Proposal Plan\n- Bind Escape to close the active drawer or inspector.\n- Return focus to the invoking trigger button.\n- Verify keyboard-only approval flow at 360px.",
      pendingReason: null,
      proposedBy: "ag-pend-orch",
      proposedAt: BASE_TIME - 14 * MIN,
    },
    "idea-w30-b5-l6": {
      id: "idea-w30-b5-l6",
      name: "Leaf 5.6: Check case 30",
      description: "Synthetic leaf node 30 of 30.",
      rationale: "Proposed to verify mobile inspector scrolling at the 30th leaf.",
      plan: "Open Leaf 5.6 at 360px and confirm Accept/Reject remain reachable without horizontal overflow.",
      pendingReason: null,
      proposedBy: "ag-w30-orch",
      proposedAt: BASE_TIME - 12 * MIN,
    },
  };

  const findings: Record<string, FindingView[]> = {
    [wsOrdinary.id]: [
      { text: "Fixture-only M1a shell preview ready for breakpoint audit.", at: BASE_TIME - 16 * MIN, by: "ag-ord-orch" },
    ],
    "idea-ord-inspector": [
      { text: "ResizeObserver transitions cleanly between docked, overlay, and narrow sheet.", at: BASE_TIME - 9 * MIN, by: "ag-ord-orch" },
    ],
    "idea-pend-done": [
      { text: "Verified zero live API calls in automated run.", at: BASE_TIME - 22 * MIN, by: "ag-pend-orch" },
    ],
    "idea-dd-parent": [
      { text: "Core baseline shipped; follow-up remains open.", at: BASE_TIME - 90 * MIN, by: "ag-dd-orch" },
    ],
  };

  const messages: Record<string, MessageView[]> = {
    "ag-ord-idea-ui": [
      {
        id: 101,
        fromAgentId: "ag-ord-orch",
        text: "Fixture queued message #1: verify inspector overlay at 900px viewport.",
        sentAt: BASE_TIME - 8 * MIN,
        via: "am",
        outcome: "queued",
        error: null,
        readAt: null,
      },
      {
        id: 102,
        fromAgentId: "ag-ord-orch",
        text: "Fixture queued message #2: check that draft text survives SSE snapshot refresh.",
        sentAt: BASE_TIME - 3 * MIN,
        via: "am",
        outcome: "queued",
        error: null,
        readAt: null,
      },
    ],
  };

  const outputs: Record<string, string> = {
    "ag-ord-worker-1": "[fixture] Running synthetic layout sweep across 360px, 540px, 840px, 900px, 1120px, 1440px...\n[fixture] Zero horizontal overflow detected.",
    "ag-ord-worker-2": "[fixture] Waiting for approval: synthetic accessibility check.",
    "ag-ord-orch": "[fixture] Coordinator idle in synthetic mode.",
  };

  const timeline: TimelineResponse = {
    since: BASE_TIME - 24 * HOUR,
    until: BASE_TIME,
    events: {
      "ag-ord-worker-1": [
        { status: "idle", at: BASE_TIME - 4 * HOUR },
        { status: "working", at: BASE_TIME - 90 * MIN },
      ],
      "ag-ord-worker-2": [
        { status: "working", at: BASE_TIME - 45 * MIN },
        { status: "blocked", at: BASE_TIME - 5 * MIN },
      ],
      "ag-ord-orch": [
        { status: "working", at: BASE_TIME - 60 * MIN },
        { status: "idle", at: BASE_TIME - 10 * MIN },
      ],
    },
  };

  const todos: TodoView[] = [
    {
      id: "todo-ord-root-1",
      workstreamId: wsOrdinary.id,
      ownerId: wsOrdinary.id,
      ownerKind: "workstream",
      body: "Review weekly M1b rollout checklist",
      completed: false,
      position: 1,
      revision: 1,
      createdAt: BASE_TIME - 40 * MIN,
      updatedAt: BASE_TIME - 40 * MIN,
    },
    {
      id: "todo-ord-root-2",
      workstreamId: wsOrdinary.id,
      ownerId: wsOrdinary.id,
      ownerKind: "workstream",
      body: "Verify fixture build isolation before PR",
      completed: true,
      position: 1,
      revision: 1,
      createdAt: BASE_TIME - 55 * MIN,
      updatedAt: BASE_TIME - 30 * MIN,
    },
    {
      id: "todo-ord-insp-1",
      workstreamId: wsOrdinary.id,
      ownerId: "idea-ord-inspector",
      ownerKind: "idea",
      body: "Check docked vs overlay threshold at 780px",
      completed: false,
      position: 1,
      revision: 1,
      createdAt: BASE_TIME - 25 * MIN,
      updatedAt: BASE_TIME - 25 * MIN,
    },
    {
      id: "todo-ord-rail-1",
      workstreamId: wsOrdinary.id,
      ownerId: "idea-ord-rail",
      ownerKind: "idea",
      body: "Confirm indented sub-idea tasks survive idea rename",
      completed: false,
      position: 1,
      revision: 1,
      createdAt: BASE_TIME - 20 * MIN,
      updatedAt: BASE_TIME - 20 * MIN,
    },
    {
      id: "todo-pend-new-1",
      workstreamId: wsPending.id,
      ownerId: "idea-pend-new",
      ownerKind: "idea",
      body: "Verify orphan cleanup when proposed idea is rejected",
      completed: false,
      position: 1,
      revision: 1,
      createdAt: BASE_TIME - 12 * MIN,
      updatedAt: BASE_TIME - 12 * MIN,
    },
  ];

  const transcripts: TranscriptMessageView[] = [
    {
      seq: 1,
      sessionId: "claude:cli-fixture-ui",
      provider: "claude",
      sourceSessionId: "cli-fixture-ui",
      role: "user",
      body: "Verify responsive inspector docking and 한국어 검색 테스트 at 360px and 1120px.",
      at: BASE_TIME - 18 * MIN,
    },
    {
      seq: 2,
      sessionId: "claude:cli-fixture-ui",
      provider: "claude",
      sourceSessionId: "cli-fixture-ui",
      role: "assistant",
      body: "Confirmed docked/overlay/sheet transitions with zero overflow and 배포했습니다 in fixture preview.",
      at: BASE_TIME - 5 * MIN,
    },
    {
      seq: 3,
      sessionId: "codex:fixture-ord-orch",
      provider: "codex",
      sourceSessionId: "fixture-ord-orch",
      role: "user",
      body: "Summarize M2a single-store indexing readiness.",
      at: BASE_TIME - 10 * MIN,
    },
    {
      seq: 4,
      sessionId: "codex:fixture-ord-orch",
      provider: "codex",
      sourceSessionId: "fixture-ord-orch",
      role: "assistant",
      body: "Incremental FTS5 indexing runs off the 5 s loop without stalling snapshots.",
      at: BASE_TIME - 3 * MIN,
    },
  ];
  const readCursors: Record<string, { humanSeenNew: boolean; humanSeenSeq: number }> = {
    "claude:cli-fixture-ui": { humanSeenNew: true, humanSeenSeq: 1 }, // seq 2 is unread (red)
    "codex:fixture-ord-orch": { humanSeenNew: false, humanSeenSeq: 4 }, // newly discovered (blue)
  };

  const peerExchanges: PeerExchangeView[] = [
    {
      id: "peer-ord-1",
      workstreamId: wsOrdinary.id,
      edgeKey: "idea-ord-inspector::ws-ordinary",
      relationship: "child",
      linkId: null,
      linkRevision: null,
      fromIdeaId: wsOrdinary.id,
      toIdeaId: "idea-ord-inspector",
      fromAgentId: "ag-ord-main",
      toAgentId: "ag-ord-idea-ui",
      fromIdeaName: wsOrdinary.name,
      toIdeaName: "Center-Width-Aware Inspector",
      text: "Passive handoff note: keep docked threshold at 780px center width.",
      noReply: false,
      wake: false,
      deliveryMode: "inbox_queued",
      messageId: 7001,
      createdAt: BASE_TIME - 14 * MIN,
    },
    {
      id: "peer-ord-2",
      workstreamId: wsOrdinary.id,
      edgeKey: "idea-ord-inspector::ws-ordinary",
      relationship: "parent",
      linkId: null,
      linkRevision: null,
      fromIdeaId: "idea-ord-inspector",
      toIdeaId: wsOrdinary.id,
      fromAgentId: "ag-ord-idea-ui",
      toAgentId: "ag-ord-main",
      fromIdeaName: "Center-Width-Aware Inspector",
      toIdeaName: wsOrdinary.name,
      text: "ResizeObserver docked/overlay/sheet states verified across all six breakpoints.",
      noReply: true,
      wake: false,
      deliveryMode: "inbox_queued",
      messageId: 7002,
      createdAt: BASE_TIME - 6 * MIN,
    },
  ];

  return {
    name,
    snapshot,
    details,
    findings,
    messages,
    outputs,
    timeline,
    boards: { [wsOrdinary.id]: boardRead },
    boardTopics: { [topic1.id]: boardTopicDetail },
    todos,
    transcripts,
    readCursors,
    peerExchanges,
    peerEdgeCursors: [],
  };
}

export function loadFixtureDataset(datasetName: string): FixtureDataset | null {
  const normalized = datasetName.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "default") return buildDefaultM1aDataset("default");
  const full = buildDefaultM1aDataset(normalized);
  const subsetMap: Record<string, string> = {
    ordinary: "ws-ordinary",
    pending: "ws-pending",
    "done-descendant": "ws-done-desc",
    "wide-30": "ws-wide-30",
  };
  const targetWsId = subsetMap[normalized];
  if (!targetWsId) return null;
  const workstreams = (full.snapshot.workstreams ?? []).filter((w) => w.id === targetWsId);
  const ideas = (full.snapshot.ideas ?? []).filter((i) => i.workstreamId === targetWsId);
  const ws = workstreams[0]!;
  const keepAgentIds = new Set<string>([
    ...ws.threadIds,
    ...(ws.coordinatorId ? [ws.coordinatorId] : []),
    "ag-unlinked-1",
  ]);
  const agents = full.snapshot.agents.filter(
    (a) => keepAgentIds.has(a.id) || (a.ideaId && ideas.some((i) => i.id === a.ideaId)),
  );
  return {
    ...full,
    snapshot: {
      ...full.snapshot,
      workstreams,
      ideas,
      agents,
    },
    todos: (full.todos ?? []).filter((t) => t.workstreamId === targetWsId),
    peerExchanges: (full.peerExchanges ?? []).filter((e) => e.workstreamId === targetWsId),
    peerEdgeCursors: (full.peerEdgeCursors ?? []).filter((c) => c.workstreamId === targetWsId),
  };
}
