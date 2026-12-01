// Builds one snapshot of all agents from herdr and the desktop apps.

import type { AgentSource, AgentView, Snapshot, SourceHealth } from "../shared/types.ts";
import type { HerdrAgent } from "./herdr.ts";
import type { RegistryRow } from "./registry.ts";

/** Fields every reader fills the same way; the registry sets id and role later. */
export const VIEW_DEFAULTS = {
  id: "",
  role: "unassigned",
  roleNote: "",
  parentKey: null,
  parentSource: null,
} as const satisfies Partial<AgentView>;

/** Keeps only the manager's tokens (am_*); other tools' tokens are not ours to read. */
function managerTokens(tokens: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!tokens) return undefined;
  const out = Object.fromEntries(Object.entries(tokens).filter(([k]) => k.startsWith("am_")));
  return Object.keys(out).length > 0 ? out : undefined;
}

export function herdrAgentToView(a: HerdrAgent): AgentView {
  const cwd = a.foreground_cwd || a.cwd || null;
  const tokens = managerTokens(a.tokens);
  return {
    ...VIEW_DEFAULTS,
    key: `herdr:${a.pane_id}`,
    source: "herdr",
    kind: a.agent ?? "unknown",
    title: a.name || a.terminal_title_stripped || a.pane_id,
    status: a.agent_status,
    projects: cwd ? [cwd] : [],
    lastActivityAt: null,
    herdr: {
      paneId: a.pane_id,
      workspaceId: a.workspace_id,
      tabId: a.tab_id,
      name: a.name ?? null,
      focused: a.focused,
      agentSession: a.agent_session?.value ?? null,
      ...(tokens ? { tokens } : {}),
    },
  };
}

/** Key prefix of stopped herdr agents. The registry ID follows, since the pane may now hold another agent. */
export const STOPPED_KEY = "herdr-stopped:";

/** A herdr agent that exited, from its registry record. registry.ts applyRegistry fills role and parent. */
export function stoppedHerdrView(row: RegistryRow): AgentView {
  return {
    ...VIEW_DEFAULTS,
    key: `${STOPPED_KEY}${row.id}`,
    source: "herdr",
    kind: row.kind ?? "unknown",
    title: row.title || row.pane_id || "stopped agent",
    status: "stopped",
    projects: row.cwd ? [row.cwd] : [],
    lastActivityAt: row.ended_at,
    stopped: { paneId: row.pane_id, agentSession: row.agent_session, stoppedAt: row.ended_at ?? row.last_seen_at },
  };
}

/** A reader gets the views collected so far, so that child readers can find their parents. */
export type SourceReader = (sofar: AgentView[]) => Promise<AgentView[]> | AgentView[];

/**
 * Runs the readers in order. A failing reader does not block the others; its error goes to health.
 * Readers that depend on others (for example Claude subagents) must come after them.
 */
export async function collect(readers: Partial<Record<AgentSource, SourceReader>>, now: number): Promise<Snapshot> {
  const agents: AgentView[] = [];
  const health: SourceHealth[] = [];
  for (const [source, read] of Object.entries(readers) as [AgentSource, SourceReader][]) {
    try {
      const views = await read(agents);
      agents.push(...views);
      health.push({ source, ok: true, error: null, count: views.length });
    } catch (err) {
      health.push({ source, ok: false, error: err instanceof Error ? err.message : String(err), count: 0 });
    }
  }
  return { generatedAt: now, agents, health };
}
