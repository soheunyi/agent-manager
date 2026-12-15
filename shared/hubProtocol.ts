// Only status and explicit summaries cross machines. Never serialize an entire AgentView.
export const hubStates = ["idle", "working", "blocked", "done", "unknown", "stopped", "active", "recent"] as const;
export type HubState = typeof hubStates[number];
export type HubAction = "send" | "stop" | "approve" | "open";

export interface HubAgent {
  pane: string;
  session: string;
  revision: string;
  provider: string;
  status: HubState;
  unread?: boolean;
  summary?: string;
  approval?: string;
}

export interface HubCommand {
  id: string;
  pane: string;
  session: string;
  revision: string;
  action: HubAction;
  text?: string;
}

export interface HubPeerMessage {
  id: string;
  pane: string;
  text: string;
  sourceIdea: string;
  sourceName: string;
  chain: string | null;
  noReply: boolean;
  wake: boolean;
}

export interface HubReceipt {
  id: string;
  result: "submitted" | "stale" | "failed" | "uncertain" | "buffered";
}

export const machineName = /^[a-z][a-z0-9-]{0,39}$/;
export const paneName = /^w[a-zA-Z0-9]+:p[a-zA-Z0-9]+$/;
export const uniqueId = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export function allowed(agent: HubAgent, action: HubAction) {
  if (agent.pane.startsWith(agent.provider + ":") && ["codex-app","claude-app","agy-app"].includes(agent.provider)) {
    return action === "open" || (action === "send" && agent.provider !== "agy-app");
  }
  switch (action) {
    case "send": return agent.status === "idle" || agent.status === "done";
    case "stop": return agent.status === "working" || agent.status === "blocked";
    case "approve": return agent.status === "blocked" && Boolean(agent.approval?.trim());
    default: return false;
  }
}

export function validText(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0 && text.length <= 4000 &&
    !/[\x00-\x08\x0b-\x1f\x7f]/.test(text);
}

export function parseAgent(raw: HubAgent): HubAgent {
  const { pane, session, revision, provider, status, summary, approval, unread } = raw ?? {};
  const desktop = ["codex-app","claude-app","agy-app"].includes(provider) && pane === provider + ":" + session &&
    /^[a-zA-Z0-9_-]{1,120}$/.test(session);
  if (typeof pane !== "string" || (!desktop && !paneName.test(pane)) ||
      typeof session !== "string" || !/^[a-zA-Z0-9_:.+-]{1,140}$/.test(session) ||
      typeof revision !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(revision) ||
      typeof provider !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(provider) || !hubStates.includes(status) ||
      (unread !== undefined && (!desktop || typeof unread !== "boolean")) ||
      (summary !== undefined && !validText(summary)) ||
      (approval !== undefined && (status !== "blocked" || !validText(approval)))) throw new Error("Invalid report");
  return { pane, session, revision, provider, status, summary, approval, unread };
}
