// Types shared by the server and the web UI.

export type AgentSource = "herdr" | "claude-app" | "codex-app" | "agy-app" | "claude-subagent";

/** herdr lifecycle states, plus "active"/"recent" guesses for app sessions. */
export type AgentStatus =
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "unknown"
  | "active"
  | "recent";

export const ROLES = ["user-interface", "orchestrator", "executor", "reviewer", "unassigned"] as const;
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
  app?: {
    /** Native session/thread/conversation ID in the app. */
    id: string;
    model: string | null;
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
  outcome: "submitted" | "error";
  error: string | null;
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
}
