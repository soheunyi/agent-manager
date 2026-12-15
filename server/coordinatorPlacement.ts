import path from "node:path";
import { startWorkerWithRetries } from "./dispatch.ts";
import { isKnownBareShell, startInFreshShell, type HerdrAgent } from "./herdr.ts";
import { coordinatorLaunchName, restorableSession } from "./coordinatorRestore.ts";
import { herdrAgentToView } from "./snapshot.ts";
import { coordinatorHerdrKind } from "./roleDefaults.ts";

/** Label of the herdr tab that holds a workstream's coordinator. */
export const COORDINATOR_TAB_LABEL = "coordinator";

/** Take the occupant's name and Codex title from the same live scan. */
export function coordinatorPaneOccupant(pane: string, agents: readonly HerdrAgent[], names: ReadonlyMap<string, string>) {
  const agent = agents.find((a) => a.pane_id === pane);
  if (!agent) return null;
  const session = agent.agent === "codex"
    ? restorableSession(herdrAgentToView(agent), names, agents.map(herdrAgentToView))
    : agent.agent_session?.value;
  return { ...agent, verifiedSessionId: session ?? null };
}

type PaneOccupant = {
  agent?: string | null;
  name?: string | null;
  agent_session?: { value: string } | null;
  verifiedSessionId?: string | null;
};

/** The herdr calls that choose a pane for a new coordinator. Injected so tests can run without herdr. */
export interface CoordinatorPaneOps {
  listWorkspaces: () => Promise<{ workspace_id: string; label?: string | null }[]>;
  listTabs: (workspaceId: string | null) => Promise<{ tab_id: string; workspace_id: string; label: string }[]>;
  listPanes: (workspaceId: string | null) => Promise<{
    pane_id: string;
    tab_id: string;
    agent: string | null;
    cwd?: string | null;
    foreground_cwd?: string | null;
  }[]>;
  /** The agent herdr reports in the pane, or null for a bare shell. */
  getAgent: (paneId: string) => Promise<PaneOccupant | null>;
  isReadOnlyCodexPane?: (pane: string) => Promise<boolean>;
  /** Program names (argv[0] base names) of the pane's foreground processes, or null if unknown. */
  foregroundPrograms: (paneId: string) => Promise<string[] | null>;
  /**
   * Verified shell environment of an existing pane (or null if unknown/unverified).
   * Pane reuse for non-empty `input.env` (e.g. AGY_CLI_AUTO_COMPACT_OVERRIDE)
   * requires every requested key/value to match.
   */
  paneEnv?: (paneId: string) => Promise<Record<string, string> | null>;
  createTab: (workspaceId: string, label: string, cwd: string | null, env: Record<string, string>) => Promise<{ root_pane: { pane_id: string } }>;
  splitTargetPane: (paneId: string, cwd: string | null, env: Record<string, string>) => Promise<{ pane_id: string }>;
  createWorkspacePane: (cwd: string | null, label: string | null, env: Record<string, string>, tabLabel?: string, focus?: boolean) => Promise<string>;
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
    paneEnv: async (paneId) => {
      const env = knownEnvs.get(paneId);
      // Creation options prove the values we set. An empty environment can inherit shell defaults.
      return env && Object.keys(env).length ? env : null;
    },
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
    createWorkspacePane: async (cwd, label, env, tabLabel, focus) => {
      const paneId = await ops.createWorkspacePane(cwd, label, env, tabLabel, focus);
      knownEnvs.set(paneId, { ...env });
      return paneId;
    },
  };
}

/** The coordinator that the new one replaces: its last pane and how herdr knew it. */
export interface PreviousCoordinator {
  readOnly?: boolean;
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
  /** Provider being started, which can differ from the previous coordinator. */
  kind?: string;
  /** Create a dedicated shell for a preflight that runs before the old coordinator exits. */
  fresh?: boolean;
}

