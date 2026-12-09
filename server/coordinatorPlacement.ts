import { startWorkerWithRetries, WORKERS_TAB_LABEL } from "./dispatch.ts";
import { startInFreshShell } from "./herdr.ts";
import { coordinatorHerdrKind } from "./roleDefaults.ts";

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
  /**
   * Verified shell environment of an existing pane (or null if unknown/unverified).
   * When present, pane reuse for non-empty `input.env` (e.g. AGY_CLI_AUTO_COMPACT_OVERRIDE)
   * requires every requested key/value to match.
   */
  paneEnv?: (paneId: string) => Promise<Record<string, string> | null>;
  createTab: (workspaceId: string, label: string, cwd: string | null, env: Record<string, string>) => Promise<{ root_pane: { pane_id: string } }>;
  splitTargetPane: (paneId: string, cwd: string | null, env: Record<string, string>) => Promise<{ pane_id: string }>;
  createWorkspacePane: (cwd: string | null, label: string | null, env: Record<string, string>, tabLabel?: string) => Promise<string>;
}

/**
 * Wraps `CoordinatorPaneOps` to record the shell env passed when creating coordinator panes and expose
 * `paneEnv` so pane reuse fails closed unless every requested env entry (such as
 * `AGY_CLI_AUTO_COMPACT_OVERRIDE`) is verified to match.
 */
