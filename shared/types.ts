// Types shared by the server and the web UI.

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

export const ROLES = ["user-interface", "orchestrator", "executor", "reviewer", "unassigned"] as const;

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
  /** Why the orchestrator proposed this idea; why the pending done/dropped was proposed. */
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
export type Role = (typeof ROLES)[number];

/** Where an agent's parent link comes from. "declared" is set by the user or read from herdr pane tokens. */
export type ParentSource = "declared" | "codex-spawn" | "claude-subagent" | "agy-parent";

export interface AgentView {
  /** Unique within one snapshot: `<source>:<native id>`. */
  key: string;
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
  role: Role;
  roleNote: string;
  /** Key of the parent agent in this snapshot, or null for a top-level agent. */
  parentKey: string | null;
  parentSource: ParentSource | null;
  /** Idea (or workstream root, by workstream ID) this agent works on (4.14). */
  ideaId?: string;
  /** A worker's short label from the orchestrator (for example "reviewer"); 4.15. */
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
    focused: boolean;
    /** Agent session ID reported to herdr (for Claude: the Claude Code session ID). */
    agentSession: string | null;
    /** Manager tokens found on the pane (am_role, am_parent, am_id), as herdr returned them. */
    tokens?: Record<string, string>;
  };
  /**
   * A herdr agent that exited recently (herdr no longer lists it). Shown from its registry record.
   * Open resumes the session when its ID is known, else focuses the old pane.
   */
  stopped?: {
    paneId: string | null;
    agentSession: string | null;
    stoppedAt: number;
  };
  app?: {
    /** Native session/thread/conversation ID in the app. */
    id: string;
    model: string | null;
    /** Antigravity only: the conversation's project ID. */
    projectId?: string;
    /** Claude app only: the Claude Code session ID behind the app session. */
    cliSessionId?: string | null;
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
  /** Latest finding on each workstream root, by workstream ID. */
  rootFindings?: Record<string, { text: string; at: number; by: string }>;
  /** Subscription usage per provider (server/usage.ts). */
  usage?: ProviderUsage[];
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
  /** Why the data is missing or partial, for the page and the orchestrator. */
  note: string | null;
  /**
   * Set when the provider needs the user to sign in again (seen in its usage reading or in a worker's
   * pane). Only the user can fix it, so the server alerts the user and the orchestrator avoids the provider.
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
  /** Manager ID of the workstream's one orchestrator (4.15), or null/absent when it has none. */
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
  via: "web" | "am";
  /** "queued": waiting for a desktop-app thread to pick it up. */
  outcome: "submitted" | "error" | "queued";
  error: string | null;
  /** When the thread picked up a queued message; null while it waits. */
  readAt: number | null;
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
