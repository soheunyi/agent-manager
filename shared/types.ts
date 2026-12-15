// Types shared by the server and the web UI.

import type { RemoteInventorySnapshot } from "./remoteHosts.ts";

export type {
  RemoteAgentKey,
  RemoteAgentView,
  RemoteCheckType,
  RemoteFailureCategory,
  RemoteHostAssociation,
  RemoteHostHistoryState,
  RemoteHostKeyStatus,
  RemoteHostReachability,
  RemoteHostsConfig,
  RemoteHostView,
  RemoteHubRole,
  RemoteHubStatus,
  RemoteInventorySnapshot,
  RemoteMachineLifecycleState,
  RemoteProbeTuning,
  SavedHerdrMachine,
} from "./remoteHosts.ts";

export type {
  PhoneCredentialCreateRequest,
  PhoneCredentialCreateResponse,
  PhoneCredentialRevokeResponse,
  PhoneCredentialView,
  PhoneHandoffGuide,
  PhoneHandoffTarget,
  PhoneIdeaSummary,
  PhoneProjectionOptions,
  PhoneRemoteHostItem,
  PhoneRemoteHostsSummary,
  PhoneSetupInstructions,
  PhoneSnapshot,
  PhoneSnapshotSummary,
  PhoneSourceHealthSummary,
  PhoneStatusView,
  PhoneUsageSummary,
  PhoneWorkerCounts,
  PhoneWorkstreamCounts,
  PhoneWorkstreamSummary,
} from "./phoneProjection.ts";
export {
  EXPERIMENT_LOG_BOUNDS,
  EXPERIMENT_LOG_KINDS,
  EXPERIMENT_TERMINAL_EVENTS,
} from "./experimentMetrics.ts";
export type {
  ExperimentLogKind,
  ExperimentLogMetricsOk,
  ExperimentLogMetricsResponse,
  ExperimentLogSourceView,
  ExperimentLogTailOk,
  ExperimentLogTailResponse,
  ExperimentLogUnavailable,
  ExperimentMetricPoint,
  ExperimentRunRootView,
  ExperimentRunStatus,
  ExperimentRunSummary,
  ExperimentTerminalEvent,
  ExperimentTerminalRecord,
  ParsedExperimentMetrics,
  ParseMetricsOptions,
  RegisterExperimentLogRequest,
  WorkstreamExperimentLogsResponse,
} from "./experimentMetrics.ts";

export type AgentSource = "herdr" | "claude-app" | "codex-app" | "agy-app" | "claude-subagent";

/** herdr lifecycle states, plus "active"/"recent" guesses for app sessions, and "stopped" for a herdr agent that exited. */
export type AgentStatus =
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "unknown"
  | "active"
  | "recent"
  | "stopped";

export const ROLES = ["user-interface", "coordinator", "executor", "reviewer", "unassigned"] as const;

/** Idea map (4.14): status of an idea, and a change that waits for the user's approval. */
export const IDEA_STATUSES = ["open", "active", "done", "dropped"] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];
export type IdeaPending = "new" | "done" | "dropped";

/** One idea, as the snapshot sends it. The workstream itself is the root idea (its ID is the workstream ID). */
export interface IdeaView {
  id: string;
  workstreamId: string;
  /** Parent idea ID, or null for a child of the root. */
  parentId: string | null;
  name: string;
  description: string;
  status: IdeaStatus;
  pending: IdeaPending | null;
  latestFinding: { text: string; at: number; by: string } | null;
  /** Why the coordinator proposed this idea; why the pending done/dropped was proposed. */
  rationale: string | null;
  pendingReason: string | null;
  /** Manager ID of the proposer, and when. Null for the user's own ideas. */
  proposedBy: string | null;
  proposedAt: number | null;
  /** True when a detailed plan is stored; fetch it with GET /api/ideas/:id. */
  hasPlan: boolean;
}

/** One idea's details (GET /api/ideas/:id). */
export interface IdeaDetail {
  id: string;
  name: string;
  description: string;
  rationale: string | null;
  plan: string | null;
  pendingReason: string | null;
  proposedBy: string | null;
  proposedAt: number | null;
}

export interface FindingView {
  text: string;
  at: number;
  by: string;
}

/** Canonical undirected collab link states between two ideas in the same workstream (M5a). */
export const IDEA_LINK_STATUSES = ["proposed", "approved", "revoked"] as const;
export type IdeaLinkStatus = (typeof IDEA_LINK_STATUSES)[number];

/** One canonical undirected collab link between two ideas (ideaAId < ideaBId). */
export interface IdeaLinkView {
  id: string;
  workstreamId: string;
  ideaAId: string;
  ideaBId: string;
  status: IdeaLinkStatus;
  rationale: string | null;
  proposedBy: string | null;
  proposedAt: number | null;
  approvedBy: string | null;
  approvedAt: number | null;
  revokedBy: string | null;
  revokedAt: number | null;
  revision: number;
}

/** How an actor is authorized to read a target idea's read-only context (M5a). */
export type IdeaContextRelationship = "self" | "parent" | "child" | "collab" | "coordinator";

/** Bounded read-only context returned by GET /api/act/idea-context (M5a, zero-wake). */
export interface IdeaContextResponse {
  actor: {
    id: string;
    place: "main" | "idea" | "worker" | "coordinator";
    workstreamId: string;
    ideaId: string | null;
  };
  relationship: IdeaContextRelationship;
  /** Present when relationship === "collab". */
  link: { id: string; revision: number; rationale: string | null } | null;
  target: {
    id: string;
    workstreamId: string;
    isRoot: boolean;
    parentId: string | null;
    name: string;
    status: IdeaStatus | "root";
    pending: IdeaPending | null;
    description: string;
    descriptionTruncated: boolean;
    rationale: string | null;
    rationaleTruncated: boolean;
    plan: string | null;
    planTruncated: boolean;
    hasPlan: boolean;
    findings: FindingView[];
    findingsTotal: number;
    findingsTruncated: boolean;
    linkedIdeas: Array<{ id: string; name: string; relationship: "parent" | "child" | "collab" }>;
  };
  bounds: {
    findingsLimit: number;
    maxFindingChars: number;
    maxPlanChars: number;
    maxDescriptionChars: number;
    maxRationaleChars: number;
    maxLinkedIdeas: number;
  };
}

