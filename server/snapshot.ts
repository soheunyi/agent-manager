// Builds one snapshot of all agents from herdr and the desktop apps.

import type { AgentSource, AgentView, Snapshot, SourceHealth } from "../shared/types.ts";
import type { HerdrAgent } from "./herdr.ts";

export function herdrAgentToView(a: HerdrAgent): AgentView {
  const cwd = a.foreground_cwd || a.cwd || null;
  return {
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
    },
  };
}

export type SourceReader = () => Promise<AgentView[]> | AgentView[];

/** Runs every reader. A failing reader does not block the others; its error goes to health. */
export async function collect(readers: Record<AgentSource, SourceReader>, now: number): Promise<Snapshot> {
  const agents: AgentView[] = [];
  const health: SourceHealth[] = [];
  for (const [source, read] of Object.entries(readers) as [AgentSource, SourceReader][]) {
    try {
      const views = await read();
      agents.push(...views);
      health.push({ source, ok: true, error: null, count: views.length });
    } catch (err) {
      health.push({ source, ok: false, error: err instanceof Error ? err.message : String(err), count: 0 });
    }
  }
  return { generatedAt: now, agents, health };
}
