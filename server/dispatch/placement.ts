import type { WorkerLaunch, FreshQuota } from "../codexWorkerAccounts/fresh.ts";
// Executor interface, workers tab grid placement, restart naming.

import type { ProviderUsage } from "../../shared/types.ts";
import { HerdrError, startInFreshShell, type HerdrPaneLayout } from "../herdr.ts";
import { WORKERS_TAB_LABEL, type DispatchDecision, type DispatchRequest, type DispatchSlot, type WorkerKind } from "./decide.ts";
import type { QueuedDispatch } from "./queue.ts";

// ---------- Executor Abstraction & Workers Tab Placement ----------

export interface HerdrTabOps {
  listWorkspaces: (socketPath?: string) => Promise<{ workspace_id: string; label?: string | null }[]>;
  createWorkspace: (
    cwd: string | null,
    label: string | null,
    focus: boolean,
    socketPath?: string,
  ) => Promise<{ workspace: { workspace_id: string; label?: string | null }; tab: { tab_id: string }; root_pane: { pane_id: string } }>;
  listTabs: (
    workspaceId: string | null,
    socketPath?: string,
  ) => Promise<{ tab_id: string; workspace_id: string; label: string }[]>;
  createTab: (
    workspaceId: string | null,
    label: string | null,
    cwd: string | null,
    focus: boolean,
    socketPath?: string,
    env?: Record<string, string>,
  ) => Promise<{ tab: { tab_id: string }; root_pane: { pane_id: string; terminal_id?: string } }>;
  listPanes: (
    workspaceId: string | null,
    socketPath?: string,
  ) => Promise<{ pane_id: string; tab_id: string; agent: string | null }[]>;
  splitTargetPane: (
    paneId: string,
    cwd: string | null,
    direction: "right" | "down",
    focus: boolean,
    socketPath?: string,
    env?: Record<string, string>,
  ) => Promise<{ pane_id: string; terminal_id?: string }>;
  /** Optional: without it (and resizePane) a full workers tab grows by splitting its last pane to the right. */
  paneLayout?: (paneId: string, socketPath?: string) => Promise<HerdrPaneLayout>;
  resizePane?: (
    paneId: string,
    direction: "left" | "right" | "up" | "down",
    amount: number,
    socketPath?: string,
  ) => Promise<void>;
}

export interface WorkerGridSplit {
  paneId: string;
  direction: "right" | "down";
  /** After the split, move the root vertical edge so the left column is one third wide (2x2 -> 2x3). */
  leftColumnToThird: boolean;
}

/**
 * Chooses the next split so the workers tab grows 1x1 -> 1x2 -> 2x2 -> 2x3 using only splits:
 * 1 pane: split it right. 2: split the left pane down. 3: split the tall right pane down.
 * 4: split the top-right pane right, then narrow the left column to 1/3. 5: split the wide
 * bottom-right pane right. 6 or more (or an unexpected shape): split the largest pane along its
 * longer side (terminal cells are about twice as tall as wide).
 */
export function planWorkerGridSplit(layout: HerdrPaneLayout): WorkerGridSplit | null {
  const panes = layout.panes;
  if (panes.length === 0) return null;
  const area = (p: (typeof panes)[number]) => p.rect.width * p.rect.height;
  const largest = [...panes].sort((a, b) => area(b) - area(a) || a.rect.y - b.rect.y || a.rect.x - b.rect.x)[0]!;
  const fallback: WorkerGridSplit = {
    paneId: largest.pane_id,
    direction: largest.rect.width / 2 >= largest.rect.height ? "right" : "down",
    leftColumnToThird: false,
  };
  switch (panes.length) {
    case 1:
      return { paneId: panes[0]!.pane_id, direction: "right", leftColumnToThird: false };
    case 2: {
      const left = [...panes].sort((a, b) => a.rect.x - b.rect.x)[0]!;
      return { paneId: left.pane_id, direction: "down", leftColumnToThird: false };
    }
    case 3:
      return { paneId: largest.pane_id, direction: "down", leftColumnToThird: false };
    case 4: {
      const topRight = [...panes].sort((a, b) => a.rect.y - b.rect.y || b.rect.x - a.rect.x)[0]!;
      return { paneId: topRight.pane_id, direction: "right", leftColumnToThird: true };
    }
    case 5:
      return { paneId: largest.pane_id, direction: "right", leftColumnToThird: false };
    default:
      return fallback;
  }
}