/** Body of POST /api/act/idea-links (agent proposes an undirected collab link; requires user approval). */
export interface ProposeIdeaLinkRequest {
  actor: string;
  ideaA?: string;
  ideaB?: string;
  fromIdea?: string;
  toIdea?: string;
  rationale?: string;
  why?: string;
}

// M5b/M5c: Peer mailbox (`wake: false` passive & `wake: true` auto-wake with durable 6-wake breaker),
// Edge Activity, human Continue, and pull-only health digest.
// Security/auth note: while same-user agents share Agent Manager's global bearer token,
// peer-send link & membership checks act as workflow guards until sender-bound peer tokens are issued.

export const PEER_WAKE_LIMIT = 6;

export const PEER_EDGE_RELATIONSHIPS = ["parent", "child", "collab"] as const;
export type PeerEdgeRelationship = (typeof PEER_EDGE_RELATIONSHIPS)[number];

export const PEER_DELIVERY_MODES = ["inbox_queued", "pane_mailbox", "pane_prompt"] as const;
export type PeerDeliveryMode = (typeof PEER_DELIVERY_MODES)[number];

export const PEER_EXCHANGE_STATUSES = ["delivered", "held", "released"] as const;
export type PeerExchangeStatus = (typeof PEER_EXCHANGE_STATUSES)[number];

export const PEER_WAKE_OUTCOMES = [
  "none",
  "queued",
  "codex_queued",
  "claude_delivered",
  "claude_written",
  "pane_submitted",
  "unconfirmed",
  "failed",
  "held",
] as const;
export type PeerWakeOutcome = (typeof PEER_WAKE_OUTCOMES)[number];

/** One durable peer exchange with message-time endpoint/link snapshots and optional M5c auto-wake/breaker state. */
export interface PeerExchangeView {
  id: string;
  workstreamId: string;
  /** Canonical undirected edge key (`min(from, to)::max(from, to)`). */
  edgeKey: string;
  relationship: PeerEdgeRelationship;
  /** Collab link ID when relationship === "collab", else null for canonical parent/child edges. */
  linkId: string | null;
  /** Message-time collab link revision when relationship === "collab", else null. */
  linkRevision: number | null;
  fromIdeaId: string;
  toIdeaId: string;
  fromAgentId: string;
  toAgentId: string;
  /** Message-time snapshot of sender idea (or root workstream) name. */
  fromIdeaName: string;
  /** Message-time snapshot of recipient idea (or root workstream) name. */
  toIdeaName: string;
  text: string;
  /** Explicit terminal disposition: true means FYI only, recipients are not invited to reply. */
  noReply: boolean;
  /** False for passive pickup-only sends (M5b); true for circuit-breaker-guarded auto-wake sends (M5c). */
  wake: boolean;
  deliveryMode: PeerDeliveryMode;
  /** Foreign reference to `messages.id` when delivered to AM inbox/log; null while held or in pane_mailbox. */
  messageId: number | null;
  createdAt: number;
  /** Server-issued causal exchange chain ID inherited across edges (M5c); null for passive sends. */
  exchangeId?: string | null;
  /** Per-send idempotency key supplied for auto-wake sends (M5c). */
  idempotencyKey?: string | null;
  /** Delivery/breaker lifecycle state (M5c). */
  status?: PeerExchangeStatus;
  /** Paused revision of the chain when held/released (M5c). */
  pausedRevision?: number | null;
  /** Wake count on the chain (0..6) for M5c auto-wake exchanges. */
  wakeCount?: number | null;
  /** Wake limit on the chain (6) for M5c auto-wake exchanges. */
  wakeLimit?: number | null;
  /** Delivery/wake notice outcome (M5c). */
  wakeOutcome?: PeerWakeOutcome;
  /** Error detail when wake notice or pane prompt failed or was unconfirmed. */
  wakeError?: string | null;
  /** Epoch ms when an authenticated human Continue released this held exchange. */
  releasedAt?: number | null;
  /** Actor that released this held exchange ("user"). */
  releasedBy?: string | null;
}

/** Lightweight summary of a held peer exchange broadcast on Snapshot/SSE (never includes full message body). */
export interface PeerHeldSummaryView {
  id: string;
  exchangeId: string;
  workstreamId: string;
  edgeKey: string;
  fromIdeaId: string;
  toIdeaId: string;
  fromIdeaName: string;
  toIdeaName: string;
  toAgentId: string;
  wakeCount: number;
  wakeLimit: number;
  pausedRevision: number;
  createdAt: number;
}

/** Dedicated human Edge Activity read cursor for one undirected edge, independent of agent `messages.read_at`. */
export interface PeerEdgeCursorView {
  edgeKey: string;
  workstreamId: string;
  lastReadAt: number;
  lastExchangeId: string | null;
  updatedAt: number;
}

/** Summary of one peer edge within a workstream for the Edge Activity drawer. */
export interface PeerEdgeSummaryView {
  edgeKey: string;
  workstreamId: string;
  ideaAId: string;
  ideaBId: string;
  ideaAName: string;
  ideaBName: string;
  relationship: PeerEdgeRelationship;
  linkId: string | null;
  currentLinkStatus: IdeaLinkStatus | "canonical" | "detached";
  totalCount: number;
  unreadCount: number;
  lastExchangeAt: number | null;
  lastExchangePreview: string | null;
  lastNoReply: boolean;
  cursor: PeerEdgeCursorView | null;
  /** Number of currently held auto-wake exchanges awaiting human Continue on this edge (M5c). */
  heldCount?: number;
}

/** Lightweight per-workstream peer activity counters broadcast on Snapshot (never includes message bodies). */
export interface PeerEdgeCountSummary {
  total: number;
  unread: number;
  edges: number;
  /** Present only when at least one auto-wake exchange is currently held awaiting human Continue (M5c). */
  held?: number;
}

