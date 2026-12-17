import { prepareAgySession, trackAgyLaunch } from "./agySession.ts";
import { verifiedHerdrCodexSession } from "../codexThreads.ts";
// DispatchRuntime: production wiring of the coordinator to herdr, registry and snapshot.

import { randomUUID } from "node:crypto";
import { createApprovedDispatchPool } from "./approvedPool.ts";
import { localCapacityObserver } from "./localCapacityObserver.ts";
import { ReplacementNotices } from "./replacementNotices.ts";
import { localProject, localWorkstreamProject } from "../localProject.ts";
import type { AgentView, Snapshot, WorkstreamView } from "../../shared/types.ts";
import { placeIndex } from "../../shared/places.ts";
import {
  TAIL_LINES,
  cleanTail,
  finalReplyFromTail,
  healthRefOf,
  isComposerChromeLine,
  matchLiveResumeSession,
  readyWorkerReply,
  safeResumeSession,
  workerPaneNeedsInput,
  type WorkerEvent,
} from "../health.ts";
import {
  HerdrError, foregroundProgramNames, isKnownBareShell,
  READY_POLL_MS,
  READY_TIMEOUT_MS,
  resetPaneToShell,
  waitForAgentReady,
  type HerdrAgent,
  type HerdrPane,
  type HerdrProcessInfo,
  type HerdrTab,
  type ResetPaneOptions,
} from "../herdr.ts";
import { mainWorkspace } from "../open.ts";
import { roleContextArgs } from "../roleDefaults.ts";
import { assessIdleWorker, composerInputLines, composerState, type PaneRejection } from "../workerReadiness.ts";
import { RegistryError, type Registry } from "../registry.ts";
import { herdrAgentToView, herdrProduct, livePaneOf } from "../snapshot.ts";
import {
  DispatchError,
  HAND_STARTED_ALERT_DEDUPE_MS,
  PaneRejectedError,
  SESSION_ROTATE_SKEW_MS,
  WORKERS_TAB_LABEL,
  findFollowUpSlot,
  isSlotAvailable,
  normalizeFollowUp,
  normalizeWorkerKind,
  slotIdentity,
  parseLaunchArgs,
  stoppedRestoreTarget,
  tokenizeLaunchArgs,
  waitingMessagesReason,
  type DispatchDecision,
  type DispatchRequest,
  type DispatchSlot,
  type ExecutorDefaults,
  type ExecutorTier,
  type WorkerKind,
} from "./decide.ts";
import { DispatchQueue } from "./queue.ts";
import {
  splitWorkerPaneInTab,
  startWorkerWithRetries,
  type DispatchExecutor,
  type DispatchRunResult,
  type DispatchRunInput,
  type DrainResult,
  type HerdrTabOps,
  type SlotReservation,
  type VerifyOccupantInput,
} from "./placement.ts";
import { DispatchCoordinator, SharedCapacityUnavailable } from "./coordinator.ts";
import {
  buildSlotsFromDispatched,
  dispatchRegistryOf,
  readGitDiffStat,
  type DispatchRegistry,
  type TurnEndEvent,
} from "./slots.ts";

export interface DispatchRuntimeHerdr extends HerdrTabOps {
  closeRetiredShell?: (paneId: string, socketPath?: string) => Promise<void>;
  getPane?: (paneId: string, socketPath?: string, timeoutMs?: number) => Promise<HerdrPane | null>;
  getAgent: (target: string, socketPath?: string, timeoutMs?: number) => Promise<HerdrAgent | null>;
  getPaneProcessInfo?: (paneId: string, socketPath?: string, timeoutMs?: number) => Promise<HerdrProcessInfo | null>;
  startAgent: (paneId: string, name: string, kind: string, args: string[], socketPath?: string) => Promise<void>;
  waitForAgentReady?: (paneId: string, expectedKind: string, expectedName: string) => Promise<HerdrAgent>;
  resetPaneToShell?: (paneId: string, opts?: ResetPaneOptions) => Promise<void>;
  promptAgent: (paneId: string, text: string, socketPath?: string) => Promise<void>;
  readWorkerScreen?: (paneId: string, socketPath?: string) => Promise<string>;
  /** Visible screen with ANSI styling, to tell a dim suggestion from a typed draft. */
  readWorkerScreenAnsi?: (paneId: string, socketPath?: string) => Promise<string>;
  readAgent: (paneId: string, lines: number, socketPath?: string) => Promise<string>;
}

function processKindOfExecutable(exe: string): WorkerKind | null {
  const base = (exe.split("/").pop() ?? exe).trim().toLowerCase();
  if (base === "claude") return "claude";
  if (base === "codex") return "codex";
  if (base === "agy" || base === "antigravity") return "agy";
  return null;
}

export interface DispatchRuntimeDeps {
  registry: Registry;
  /** Trusted operator opt-in. The normal local daemon has no remote authority. */
  sharedDispatch?: {
    ledger: Parameters<typeof createApprovedDispatchPool>[0];
    current: Parameters<typeof createApprovedDispatchPool>[1];
  };
  dispatchRegistry?: DispatchRegistry;
  herdr: DispatchRuntimeHerdr;
  socketPath?: string;
  getSnapshot: () => Snapshot;
  getTerminalTitles?: () => ReadonlyMap<string, string>;
  refresh: () => Promise<void>;
  scheduleRefresh: () => void;
  beforePrompt?: (agent: AgentView) => () => void;
  onAssignment?: (agent: AgentView, workstream: string, idea: string, at: number) => void;
  sendQueueNotice?: (coordinator: AgentView, text: string) => Promise<boolean>;
  alertMain: (s: Snapshot, ws: WorkstreamView, text: string) => Promise<void>;
  readDiffStat?: (cwd: string | null) => Promise<string>;
  now?: () => number;
  bindAttempts?: number;
  bindDelayMs?: number;
  cap?: number;
  warmWindowMs?: number;
  /** Executor defaults per kind (config/worker-defaults.json). */
  executorDefaults?: ExecutorDefaults;
}

export interface DispatchFromActionInput {
  actor: AgentView;
  workstream: WorkstreamView;
  nodeId: string;
  request: DispatchRequest;
}

export type DispatchActionOutput =
  | {
      decision: Exclude<DispatchDecision["action"], "queue">;
      pane: string;
      kind: WorkerKind;
      model: string | null;
      idea: string;
      label: string;
      agent?: string;
      handoff?: string;
      /** Executor tier applied (present when defaults are configured). */
      tier?: ExecutorTier;
      /** True when a heavy request ran on the light tier because the provider's usage was low. */
      tierDowngraded?: boolean;
      tierReason?: string;
      /** The coordinator's named model, ignored because worker defaults set the tier's model. */
      modelIgnored?: string;
    }
  | {
      queued: true;
      position: number;
      id: string;
      reason: string;
      modelIgnored?: string;
    };

export class DispatchRuntime {
  private readonly deps: DispatchRuntimeDeps;
  private readonly now: () => number;
  private readonly readDiffStat: (cwd: string | null) => Promise<string>;
  private readonly launchArgsByPane = new Map<string, string[]>();
  private readonly launchArgsCache = new Map<string, { occupantKey: string; args: string[] }>();
  private liveLaunchArgsSnapshot: ReadonlyMap<string, string | readonly string[]> = new Map();
  private readonly agentIdByPane = new Map<string, string>();
  private readonly summariesByAgent = new Map<string, { summary?: string | null; diffStat?: string | null; withheld?: boolean }>();
  private readonly launchTerminals = new Map<string,string>();
  private readonly secondaryShells = new Set<string>();
  // Only this runtime's fresh splits and tab creations confer close authority.
  // Registry history excludes reuse after restart but never authorizes closing.
  private readonly createdSecondary = new Map<string, {
    ws: string; terminal: string; session: string; attempt: string; exiting: boolean;
  }>();
  private readonly claimedPanes = new Set<string>();
  private readonly inFlightPanes = new Set<string>();

  /**
   * Ends a pane's dispatch reservation. claimedPanes only guards the gap between choosing a pane and
   * the agent showing in herdr; kept forever it made a stopped worker's bare shell look taken, so the
   * workers tab split a 7th pane instead of reusing it.
   */
  private releasePane(paneId: string): void {
    this.launchTerminals.delete(paneId);
    this.inFlightPanes.delete(paneId);
    this.claimedPanes.delete(paneId);
  }
  private readonly wsWorkspaceIds = new Map<string, string>();
  private readonly handStartedTabAlerted = new Set<string>();
  private readonly handStartedAssignAlerted = new Set<string>();
  readonly notices = new ReplacementNotices();
  readonly queue = new DispatchQueue();
  readonly coordinator: DispatchCoordinator;
  readonly sharedPool?: ReturnType<typeof createApprovedDispatchPool>;

  constructor(deps: DispatchRuntimeDeps) {
    this.deps = deps;
    // A stopped CLI leaves its CODEX_HOME on the shell, including across daemon restarts.
    for (const pane of deps.registry?.secondaryWorkerPanes?.() ?? []) this.secondaryShells.add(pane);
    this.now = deps.now ?? Date.now;
    this.readDiffStat = deps.readDiffStat ?? ((cwd) => readGitDiffStat(cwd));
    this.coordinator = new DispatchCoordinator(this.createExecutor(), this.queue, this.deps.executorDefaults ?? {});
    if (deps.sharedDispatch) {
      const { ledger, current } = deps.sharedDispatch;
      // Refuse another connection to a registry too, before writing any dispatch tables.
      if (deps.dispatchRegistry || typeof current !== "function" || ledger === deps.registry.getDatabase() ||
          ledger.prepare("PRAGMA database_list").all().some(row => row.name !== "main" && row.name !== "temp") ||
          ledger.prepare("SELECT 1 FROM main.sqlite_schema WHERE name IN ('agents','dispatch_workers','workstreams')").get())
        throw new Error("Shared capacity requires one local registry and a separate ownership ledger");
      this.sharedPool = createApprovedDispatchPool(ledger, current,
        localCapacityObserver(deps.registry, this.coordinator, deps.getSnapshot));
    }
  }