export interface CoordinatorPanePick {
  pane: string;
  where: string;
  /** True when the pane existed before (a shell that may still hold a stale herdr agent name). */
  reused: boolean;
  /** Verified bare-shell panes (such as a moved-from legacy coordinator pane) that may still hold the old launch name in herdr. */
  staleNamePanes?: string[];
  /** A live read-only coordinator keeps its terminal and launch name during replacement. */
  readOnlyPane?: string;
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

function normalizeDir(dir: string | null | undefined): string | null {
  if (!dir) return null;
  const trimmed = dir.trim();
  return trimmed ? path.resolve(trimmed) : null;
}

/** True when no cwd was requested, or the pane's current working directory matches `requestedCwd`. Fails closed when unknown. */
function paneMatchesCwd(
  pane: { cwd?: string | null; foreground_cwd?: string | null },
  requestedCwd: string | null,
): boolean {
  const want = normalizeDir(requestedCwd);
  if (!want) return true;
  const actual = normalizeDir(pane.foreground_cwd || pane.cwd);
  return actual !== null && actual === want;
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
  status?: string;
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
    session: current.session?.id ?? current.stopped?.agentSession ?? (current.kind === "codex" ? null : current.herdr?.agentSession) ?? null,
    ...(current.kind === "codex" && livePane && !current.stopped && current.status === "stopped" ? { readOnly: true } : {}),
  };
}

/**
 * Chooses the pane for a new coordinator. A coordinator always lands in the "coordinator" tab:
 * 1. The previous coordinator's pane, when it is an idle shell in the workspace's "coordinator" tab
 *    with the requested working directory and verified shell env.
 * 2. A free idle shell in the workspace's "coordinator" tab with the requested cwd (when no fresh shell env is needed), else a split of that tab.
 * 3. A new "coordinator" tab in the workstream's workspace.
 * 4. A new workspace with a "coordinator" tab when the workstream has none.
 * Throws CoordinatorStillRunningError when the previous coordinator still runs in its pane or when
 * occupancy of its existing pane cannot be conclusively verified.
 */