/** Response of GET /api/peer-edges/:edgeKey/activity. */
export interface EdgeActivityResponse {
  edgeKey: string;
  workstreamId: string | null;
  endpoints: {
    aId: string;
    bId: string;
    aCurrentName: string | null;
    bCurrentName: string | null;
  };
  currentRelationship: PeerEdgeRelationship | null;
  currentLinkStatus: IdeaLinkStatus | "canonical" | "detached" | null;
  currentLinkRevision: number | null;
  cursor: PeerEdgeCursorView | null;
  unreadCount: number;
  totalCount: number;
  exchanges: PeerExchangeView[];
  /** Currently held exchanges on this edge with live chain pausedRevision for human Continue (M5c). */
  heldExchanges?: PeerHeldSummaryView[];
}

/** Response of GET /api/workstreams/:id/peer-edges. */
export interface WorkstreamPeerEdgesResponse {
  workstreamId: string;
  digest: string;
  totalExchanges: number;
  totalUnread: number;
  heldCount?: number;
  edges: PeerEdgeSummaryView[];
}

/**
 * Body of POST /api/act/peer-send (M5b passive peer mailbox & M5c auto-wake with 6-wake breaker).
 * Note: while same-user agents share the global bearer token, link & membership revalidation
 * serves as a workflow guard until sender-bound peer tokens are issued.
 */
export interface PeerSendRequest {
  /** Sender agent ref (manager ID, snapshot key, herdr pane ID, or codex-thread:<id>). */
  actor?: string;
  /** Alias for `actor`. */
  from?: string;
  /** Optional explicit source idea ID (or workstream root ID); must match actor's live linked node. */
  fromIdea?: string;
  /** Target idea ID (or workstream root ID for Main). */
  toIdea?: string;
  /** Alias for `toIdea`. */
  idea?: string;
  text: string;
  /** False/omitted for passive pickup-only mailbox (M5b); true for circuit-breaker-guarded auto-wake (M5c, requires idempotencyKey). */
  wake?: boolean;
  /** Per-send idempotency key (required when wake: true; deduplicates retries without double-counting or double-waking). */
  idempotencyKey?: string;
  /** Optional server-issued causal exchange_id to continue explicitly; auto-inherited across edges when omitted on wake: true. */
  exchangeId?: string;
  /** Explicit terminal FYI disposition carried into inbox pickup formatting so recipients are not invited to reply. */
  noReply?: boolean;
  /**
   * For pane-only target threads in passive mode (wake: false), M5b never prompts herdr panes.
   * Set `true` to store in the passive peer mailbox (`delivery_mode = 'pane_mailbox'`) instead of rejecting.
   */
  allowPaneMailbox?: boolean;
}

/** Response of POST /api/act/peer-send. */
export interface PeerSendResponse {
  exchange: PeerExchangeView;
  message: MessageView | null;
  wake: boolean;
  /** True when the 6-wake breaker held this send before any activation (invisible to inbox pickup until human Continue). */
  held?: boolean;
  /** Server-issued causal exchange_id for M5c auto-wake chains. */
  exchangeId?: string | null;
  /** Current chain wake_count (0..6) after this send. */
  wakeCount?: number;
  /** Chain wake limit (6). */
  wakeLimit?: number;
  /** Current chain paused_revision when held (or current chain revision). */
  pausedRevision?: number | null;
  /** Recorded wake/delivery outcome. */
  wakeOutcome?: PeerWakeOutcome;
  /** Notice/prompt error detail if unconfirmed or failed. */
  noticeError?: string | null;
  /** True when returned from an idempotent retry of an existing idempotencyKey. */
  idempotentReplay?: boolean;
}

/** Body of POST /api/peer-exchanges/:exchangeId/continue (authenticated human Continue). */
export interface PeerExchangeContinueRequest {
  expectedPausedRevision: number;
  /** Optional explicit held peer_exchanges.id when continuing by chain ID or cross-checking the targeted row. */
  peerExchangeId?: string;
  /** Optional causal chain exchange_id to cross-check against the targeted held row. */
  exchangeId?: string;
}

/** Response of POST /api/peer-exchanges/:exchangeId/continue. */
export interface PeerExchangeContinueResponse {
  exchange: PeerExchangeView;
  message: MessageView | null;
  exchangeId: string;
  pausedRevision: number;
  wakeCount: number;
  totalWakes: number;
  wakeLimit: number;
  wakeOutcome: PeerWakeOutcome;
  noticeError?: string | null;
}

/** Body of POST /api/peer-edges/:edgeKey/mark-read. */
export interface PeerEdgeMarkReadRequest {
  upToExchangeId?: string;
  upToTimestamp?: number;
}

/** Response of POST /api/peer-edges/:edgeKey/mark-read. */
export interface PeerEdgeMarkReadResponse {
  edgeKey: string;
  cursor: PeerEdgeCursorView;
  unreadCount: number;
}

export type Role = (typeof ROLES)[number];

/** Where an agent's parent link comes from. "declared" is set by the user or read from herdr pane tokens. */
export type ParentSource = "declared" | "codex-spawn" | "claude-subagent" | "agy-parent";

/** Canonical product + native session identity for an agent view. */
export interface AgentSessionRef {
  product: string;
  id: string;
}

export type AppLocationSource = "claude-app" | "codex-app" | "agy-app";

/** Where an agent session currently lives (Step 3). */
export type AgentLocation =
  | { kind: "herdr"; paneId: string }
  | { kind: "app"; source: AppLocationSource }
  | { kind: "none" };

/** Provenance for server-dispatched workers (Step 6; unset until dispatch ships). */
export interface AgentDispatch {
  by: "server";
  at: number;
  task?: string;
}