  private findDispatchReg(): DispatchRegistry | null {
    return this.deps.dispatchRegistry ?? dispatchRegistryOf(this.deps.registry);
  }

  private getDispatchReg(): DispatchRegistry {
    const dr = this.findDispatchReg();
    if (!dr) {
      throw new DispatchError(501, "dispatch_registry_missing", "registry does not implement dispatch_workers contract");
    }
    return dr;
  }

  workstreamCwd(s: Snapshot, wsId: string): string | null {
    const ws = (s.workstreams ?? []).find((w) => w.id === wsId);
    const main = ws?.mainId ? s.agents.find((a) => a.id === ws.mainId) : undefined;
    const places = placeIndex(s.agents, s.workstreams ?? [], s.ideas ?? []);
    return localWorkstreamProject(main, places.members(wsId));
  }

  private workstreamWorkspace(s: Snapshot, wsId: string): { workspaceId: string | null; workspaceName: string | null } {
    const ws = (s.workstreams ?? []).find((w) => w.id === wsId);
    const places = placeIndex(s.agents, s.workstreams ?? [], s.ideas ?? []);
    const workspaceId = mainWorkspace(places.members(wsId)) ?? this.wsWorkspaceIds.get(wsId) ?? null;
    return { workspaceId, workspaceName: ws?.name ?? null };
  }

  private async readWorkerSummary(pane: string, capturedTail?: string): Promise<string | null> {
    const { herdr, socketPath } = this.deps;
    const readHistory = () => capturedTail ?? herdr.readAgent(pane, TAIL_LINES, socketPath);
    try {
      if (!herdr.readWorkerScreen) return cleanTail(await readHistory());
      const [screen, recent] = await Promise.all([
        herdr.readWorkerScreen(pane, socketPath),
        readHistory(),
      ]);
      // A notice may supply a tail captured before the visible composer was cleared.
      // Only cache it if the captured pane also showed a completed reply and empty composer.
      if (capturedTail !== undefined && workerPaneNeedsInput(capturedTail, capturedTail)) return null;
      return readyWorkerReply(screen, recent);
    } catch {
      return null;
    }
  }

  private async loadWorkerSummary(slot: DispatchSlot, agent?: AgentView): Promise<void> {
    const interactiveReady = agent?.herdr?.interactiveReady;
    const withheld = agent && this.summariesByAgent.get(agent.id)?.withheld;
    if (interactiveReady !== undefined && this.deps.herdr.readWorkerScreen) {
      // Herdr reports readiness: trust its status, protect only drafts and background work,
      // and keep the reply summary (used for handoffs) out of the eligibility decision.
      const assessed = await this.assessPane(slot.pane, slot.state, interactiveReady);
      const { composer } = assessed;
      // A busy slot is already excluded by its status; only the input box and background work matter here.
      const rejection = assessed.rejection?.code === "not_idle" ? null : assessed.rejection;
      slot.pendingUserInput = rejection !== null || composer === "draft" || composer === "unreadable";
      if (rejection) slot.unavailableReason = rejection.detail;
      if (composer !== "empty" && composer !== "suggestion") {
        slot.composerUnsafe = true;
        return;
      }
      if (!withheld) slot.lastSummary ??= await this.readReplySummary(slot.pane, composer === "suggestion" ? assessed.input : null);
      return;
    }
    // Older Herdr versions still need the legacy readiness check. Never use
    // the readiness probe as a replacement handoff after a withheld capture.
    const summary = await this.readWorkerSummary(slot.pane);
    slot.pendingUserInput = Boolean(this.deps.herdr.readWorkerScreen) && summary === null;
    if (!withheld) slot.lastSummary ??= summary;
  }

  /**
   * Best-effort final reply for a handoff. Never decides whether the pane is free.
   * `suggestion` holds the visible input box lines when it shows a dim suggestion. Only that exact
   * input at the end of the history is removed; a user prompt or a markdown quote ("> ...") earlier
   * in the history stays part of the transcript. When the history does not end with that input
   * (for example a draft typed since the screen read), no summary is returned.
   */
  private async readReplySummary(pane: string, suggestion: readonly string[] | null): Promise<string | null> {
    const recent = await this.deps.herdr.readAgent(pane, TAIL_LINES, this.deps.socketPath).catch(() => "");
    if (!suggestion) return finalReplyFromTail(recent);
    const lines = recent.replace(/\r/g, "").trimEnd().split("\n").map(l => l.trimEnd());
    let end = lines.length;
    while (end > 0 && isComposerChromeLine(lines[end - 1]!)) end--;
    const start = end - suggestion.length;
    if (start < 0 || suggestion.some((line, i) => lines[start + i] !== line)) return null;
    // Leave an empty prompt in place of the suggestion so the usual chrome stripping applies.
    const glyph = suggestion[0]!.match(/^\s*([>›❯])/)?.[1] ?? "❯";
    return finalReplyFromTail([...lines.slice(0, start), glyph, ...lines.slice(end)].join("\n"));
  }

  /** Herdr status and readiness first; then the visible input box and background work counters. */
  private async assessPane(
    pane: string,
    status: string | null | undefined,
    interactiveReady: boolean | null | undefined,
  ): Promise<{ rejection: PaneRejection | null; composer: ReturnType<typeof composerState> | null; input: string[] | null }> {
    try {
      const { herdr, socketPath } = this.deps;
      const ansiScreen = herdr.readWorkerScreenAnsi ? await herdr.readWorkerScreenAnsi(pane, socketPath).catch(() => null) : null;
      const screen = ansiScreen === null ? await herdr.readWorkerScreen!(pane, socketPath) : "";
      return {
        rejection: assessIdleWorker({ pane, status, interactiveReady, screen, ansiScreen }),
        composer: composerState(screen, ansiScreen),
        input: composerInputLines(ansiScreen ?? screen),
      };
    } catch {
      return { rejection: { code: "unreadable_input", detail: `pane ${pane} screen could not be read` }, composer: null, input: null };
    }
  }

  /**
   * Point-of-action recheck, immediately before input reaches the pane. With Herdr readiness the
   * check covers drafts, background work and readiness and raises `PaneRejectedError`.
   * A failed Herdr agent read also raises `PaneRejectedError`: without the agent state the
   * readiness and background-work protections cannot be applied, so the pane is not reused now.
   */
  private async verifyWorkerInput(pane: string, live?: HerdrAgent | null): Promise<void> {
    if (!this.deps.herdr.readWorkerScreen) return;
    const agent = live === undefined ? await this.readAgentOrReject(pane) : live;
    if (agent && typeof agent.interactive_ready === "boolean") {
      const ready = agent.interactive_ready && agent.launch_pending !== true;
      const { rejection } = await this.assessPane(pane, agent.agent_status, ready);
      if (rejection) throw new PaneRejectedError(pane, rejection);
      // A message queued for the worker after the snapshot must reach it before the pane is reused.
      const occupant = this.deps.registry.liveByPane(pane)?.id;
      const unread = occupant ? this.deps.registry.inbox(occupant).length : 0;
      if (unread > 0) {
        throw new PaneRejectedError(pane, {
          code: "waiting_messages",
          detail: `pane ${pane} has ${unread} unread message${unread === 1 ? "" : "s"} waiting`,
        });
      }
      return;
    }
    if ((await this.readWorkerSummary(pane)) === null) {
      throw new DispatchError(409, "worker_input_pending", `pane ${pane} may be waiting for user input`);
    }
  }

  /** Herdr agent state, null when no agent is listed; a failed read rejects reuse of the pane. */
  private async readAgentOrReject(pane: string): Promise<HerdrAgent | null> {
    try {
      return await this.deps.herdr.getAgent(pane, this.deps.socketPath);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new PaneRejectedError(pane, {
        code: "agent_unreadable",
        detail: `pane ${pane} agent state could not be read from Herdr (${why})`,
      });
    }
  }