async function splitWorkersTabGrid(
  herdr: HerdrTabOps,
  tabPanes: { pane_id: string }[],
  cwd: string | null,
  socketPath: string | undefined,
  env: [] | [Record<string,string>],
): Promise<{ pane_id: string; terminal_id?: string }> {
  const anchor = tabPanes[tabPanes.length - 1]!;
  if (!herdr.paneLayout || !herdr.resizePane) {
    return herdr.splitTargetPane(anchor.pane_id, cwd, "right", false, socketPath, ...env);
  }
  const plan = planWorkerGridSplit(await herdr.paneLayout(anchor.pane_id, socketPath));
  if (!plan) return herdr.splitTargetPane(anchor.pane_id, cwd, "right", false, socketPath, ...env);
  const split = await herdr.splitTargetPane(plan.paneId, cwd, plan.direction, false, socketPath, ...env);
  if (plan.leftColumnToThird) {
    try {
      const after = await herdr.paneLayout(split.pane_id, socketPath);
      const root = after.splits.find(
        (s) => s.direction === "right" && s.rect.x === after.area.x && s.rect.width === after.area.width,
      );
      const leftPane = after.panes.find((p) => p.rect.x === after.area.x);
      const delta = root ? root.ratio - 1 / 3 : 0;
      if (leftPane && delta > 0.01) await herdr.resizePane(leftPane.pane_id, "left", delta, socketPath);
    } catch {
      // Layout is cosmetic: the new pane exists, so a failed resize must not fail the dispatch.
    }
  }
  return split;
}

export interface SplitWorkersTabInput {
  launch?: WorkerLaunch;
  excluded?: ReadonlySet<string>;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  claimedPanes?: Set<string>;
  socketPath?: string;
  tabLabel?: string;
}

/**
 * Allocates a pane in the workstream's `"workers"` herdr tab (without stealing focus):
 * reuses an unclaimed free shell pane in that tab, else splits an existing pane in that tab,
 * else creates the `"workers"` tab (and workspace if needed).
 */
export async function splitWorkerPaneInTab(
  herdr: HerdrTabOps,
  input: SplitWorkersTabInput,
): Promise<{ paneId: string; tabId: string; workspaceId: string; createdTab: boolean; createdShell?: { pane_id: string; terminal_id?: string } }> {
  const env: [] | [Record<string,string>] = input.launch ? [{ CODEX_HOME: input.launch.home }] : [];
  const tabLabel = input.tabLabel ?? WORKERS_TAB_LABEL;
  const cwd = input.cwd ?? null;
  const claimed = input.claimedPanes;
  const spaces = await herdr.listWorkspaces(input.socketPath);
  const existingWs =
    spaces.find((w) => input.workspaceId && w.workspace_id === input.workspaceId) ??
    spaces.find((w) => input.workspaceName && w.label === input.workspaceName);

  let workspaceId: string;
  if (existingWs) {
    workspaceId = existingWs.workspace_id;
  } else {
    const createdWs = await herdr.createWorkspace(cwd, input.workspaceName ?? null, false, input.socketPath);
    workspaceId = createdWs.workspace.workspace_id;
  }

  const tabs = await herdr.listTabs(workspaceId, input.socketPath);
  const workersTab = tabs.find((t) => t.workspace_id === workspaceId && t.label === tabLabel);

  if (!workersTab) {
    const created = await herdr.createTab(workspaceId, tabLabel, cwd, false, input.socketPath, ...env);
    claimed?.add(created.root_pane.pane_id);
    return { ...(input.launch && { createdShell: created.root_pane }), paneId: created.root_pane.pane_id, tabId: created.tab.tab_id, workspaceId, createdTab: true };
  }

  const panes = await herdr.listPanes(workspaceId, input.socketPath);
  const tabPanes = panes.filter((p) => p.tab_id === workersTab.tab_id);
  const freePane = !input.launch && tabPanes.find((p) => !p.agent && !claimed?.has(p.pane_id) && !input.excluded?.has(p.pane_id));
  if (freePane) {
    claimed?.add(freePane.pane_id);
    return { paneId: freePane.pane_id, tabId: workersTab.tab_id, workspaceId, createdTab: false };
  }

  if (tabPanes.length > 0) {
    const split = await splitWorkersTabGrid(herdr, tabPanes, cwd, input.socketPath, env);
    claimed?.add(split.pane_id);
    return { ...(input.launch && { createdShell: split }), paneId: split.pane_id, tabId: workersTab.tab_id, workspaceId, createdTab: false };
  }

  const created = await herdr.createTab(workspaceId, tabLabel, cwd, false, input.socketPath, ...env);
  claimed?.add(created.root_pane.pane_id);
  return { ...(input.launch && { createdShell: created.root_pane }), paneId: created.root_pane.pane_id, tabId: created.tab.tab_id, workspaceId, createdTab: true };
}