export interface AgentView {
  /**
   * Unique within one snapshot: `<product>:<session>` (or `pane:<paneId>` for a session-less live herdr
   * pane, `herdr-stopped:<id>` when stopped without a unique session, or `<source>:<native id>` for apps).
   */
  key: string;
  /** Canonical product + session identity when known, else null. */
  session?: AgentSessionRef | null;
  /** True for live herdr panes whose session is unknown or unverified. */
  sessionUnknown?: boolean;
  /** Current reachable location of this session (Step 3). Set on finalized views. */
  location?: AgentLocation;
  /** Server dispatch provenance (Step 6; unset until dispatch ships). */
  dispatch?: AgentDispatch;
  /** Stable manager ID from the registry. Empty only if the registry is unavailable. */
  id: string;
  source: AgentSource;
  /** herdr agent kind (claude, codex, agy, ...) or the app name. */
  kind: string;
  title: string;
  status: AgentStatus;
  /** Absolute project paths. Usually one; Antigravity can have several. */
  projects: string[];
  /** Epoch ms of the last known activity, if the source reports it. */
  lastActivityAt: number | null;
  /** Epoch ms when the Agent Manager first saw this agent. herdr reports no activity time, so pickers sort by this instead. */
  firstSeenAt?: number;
  role: Role;
  roleNote: string;
  /** Key of the parent agent in this snapshot, or null for a top-level agent. */
  parentKey: string | null;
  parentSource: ParentSource | null;
  /** Idea (or workstream root, by workstream ID) this agent works on (4.14). */
  ideaId?: string;
  /** A worker's short label from the coordinator (for example "reviewer"); 4.15. */
  ideaLabel?: string;
  /** Messages queued for this desktop-app thread that it has not picked up yet. */
  queued?: number;
  /** Latest task the agent (or the user) recorded. Separate from the workstream name. */
  task?: TaskView;
  /** Role reported by the app itself (for example a Codex subagent's "architect"). Display only. */
  nativeRole?: string | null;
  herdr?: {
    paneId: string;
    workspaceId: string;
    tabId: string;
    name: string | null;
    /** Native terminal title, independent of a herdr launch alias. */
    terminalTitle?: string;
    focused: boolean;
    /** Agent session ID reported to herdr (for Claude: the Claude Code session ID). */
    agentSession: string | null;
    /** Source that reported `agentSession` to Herdr (for example `herdr:codex`). */
    agentSessionSource?: string | null;
    /** Agent kind attached to Herdr's `agent_session` payload (for example `codex`). */
    agentSessionAgent?: string | null;
    /** Reference kind attached to Herdr's `agent_session` payload (`id` or `path`). */
    agentSessionKind?: string | null;
    /** Manager tokens found on the pane (am_role, am_parent, am_id), as herdr returned them. */
    tokens?: Record<string, string>;
    /** Herdr `interactive_ready` (and not `launch_pending`); absent when Herdr does not report it. */
    interactiveReady?: boolean;
  };
  /**
   * A herdr agent that exited recently (herdr no longer lists it). Shown from its registry record.
   * Open resumes the session when its ID is known, else focuses the old pane.
   */
  stopped?: {
    paneId: string | null;
    agentSession: string | null;
    stoppedAt: number;
    /** Last native terminal title seen while live, independent of any herdr launch alias. */
    terminalTitle?: string;
  };
  app?: {
    /** Native session/thread/conversation ID in the app. */
    id: string;
    model: string | null;
    /** Antigravity only: the conversation's project ID. */
    projectId?: string;
    /** Claude app only: the Claude Code session ID behind the app session. */
    cliSessionId?: string | null;
    /** Claude app only: epoch ms when the chat was last focused in Claude Desktop. */
    lastFocusedAt?: number | null;
    /** Claude app only: epoch ms of the latest turn edge recorded by Claude Desktop. */
    lastTurnEdgeAt?: number | null;
    /** Codex app only: true when thread_read_receipts.first_unread_turn is null/empty; false when set; undefined if no receipt. */
    codexReadReceiptSeen?: boolean;
  };
}

export interface SourceHealth {
  source: AgentSource | "registry";
  ok: boolean;
  /** Error text when ok is false. */
  error: string | null;
  count: number;
}

export interface Snapshot {
  /** Manager host for local agents, independent of the browser viewing the feed. */
  localMachine?: string;
  generatedAt: number;
  agents: AgentView[];
  health: SourceHealth[];
  /** Number of workstream threads that are not in this snapshot. Equals followedUnavailable.length. */
  followedMissing?: number;
  /**
   * Workstream threads that could not be found (archived or deleted in the app, an exited herdr agent,
   * or a source that failed to read). Threads past AM_MAX_AGE_HOURS are still read, so they are in
   * `agents`, not here. The field name is kept from the earlier Follow feature.
   */
  followedUnavailable?: FollowedUnavailable[];
  workstreams?: WorkstreamView[];
  ideas?: IdeaView[];
  /** Canonical undirected collab links between ideas (M5a). */
  ideaLinks?: IdeaLinkView[];
  /** Latest finding on each workstream root, by workstream ID. */
  rootFindings?: Record<string, { text: string; at: number; by: string }>;
  /** Subscription usage per provider (server/usage.ts). */
  usage?: ProviderUsage[];
  /** Advisory boards (one per workstream when initialized). */
  boards?: BoardView[];
  /** Advisory board seats across all boards. */
  boardSeats?: BoardSeatView[];
  /** Advisory board topics across all boards (summary metadata for live status updates). */
  boardTopics?: BoardTopicView[];
  /** Isolated read-only M4a remote herdr host inventory and reachability (kept separate from local agents). */
  remoteInventory?: RemoteInventorySnapshot;
  /** Per-workstream M1b sticky-note to-do counts and optimistic state revision. */
  todoCounts?: Record<string, TodoSummaryView>;
  /** M2a three-state attention triage summary & revision (no full message bodies). */
  triage?: AttentionTriageSnapshot;
  /** Per-workstream M5b/M5c peer mailbox counters (never includes message bodies). */
  peerEdgeCounts?: Record<string, PeerEdgeCountSummary>;
  /** Currently held M5c auto-wake exchanges awaiting human Continue (metadata only, no message bodies). */
  peerHeldExchanges?: PeerHeldSummaryView[];
}

/** One rate-limit window of a subscription, as the provider reports it. */
export interface UsageWindow {
  /** For example "five_hour" or "seven_day" (Claude), "primary" or "secondary" (Codex). */
  name: string;
  /** 0 to 100. */
  usedPercent: number;
  /** Epoch ms, or null when unknown. */
  resetsAt: number | null;
  /** Window length in minutes, or null when unknown. */
  windowMinutes: number | null;
}

