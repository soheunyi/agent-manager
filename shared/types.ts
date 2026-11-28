// Types shared by the server and the web UI.

export type AgentSource = "herdr" | "claude-app" | "codex-app" | "agy-app";

/** herdr lifecycle states, plus "active"/"recent" guesses for app sessions. */
export type AgentStatus =
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "unknown"
  | "active"
  | "recent";

export interface AgentView {
  /** Unique within one snapshot: `<source>:<native id>`. */
  key: string;
  source: AgentSource;
  /** herdr agent kind (claude, codex, agy, ...) or the app name. */
  kind: string;
  title: string;
  status: AgentStatus;
  /** Absolute project paths. Usually one; Antigravity can have several. */
  projects: string[];
  /** Epoch ms of the last known activity, if the source reports it. */
  lastActivityAt: number | null;
  herdr?: {
    paneId: string;
    workspaceId: string;
    tabId: string;
    name: string | null;
    focused: boolean;
  };
  app?: {
    /** Native session/thread/conversation ID in the app. */
    id: string;
    model: string | null;
  };
}

export interface SourceHealth {
  source: AgentSource;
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