export interface SplitWorkerPaneInput {
  attemptId?: string;
  launch?: WorkerLaunch;
  excluded?: ReadonlySet<string>;
  workstreamId: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  tabLabel: string;
}

export interface StartInPaneInput {
  agySession?: string;
  launch?: WorkerLaunch;
  onUnusedShell?: () => void;
  paneId: string;
  name: string;
  kind: WorkerKind;
  model: string | null;
  args: string[];
  workstreamId: string;
  ideaId: string;
  label: string;
  replaceExisting: boolean;
  restore?: DispatchRequest["restore"];
  expectedOccupant?: {
    agentId?: string | null;
    kind?: WorkerKind | null;
    model?: string | null;
    sessionId?: string | null;
  } | null;
  provenance: "dispatch";
}

export interface StartInPaneResult {
  paneId: string;
  agentId?: string | null;
  sessionId?: string | null;
  replacedAgentIds?: string[];
  onPrompted?: () => void;
}

export interface VerifyOccupantInput {
  mode: "reuse" | "restart";
  paneId: string;
  workstreamId: string;
  expectedAgentId?: string | null;
  expectedKind: WorkerKind;
  expectedModel: string | null;
  expectedSessionId?: string | null;
}

export interface AssignWorkerInput {
  bindLocal?(agent: string): void;
  paneId: string;
  agentId?: string | null;
  sessionId?: string | null;
  replacedAgentIds?: readonly string[];
  profileArgs?: string[];
  workstreamId: string;
  ideaId: string;
  label: string;
  task?: string | null;
  actorId?: string | null;
  provenance: "dispatch";
  followUp: boolean;
}

export interface DispatchExecutor {
  sharedCapacity?: boolean;
  /** Same clock used to timestamp registry status events during startup. */
  now?: () => number;
  notifyDropped?: (item: QueuedDispatch, error: string) => Promise<void>;
  verifyRestore?(restore: NonNullable<DispatchRequest["restore"]>, idea: string): void;
  splitWorkerPane(input: SplitWorkerPaneInput): Promise<{ paneId: string; confirm?: (agent: string) => void; onUnusedShell?: () => void } | string>;
  verifyOccupant?(input: VerifyOccupantInput): Promise<void>;
  replacementFailed?(agentId: string): void;
  startInPane(input: StartInPaneInput): Promise<StartInPaneResult | void>;
  prompt(paneId: string, text: string): Promise<void>;
  assign(input: AssignWorkerInput): Promise<void>;
}

/** How many numbered names a restart tries when its own pane still holds the old name. */
const STALE_NAME_RETRIES = 3;

/**
 * Starts a worker agent and returns the name it got. A pane that was just split can still be
 * loading its shell, so herdr refuses with agent_pane_busy: wait that out (startInFreshShell, up
 * to 5 s). A name left on the terminal by an exited agent in this same pane (or a verified stale
 * pane in `staleNamePanes`, such as a previous coordinator's bare shell after moving tabs): retry
 * with -r1..-r3.
 */
export async function startWorkerWithRetries(
  start: (name: string) => Promise<void>,
  baseName: string,
  paneId: string,
  waitForShell: (launch: () => Promise<void>) => Promise<void> = startInFreshShell,
  staleNamePanes: readonly string[] = [],
): Promise<string> {
  const allowedPanes = [paneId, ...staleNamePanes];
  let name = baseName;
  for (let attempt = 1; ; attempt++) {
    try {
      await waitForShell(() => start(name));
      return name;
    } catch (err) {
      if (attempt > STALE_NAME_RETRIES || !nameTakenOnlyByPanes(err, allowedPanes)) throw err;
      name = nextRetryName(baseName, attempt);
    }
  }
}

/** Increments an existing `-r<n>` suffix instead of stacking `-r1-r1`, keeping names within 32 chars. */
export function nextRetryName(baseName: string, attempt: number): string {
  const m = baseName.match(/^(.*)-r(\d+)$/);
  if (m && m[1] && m[2]) {
    const start = Number(m[2]);
    if (Number.isSafeInteger(start) && start >= 0) {
      return retryWorkerName(m[1], start + attempt);
    }
  }
  return retryWorkerName(baseName, attempt);
}