export async function coordinatorPane(ops: CoordinatorPaneOps, input: CoordinatorPaneInput): Promise<CoordinatorPanePick> {
  const prev = input.previous;
  const prevKind = prev?.kind ? (programKind(prev.kind) ?? prev.kind) : null;
  const allPanes = prev?.pane ? await ops.listPanes(null) : [];
  const prevPane = prev?.pane ? allPanes.find((p) => p.pane_id === prev.pane) : undefined;
  let readOnlyPane: string | undefined;
  let reusePrev = false;
  let prevStoppedNoAgent = false;
  if (prev?.pane && prevPane) {
    let occupantKnown = true;
    let occupant: PaneOccupant | null = null;
    try {
      occupant = await ops.getAgent(prevPane.pane_id);
    } catch {
      occupantKnown = false;
    }
    if (occupant?.agent) {
      const sameName = !!prev.name && !!occupant.name && sameNameFamily(prev.name, occupant.name);
      const occupantKind = programKind(occupant.agent) ?? occupant.agent;
      const sameKind = !!prevKind && occupantKind === prevKind;
      // On stopped herdr views, prev.name may be absent/stale, and Codex shares one daemon so
      // agent_session may be null or belong to another pane. If the same provider runs in prevPane
      // without a clearly distinct non-coordinator name, refuse rather than start a duplicate.
      const couldBeSameCoordinator = sameKind && (!prev.name || !occupant.name || occupant.name.startsWith("coord-"));
      const sid = occupantKind === "codex" ? occupant.verifiedSessionId : occupant.agent_session?.value;
      const sameSession = sameKind && !!prev.session && sid === prev.session;
      if (prev.readOnly && occupantKind === "codex" && (occupant.name ?? null) === prev.name &&
          !(sid && prev.session && sid !== prev.session) && await ops.isReadOnlyCodexPane?.(prevPane.pane_id)) {
        readOnlyPane = prevPane.pane_id;
      } else if (sameName || couldBeSameCoordinator || sameSession) {
        throw new CoordinatorStillRunningError(prevPane.pane_id, `herdr lists ${occupant.agent} ${occupant.name ?? ""}`.trim());
      }
      // Another distinct agent took the pane over: leave it alone.
    } else {
      if (prevPane.agent && prevKind && (programKind(prevPane.agent) ?? prevPane.agent) === prevKind) {
        throw new CoordinatorStillRunningError(prevPane.pane_id, `herdr lists ${prevPane.agent}`);
      }
      const programs = await ops.foregroundPrograms(prevPane.pane_id).catch(() => null);
      if (!programs?.length) {
        // Require a conclusive occupancy check before replacing a coordinator whose pane still exists.
        throw new CoordinatorStillRunningError(
          prevPane.pane_id,
          occupantKnown
            ? "could not inspect foreground processes to confirm the previous coordinator stopped"
            : "could not inspect the pane's agent or foreground processes",
        );
      }
      if (prevKind && programs.some((p) => programKind(p) === prevKind)) {
        throw new CoordinatorStillRunningError(prevPane.pane_id, `a ${prev.kind} process is in the foreground`);
      }
      prevStoppedNoAgent = !prevPane.agent && !programs.some((p) => programKind(p) !== undefined);
      reusePrev = !prevPane.agent && isKnownBareShell(programs);
    }
  }

  const spaces = await ops.listWorkspaces();
  const found =
    spaces.find((w) => input.workspaceId && w.workspace_id === input.workspaceId) ??
    spaces.find((w) => input.workspaceName && w.label === input.workspaceName);

  // If the new coordinator requires pane-creation env (e.g. agy's AGY_CLI_AUTO_COMPACT_OVERRIDE),
  // fail closed unless the pane's shell environment is verified to match.
  const agy = coordinatorHerdrKind(input.kind ?? prevKind) === "agy";
  const needsPaneEnv = agy || Object.keys(input.env).length > 0;
  let canReusePrevEnv = !needsPaneEnv;
  if (needsPaneEnv && reusePrev && prevPane && ops.paneEnv) {
    const actualEnv = await ops.paneEnv(prevPane.pane_id).catch(() => null);
    canReusePrevEnv = actualEnv !== null &&
      (!agy || actualEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE === input.env.AGY_CLI_AUTO_COMPACT_OVERRIDE) &&
      Object.entries(input.env).every(([k, v]) => actualEnv[k] === v);
  }

  // When moving away from a previous pane verified to hold no live agent (e.g. out of a legacy
  // workers or non-coordinator tab, wrong cwd, busy shell, or agy env mismatch), herdr may still retain
  // the old coordinator launch name on that terminal.
  const staleNamePanes = prevStoppedNoAgent && prevPane ? [prevPane.pane_id] : [];
  const staleField = readOnlyPane ? { readOnlyPane } : staleNamePanes.length > 0 ? { staleNamePanes } : {};

  if (!found) {
    const pane = await ops.createWorkspacePane(input.cwd, input.workspaceName || null, input.env, COORDINATOR_TAB_LABEL, !input.fresh);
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

  if (!input.fresh && reusePrev && prevPane && canReusePrevEnv && coordTab && prevPane.tab_id === coordTab.tab_id && paneMatchesCwd(prevPane, input.cwd)) {
    return { pane: prevPane.pane_id, where: "the previous coordinator's pane", reused: true };
  }

  if (coordTab) {
    const tabPanes = (await ops.listPanes(found.workspace_id)).filter((p) => p.tab_id === coordTab.tab_id);
    if (!input.fresh && !needsPaneEnv) {
      for (const p of tabPanes) {
        if (p.agent || p.pane_id === readOnlyPane) continue;
        if (!paneMatchesCwd(p, input.cwd)) continue;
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
    async (candidate) => {
      if (pick.readOnlyPane && !await ops.isReadOnlyCodexPane?.(pick.readOnlyPane)) {
        throw new CoordinatorStillRunningError(pick.readOnlyPane, "read-only status is no longer confirmed");
      }
      await ops.startAgent(pick.pane, candidate);
    },
    coordinatorLaunchName(input.baseName, input.previous?.pane ? input.previous.name : null),
    pick.pane,
    ops.waitForShell ?? startInFreshShell,
    pick.readOnlyPane ? [pick.readOnlyPane] : pick.staleNamePanes ?? [],
  );
  return { ...pick, name };
}
