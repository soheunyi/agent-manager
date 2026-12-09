import { WORKERS_TAB_LABEL } from "./dispatch.ts";

/** Label of the herdr tab that holds a workstream's coordinator. */
export const COORDINATOR_TAB_LABEL = "coordinator";

/** The herdr calls that choose a pane for a new coordinator. Injected so tests can run without herdr. */
export interface CoordinatorPaneOps {
  listWorkspaces: () => Promise<{ workspace_id: string; label?: string | null }[]>;
  listTabs: (workspaceId: string | null) => Promise<{ tab_id: string; workspace_id: string; label: string }[]>;
  listPanes: (workspaceId: string | null) => Promise<{ pane_id: string; tab_id: string; agent: string | null }[]>;
  /** The agent herdr reports in the pane, or null for a bare shell. */
  getAgent: (paneId: string) => Promise<{ agent?: string | null; name?: string | null; agent_session?: { value: string } | null } | null>;
  /** Program names (argv[0] base names) of the pane's foreground processes, or null if unknown. */
  foregroundPrograms: (paneId: string) => Promise<string[] | null>;
  createTab: (workspaceId: string, label: string, cwd: string | null, env: Record<string, string>) => Promise<{ root_pane: { pane_id: string } }>;
  splitTargetPane: (paneId: string, cwd: string | null, env: Record<string, string>) => Promise<{ pane_id: string }>;
  createWorkspacePane: (cwd: string | null, label: string | null, env: Record<string, string>) => Promise<string>;
}

/** The coordinator that the new one replaces: its last pane and how herdr knew it. */
export interface PreviousCoordinator {
  pane: string | null;
  kind: string | null;
  name: string | null;
  session: string | null;
}

export interface CoordinatorPaneInput {
  workspaceId: string | null;
  workspaceName: string;
  cwd: string | null;
  env: Record<string, string>;
  previous: PreviousCoordinator | null;
}

export interface CoordinatorPanePick {
  pane: string;
  where: string;
  /** True when the pane existed before (a shell that may still hold a stale herdr agent name). */
  reused: boolean;
}

/**
 * The previous coordinator still runs in its pane. Starting another one elsewhere would give the
 * workstream two coordinators, so the start is refused.
 */
export class CoordinatorStillRunningError extends Error {
  readonly pane: string;
  constructor(pane: string, detail: string) {
    super(`the previous coordinator still runs in ${pane} (${detail}); open or stop it before starting another`);
    this.pane = pane;
  }
}

const PROGRAM_KIND: Record<string, string> = { claude: "claude", codex: "codex", agy: "agy", antigravity: "agy" };

/** The agent kind a foreground program is, or undefined for a shell or another program. */
function programKind(program: string): string | undefined {
  return PROGRAM_KIND[(program.split("/").pop() ?? program).toLowerCase()];
}

function runsAnyAgent(programs: string[] | null): boolean {
  return (programs ?? []).some((p) => programKind(p) !== undefined);
}

/**
 * Chooses the pane for a new coordinator. A coordinator never goes into the workers tab:
 * 1. The previous coordinator's pane, when it is a bare shell outside the workers tab.
 * 2. A free pane in the workspace's "coordinator" tab, else a split of that tab.
 * 3. A new "coordinator" tab in the workstream's workspace.
 * 4. A new workspace when the workstream has none.
 * Throws CoordinatorStillRunningError when the previous coordinator still runs in its pane.
 */
export async function coordinatorPane(ops: CoordinatorPaneOps, input: CoordinatorPaneInput): Promise<CoordinatorPanePick> {
  const prev = input.previous;
  const allPanes = prev?.pane ? await ops.listPanes(null) : [];
  const prevPane = prev?.pane ? allPanes.find((p) => p.pane_id === prev.pane) : undefined;
  let reusePrev = false;
  if (prev?.pane && prevPane) {
    const occupant = await ops.getAgent(prevPane.pane_id).catch(() => null);
    if (occupant?.agent) {
      const sameName = !!prev.name && occupant.name === prev.name;
      const sameSession = !!prev.session && occupant.agent_session?.value === prev.session;
      if (sameName || sameSession) throw new CoordinatorStillRunningError(prevPane.pane_id, `herdr lists ${occupant.agent} ${occupant.name ?? ""}`.trim());
      // Another agent took the pane over: leave it alone.
    } else {
      const programs = await ops.foregroundPrograms(prevPane.pane_id).catch(() => null);
      if (prev.kind && (programs ?? []).some((p) => programKind(p) === prev.kind)) throw new CoordinatorStillRunningError(prevPane.pane_id, `a ${prev.kind} process is in the foreground`);
      reusePrev = !prevPane.agent && !runsAnyAgent(programs);
    }
  }

  const spaces = await ops.listWorkspaces();
  const found =
    spaces.find((w) => input.workspaceId && w.workspace_id === input.workspaceId) ??
    spaces.find((w) => input.workspaceName && w.label === input.workspaceName);

  if (reusePrev && prevPane) {
    const tabs = await ops.listTabs(null).catch(() => []);
    const tab = tabs.find((t) => t.tab_id === prevPane.tab_id);
    if (tab?.label !== WORKERS_TAB_LABEL) return { pane: prevPane.pane_id, where: "the previous coordinator's pane", reused: true };
  }

  if (!found) {
    const pane = await ops.createWorkspacePane(input.cwd, input.workspaceName || null, input.env);
    return { pane, where: input.workspaceName ? `a new workspace "${input.workspaceName}"` : "a new workspace", reused: false };
  }
  const wsLabel = found.label || found.workspace_id;
  const tabs = await ops.listTabs(found.workspace_id);
  const coordTab = tabs.find((t) => t.workspace_id === found.workspace_id && t.label === COORDINATOR_TAB_LABEL);
  if (coordTab) {
    const tabPanes = (await ops.listPanes(found.workspace_id)).filter((p) => p.tab_id === coordTab.tab_id);
    for (const p of tabPanes) {
      if (p.agent) continue;
      if (runsAnyAgent(await ops.foregroundPrograms(p.pane_id).catch(() => null))) continue;
      return { pane: p.pane_id, where: `a free pane in the "${COORDINATOR_TAB_LABEL}" tab of workspace ${wsLabel}`, reused: true };
    }
    const target = tabPanes[0];
    if (target) {
      const split = await ops.splitTargetPane(target.pane_id, input.cwd, input.env);
      return { pane: split.pane_id, where: `a new pane in the "${COORDINATOR_TAB_LABEL}" tab of workspace ${wsLabel}`, reused: false };
    }
  }
  const created = await ops.createTab(found.workspace_id, COORDINATOR_TAB_LABEL, input.cwd, input.env);
  return { pane: created.root_pane.pane_id, where: `a new "${COORDINATOR_TAB_LABEL}" tab in workspace ${wsLabel}`, reused: false };
}