/**
 * True when herdr refused a start with agent_name_taken and every holder of the name is in `paneIds`.
 * herdr keeps an exited agent's launch name on its old terminal, so restarting in place or moving a
 * stopped coordinator to another pane hits the stale name held by the destination or old bare shell.
 */
export function nameTakenOnlyByPanes(err: unknown, paneIds: readonly string[]): boolean {
  if (!(err instanceof HerdrError) || err.code !== "agent_name_taken") return false;
  const allowed = new Set(paneIds.filter(Boolean));
  if (allowed.size === 0) return false;
  const panes = [...err.message.matchAll(/pane_id=(\S+)/g)].map((m) => m[1]);
  return panes.length > 0 && panes.every((p) => typeof p === "string" && allowed.has(p));
}

/**
 * True when herdr refused a start with agent_name_taken and every holder of the name is `paneId`
 * itself. herdr keeps a worker's name on its pane's terminal after the agent exits, so a restart
 * in place hits its own stale name.
 */
export function nameTakenOnlyByPane(err: unknown, paneId: string): boolean {
  return nameTakenOnlyByPanes(err, [paneId]);
}

/** The name for restart attempt `attempt` (1, 2, ...): the base name with a numbered suffix, at most 32 characters. */
export function retryWorkerName(name: string, attempt: number): string {
  const suffix = `-r${attempt}`;
  return name.slice(0, 32 - suffix.length) + suffix;
}

export function workerNameForLabel(label: string, paneId: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20) || "worker";
  // herdr accepts only lowercase names of 1-32 characters, and pane IDs such as "w8:pK" carry capitals.
  const paneSlug = paneId.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(-6) || "pane";
  return `wrk-${slug}-${paneSlug}`.slice(0, 32);
}

/** Server-only hooks. Never copied out of a request or into the volatile queue. */
export interface LocalStart {
  resume?(cwd: string | null): Promise<WorkerLaunch>;
  attemptId?: string;
  quota?: Awaited<ReturnType<FreshQuota>>;
  bind?(agent: string): void;
  excluded: ReadonlySet<string>;
  check(): void;
  decision(decision: DispatchDecision): void;
  prompt(agent: string | null, session: string | null, pane: string, provider: WorkerKind, text: string,
    assign: () => Promise<void>, send: (message: string) => Promise<void>): Promise<void>;
}

export interface DispatchRunInput {
  prepareAgy?(cwd: string): Promise<string>;
  retireIdle?(slots: DispatchSlot[], excluded: ReadonlySet<string>, check: () => void): Promise<void>;
  local?: LocalStart;
  workstreamId: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  slots: readonly DispatchSlot[];
  request: DispatchRequest;
  usage: readonly ProviderUsage[];
  cap?: number;
  warmWindowMs?: number;
  now: number;
}

export type DispatchRunResult =
  | {
      status: "dispatched";
      paneId: string;
      agentId: string | null;
      decision: Exclude<DispatchDecision, { action: "queue" }>;
    }
  | {
      status: "queued";
      decision: Extract<DispatchDecision, { action: "queue" }>;
      queued: QueuedDispatch;
    };

export interface DrainInput {
  workstreamId: string;
  workspaceId?: string | null;
  workspaceName?: string | null;
  cwd?: string | null;
  slots: readonly DispatchSlot[];
  usage: readonly ProviderUsage[];
  cap?: number;
  warmWindowMs?: number;
  now: number;
}

export interface DrainResult {
  dispatched: { item: QueuedDispatch; paneId: string; decision: Exclude<DispatchDecision, { action: "queue" }> }[];
  failed: { item: QueuedDispatch; error: string } | null;
  remaining: number;
}

export interface SlotReservation {
  attemptId?: string;
  accountKey?: WorkerLaunch["key"];
  pane: string;
  workstreamId: string;
  /**
   * "busy": dispatch succeeded and the worker is expected to be running a turn.
   * "failed_occupied": a partial executor failure occurred after mutating or allocating the pane
   * (e.g. splitWorkerPane succeeded before startInPane failed, or startInPane/prompt failed on an
   * existing pane). Held conservatively as unavailable and counted toward cap until cleared.
   */
  status: "busy" | "failed_occupied";
  restorePhase?: "unassigned" | "assigned";
  kind: WorkerKind;
  model: string | null;
  launchArgs: string[];
  label: string;
  idea: string;
  agentId: string | null;
  sessionId: string | null;
  reservedAt: number;
  isNewSlot: boolean;
  observedInSnapshot: boolean;
  observedWorking: boolean;
  baseline: {
    state: string;
    idleSince: number | null;
    sessionId: string | null;
  } | null;
}