export function withCoordinatorPaneEnvTracking(
  ops: CoordinatorPaneOps,
  knownEnvs: Map<string, Record<string, string>> = new Map(),
): CoordinatorPaneOps {
  return {
    ...ops,
    paneEnv: async (paneId) => knownEnvs.get(paneId) ?? null,
    createTab: async (workspaceId, label, cwd, env) => {
      const created = await ops.createTab(workspaceId, label, cwd, env);
      knownEnvs.set(created.root_pane.pane_id, { ...env });
      return created;
    },
    splitTargetPane: async (paneId, cwd, env) => {
      const split = await ops.splitTargetPane(paneId, cwd, env);
      knownEnvs.set(split.pane_id, { ...env });
      return split;
    },
    createWorkspacePane: async (cwd, label, env, tabLabel) => {
      const paneId = await ops.createWorkspacePane(cwd, label, env, tabLabel);
      knownEnvs.set(paneId, { ...env });
      return paneId;
    },
  };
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
  /** Verified bare-shell panes (such as a moved-from legacy coordinator pane) that may still hold the old launch name in herdr. */
  staleNamePanes?: string[];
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

const PROGRAM_KIND: Record<string, string> = { claude: "claude", codex: "codex", agy: "agy", "agy-cli": "agy", antigravity: "agy" };

/** The agent kind a foreground program or herdr kind string refers to, or undefined for a shell or another program. */
function programKind(program: string): string | undefined {
  return PROGRAM_KIND[(program.split("/").pop() ?? program).toLowerCase()];
}

/** True only when foreground process info was readable AND contains no agent process. Fails closed on null. */
function isKnownBareShell(programs: string[] | null): boolean {
  return programs !== null && !programs.some((p) => programKind(p) !== undefined);
}

/** True when `candidate` is `base` with a `retryWorkerName` `-r<n>` suffix (accounting for 32-char truncation). */
function isRetryNameOf(base: string, candidate: string): boolean {
  const m = candidate.match(/^(.*)-r(\d+)$/);
  if (!m) return false;
  const suffixLen = m[2]!.length + 2;
  return m[1] === base.slice(0, 32 - suffixLen);
}

function sameNameFamily(a: string, b: string): boolean {
  if (a === b) return true;
  if (isRetryNameOf(a, b) || isRetryNameOf(b, a)) return true;
  const stripA = a.replace(/-r\d+$/, "");
  const stripB = b.replace(/-r\d+$/, "");
  return stripA.length > 0 && stripA === stripB;
}

/**
 * Extracts previous-coordinator identity from a snapshot view, including stopped herdr views whose
 * `herdr` field is absent (where `title` holds the stored herdr launch name).
 */
export function previousCoordinatorOf(current: {
  kind: string;
  title?: string;
  location?: { kind: string; paneId?: string } | null;
  session?: { id: string } | null;
  herdr?: { paneId: string; name?: string | null; agentSession?: string | null } | null;
  stopped?: { paneId?: string | null; agentSession?: string | null } | null;
} | null | undefined): PreviousCoordinator | null {
  if (!current) return null;
  const livePane = current.location
    ? current.location.kind === "herdr"
      ? (current.location.paneId ?? null)
      : null
    : current.stopped
      ? null
      : (current.herdr?.paneId ?? null);
  const pane = livePane ?? current.stopped?.paneId ?? null;
  const stoppedName =
    current.stopped && current.title && current.title !== current.stopped.paneId && current.title !== "stopped agent"
      ? current.title
      : null;
  return {
    pane,
    kind: coordinatorHerdrKind(current.kind),
    name: current.herdr?.name ?? stoppedName,
    session: current.session?.id ?? current.herdr?.agentSession ?? current.stopped?.agentSession ?? null,
  };
}

/**
 * Chooses the pane for a new coordinator. A coordinator never goes into the workers tab:
 * 1. The previous coordinator's pane, when it is a bare shell outside the workers tab (and has the needed shell env).
 * 2. A free pane in the workspace's "coordinator" tab (when no fresh shell env is needed), else a split of that tab.
 * 3. A new "coordinator" tab in the workstream's workspace.
 * 4. A new workspace when the workstream has none.
 * Throws CoordinatorStillRunningError when the previous coordinator still runs in its pane.
 */
export async function coordinatorPane(ops: CoordinatorPaneOps, input: CoordinatorPaneInput): Promise<CoordinatorPanePick> {
  const prev = input.previous;
  const prevKind = prev?.kind ? (programKind(prev.kind) ?? prev.kind) : null;
  const allPanes = prev?.pane ? await ops.listPanes(null) : [];
  const prevPane = prev?.pane ? allPanes.find((p) => p.pane_id === prev.pane) : undefined;
  let reusePrev = false;
  if (prev?.pane && prevPane) {
    const occupant = await ops.getAgent(prevPane.pane_id).catch(() => null);
    if (occupant?.agent) {
      const sameName = !!prev.name && !!occupant.name && sameNameFamily(prev.name, occupant.name);
      const sameSession = !!prev.session && occupant.agent_session?.value === prev.session;
      const occupantKind = programKind(occupant.agent) ?? occupant.agent;
      const sameKind = !!prevKind && occupantKind === prevKind;
      // On stopped herdr views, prev.name may be absent/stale, and Codex shares one daemon so
      // agent_session may be null or belong to another pane. If the same provider runs in prevPane
      // without a clearly distinct non-coordinator name, refuse rather than start a duplicate.
      const couldBeSameCoordinator = sameKind && (!prev.name || !occupant.name || occupant.name.startsWith("coord-"));
      if (sameName || sameSession || couldBeSameCoordinator) {
        throw new CoordinatorStillRunningError(prevPane.pane_id, `herdr lists ${occupant.agent} ${occupant.name ?? ""}`.trim());
      }
      // Another agent took the pane over: leave it alone.
    } else {
      if (prevPane.agent && prevKind && (programKind(prevPane.agent) ?? prevPane.agent) === prevKind) {
        throw new CoordinatorStillRunningError(prevPane.pane_id, `herdr lists ${prevPane.agent}`);
      }
      const programs = await ops.foregroundPrograms(prevPane.pane_id).catch(() => null);
      if (prevKind && (programs ?? []).some((p) => programKind(p) === prevKind)) {
        throw new CoordinatorStillRunningError(prevPane.pane_id, `a ${prev.kind} process is in the foreground`);
      }
      // Fail closed when foreground processes cannot be read: never treat an unknown pane as a bare shell.
      reusePrev = !prevPane.agent && isKnownBareShell(programs);
    }
  }

  const spaces = await ops.listWorkspaces();
  const found =
    spaces.find((w) => input.workspaceId && w.workspace_id === input.workspaceId) ??
    spaces.find((w) => input.workspaceName && w.label === input.workspaceName);

  // If the new coordinator requires pane-creation env (e.g. agy's AGY_CLI_AUTO_COMPACT_OVERRIDE), only
  // reuse prevPane when its shell environment is verified to match; otherwise split/create a fresh pane.
  const needsPaneEnv = Object.keys(input.env).length > 0;
  let canReusePrevEnv = !needsPaneEnv;
  if (needsPaneEnv && reusePrev && prevPane) {
    if (ops.paneEnv) {
      const actualEnv = await ops.paneEnv(prevPane.pane_id).catch(() => null);
      canReusePrevEnv = actualEnv !== null && Object.entries(input.env).every(([k, v]) => actualEnv[k] === v);
    } else {
      // Legacy callers/mocks without paneEnv fall back to previous-kind check; production wires paneEnv.
      canReusePrevEnv = prevKind === "agy";
    }
  }

  if (reusePrev && prevPane && canReusePrevEnv) {
    // Fail closed when tabs cannot be listed or the pane's tab is unknown: never risk reusing a workers-tab pane.
    const tabs = await ops.listTabs(null).catch(() => null);
    const tab = tabs?.find((t) => t.tab_id === prevPane.tab_id);
    if (tab && tab.label !== WORKERS_TAB_LABEL) {
      return { pane: prevPane.pane_id, where: "the previous coordinator's pane", reused: true };
    }
  }

  // When moving away from a verified bare-shell previous pane (e.g. out of the legacy workers tab or
  // because agy needs a fresh env pane), herdr may still retain the old coordinator launch name on it.
  const staleNamePanes = reusePrev && prevPane ? [prevPane.pane_id] : [];
  const staleField = staleNamePanes.length > 0 ? { staleNamePanes } : {};

  if (!found) {
    const pane = await ops.createWorkspacePane(input.cwd, input.workspaceName || null, input.env, COORDINATOR_TAB_LABEL);
    return {
      pane,
      where: input.workspaceName
        ? `the "${COORDINATOR_TAB_LABEL}" tab of a new workspace "${input.workspaceName}"`
        : `the "${COORDINATOR_TAB_LABEL}" tab of a new workspace`,
      reused: false,
      ...staleField,
    };
  }
  const wsLabel = found.label || found.workspace_id;
  const tabs = await ops.listTabs(found.workspace_id);
  const coordTab = tabs.find((t) => t.workspace_id === found.workspace_id && t.label === COORDINATOR_TAB_LABEL);
  if (coordTab) {
    const tabPanes = (await ops.listPanes(found.workspace_id)).filter((p) => p.tab_id === coordTab.tab_id);
    if (!needsPaneEnv) {
      for (const p of tabPanes) {
        if (p.agent) continue;
        if (!isKnownBareShell(await ops.foregroundPrograms(p.pane_id).catch(() => null))) continue;
        return {
          pane: p.pane_id,
          where: `a free pane in the "${COORDINATOR_TAB_LABEL}" tab of workspace ${wsLabel}`,
          reused: true,
          ...staleField,
        };
      }
    }
    const target = tabPanes[0];
    if (target) {
      const split = await ops.splitTargetPane(target.pane_id, input.cwd, input.env);
      return {
        pane: split.pane_id,
        where: `a new pane in the "${COORDINATOR_TAB_LABEL}" tab of workspace ${wsLabel}`,
        reused: false,
        ...staleField,
      };
    }
  }
  const created = await ops.createTab(found.workspace_id, COORDINATOR_TAB_LABEL, input.cwd, input.env);
  return {
    pane: created.root_pane.pane_id,
    where: `a new "${COORDINATOR_TAB_LABEL}" tab in workspace ${wsLabel}`,
    reused: false,
    ...staleField,
  };
}

/**
 * Picks a coordinator pane and starts the coordinator in it, retrying with a numbered suffix when
 * herdr reports `agent_name_taken` held only by the destination pane or a moved-from bare-shell pane.
 */
export async function placeAndStartCoordinator(
  ops: CoordinatorPaneOps & {
    startAgent: (paneId: string, name: string) => Promise<void>;
    waitForShell?: (launch: () => Promise<void>) => Promise<void>;
  },
  input: CoordinatorPaneInput & { baseName: string },
): Promise<CoordinatorPanePick & { name: string }> {
  const pick = await coordinatorPane(ops, input);
  const name = await startWorkerWithRetries(
    (candidate) => ops.startAgent(pick.pane, candidate),
    input.baseName,
    pick.pane,
    ops.waitForShell ?? startInFreshShell,
    pick.staleNamePanes ?? [],
  );
  return { ...pick, name };
}