  private async verifyLiveOccupant(input: VerifyOccupantInput): Promise<void> {
    if (this.secondaryShells.has(input.paneId) || (input.expectedAgentId && input.expectedSessionId &&
        this.deps.registry?.codexWorkerAccount?.(input.expectedAgentId, input.expectedSessionId) === "second"))
      throw new DispatchError(409, "secondary_occupied", "Secondary workers are single-use");
    let agentReadError: PaneRejectedError | null = null;
    const liveAgent = await this.readAgentOrReject(input.paneId).catch((err: unknown) => {
      if (!(err instanceof PaneRejectedError)) throw err;
      agentReadError = err;
      return null;
    });
    // getPane already returns null for a missing pane. Any other failure is a read error, not a missing pane.
    const pane = this.deps.herdr.getPane
      ? await this.deps.herdr.getPane(input.paneId, this.deps.socketPath).catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        agentReadError ??= new PaneRejectedError(input.paneId, {
          code: "agent_unreadable",
          detail: `pane ${input.paneId} state could not be read from Herdr (${why})`,
        });
        return null;
      })
      : null;
    // A failed read rejects the pane before any input, so dispatch can try another one.
    if (agentReadError) throw agentReadError;
    if (this.deps.herdr.getPane && !pane) {
      throw new DispatchError(409, "pane_not_found", `pane ${input.paneId} no longer exists`);
    }
    if (!pane && !liveAgent) {
      throw new DispatchError(409, "pane_not_found", `pane ${input.paneId} is not present in herdr`);
    }

    const status = liveAgent?.agent_status ?? pane?.agent_status ?? null;
    if (status !== "idle" && status !== "done") {
      const code = status === "blocked" ? "pane_blocked" : "pane_not_available";
      const detail = status === "blocked"
        ? `pane ${input.paneId} is blocked at an approval or question`
        : `pane ${input.paneId} is ${status ?? "unknown"}, not available`;
      // Before a restart no input has reached the pane: reject it so dispatch can try another pane or
      // a new slot. A warm follow-up stays with its own worker and fails, as before.
      if (input.mode === "restart") throw new PaneRejectedError(input.paneId, { code: "not_idle", detail }, code);
      throw new DispatchError(409, code, detail);
    }

    const liveKindRaw = liveAgent?.agent ?? pane?.agent ?? null;
    if (!liveKindRaw) {
      throw new DispatchError(409, "pane_no_agent", `pane ${input.paneId} has no running agent`);
    }
    if (normalizeWorkerKind(liveKindRaw) !== input.expectedKind) {
      throw new DispatchError(
        409,
        "pane_kind_mismatch",
        `pane ${input.paneId} runs ${liveKindRaw}, expected ${input.expectedKind}`,
      );
    }

    const dr = this.getDispatchReg();
    const expectedAgentId = input.expectedAgentId ?? null;
    const activeRow = expectedAgentId
      ? dr.dispatchedWorkers(input.workstreamId).find((r) => r.agent_id === expectedAgentId && r.closed_at == null)
      : undefined;
    if (!expectedAgentId || !activeRow) {
      throw new DispatchError(
        409,
        "dispatch_not_active",
        `pane ${input.paneId} does not correspond to an active dispatched worker`,
      );
    }

    const liveRegRow = this.deps.registry.liveByPane(input.paneId);
    if (!liveRegRow || liveRegRow.id !== expectedAgentId) {
      throw new DispatchError(
        409,
        "registry_occupant_mismatch",
        `pane ${input.paneId} registry occupant (${liveRegRow?.id ?? "none"}) does not match expected worker ${expectedAgentId}`,
      );
    }

    const liveSession = liveAgent?.agent_session?.value ?? pane?.agent_session?.value ?? null;
    let sessionCorroborated = false;
    if (input.expectedSessionId && liveSession) {
      if (liveSession !== input.expectedSessionId) {
        throw new DispatchError(
          409,
          "session_mismatch",
          `pane ${input.paneId} session changed from ${input.expectedSessionId} to ${liveSession}`,
        );
      }
      sessionCorroborated = true;
    }

    let processCorroborated = false;
    const procInfo = this.deps.herdr.getPaneProcessInfo
      ? await this.deps.herdr.getPaneProcessInfo(input.paneId, this.deps.socketPath).catch(() => null)
      : null;
    if (procInfo) {
      const fg = procInfo.foreground_processes ?? [];
      const agentProcs = fg
        .map((p) => ({ proc: p, kind: processKindOfExecutable(p.argv?.[0] ?? p.name ?? "") }))
        .filter((x): x is { proc: (typeof fg)[number]; kind: WorkerKind } => x.kind !== null);

      if (agentProcs.some((x) => x.kind !== input.expectedKind)) {
        throw new DispatchError(
          409,
          "process_kind_mismatch",
          `pane ${input.paneId} foreground process does not match ${input.expectedKind}`,
        );
      }

      const matchedProc = agentProcs.find((x) => x.kind === input.expectedKind);
      if (matchedProc) {
        if (input.expectedModel) {
          const parsed = parseLaunchArgs(matchedProc.proc.argv ?? matchedProc.proc.cmdline ?? "");
          if (parsed.model && parsed.model !== input.expectedModel) {
            throw new DispatchError(
              409,
              "process_model_mismatch",
              `pane ${input.paneId} foreground model (${parsed.model}) does not match expected (${input.expectedModel})`,
            );
          }
        }
        processCorroborated = true;
      } else if (fg.length > 0) {
        throw new DispatchError(
          409,
          "process_mismatch",
          `pane ${input.paneId} foreground process does not match ${input.expectedKind}`,
        );
      }
    }

    if (!sessionCorroborated && !processCorroborated) {
      throw new DispatchError(
        409,
        "occupant_uncorroborated",
        `cannot corroborate live occupant of pane ${input.paneId}; failing closed`,
      );
    }
    await this.verifyWorkerInput(input.paneId, liveAgent);
  }

  private verifyRestore(restore: NonNullable<DispatchRequest["restore"]>, idea: string): void {
    const agents = this.deps.getSnapshot().agents;
    if (restore.kind === "codex" && this.deps.registry?.codexWorkerAccount?.(restore.agentId, restore.sessionId) === "second")
      throw new DispatchError(409, "restore_conflict", "Secondary workers cannot be resumed");
    const original = agents.find(a => a.id === restore.agentId);
    const launchSources = [this.liveLaunchArgsSnapshot, this.launchArgsByPane];
    if (!original?.stopped || original.ideaId !== idea || safeResumeSession(original) !== restore.sessionId ||
        launchSources.some(args => matchLiveResumeSession(original, agents, undefined, args).kind !== "none")) {
      throw new DispatchError(409, "restore_conflict", "the worker assignment or session changed, or the session already has a live pane");
    }
  }

  private admit(workstream: string, replacing: string | null) {
    const pool = this.sharedPool;
    if (!pool) return;
    const id = randomUUID();
    let accepted = false;
    try { accepted = pool.reserveLocal(workstream, id, replacing); }
    catch { /* A busy ledger is unavailable capacity. No local effect yet. */ }
    if (!accepted) throw new SharedCapacityUnavailable();
    const confirm = (agent: string) => {
      // Never turn a successful prompt into a retry because of an observation failure.
      try { if (pool.confirmLocal(workstream, id, replacing, agent)) return; } catch { /* preserve hold */ }
      console.warn("Reconcile shared worker reservation", workstream, id);
    };
    const onUnusedShell = () => {
      try { if (pool.releaseLocal(workstream, id, "confirmed-no-effect")) return; } catch { /* preserve hold */ }
      console.warn("Reconcile unused shared worker reservation", workstream, id);
    };
    return { confirm, onUnusedShell };
  }

  private createExecutor(): DispatchExecutor {
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    return {
      now: this.now,
      sharedCapacity: Boolean(this.deps.sharedDispatch),
      splitWorkerPane: async (input) => {
        const hold = this.admit(input.workstreamId, null);
        const res = await splitWorkerPaneInTab(this.deps.herdr, {
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          claimedPanes: this.claimedPanes,
          launch: input.launch,
          excluded: this.secondaryShells.size ? new Set([...this.secondaryShells, ...input.excluded ?? []]) : input.excluded,
          socketPath: this.deps.socketPath,
          tabLabel: input.tabLabel,
        });
        if (input.launch) {
          if (input.launch.key === "second") this.secondaryShells.add(res.paneId);
          try {
            const pane = await this.deps.herdr.getPane?.(res.paneId, this.deps.socketPath);
            if (!pane?.terminal_id || pane.agent || pane.pane_id !== res.paneId)
              throw Error("Codex launch requires a new shell");
            this.launchTerminals.set(res.paneId, pane.terminal_id);
            if (input.launch.key === "second" && input.attemptId && res.createdShell?.pane_id === pane.pane_id &&
                (!res.createdShell.terminal_id || res.createdShell.terminal_id === pane.terminal_id)) {
              this.createdSecondary.set(res.paneId, {
                ws: input.workstreamId, terminal: pane.terminal_id, session: input.launch.session,
                attempt: input.attemptId, exiting: false,
              });
            }
          } catch (error) {
            this.releasePane(res.paneId);
            throw error;
          }
        }
        this.wsWorkspaceIds.set(input.workstreamId, res.workspaceId);
        this.inFlightPanes.add(res.paneId);
        return { paneId: res.paneId, confirm: hold?.confirm, onUnusedShell: () => {
          this.releasePane(res.paneId);
          hold?.onUnusedShell();
        } };
      },

      notifyDropped: async (item, error) => {
        const snap = this.deps.getSnapshot();
        const ws = snap.workstreams?.find(w => w.id === item.workstreamId);
        if (!ws) return console.error("queued dispatch lost its workstream:", item.id, error);
        const text = `[Agent Manager] Queued dispatch ${item.id} ("${item.request.label}") was removed: ${error}. Check worker health and assignment before retrying.`;
        const coord = ws.workerRouting?.mode === "server" ? undefined : snap.agents.find(a => a.id === ws.coordinatorId);
        if (coord && !coord.stopped && livePaneOf(coord) && this.deps.sendQueueNotice) {
          if (await this.deps.sendQueueNotice(coord, text).catch(() => false)) return;
        }
        await this.deps.alertMain(snap, ws, text);
      },
      verifyRestore: (restore, idea) => this.verifyRestore(restore, idea),
      verifyOccupant: (input) => this.verifyLiveOccupant(input),

      replacementFailed: id => {
        this.notices.failed(id);
        this.deps.scheduleRefresh();
      },
      startInPane: async (input) => {
        const args = [...input.args, ...roleContextArgs(input.kind, "worker")];
        this.inFlightPanes.add(input.paneId);
        const dr = this.getDispatchReg();
        const replacedAgentIds: string[] = [];
        let replaced: ReturnType<ReplacementNotices["begin"]>;
        let confirm: ((agent: string) => void) | undefined;
        // Every agent that lived in the pane before this start; the new worker must not bind to one.
        const previousIds = new Set<string>();

        if (input.replaceExisting) {
          const prevSnapIds = this.deps
            .getSnapshot()
            .agents.filter((a) => !a.stopped && livePaneOf(a) === input.paneId && a.id)
            .map((a) => a.id);
          const liveRowId = this.deps.registry.liveByPane(input.paneId)?.id;
          for (const id of prevSnapIds) previousIds.add(id);
          if (liveRowId) previousIds.add(liveRowId);
          const activeDispatchIds = new Map(
            dr.dispatchedWorkers(input.workstreamId).filter((r) => r.closed_at == null).map((r) => [r.agent_id, r]),
          );
          for (const id of new Set([...prevSnapIds, ...(liveRowId ? [liveRowId] : [])])) {
            if (activeDispatchIds.has(id)) replacedAgentIds.push(id);
          }

          let exitSent = false;
          const reserveReplacement = () => {
            if (!this.sharedPool) return;
            const id = input.expectedOccupant?.agentId;
            if (!id || !activeDispatchIds.has(id) || prevSnapIds.length !== 1 || prevSnapIds[0] !== id ||
                liveRowId !== id || this.deps.registry.liveByPane(input.paneId)?.id !== id)
              throw new SharedCapacityUnavailable("replacement identity is not current");
            confirm = this.admit(input.workstreamId, id)?.confirm;
          };
          const resetOpts: ResetPaneOptions = {
            onExitAttempt: async () => {
              if (exitSent && this.sharedPool) throw new Error("Unconfirmed previous worker exit");
              try {
                await this.verifyWorkerInput(input.paneId);
                reserveReplacement();
              } catch (err) {
                this.releasePane(input.paneId); // No exit input has been sent.
                throw err;
              }
              const { agentId, sessionId } = input.expectedOccupant ?? {};
              const last = agentId && activeDispatchIds.get(agentId);
              if (!exitSent && agentId && sessionId && last && prevSnapIds.length === 1 &&
                  prevSnapIds[0] === agentId && liveRowId === agentId) {
                replaced = this.notices.begin(agentId, input.paneId, sessionId, input.workstreamId, last.last_task_at, this.now());
              }
              exitSent = true;
            },
            socketPath: this.deps.socketPath,
            expectedKind: input.expectedOccupant?.kind ?? input.kind,
            expectedSessionId: input.expectedOccupant?.sessionId ?? null,
            getPane: this.deps.herdr.getPane
              ? (p, sock, timeout) => this.deps.herdr.getPane!(p, sock, timeout)
              : undefined,
            getAgent: (p, sock, timeout) => this.deps.herdr.getAgent(p, sock, timeout),
            getPaneProcessInfo: this.deps.herdr.getPaneProcessInfo
              ? (p, sock, timeout) => this.deps.herdr.getPaneProcessInfo!(p, sock, timeout)
              : undefined,
          };
          try {
            if (this.deps.herdr.resetPaneToShell) {
              await this.deps.herdr.resetPaneToShell(input.paneId, resetOpts);
            } else {
              await resetPaneToShell(input.paneId, resetOpts);
            }
          } catch (err) {
            if (!(err instanceof HerdrError)) throw err;
            if (!exitSent && (err.code === "agent_blocked" || err.code === "agent_busy")) {
              this.releasePane(input.paneId); // The initial check refused before any input.
              throw new PaneRejectedError(input.paneId, { code: "not_idle", detail: `pane ${input.paneId} is no longer idle (${err.code})` });
            }
            if (exitSent && err.code === "agent_blocked") {
              // For example a warning that exiting stops background work. Never answer it.
              throw new DispatchError(409, "worker_exit_blocked", `pane ${input.paneId} showed a prompt after the exit command; it was left unanswered and the pane stays reserved until it is idle again`);
            }
            throw err;
          }
          if (!exitSent) {
            // Already a shell: reset sent no input and skipped onExitAttempt.
            try { reserveReplacement(); } catch (error) { this.releasePane(input.paneId); throw error; }
          }
          // A poll can miss the bare shell entirely. Retire only the verified old occupant;
          // keep its dispatch assignment until the replacement actually binds.
          if (input.expectedOccupant?.agentId) {
            const { agentId, sessionId } = input.expectedOccupant;
            const exit = this.now();
            const recorded = this.deps.registry.recordPaneExit(agentId, input.paneId, exit);
            if (replaced) {
              let ended: number | null = recorded ? exit : null;
              if (!recorded) {
                try {
                  const row = this.deps.registry.get(agentId);
                  if (row?.pane_id === input.paneId && row.agent_session === sessionId) ended = row.ended_at;
                } catch {
                  // Missing optional evidence keeps the stop alert without changing placement.
                }
              }
              replaced.exited(ended, exit);
            }
          }
          this.launchArgsByPane.delete(input.paneId);
          this.launchArgsCache.delete(input.paneId);
        }

        if (input.restore) {
          // A refresh can change the source assignment during the asynchronous split.
          try {
            this.verifyRestore(input.restore, input.ideaId);
          } catch (err) {
            this.releasePane(input.paneId); // still an unused shell
            input.onUnusedShell?.();
            throw err;
          }
        }
        if (input.launch) {
          const pane = await this.deps.herdr.getPane?.(input.paneId, this.deps.socketPath);
          if (!pane?.terminal_id || pane.agent || pane.terminal_id !== this.launchTerminals.get(input.paneId) ||
              input.kind !== "codex" || input.replaceExisting || input.restore || this.sharedPool ||
              this.deps.registry.liveByPane(input.paneId)) throw Error("Expected a fresh local Codex pane");
          if (input.launch.resumedWorker && this.deps.registry.codexWorkerAccount(
              input.launch.resumedWorker, input.launch.session) !== "second")
            throw Error("Secondary profile changed");
          args.unshift("resume", input.launch.session);
        }
        const name = await startWorkerWithRetries(
          (n) => this.deps.herdr.startAgent(input.paneId, n, input.kind, args, this.deps.socketPath),
          input.name,
          input.paneId,
        );
        this.launchArgsByPane.set(input.paneId, args);

        if (this.deps.herdr.waitForAgentReady) {
          await this.deps.herdr.waitForAgentReady(input.paneId, input.kind, name);
        } else {
          await waitForAgentReady(input.paneId, {
            expectedKind: input.kind,
            expectedName: name,
            socketPath: this.deps.socketPath,
            timeoutMs: READY_TIMEOUT_MS,
            pollMs: READY_POLL_MS,
            getAgent: (target, sock, timeout) => this.deps.herdr.getAgent(target, sock, timeout),
          });
        }

        // Herdr initially publishes an unknown occupant before the named
        // CLI is ready. Do not let that placeholder consume the launch pin.
        if (input.agySession) trackAgyLaunch(input.paneId,name,input.agySession);
        const attempts = this.deps.bindAttempts ?? 10;
        const delayMs = this.deps.bindDelayMs ?? 250;
        const liveInPane = (a: AgentView) => !a.stopped && livePaneOf(a) === input.paneId && Boolean(a.id) && a.kind === input.kind;
        let bound: AgentView | undefined;
        // After a restart in place, herdr can report the old session for a moment, so the snapshot
        // still shows the previous agent in the pane. Binding to it put the dispatch record on the
        // stopped session and made the real worker look hand-started. Wait longer for a new agent.
        const newAttempts = previousIds.size > 0 ? attempts * 4 : attempts;
        for (let i = 0; i < newAttempts; i++) {
          await this.deps.refresh();
          bound = this.deps.getSnapshot().agents.find(a => {
            if (!liveInPane(a) || previousIds.has(a.id)) return false;
            if (input.agySession) return !a.sessionUnknown && a.kind === "agy" &&
              a.session?.id === input.agySession && a.herdr?.agentSession === input.agySession;
            if (input.launch) return !a.sessionUnknown && a.session?.id === input.launch.session &&
              verifiedHerdrCodexSession(a) === input.launch.session;
            if (!input.restore) return true;
            const session = a.session === undefined && a.kind !== "codex" ? a.herdr?.agentSession : a.session?.id;
            return !a.sessionUnknown && session === input.restore.sessionId;
          });
          if (bound) break;
          if (i + 1 < newAttempts) await sleep(delayMs);
        }
        if (!bound) {
          if (input.restore) throw new DispatchError(409, "restore_unverified", "could not verify the resumed session; no brief was sent");
          throw new DispatchError(502, "dispatch_bind_failed", `could not verify the new worker in ${input.paneId}; no brief was sent`);
        }
        if (input.launch) {
          const pane = await this.deps.herdr.getPane?.(input.paneId, this.deps.socketPath);
          if (!pane?.terminal_id || pane.terminal_id !== this.launchTerminals.get(input.paneId))
            throw Error("Codex launch terminal changed");
          if (input.launch.resumedWorker) {
            // Never recreate missing account evidence from a requested resume.
            if (bound.id !== input.launch.resumedWorker ||
                this.deps.registry.codexWorkerAccount(bound.id, input.launch.session) !== "second")
              throw Error("Secondary worker identity changed");
          } else {
            this.deps.registry.bindCodexWorker(bound.id, input.launch.session, input.paneId, input.launch.key);
          }
        }
        return {
          paneId: input.paneId,
          agentId: bound.id,
          sessionId: bound.session?.id ?? bound.herdr?.agentSession ?? null,
          replacedAgentIds,
          onPrompted: () => {
            confirm?.(bound.id);
            replaced?.prompted(bound, this.now());
          },
        };
      },

      assign: async (input) => {
        const snap = this.deps.getSnapshot();
        const agent = snap.agents.find(a => a.id === input.agentId);
        if (!agent?.id) {
          throw new DispatchError(502, "dispatch_bind_failed", `dispatched pane ${input.paneId} is not in the registry yet`);
        }

        const now = this.now();
        const actorId = input.actorId || "coordinator";
        this.deps.registry.setAgentIdea(agent.id, input.ideaId, actorId, now, input.label);

        // Retire stopped twins with the same (workstream, idea, label).
        const places = placeIndex(snap.agents, snap.workstreams ?? [], snap.ideas ?? []);
        for (const a of snap.agents) {
          if (!a.stopped || !a.id || a.id === agent.id || a.ideaLabel !== input.label) continue;
          const p = places.of(a);
          if (p.kind !== "worker" || p.ws.id !== input.workstreamId || (a.ideaId ?? input.workstreamId) !== input.ideaId) continue;
          this.deps.registry.setAgentIdea(a.id, null, actorId, now);
          if (input.replacedAgentIds?.includes(a.id)) this.notices.retired(a, agent.id, input.workstreamId, input.paneId);
        }

        const dr = this.getDispatchReg();
        this.notices.assigned(agent.id);
        if (!input.followUp || agent.ideaId !== input.ideaId) this.summariesByAgent.delete(agent.id);
        dr.markDispatched(agent.id, input.workstreamId, input.label, input.task ?? input.label, now);
        input.bindLocal?.(agent.id);
        try {
          this.deps.onAssignment?.(agent, input.workstreamId, input.ideaId, now);
        } catch {
          // An unavailable measurement must never block delivery or change a reservation.
        }
        if (input.profileArgs) this.deps.registry.saveWorkerProfile?.(agent.id, input.profileArgs);
        // Close prior replaced dispatch rows ONLY after the replacement agent is bound and marked dispatched.
        for (const prevId of input.replacedAgentIds ?? []) {
          if (prevId && prevId !== agent.id) {
            dr.closeDispatched(prevId, now);
          }
        }
        this.agentIdByPane.set(input.paneId, agent.id);
        this.releasePane(input.paneId);
      },

      prompt: async (paneId, text) => {
        const id = this.agentIdByPane.get(paneId);
        const agent = id && this.deps.getSnapshot().agents.find(a => a.id === id);
        const prompted = agent ? this.deps.beforePrompt?.(agent) : undefined;
        await this.deps.herdr.promptAgent(paneId, text, this.deps.socketPath);
        prompted?.();
        this.deps.scheduleRefresh();
      },
    };
  }

  /**
   * Extracts foreground agent launch argv from `pane.process_info` (preferring an executable
   * matching `expectedKind`, then any recognized agent executable, ignoring sidecar helper processes).
   */
  private extractProcessLaunchArgs(info: HerdrProcessInfo | null, expectedKind?: string | null): string[] | null {
    const fg = info?.foreground_processes ?? [];
    if (fg.length === 0) return null;
    const norm = normalizeWorkerKind(expectedKind);
    const asTokens = (p: (typeof fg)[number]): string[] | null =>
      p.argv && p.argv.length > 0 ? [...p.argv] : p.cmdline ? tokenizeLaunchArgs(p.cmdline) : null;

    const byMatchingKind = norm
      ? fg.find((p) => processKindOfExecutable(p.argv?.[0] ?? p.name ?? "") === norm)
      : undefined;
    if (byMatchingKind) {
      const toks = asTokens(byMatchingKind);
      if (toks && toks.length > 0) return toks;
    }

    const byAnyAgent = fg.find((p) => processKindOfExecutable(p.argv?.[0] ?? p.name ?? "") !== null);
    if (byAnyAgent) {
      const toks = asTokens(byAnyAgent);
      if (toks && toks.length > 0) return toks;
    }

    for (const p of fg) {
      const toks = asTokens(p);
      if (!toks || toks.length === 0) continue;
      if (toks.some((t) => /^--(?:conversation|resume|model)(?:=|$)/.test(t) || t === "resume")) {
        return toks;
      }
    }
    return null;
  }

  private occupantKeyFor(a: AgentView, herdrMeta?: HerdrAgent): string {
    const sessionKey = a.session?.id ?? a.herdr?.agentSession ?? "";
    const seqKey = herdrMeta?.state_change_seq !== undefined ? String(herdrMeta.state_change_seq) : "";
    return `${a.id}\0${a.kind}\0${sessionKey}\0${a.firstSeenAt ?? ""}\0${seqKey}`;
  }

  /**
   * Refreshes the live-snapshot-scoped `paneId -> launchArgs` map for `op:"health"` and slot matching.
   * Evicts closed/reused panes before querying `pane.process_info`; failures never throw or block.
   */
  async syncLiveLaunchArgs(
    s: Snapshot,
    herdrAgents: readonly HerdrAgent[] = [],
  ): Promise<ReadonlyMap<string, string | readonly string[]>> {
    const herdrByPane = new Map(herdrAgents.map((h) => [h.pane_id, h]));
    const liveViews = s.agents.filter((a) => !a.stopped && Boolean(livePaneOf(a)));
    const livePaneIds = new Set(liveViews.map((a) => livePaneOf(a)!));

    for (const paneId of [...this.launchArgsCache.keys()]) {
      if (!livePaneIds.has(paneId)) this.launchArgsCache.delete(paneId);
    }
    for (const paneId of [...this.launchArgsByPane.keys()]) {
      if (!livePaneIds.has(paneId)) this.launchArgsByPane.delete(paneId);
    }

    const nextMap = new Map<string, string | readonly string[]>();
    const getInfo = this.deps.herdr.getPaneProcessInfo;
    const rawTitles = this.deps.getTerminalTitles?.();

    await Promise.all(
      liveViews.map(async (a) => {
        const paneId = livePaneOf(a)!;
        const herdrMeta = herdrByPane.get(paneId);
        const occupantKey = this.occupantKeyFor(a, herdrMeta);
        const cached = this.launchArgsCache.get(paneId);
        if (cached && cached.occupantKey !== occupantKey) {
          this.launchArgsCache.delete(paneId);
          this.launchArgsByPane.delete(paneId);
        }

        if (getInfo) {
          let failed = false;
          const info = await getInfo(paneId, this.deps.socketPath).catch(() => {
            failed = true;
            return null;
          });
          if (!failed) {
            const args = this.extractProcessLaunchArgs(info, a.kind);
            if (args && args.length > 0) {
              this.launchArgsCache.set(paneId, { occupantKey, args });
              nextMap.set(paneId, args);
              return;
            }
            // Pane process_info succeeded with no agent argv (e.g. bare shell): clear any stale entry.
            this.launchArgsCache.delete(paneId);
          } else {
            const sameOccupant = this.launchArgsCache.get(paneId);
            if (sameOccupant && sameOccupant.occupantKey === occupantKey) {
              nextMap.set(paneId, sameOccupant.args);
              return;
            }
          }
        }

        const dispatchedArgs = this.launchArgsByPane.get(paneId);
        if (dispatchedArgs && dispatchedArgs.length > 0) {
          nextMap.set(paneId, dispatchedArgs);
          return;
        }

        const title = rawTitles?.get(paneId) ?? herdrMeta?.terminal_title_stripped ?? null;
        if (title) {
          const parsed = parseLaunchArgs(title);
          if (parsed.kind || parsed.model || /--(?:conversation|resume)\b|\bresume\b/.test(title)) {
            nextMap.set(paneId, title);
          }
        }
      }),
    );

    this.liveLaunchArgsSnapshot = nextMap;
    return nextMap;
  }

  /** Live-snapshot-scoped `paneId -> launchArgs` map for `healthReport`. */
  liveLaunchArgs(): ReadonlyMap<string, string | readonly string[]> {
    return this.liveLaunchArgsSnapshot;
  }

  private async hydrateLaunchArgsFromProcessInfo(slots: readonly DispatchSlot[]): Promise<void> {
    const getInfo = this.deps.herdr.getPaneProcessInfo;
    if (!getInfo) return;
    for (const s of slots) {
      if (s.state === "stopped" || this.launchArgsByPane.has(s.pane)) continue;
      if (s.launchArgs && parseLaunchArgs(s.launchArgs).model) continue;
      const info = await getInfo(s.pane, this.deps.socketPath).catch(() => null);
      const args = this.extractProcessLaunchArgs(info, s.kind);
      if (args && args.length > 0) {
        this.launchArgsByPane.set(s.pane, args);
        s.launchArgs = args;
      }
    }
  }

  async buildWorkstreamSlots(s: Snapshot, wsId: string): Promise<DispatchSlot[]> {
    const dr = this.getDispatchReg();
    const rows = dr.dispatchedWorkers(wsId);
    const eventsByAgent = new Map<string, readonly TurnEndEvent[]>();
    for (const r of rows) {
      eventsByAgent.set(r.agent_id, this.deps.registry.statusHistory(r.agent_id, 0));
    }
    const slots = buildSlotsFromDispatched({
      rows,
      agents: s.agents,
      statusEventsByAgent: eventsByAgent,
      launchArgsByPane: this.launchArgsByPane,
      terminalTitlesByPane: this.deps.getTerminalTitles?.(),
      summariesByAgent: this.summariesByAgent,
    });
    if (this.deps.herdr.readWorkerScreen) {
      const byId = new Map(s.agents.filter(a => a.id).map(a => [a.id, a]));
      await Promise.all(slots.filter(isSlotAvailable).map(slot => this.loadWorkerSummary(slot, slot.agentId ? byId.get(slot.agentId) : undefined)));
      // With Herdr readiness, an idle worker with unread messages is an idle worker that cannot take
      // work now: record why, so dispatch defers instead of opening a new pane beside it.
      for (const slot of slots) {
        const agent = slot.agentId ? byId.get(slot.agentId) : undefined;
        if (agent?.herdr?.interactiveReady === undefined || slot.unavailableReason) continue;
        const waiting = waitingMessagesReason(slot);
        if (waiting) slot.unavailableReason = waiting;
      }
    }
    await this.coordinator.reconcileRestorePanes(wsId, rows, slots, async () => {
      const panes = await this.deps.herdr.listPanes(null, this.deps.socketPath);
      const occupied = new Set(panes.filter(p => p.agent).map(p => p.pane_id));
      // An absent agent label alone does not prove a secondary CLI exited.
      for (const res of this.coordinator.reservations(wsId)) {
        if (res.accountKey !== "second" || occupied.has(res.pane)) continue;
        const { herdr, socketPath } = this.deps;
        if (!herdr.getPane) { occupied.add(res.pane); continue; }
        const pane = await herdr.getPane(res.pane, socketPath);
        const created = this.createdSecondary.get(res.pane);
        if (pane === null) {
          if (panes.every(p => p.pane_id && p.pane_id !== res.pane)) this.forgetAbsentSecondary(res.pane);
          continue;
        }
        if (pane.pane_id !== res.pane || (created && (created.exiting || created.terminal !== pane.terminal_id))) {
          occupied.add(res.pane);
          continue;
        }
        const info = await herdr.getPaneProcessInfo?.(res.pane, socketPath);
        if (pane.agent || info?.pane_id !== res.pane || !isKnownBareShell(foregroundProgramNames(info))) occupied.add(res.pane);
      }
      return occupied;
    });
    for (const sl of slots) {
      if (sl.agentId && sl.pane && !sl.pane.startsWith("stopped:")) {
        this.agentIdByPane.set(sl.pane, sl.agentId);
      }
    }
    await this.hydrateLaunchArgsFromProcessInfo(slots);
    return slots;
  }

  private async workerDiff(agent: AgentView | undefined): Promise<string> {
    // Main's checkout may be unrelated to this worker's worktree.
    const cwd = localProject(agent);
    return cwd ? this.readDiffStat(cwd).catch(() => "") : "";
  }

  private async populateFollowUpHandoff(
    s: Snapshot,
    slots: DispatchSlot[],
    followUp: DispatchRequest["followUp"],
  ): Promise<void> {
    const norm = normalizeFollowUp(followUp);
    if (!norm) return;
    const target = findFollowUpSlot(slots, norm);
    if (!target) return;

    // Busy workers skip the availability check, but their handoffs need the same draft protection.
    if (target.pendingUserInput === undefined && target.state !== "stopped" && target.pane) {
      await this.loadWorkerSummary(target, target.agentId ? s.agents.find(a => a.id === target.agentId) : undefined);
    }
    if (!norm.diffStat && !target.lastDiffStat) {
      const agent = target.agentId ? s.agents.find((a) => a.id === target.agentId) : undefined;
      const diffStat = await this.workerDiff(agent);
      if (diffStat) target.lastDiffStat = diffStat;
    }
  }

  // Raw Herdr sessions may belong to a shared daemon. Only a unique
  // snapshot identity corroborated by the live registry can be replaced.
  private localIdentity(pane: string, id?: string | null, session?: string | null, kind?: WorkerKind | null) {
    const live = this.deps.getSnapshot().agents.filter(a => livePaneOf(a) === pane);
    const a = live[0];
    const row = this.deps.registry.liveByPane(pane);
    if (!id || !session || !kind || live.length !== 1 || !a || a.id !== id || a.sessionUnknown ||
        a.session?.id !== session || normalizeWorkerKind(a.kind) !== kind || !row || row.id !== id ||
        row.ended_at !== null || row.session_unknown || row.agent_session !== session ||
        normalizeWorkerKind(row.kind) !== kind)
      return false;
    return !this.deps.getSnapshot().agents.some(other => other !== a && livePaneOf(other) &&
      normalizeWorkerKind(other.kind) === kind && other.session?.id === session);
  }

  /** Trusted local scheduler only. Do not route a mounted pool or borrow a
   * separate registry. Share the normal pool, defaults, cwd and reservations. */
  async localPool(workstreamId: string): Promise<Omit<DispatchRunInput, "request" | "local">> {
    if (this.sharedPool || this.deps.dispatchRegistry) throw new Error("Local dispatch requires an unmounted pool");
    const snapshot = this.deps.getSnapshot();
    const generated = snapshot.generatedAt;
    if (!snapshot.workstreams?.some(ws => ws.id === workstreamId) ||
        !["herdr","registry"].every(source => snapshot.health.some(h => h.source === source && h.ok)))
      throw new Error("Local pool is not available");
    const slots = await this.buildWorkstreamSlots(snapshot, workstreamId);
    if (this.deps.getSnapshot() !== snapshot || this.deps.getSnapshot().generatedAt !== generated)
      throw new Error("Local pool changed during slot preparation");
    const panes = snapshot.agents.map(livePaneOf).filter(Boolean);
    if (new Set(panes).size !== panes.length) throw Error("Ambiguous live pane inventory");
    for (const slot of slots) {
      if (slot.state === "stopped" || !this.localIdentity(slot.pane, slot.agentId, slot.sessionId, slotIdentity(slot).kind))
        slot.sessionId = null;
    }
    return { workstreamId, slots, prepareAgy: prepareAgySession, usage: snapshot.usage ?? [],
        ...this.workstreamWorkspace(snapshot, workstreamId), cwd: this.workstreamCwd(snapshot, workstreamId),
        now: this.now(), cap: this.deps.cap, warmWindowMs: this.deps.warmWindowMs };
  }

  releaseLocalReservations(workstreamId: string) {
    for (const r of this.coordinator.reservations(workstreamId)) this.releasePane(r.pane);
  }

  // History alone cannot authorize a continuation. Only the shell we
  // allocated for this exact queued attempt can receive its first prompt.
  ownsSecondaryLaunch(ws: string, pane: string, session: string, attempt: string) {
    const shell = this.createdSecondary.get(pane);
    return !!shell && !shell.exiting && shell.ws === ws && shell.attempt === attempt &&
      shell.session === session && shell.terminal === this.launchTerminals.get(pane);
  }

  async retireIdle(slot: DispatchSlot, check: () => void) {
    const { herdr, socketPath } = this.deps;
    const { pane, agentId, sessionId } = slot;
    const kind = slotIdentity(slot).kind;
    if (!kind || kind === "codex" || slot.kind === "codex" || !agentId || !sessionId || this.sharedPool) return;
    const row = await herdr.getAgent(pane, socketPath);
    if (!row || !["idle","done"].includes(row.agent_status) || row.agent_session?.value !== sessionId ||
        row.agent !== kind || !row.name) return;
    const reset = herdr.resetPaneToShell ?? resetPaneToShell;
    await reset(pane, {
      socketPath, expectedKind: kind, expectedName: row.name, expectedSessionId: sessionId, gracefulOnly: true,
      getPane: herdr.getPane, getAgent: herdr.getAgent, getPaneProcessInfo: herdr.getPaneProcessInfo,
      onExitAttempt: async () => {
        await this.verifyLocalInput(pane, row);
        if (!this.localIdentity(pane,agentId,sessionId,kind)) throw Error("Idle worker changed");
        check();
      },
    });
    this.deps.scheduleRefresh();
  }

  async retireSecond(pane: string, agent: string, session: string, current: () => boolean) {
    const { herdr, socketPath, registry } = this.deps;
    const check = () => {
      if (!current() || registry.liveByPane(pane)?.id !== agent || registry.codexWorkerAccount(agent, session) !== "second")
        throw Error("Secondary worker binding changed");
    };
    this.secondaryShells.add(pane);
    check();
    const created = this.createdSecondary.get(pane);
    if (created) {
      if (created.session !== session || created.exiting) throw Error("Secondary retirement changed");
      created.exiting = true; // A failed reset cannot release a still-present pane.
    }
    const reset = herdr.resetPaneToShell ?? resetPaneToShell;
    await reset(pane, {
      socketPath, gracefulOnly: true, expectedKind: "codex", expectedSessionId: session,
      getPane: herdr.getPane, getAgent: herdr.getAgent, getPaneProcessInfo: herdr.getPaneProcessInfo,
      verifyOccupant: async (observed, row) => {
        if (observed.pane_id !== pane || (created && observed.terminal_id !== created.terminal) ||
            !row || verifiedHerdrCodexSession(herdrAgentToView(row)) !== session)
          throw Error("Unverified secondary occupant");
        check();
      },
      onExitAttempt: async () => {
        const row = await herdr.getAgent(pane, socketPath);
        if (!row || row.agent !== "codex" || !["idle","done"].includes(row.agent_status) ||
            verifiedHerdrCodexSession(herdrAgentToView(row)) !== session) throw Error("Changed worker");
        await this.verifyLocalInput(pane, row);
        check();
      },
    });
    try {
      if (!created || !herdr.closeRetiredShell || !herdr.getPane || !herdr.getPaneProcessInfo) return;
      const shell = await herdr.getPane(pane, socketPath);
      if (!shell || shell.pane_id !== pane || shell.terminal_id !== created.terminal || shell.agent || shell.focused !== false) return;
      const info = await herdr.getPaneProcessInfo(pane, socketPath);
      if (info?.pane_id !== pane || !isKnownBareShell(foregroundProgramNames(info))) return;
      const last = await herdr.getPane(pane, socketPath);
      if (!last || last.pane_id !== pane || last.terminal_id !== created.terminal || last.agent || last.focused !== false ||
          this.createdSecondary.get(pane) !== created || registry.codexWorkerAccount(agent, session) !== "second" ||
          !this.coordinator.reservations(created.ws).some(r => r.pane === pane && r.isNewSlot && r.attemptId === created.attempt &&
            r.agentId === agent && r.sessionId === session && r.accountKey === "second")) return;
      await herdr.closeRetiredShell(pane, socketPath);
    } finally {
      if (created && this.createdSecondary.get(pane) === created) this.createdSecondary.delete(pane);
      this.deps.scheduleRefresh();
    }
  }

  async verifyLocalInput(pane: string, observed: HerdrAgent) {
    if (!this.deps.herdr.readWorkerScreen || !this.deps.herdr.readWorkerScreenAnsi)
      throw new Error("Missing worker readiness evidence");
    const agent = await this.readAgentOrReject(pane);
    if (!agent?.interactive_ready || agent.launch_pending || agent.pane_id !== pane || agent.agent !== observed.agent ||
        agent.agent_session?.value !== observed.agent_session?.value || agent.name !== observed.name ||
        agent.state_change_seq !== observed.state_change_seq || agent.completion_seq !== observed.completion_seq)
      throw new Error("Worker changed or not ready");
    await this.verifyWorkerInput(pane, agent);
  }

  async dispatchFromAction(input: DispatchFromActionInput): Promise<DispatchActionOutput> {
    const snap = this.deps.getSnapshot();
    const now = this.now();
    const wsId = input.workstream.id;
    const slots = await this.buildWorkstreamSlots(snap, wsId);

    const { workspaceId, workspaceName } = this.workstreamWorkspace(snap, wsId);
    const cwd = this.workstreamCwd(snap, wsId);
    const requestWithActor: DispatchRequest = {
      ...input.request,
      actorId: input.request.actorId ?? (input.actor.id || null),
    };
    if (requestWithActor.followUp) {
      const rows = this.getDispatchReg().dispatchedWorkers(wsId, true);
      requestWithActor.restore = stoppedRestoreTarget(requestWithActor, snap.agents, rows, slots, wsId);
      if (requestWithActor.restore) {
        requestWithActor.restore.profileArgs = this.deps.registry.workerProfile?.(requestWithActor.restore.agentId);
      }
      const follow = normalizeFollowUp(requestWithActor.followUp);
      if (follow && !requestWithActor.restore && !findFollowUpSlot(slots, follow)) {
        const row = rows.find(r => r.agent_id === follow.target);
        if (row) {
          const cached = this.summariesByAgent.get(row.agent_id);
          requestWithActor.followUp = {
            ...follow,
            summary: follow.summary ?? cached?.summary, diffStat: follow.diffStat ?? cached?.diffStat,
          };
        }
      }
    }
    if (!requestWithActor.restore) await this.populateFollowUpHandoff(snap, slots, input.request.followUp);
    let result: DispatchRunResult;
    try {
      result = await this.coordinator.dispatch({
        workstreamId: wsId,
        workspaceId,
        workspaceName,
        cwd,
        slots,
        request: requestWithActor,
        usage: snap.usage ?? [],
        cap: this.deps.cap,
        warmWindowMs: this.deps.warmWindowMs,
        now,
      });
    } catch (err) {
      // A herdr refusal is not a server bug: give the caller its code and text, not "internal error".
      if (err instanceof HerdrError) throw new DispatchError(502, `herdr_${err.code}`, `herdr refused: ${err.message}`);
      throw err;
    } finally {
      for (const r of this.coordinator.reservations(wsId)) {
        this.releasePane(r.pane);
      }
    }

    if (result.status === "queued") {
      const list = this.queue.list(wsId);
      const idx = list.findIndex((i) => i.id === result.queued.id);
      return {
        queued: true,
        position: idx >= 0 ? idx + 1 : list.length,
        id: result.queued.id,
        reason: result.decision.reason,
      };
    }

    return {
      decision: result.decision.action,
      pane: result.paneId,
      kind: result.decision.kind,
      model: result.decision.model,
      idea: input.nodeId,
      label: input.request.label,
      ...(result.agentId ? { agent: result.agentId } : {}),
      ...("handoff" in result.decision && result.decision.handoff ? { handoff: result.decision.handoff } : {}),
      ...(result.decision.tier ? { tier: result.decision.tier } : {}),
      ...(result.decision.tierDowngraded ? { tierDowngraded: true } : {}),
      ...(input.request.tierReason ? { tierReason: input.request.tierReason } : {}),
    };
  }

  /** Queue items waiting in a workstream, with the latest reason each still waits. */
  queuedDispatches(wsId: string): { id: string; label: string; idea: string; enqueuedAt: number; reason: string | null }[] {
    return this.queue.list(wsId).map(item => ({
      id: item.id,
      label: item.request.label,
      idea: item.request.idea,
      enqueuedAt: item.enqueuedAt,
      reason: item.waitingForSignIn ? `waiting for ${item.waitingForSignIn} sign-in` : item.reason ?? null,
    }));
  }

  /** `op:"dispatch-cancel"`: removes a queued dispatch that has not started. */
  cancelQueuedDispatch(wsId: string, id: string): { id: string; label: string; idea: string } {
    const item = this.coordinator.cancelQueued(wsId, id);
    console.info(`dispatch: cancelled queued dispatch ${item.id} ("${item.request.label}") in workstream ${wsId}`);
    return { id: item.id, label: item.request.label, idea: item.request.idea };
  }

  private forgetAbsentSecondary(pane: string) {
    if (!this.secondaryShells.has(pane) || this.inFlightPanes.has(pane) || this.deps.registry.liveByPane(pane)) return;
    this.deps.registry.forgetSecondaryPane(pane);
    this.secondaryShells.delete(pane);
    this.createdSecondary.delete(pane);
  }

  // A shell can outlive both its agent and its reservation. Only a successful
  // all-workspace pane inventory plus a point lookup can prove it disappeared.
  private async pruneSecondaryShells() {
    const { herdr, socketPath } = this.deps;
    if (!this.secondaryShells.size || !herdr.getPane) return;
    const candidates = [...this.secondaryShells];
    const panes = await herdr.listPanes(null, socketPath).catch(() => null);
    if (!panes || panes.some(p => !p.pane_id)) return;
    const live = new Set(panes.map(p => p.pane_id));
    for (const pane of candidates) {
      if (live.has(pane) || !this.secondaryShells.has(pane)) continue;
      const observed = await herdr.getPane(pane, socketPath).catch(() => undefined);
      if (observed === null) {
        this.forgetAbsentSecondary(pane);
        if (this.secondaryShells.has(pane)) continue;
        for (const r of this.coordinator.reservations()) {
          if (r.accountKey === "second" && r.pane === pane) this.coordinator.release(r.workstreamId, pane);
        }
      }
    }
  }

  private readonly refreshingRecovery = new Set<string>();

  /** Called on healthy Herdr refreshes, including when no worker turn ended. */
  async onRecoveryRefresh(snapshot: Snapshot): Promise<void> {
    if (this.secondaryShells.size) await this.pruneSecondaryShells();
    const affected = new Set<string>();
    const reservations = this.coordinator.reservations();
    for (const r of reservations) {
      if (r.restorePhase === "unassigned" || (r.restorePhase === "assigned" &&
          !snapshot.agents.some(a => a.id === r.agentId && !a.stopped && livePaneOf(a) === r.pane))) {
        affected.add(r.workstreamId);
      }
    }
    const signedIn = new Set((snapshot.usage ?? []).filter(u => !u.authError).map(u => u.provider));
    // Clearing an unsent draft does not emit a turn-end event.
    const ready = new Set(this.queue.list().filter(job =>
      job.waitingForSharedCapacity || job.waitingForWorkerInput ||
      (job.waitingForSignIn && signedIn.has(job.waitingForSignIn))
    ).map(job => job.workstreamId));
    await Promise.all([...new Set([...affected, ...ready])].map(async wsId => {
      if (this.refreshingRecovery.has(wsId)) return;
      this.refreshingRecovery.add(wsId);
      try {
        if (affected.has(wsId)) await this.buildWorkstreamSlots(snapshot, wsId);
        const remaining = this.coordinator.reservations(wsId).length;
        const released = remaining < reservations.filter(r => r.workstreamId === wsId).length;
        if ((released || ready.has(wsId)) && this.queue.size(wsId)) {
          await this.drainWorkstream(this.deps.getSnapshot(), wsId);
        }
      } finally {
        this.refreshingRecovery.delete(wsId);
      }
    }));
  }

  async drainWorkstream(s: Snapshot, wsId: string, now = this.now()): Promise<DrainResult> {
    if (this.queue.size(wsId) === 0) {
      return { dispatched: [], failed: null, remaining: 0 };
    }
    const slots = await this.buildWorkstreamSlots(s, wsId);
    const { workspaceId, workspaceName } = this.workstreamWorkspace(s, wsId);
    const cwd = this.workstreamCwd(s, wsId);

    // Pre-hydrate handoffs if any queued follow-ups lack summaries.
    for (const item of this.queue.list(wsId)) {
      if (item.request.followUp && !item.request.restore) {
        await this.populateFollowUpHandoff(s, slots, item.request.followUp);
      }
    }

    const res = await this.coordinator.drain({
      workstreamId: wsId,
      workspaceId,
      workspaceName,
      cwd,
      slots,
      usage: s.usage ?? [],
      cap: this.deps.cap,
      warmWindowMs: this.deps.warmWindowMs,
      now,
    });
    for (const d of res.dispatched) {
      this.releasePane(d.paneId);
    }
    for (const r of this.coordinator.reservations(wsId)) {
      if (r.status === "failed_occupied") this.releasePane(r.pane);
    }
    if (res.dispatched.length > 0) {
      this.deps.scheduleRefresh();
    }
    return res;
  }

  /**
   * Hooks into the existing worker notice lifecycle (`workerChanges` / `sendWorkerNotice`):
   * caches finished tails for follow-up handoffs, closes stopped dispatched rows, and drains
   * queued workstream tasks when a dispatched worker finishes or frees a slot.
   */
  async onWorkerTurnEvents(
    s: Snapshot,
    wsId: string,
    events: readonly WorkerEvent[],
    now = this.now(),
    tails?: ReadonlyMap<string, string>,
  ): Promise<DrainResult | null> {
    const dr = this.findDispatchReg();
    if (!dr) return null;
    const dispatchedRows = dr.dispatchedWorkers(wsId);
    const dispatchedIds = new Set(dispatchedRows.map((r) => r.agent_id));
    const closed = new Set<string>();
    let sawDispatchedTurnEnd = false;

    for (const ev of events) {
      const agent = s.agents.find((a) => ev.agentId ? a.id === ev.agentId : healthRefOf(a, s.agents) === ev.ref);
      const mappedId = ev.agentId || agent?.id || this.agentIdByPane.get(ev.ref) || null;
      const isDispatched = Boolean((agent && agent.dispatch) || (mappedId && dispatchedIds.has(mappedId)));
      if (!isDispatched || !mappedId || closed.has(mappedId)) continue;

      if (ev.kind === "finished" && agent) {
        sawDispatchedTurnEnd = true;
        // When capture was attempted, missing evidence must never trigger a second pane read.
        const withheld = Boolean(tails && !tails.has(ev.ref));
        const summary = withheld ? null : await this.readWorkerSummary(ev.ref, tails?.get(ev.ref));
        const diffStat = await this.workerDiff(agent);
        // A newer dispatch may have taken this warm session during the reads.
        const assignment = dispatchedRows.find(row => row.agent_id === mappedId);
        const latest = dr.dispatchedWorkers(wsId).find(row => row.agent_id === mappedId);
        if (assignment && latest?.last_task_at !== assignment.last_task_at) continue;
        if (ev.finishedAt !== undefined && assignment && assignment.last_task_at > ev.finishedAt) continue;
        // A missing result invalidates the previous turn too. A missing capture prevents
        // slot hydration from substituting unverified history for this turn.
        this.summariesByAgent.set(mappedId, { summary: summary || null, diffStat: diffStat || null, withheld });
      } else if (ev.kind === "stopped") {
        sawDispatchedTurnEnd = true;
        // A late pane-addressed event can resolve to the live replacement after a restart in place.
        const row = this.deps.registry.get(mappedId);
        if (row && row.ended_at === null) continue;
        dr.closeDispatched(mappedId, now);
        closed.add(mappedId);
        const pane = agent?.stopped?.paneId ?? ev.ref;
        if (this.agentIdByPane.get(pane) === mappedId) {
          this.agentIdByPane.delete(pane);
        }
      }
    }

    // A fast turn can end between polls without advancing the registry idle run.
    const current = this.deps.getSnapshot();
    const slots = await this.buildWorkstreamSlots(current, wsId);
    for (const event of events) {
      if (event.finishedAt === undefined || !event.agentId) continue;
      const slot = slots.find(row => row.agentId === event.agentId && row.pane === event.ref);
      if (slot && (slot.state === "idle" || slot.state === "done")) {
        slot.idleSince = Math.max(slot.idleSince ?? 0, event.finishedAt);
      }
    }
    this.coordinator.reconcile(wsId, slots);

    if (!sawDispatchedTurnEnd || this.queue.size(wsId) === 0) return null;
    return await this.drainWorkstream(current, wsId, now);
  }

  /** Returns true when `agentId` is an active dispatched worker. */
  isDispatchedWorker(agentId: string): boolean {
    const dr = this.findDispatchReg();
    if (!dr) return false;
    return dr.dispatchedWorkers().some((r) => r.agent_id === agentId && r.closed_at == null);
  }

  /**
   * Moves open `dispatch_workers` records (and linked idea assignment via `moveAgentLinks`)
   * when a dispatched worker's session rotates mid-run in the same pane and reconcile ends the
   * old row and inserts a replacement row of the same kind.
   */
  followRotatedSessions(exceptWorkstream?: string | ReadonlySet<string>): { fromId: string; toId: string; paneId: string }[] {
    const dr = this.findDispatchReg();
    if (!dr) return [];
    const openDispatches = dr.dispatchedWorkers().filter((r) => r.closed_at == null);
    if (openDispatches.length === 0) return [];

    const openDispatchAgentIds = new Set(openDispatches.map((r) => r.agent_id));
    const reservationsByPane = new Map<string, SlotReservation[]>();
    for (const res of this.coordinator.reservations()) {
      const list = reservationsByPane.get(res.pane);
      if (list) list.push(res);
      else reservationsByPane.set(res.pane, [res]);
    }
    const moved: { fromId: string; toId: string; paneId: string }[] = [];

    for (const rec of openDispatches) {
      if (typeof exceptWorkstream === "string" ? rec.workstream_id === exceptWorkstream : exceptWorkstream?.has(rec.workstream_id)) continue;
      const oldRow = this.deps.registry.get(rec.agent_id);
      if (!oldRow || oldRow.ended_at === null || oldRow.source !== "herdr") continue;
      const paneId = oldRow.pane_id;
      const oldProduct = herdrProduct(oldRow.kind);
      if (!paneId || !oldProduct) continue;
      if (this.inFlightPanes.has(paneId)) continue;
      const paneReservations = reservationsByPane.get(paneId) ?? [];
      // Skip panes held by a failed or different dispatch reservation; allow the worker's own
      // active "busy" turn reservation so mid-run session rotations follow in place.
      if (paneReservations.some((r) => r.status !== "busy" || r.agentId !== oldRow.id)) continue;

      const minCreatedAt = oldRow.ended_at - SESSION_ROTATE_SKEW_MS;
      const candidates = this.deps.registry
        .liveRowsInPane(paneId)
        .filter(
          (c) =>
            c.id !== oldRow.id &&
            herdrProduct(c.kind) === oldProduct &&
            c.created_at >= minCreatedAt &&
            !openDispatchAgentIds.has(c.id),
        );
      if (candidates.length !== 1) continue;

      const target = candidates[0]!;
      const db = this.deps.registry.getDatabase();
      db.exec("savepoint follow_rotated_session");
      try {
        this.deps.registry.moveAgentLinks(oldRow.id, target.id);
        db.exec("release savepoint follow_rotated_session");
      } catch (err) {
        db.exec("rollback to savepoint follow_rotated_session");
        db.exec("release savepoint follow_rotated_session");
        if (err instanceof RegistryError) continue;
        throw err;
      }

      openDispatchAgentIds.delete(oldRow.id);
      openDispatchAgentIds.add(target.id);
      this.coordinator.rebindReservationAgent(paneId, oldRow.id, target.id, target.agent_session ?? null);
      if (this.agentIdByPane.get(paneId) === oldRow.id) {
        this.agentIdByPane.set(paneId, target.id);
      }
      const prevSummary = this.summariesByAgent.get(oldRow.id);
      if (prevSummary && !this.summariesByAgent.has(target.id)) {
        this.summariesByAgent.set(target.id, prevSummary);
        this.summariesByAgent.delete(oldRow.id);
      }
      moved.push({ fromId: oldRow.id, toId: target.id, paneId });
    }

    return moved;
  }

  private wasRecentlyAlerted(ws: WorkstreamView, text: string, now: number): boolean {
    if (!ws.mainId) return false;
    return this.deps.registry.hasRecentMessage(ws.mainId, text, now - HAND_STARTED_ALERT_DEDUPE_MS);
  }

  /**
   * Detects hand-started agent panes inside any workstream's `"workers"` tab and alerts Main once
   * per episode, skipping active dispatched workers, reservations, and in-flight dispatch launches.
   */
  checkHandStartedWorkers(
    s: Snapshot,
    tabs: readonly HerdrTab[],
    workspaces: readonly { workspace_id: string; label?: string | null }[] = [],
  ): { workstreamId: string; paneId: string; text: string }[] {
    this.followRotatedSessions(new Set(s.workstreams?.filter(w=>w.workerRouting?.mode==="server").map(w=>w.id)));
    const dr = this.findDispatchReg();
    const dispatchedIds = new Set(dr ? dr.dispatchedWorkers().filter((r) => r.closed_at == null).map((r) => r.agent_id) : []);
    const wsList = s.workstreams ?? [];
    const places = placeIndex(s.agents, wsList, s.ideas ?? []);
    const workerTabs = tabs.filter((t) => t.label === WORKERS_TAB_LABEL);
    if (workerTabs.length === 0) return [];
    const now = this.now();

    const wsForWorkspace = new Map<string, WorkstreamView>();
    for (const ws of wsList) {
      const knownId =
        this.wsWorkspaceIds.get(ws.id) ??
        mainWorkspace(places.members(ws.id)) ??
        workspaces.find((w) => w.label && w.label === ws.name)?.workspace_id ??
        null;
      if (knownId && !wsForWorkspace.has(knownId)) {
        wsForWorkspace.set(knownId, ws);
      }
    }

    const alerts: { workstreamId: string; paneId: string; text: string }[] = [];
    for (const tab of workerTabs) {
      const ws = wsForWorkspace.get(tab.workspace_id);
      if (!ws) continue;

      const reservedPanes = new Set(this.coordinator.reservations(ws.id).map((r) => r.pane));
      for (const a of s.agents) {
        if (a.stopped || !a.herdr || a.herdr.tabId !== tab.tab_id) continue;
        if (a.kind === "unknown") continue;
        const paneId = a.herdr.paneId;
        if (a.dispatch || (a.id && dispatchedIds.has(a.id))) continue;
        if (this.inFlightPanes.has(paneId) || reservedPanes.has(paneId)) continue;
        if (ws.coordinatorId === a.id) continue;
        const pKind = places.of(a).kind;
        if (pKind === "main" || pKind === "idea") continue;

        const alertKey = `${ws.id}:${a.id || paneId}`;
        if (this.handStartedTabAlerted.has(alertKey)) continue;

        const text = `[Agent Manager] ${ws.name}: hand-started ${a.kind} pane ${paneId} (${a.title}) appeared in the "${WORKERS_TAB_LABEL}" tab without op:"dispatch". Close it and start workers only through op:"dispatch".`;
        this.handStartedTabAlerted.add(alertKey);
        if (this.wasRecentlyAlerted(ws, text, now)) continue;
        alerts.push({ workstreamId: ws.id, paneId, text });
        void this.deps.alertMain(s, ws, text);
      }
    }

    return alerts;
  }

  /** Alerts Main once when `op:"assign"` links a worker that dispatch did not start. */
  alertHandStartedAssign(input: {
    snapshot: Snapshot;
    ws: WorkstreamView;
    agent: AgentView;
    label: string | null;
  }): boolean {
    const alertKey = `${input.ws.id}:${input.agent.id || input.agent.key}`;
    if (this.handStartedAssignAlerted.has(alertKey)) return false;
    const ref = livePaneOf(input.agent) ?? input.agent.key;
    const text = `[Agent Manager] ${input.ws.name}: worker ${ref} (${input.agent.title}) was assigned via op:"assign"${input.label ? ` as "${input.label}"` : ""}, but dispatch did not start it. Start workers only through op:"dispatch".`;
    this.handStartedAssignAlerted.add(alertKey);
    if (this.wasRecentlyAlerted(input.ws, text, this.now())) return false;
    void this.deps.alertMain(input.snapshot, input.ws, text);
    return true;
  }
}

export function createDispatchRuntime(deps: DispatchRuntimeDeps): DispatchRuntime {
  return new DispatchRuntime(deps);
}
