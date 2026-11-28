import type { AgentView, ProjectGroup } from "./types.ts";

export const NO_PROJECT = "(no project)";

/**
 * Groups agents by project path. An agent with several projects (Antigravity) appears
 * in each group. Groups with a herdr agent come first, then by latest activity, then by path.
 */
export function groupByProject(agents: AgentView[]): ProjectGroup[] {
  const groups = new Map<string, AgentView[]>();
  for (const agent of agents) {
    const projects = agent.projects.length > 0 ? agent.projects : [NO_PROJECT];
    for (const p of projects) {
      const key = p.replace(/\/+$/, "") || "/";
      const list = groups.get(key) ?? [];
      list.push(agent);
      groups.set(key, list);
    }
  }
  const rank = (list: AgentView[]) => ({
    herdr: list.some((a) => a.source === "herdr") ? 1 : 0,
    last: Math.max(0, ...list.map((a) => a.lastActivityAt ?? 0)),
  });
  return [...groups.entries()]
    .map(([project, list]) => ({ project, agents: list }))
    .sort((a, b) => {
      const ra = rank(a.agents);
      const rb = rank(b.agents);
      return rb.herdr - ra.herdr || rb.last - ra.last || a.project.localeCompare(b.project);
    });
}
