import type { AgentView } from "../shared/types.ts";

/** A complete AgentView with defaults; override only what a test needs. */
export function view(partial: Partial<AgentView> & Pick<AgentView, "key">): AgentView {
  return {
    id: "",
    source: "claude-app",
    kind: "claude",
    title: partial.key,
    status: "idle",
    projects: [],
    lastActivityAt: null,
    role: "unassigned",
    roleNote: "",
    parentKey: null,
    parentSource: null,
    ...partial,
  };
}

export function herdrView(pane: string, kind: string, session: string | null = null): AgentView {
  return view({
    key: `herdr:${pane}`,
    source: "herdr",
    kind,
    herdr: { paneId: pane, workspaceId: "w1", tabId: "w1:t1", name: null, focused: false, agentSession: session },
  });
}