/** Usage of one subscription. Agent kinds map to providers: claude -> claude, codex -> codex, agy -> agy. */
export interface ProviderUsage {
  /** The provider command is unavailable on the server PATH used for usage probes. */
  binaryMissing?: boolean;
  provider: "claude" | "codex" | "agy";
  /** Plan name when the provider reports it (for example "pro"). */
  plan: string | null;
  windows: UsageWindow[];
  /** Epoch ms of the reading, or null when there is none. */
  updatedAt: number | null;
  /** True when the reading is older than 2 hours: treat it as unknown. */
  stale: boolean;
  /** 100 minus the highest usedPercent of a window that has not reset yet; null when unknown or stale. */
  headroom: number | null;
  /** Why the data is missing or partial, for the page and the coordinator. */
  note: string | null;
  /**
   * Set when the provider needs the user to sign in again (seen in its usage reading or in a worker's
   * pane). Only the user can fix it, so the server alerts the user and the coordinator avoids the provider.
   */
  authError?: string | null;
}

export interface TaskView {
  text: string;
  at: number;
  /** Manager ID of the agent that wrote it, or "user". */
  by: string;
}

/**
 * A named line of work. The name is chosen by the user and stays fixed. It holds several top-level
 * threads (for example a Claude Desktop thread and a Codex Desktop thread); Main is the default Open target.
 */
export interface WorkstreamView {
  id: string;
  name: string;
  /** Manager ID of the Main thread, or null when the workstream has no threads. */
  mainId: string | null;
  /** Manager IDs of its threads (Main and idea threads), oldest first. */
  threadIds: string[];
  /** Manager ID of the workstream's one coordinator (4.15), or null/absent when it has none. */
  coordinatorId?: string | null;
  /** Alias for clients connected before the coordinator rename. */
  orchestratorId?: string | null;
}

/** One parent change, as GET /api/agents/:id/parent-changes returns it. */
export interface ParentChangeView {
  at: number;
  oldParentId: string | null;
  newParentId: string | null;
  actor: string;
  kind: "reassign" | "token" | "handoff";
  outcome: "applied" | "rejected" | "delivery_failed";
  error: string | null;
}

/**
 * Bodies of the agent actions (POST /api/act/...). Agents name agents by manager ID, snapshot key
 * (for example `claude-app:local_<id>`) or herdr pane ID (for example $HERDR_PANE_ID).
 */
export interface TaskRequest {
  agent: string;
  task: string;
}
export interface SendRequest {
  from: string;
  to: string;
  text: string;
}
export interface HandoffRequest {
  /** The worker's current parent. */
  actor: string;
  worker: string;
  /** The new parent. */
  to: string;
  /** Optional note added to the handoff message. */
  note?: string;
}

export interface FollowedUnavailable {
  /** Manager ID (use it to remove the thread from its workstream). */
  id: string;
  source: AgentSource | null;
  kind: string | null;
  /** Last title seen while the agent was in a snapshot, if any. */
  title: string | null;
  /** Plain-language reason, for display. */
  reason: string;
}

export interface ProjectGroup {
  project: string;
  agents: AgentView[];
}

/** A message in the log, as the API returns it. */
export interface MessageView {
  id: number;
  fromAgentId: string | null;
  text: string;
  sentAt: number;
  via: "web" | "am" | "peer-mailbox";
  /** "queued": waiting for a desktop-app thread to pick it up. */
  outcome: "submitted" | "error" | "queued";
  error: string | null;
  /** When the thread picked up a queued message; null while it waits. */
  readAt: number | null;
}

/** Response of GET /api/messages/:id: one message with display names, for the link in the inbox notice. */
export interface MessageDetailView {
  message: MessageView;
  toAgentId: string;
  /** Sender as shown to the user: the agent's title, "the user" or "the Agent Manager". */
  from: string;
  /** Recipient's title, or the start of its manager ID when it is not in the snapshot. */
  to: string;
}

/** Body of POST /api/agents/:id/prompt. */
export interface PromptRequest {
  text: string;
}

/** Body of PATCH /api/agents/:id. Omitted fields stay unchanged. parentId null clears the declared parent. */
export interface AgentPatch {
  role?: Role;
  roleNote?: string;
  parentId?: string | null;
  /** Sets the agent's current task, recorded as written by "user". An empty string clears it. */
  task?: string;
  /** Sets the idea (or workstream root) this agent works on; null clears it. */
  ideaId?: string | null;
}

// Advisory board (docs/advisory-board-plan.md).

export const BOARD_SEAT_KINDS = ["claude", "codex", "agy"] as const;
export type BoardSeatKind = (typeof BOARD_SEAT_KINDS)[number];

export const BOARD_STANCES = ["held", "refined", "changed"] as const;
export type BoardStance = (typeof BOARD_STANCES)[number];

export const BOARD_MESSAGE_KINDS = ["say", "around", "summary", "synthesis", "no-answer"] as const;
export type BoardMessageKind = (typeof BOARD_MESSAGE_KINDS)[number];

export const BOARD_TOPIC_MODES = ["open", "around"] as const;
export type BoardTopicMode = (typeof BOARD_TOPIC_MODES)[number];

export const BOARD_FLOW_STATES = ["waiting_user", "scoring", "waiting_seat", "around_table"] as const;
export type BoardFlowState = (typeof BOARD_FLOW_STATES)[number];

export const BOARD_ROUND_STATUSES = ["open", "completed", "timed_out", "cancelled"] as const;
export type BoardRoundStatus = (typeof BOARD_ROUND_STATUSES)[number];

export const BOARD_REQUEST_STATUSES = ["open", "late", "answered", "no_answer", "timed_out", "start_failed", "cancelled"] as const;
export type BoardRequestStatus = (typeof BOARD_REQUEST_STATUSES)[number];

export const BOARD_SEAT_STATES = ["unstarted", "starting", "idle", "thinking", "speaking", "blocked", "stopped", "failed"] as const;
export type BoardSeatRuntimeState = (typeof BOARD_SEAT_STATES)[number];

/** Maximum consecutive advisor turns after a single user message in open conversation. */
export const BOARD_MAX_CHAIN = 6;

export interface BoardSeatPreset {
  name: string;
  label: string;
  roleText: string;
  defaultKind: BoardSeatKind;
}

export const BOARD_PRESET_ROLES: readonly BoardSeatPreset[] = [
  {
    name: "skeptic",
    label: "Skeptic",
    roleText: "Finds holes, asks for evidence, checks feasibility and cost (including practical questions).",
    defaultKind: "claude",
  },
  {
    name: "theorist",
    label: "Theorist",
    roleText: "Checks rigor, assumptions, related work, and whether the argument holds.",
    defaultKind: "codex",
  },
  {
    name: "big-picture",
    label: "Big Picture",
    roleText:
      "Evaluates significance: does this matter, who in the field would care and how many, how it fits current trends and open problems, and what would make it more interesting to a wider audience.",
    defaultKind: "agy",
  },
];

export interface BoardView {
  id: string;
  workstreamId: string;
  createdAt: number;
  updatedAt: number;
}

export interface BoardSeatView {
  id: string;
  boardId: string;
  workstreamId: string;
  /** Lowercase handle used for @name / @ask addressing (unique within a board). */
  name: string;
  /** Display title (e.g. "Skeptic", "Big Picture"). */
  label: string;
  roleText: string;
  kind: BoardSeatKind;
  model: string | null;
  paneId: string | null;
  agentId: string | null;
  position: number;
  active: boolean;
  state: BoardSeatRuntimeState;
  startupError?: string | null;
  startupAt?: number | null;
  lastSeenMessageId: string | null;
  lastRepliedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface BoardTopicView {
  id: string;
  boardId: string;
  workstreamId: string;
  title: string;
  mode: BoardTopicMode;
  flowState: BoardFlowState;
  activeRoundId: string | null;
  activeSeatId: string | null;
  chainCount: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number | null;
  messageCount: number;
}

export interface BoardThoughtView {
  id: string;
  boardId: string;
  topicId: string;
  roundId: string | null;
  afterMessageId: string | null;
  seatId: string;
  seatName: string;
  seatLabel: string;
  thought: string;
  urge: number;
  selected: boolean;
  createdAt: number;
}

export interface BoardMessageView {
  id: string;
  boardId: string;
  topicId: string;
  roundId: string | null;
  requestId: string | null;
  speakerType: "user" | "seat" | "system";
  seatId: string | null;
  seatName: string | null;
  seatLabel: string | null;
  text: string;
  kind: BoardMessageKind;
  stance: BoardStance | null;
  replyToMessageId: string | null;
  askedSeatIds: string[];
  thoughts?: BoardThoughtView[];
  createdAt: number;
}

export interface BoardRoundView {
  id: string;
  boardId: string;
  topicId: string;
  mode: BoardTopicMode;
  triggerMessageId: string | null;
  status: BoardRoundStatus;
  turnCount: number;
  createdAt: number;
  completedAt: number | null;
}

export interface BoardRequestView {
  id: string;
  boardId: string;
  topicId: string;
  roundId: string;
  seatId: string;
  seatName: string;
  mode: BoardTopicMode;
  promptMessageId: string | null;
  status: BoardRequestStatus;
  replyMessageId: string | null;
  promptedAt: number;
  lateAt?: number | null;
  expiresAt: number | null;
  closedAt: number | null;
  error?: string | null;
}

export interface BoardReadView {
  board: BoardView | null;
  workstreamId: string;
  presets: readonly BoardSeatPreset[];
  seats: BoardSeatView[];
  topics: BoardTopicView[];
  activeTopic: BoardTopicView | null;
  messages: BoardMessageView[];
  thoughts: BoardThoughtView[];
  activeRound: BoardRoundView | null;
  openRequests: BoardRequestView[];
  roundRequests?: BoardRequestView[];
}

export interface BoardTopicDetailView {
  board: BoardView;
  topic: BoardTopicView;
  seats: BoardSeatView[];
  messages: BoardMessageView[];
  thoughts: BoardThoughtView[];
  activeRound: BoardRoundView | null;
  openRequests: BoardRequestView[];
  roundRequests?: BoardRequestView[];
  rounds: BoardRoundView[];
}

export interface BoardSeatInput {
  name: string;
  label?: string;
  roleText?: string;
  kind: BoardSeatKind;
  model?: string | null;
  paneId?: string | null;
  agentId?: string | null;
  position?: number;
}

export interface BoardSeatPatch {
  name?: string;
  label?: string;
  roleText?: string;
  kind?: BoardSeatKind;
  model?: string | null;
  paneId?: string | null;
  agentId?: string | null;
  position?: number;
  active?: boolean;
}

export interface BoardEnsureRequest {
  seedPresets?: boolean;
  seats?: BoardSeatInput[];
}

export interface BoardTopicCreateRequest {
  title: string;
  mode?: BoardTopicMode;
}

export interface BoardTopicPatch {
  title?: string;
  mode?: BoardTopicMode;
  archived?: boolean;
}

export interface BoardUserMessageRequest {
  text: string;
  mode?: BoardTopicMode;
  replyToMessageId?: string | null;
}

export interface BoardReplyRequest {
  /** Agent identity of the caller (manager ID, snapshot key, herdr pane ID, or codex-thread:<id>). */
  actor: string;
  /** Optional seat ID or name; if supplied, must resolve to the same seat as actor. */
  seat?: string;
  /** Optional topic ID; if supplied, must match the open request's topic. */
  topicId?: string;
  /** Optional explicit open request ID; defaults to the seat's single open request. */
  requestId?: string;
  text: string;
  stance?: BoardStance | null;
  replyToMessageId?: string | null;
}

export interface BoardSummaryRequest {
  /** Agent identity of the caller (manager ID, snapshot key, herdr pane ID, or codex-thread:<id>). */
  actor: string;
  /** Optional seat ID or name; if supplied, must match actor. */
  seat?: string;
  topicId: string;
  text: string;
  replyToMessageId?: string | null;
}

export interface BoardReplyResponse {
  message: BoardMessageView;
  request: BoardRequestView;
  topic: BoardTopicView;
  roundCompleted: boolean;
}

export interface BoardSaveFindingRequest {
  ideaId: string;
  text?: string;
}

export interface BoardContextResponse {
  seat: BoardSeatView;
  board: BoardView;
  openRequest: BoardRequestView | null;
  topics: BoardTopicView[];
  recentMessages: BoardMessageView[];
}

// M1b: Single-owner sticky-note To-dos and scoped ten-step undo (registry.db: todos, workspace_undo).

export const TODO_OWNER_KINDS = ["workstream", "idea"] as const;
export type TodoOwnerKind = (typeof TODO_OWNER_KINDS)[number];
export const TODO_UNDO_LIMIT = 10;

export interface TodoSummaryView {
  open: number;
  total: number;
  revision: string;
}

export interface TodoView {
  id: string;
  workstreamId: string;
  ownerId: string;
  ownerKind: TodoOwnerKind;
  body: string;
  completed: boolean;
  position: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkstreamTodosView {
  workstreamId: string;
  /** Optimistic concurrency token covering all todos and the undo head for this workstream. */
  revision: string;
  /** Latest undo sequence number for this workstream, or null when the stack is empty. */
  undoHeadSeq: number | null;
  /** Number of undo entries currently available for this workstream (0..10). */
  undoCount: number;
  todos: TodoView[];
}

export interface TodoCreateRequest {
  ownerId: string;
  ownerKind: TodoOwnerKind;
  body: string;
  expectedRevision?: string;
}

export interface TodoPatchRequest {
  body?: string;
  completed?: boolean;
  expectedRevision: string;
}

export interface TodoMoveRequest {
  ownerId: string;
  ownerKind: TodoOwnerKind;
  neighborId?: string | null;
  side?: "before" | "after";
  expectedRevision: string;
}

export interface TodoDeleteRequest {
  expectedRevision: string;
}

export type TodoUndoRequest =
  | { expectedRevision: string; expectedUndoSeq?: number | null }
  | { expectedRevision?: string; expectedUndoSeq: number };

export interface TodoUndoResult extends WorkstreamTodosView {
  undone: boolean;
  skippedOrphaned: number;
  note: string | null;
}

// M2a: Separate-cache transcript indexer, full-message search & three-state attention triage.

export type TranscriptProvider = "codex" | "claude";

/** Explicit transcript coverage state for an agent/session (never inferred by fuzzy title). */
export type TranscriptCoverage = "indexed" | "metadata_only" | "unmatched" | "ambiguous";

/** Three-state attention level (red > blue > clear). */
export type AttentionState = "unread" | "new" | "clear";

export interface SessionAttentionView {
  /** Explicit join key (e.g. "codex:<threadId>", "claude:<cliSessionId>", or agent key for metadata_only). */
  sessionId: string;
  /** Agent manager key when joined to a known AgentView (null if orphan indexed session). */
  agentKey: string | null;
  /** Explicit join/coverage status. */
  coverage: TranscriptCoverage;
  /** Number of human-attention assistant messages with seq > humanSeenSeq. */
  unreadCount: number;
  /** True when the session was newly discovered after initial seeding and not yet acknowledged by human. */
  hasNew: boolean;
  /** Computed three-state triage level: "unread" (red) > "new" (blue) > "clear". */
  state: AttentionState;
  /** Highest assistant message seq currently indexed for this session. */
  latestAssistantSeq: number;
  /** Durable message_uid of the latest assistant message (survives rebuild seq shifts). */
  latestAssistantUid?: string | null;
  /** Last message seq acknowledged by the human (independent of agent messages.read_at). */
  humanSeenSeq: number;
  /** Last indexed message timestamp or metadata freshness timestamp (epoch ms). */
  freshnessAt: number | null;
  /** Epoch ms of the latest assistant message (for seen-moment comparison and tooltip time). */
  latestAssistantAt?: number | null;
  /** Role of the latest indexed turn edge ("user" | "assistant"), or null if none. */
  latestTurnRole?: "user" | "assistant" | null;
  /** Epoch ms of the latest indexed turn edge. */
  latestTurnAt?: number | null;
  /** Effective human seen timestamp (epoch ms) across all signals (a)-(f). */
  effectiveSeenAt?: number;
  /** True when an assistant turn finished after the effective seen moment (before role/eligibility gating). */
  unseenAssistant?: boolean;
  /** True for a working Herdr pane or a fresh, unanswered transcript prompt. */
  turnInProgress?: boolean;
}

export interface AttentionTriageSnapshot {
  /** Monotonic revision token for SSE change detection. */
  revision: string;
  /** Epoch ms of last completed indexer pass (null before first pass). */
  lastIndexedAt: number | null;
  /** True while background backfill is actively indexing. */
  indexing: boolean;
  /** Per-agent attention summaries keyed by AgentView.key (no full message bodies). */
  byAgentKey: Record<string, SessionAttentionView>;
  /** Per-session summaries keyed by explicit sessionId (covers indexed sessions even if agent is offline). */
  bySessionId: Record<string, SessionAttentionView>;
  /** Aggregate unread assistant message count across visible sessions. */
  totalUnread: number;
  /** Aggregate count of newly discovered sessions awaiting human acknowledgement. */
  totalNew: number;
}

export interface TranscriptMessageView {
  seq: number;
  sessionId: string;
  provider: TranscriptProvider;
  sourceSessionId: string;
  role: "user" | "assistant";
  body: string;
  at: number;
}

export interface TranscriptSearchHit {
  seq: number;
  sessionId: string;
  provider: TranscriptProvider;
  role: "user" | "assistant";
  snippet: string;
  body: string;
  at: number;
  agentKey: string | null;
  agentTitle: string | null;
  workstreamId: string | null;
  ideaId: string | null;
}

export interface TranscriptSearchResponse {
  query: string;
  hits: TranscriptSearchHit[];
  total: number;
}

export interface TranscriptSessionMetaView {
  sessionId: string;
  provider: TranscriptProvider;
  sourceSessionId: string;
  title: string;
  firstAt: number | null;
  lastAt: number | null;
  totalMessages: number;
  retainedMessages: number;
}

export interface TranscriptHistoryResponse {
  sessionId: string;
  coverage: TranscriptCoverage;
  messages: TranscriptMessageView[];
  hasMore: boolean;
  latestAssistantSeq: number;
  latestAssistantUid?: string | null;
  humanSeenSeq: number;
  sessionMeta?: TranscriptSessionMetaView | null;
}

export interface MarkReadItem {
  sessionId: string;
  /** Exact high-water seq displayed to the human so newer messages arriving mid-click are never erased. */
  displayedHighWaterSeq: number;
  /** Optional stable message_uid for the displayed high-water message (resolves safely even across index rebuilds). */
  displayedHighWaterUid?: string | null;
  /** Defaults to true: acknowledges newly discovered sessions (clears blue border). */
  markSeenNew?: boolean;
  /** Also acknowledge replies timestamped at or before this explicit observation (epoch ms), including replies indexed later. */
  seenAt?: number;
}

export interface MarkReadRequest {
  items: MarkReadItem[];
}

export interface MarkReadResponse {
  updated: number;
  triage: AttentionTriageSnapshot;
}

// M3: Durable Push Notifications & Privacy Boundary (registry.db: notification_deliveries).

export const NOTIFICATION_CHANNELS = ["telegram", "webhook", "macos"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_DELIVERY_STATUSES = ["pending", "delivered", "failed", "suppressed", "recovered"] as const;
export type NotificationDeliveryStatus = (typeof NOTIFICATION_DELIVERY_STATUSES)[number];

export const NOTIFICATION_EVENT_KINDS = [
  "worker_blocked",
  "coordinator_blocked",
  "coordinator_stopped",
  "provider_auth_error",
  "unread_reply",
  "host_event",
] as const;
export type NotificationEventKind = (typeof NOTIFICATION_EVENT_KINDS)[number];

export interface NotificationDeliveryView {
  id: number;
  episodeId: string;
  eventRef: string;
  kind: NotificationEventKind;
  channel: NotificationChannel;
  status: NotificationDeliveryStatus;
  attempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
  /** Sanitized, privacy-bounded summary sent (or suppressed). Never contains tokens or raw pane bodies. */
  summary: string;
  /** Navigation-only local UI link (`?focusEvent=...`). Never approves, prompts, or consumes a mailbox. */
  navigateUrl: string;
  active: boolean;
  createdAt: number;
  updatedAt: number;
  deliveredAt: number | null;
  recoveredAt: number | null;
}

export interface NotificationChannelStatusView {
  channel: NotificationChannel;
  /** Always false unless explicitly opted in. */
  enabled: boolean;
  /** True when required destination config is present (credentials themselves are never returned). */
  configured: boolean;
  /** True for channels that send data off this Mac (Telegram, outbound webhooks). */
  outbound: boolean;
  cooldownMs: number;
  lastAttemptAt: number | null;
  lastDeliveredAt: number | null;
  lastError: string | null;
  /** Human-readable reason when disabled or degraded (e.g. disabled by default, headless, unsupported OS). */
  reason: string | null;
}

export interface NotificationPrivacyPolicyView {
  pushEnabled: boolean;
  includeTitles: boolean;
  redactedByDefault: true;
  clickAction: "navigate_only";
}

export interface NotificationDeliveryCounts {
  pending: number;
  delivered: number;
  failed: number;
  suppressed: number;
  recovered: number;
  total: number;
}

export interface NotificationStatusView {
  enabled: boolean;
  privacy: NotificationPrivacyPolicyView;
  channels: NotificationChannelStatusView[];
  counts: NotificationDeliveryCounts;
  activeEpisodes: number;
  updatedAt: number;
}

export interface NotificationDeliveriesResponse {
  deliveries: NotificationDeliveryView[];
  total: number;
}

// M2b: Right-Side Activity & Router Panel (Find -> Send -> Gated Auto).

export type RouterMode = "find" | "send" | "auto";

export type RouterMatchSource = "exact" | "title" | "idea" | "recent_transcript" | "older_transcript";

/** Distinct delivery outcomes (never inferring an answer from pickup). */
export type RouterDeliveryState = "queued" | "notice_attempted" | "picked_up" | "submitted" | "uncertain";

export interface RouterCandidateView {
  agentId: string;
  agentKey: string;
  title: string;
  provider: AgentSource;
  kind: string;
  placeKind: "main" | "idea" | "thread";
  workstreamId: string;
  workstreamName: string;
  ideaId: string | null;
  ideaName: string | null;
  targetRef: string;
  liveSessionId: string | null;
  livePaneId: string | null;
  score: number;
  matchSource: RouterMatchSource;
  matchedTerms: string[];
  /** True when the target was inferred or matched via older transcript history (requires human confirmation). */
  requiresConfirmation: boolean;
  /** Optional matched transcript excerpt (plain text) when transcript scoring contributed. */
  snippet?: string | null;
}

export interface RouterFindRequest {
  query: string;
  workstreamId?: string;
  limit?: number;
}

export interface RouterFindResponse {
  query: string;
  candidates: RouterCandidateView[];
  /** True ONLY when top candidate is live, unambiguous (meets score + margin gates), and not an older-transcript match. */
  autoEligible: boolean;
  ambiguityReason: string | null;
}

export interface RouterSendRequest {
  /** Client-generated idempotency key so retries never deliver duplicates. */
  draftId: string;
  targetAgentId: string;
  expectedWorkstreamId: string;
  expectedIdeaId?: string | null;
  expectedProvider: AgentSource;
  expectedKind: string;
  expectedSessionId?: string | null;
  expectedPaneId?: string | null;
  text: string;
  mode: "send" | "auto";
  /** Explicit human confirmation for inferred/older/ambiguous matches. */
  confirmed?: boolean;
  /** Original query (required when mode === "auto" for server-side ambiguity re-check). */
  query?: string;
}

export interface RouterSendResponse {
  draftId: string;
  deduplicated: boolean;
  messageId: number;
  targetAgentId: string;
  targetTitle: string;
  workstreamId: string;
  workstreamName: string;
  ideaId: string | null;
  ideaName: string | null;
  provider: AgentSource;
  kind: string;
  deliveryState: RouterDeliveryState;
  deliveryNote: string;
  sentAt: number;
}

export interface RouterStatusResponse {
  draftId: string;
  messageId: number;
  targetAgentId: string;
  deliveryState: RouterDeliveryState;
  deliveryNote: string;
  pickedUpAt: number | null;
}
