// M4a isolated read-only remote herdr inventory & honest host reachability monitor.
// Runs bounded asynchronous noninteractive probes strictly off Agent Manager's 5 s refresh loop.
// Never feeds remote agents into local registry reconciliation, dispatch, resume, board, usage, or auto-revive.

import os from "node:os";
import {
  formatRemoteQualifiedId,
  type RemoteAgentView,
  type RemoteCheckType,
  type RemoteFailureCategory,
  type RemoteHostAssociation,
  type RemoteHostHistoryState,
  type RemoteHostKeyStatus,
  type RemoteHostReachability,
  type RemoteHostsConfig,
  type RemoteHostView,
  type RemoteHubStatus,
  type RemoteInventorySnapshot,
  type RemoteMachineLifecycleState,
  type SavedHerdrMachine,
} from "../shared/remoteHosts.ts";
import {
  createHerdrRemoteRunner,
  type HostKeyCheckResult,
  type RemoteAgentListResult,
  type RemoteProbeRunner,
  type RemoteRawAgent,
} from "./remoteHerdrRunner.ts";
import {
  emptyRemoteHostsConfig,
  validateHerdrSession,
  validateMachineId,
  validateSshTarget,
} from "./remoteHostsConfig.ts";

interface CachedRemoteAgent {
  hostLocalId: string;
  paneId: string;
  workspaceId: string;
  tabId: string;
  terminalId: string | null;
  kind: string;
  title: string;
  status: RemoteAgentView["status"];
  cwd: string | null;
  focused: boolean;
  agentSession: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
}

interface HostState {
  machineId: string;
  /** Monotonic epoch incremented on retarget, session change, remove/re-add, disable, or policy change. */
  generation: number;
  label: string;
  previousLabel: string | null;
  renamedAt: number | null;
  target: string;
  session: string;
  enabled: boolean;
  lifecycleState: RemoteMachineLifecycleState;
  removedAt: number | null;
  workstreamIds: string[];
  expectedHostKeyFingerprint: string | null;
  knownHostsFile: string | null;
  monitor: boolean;
  checkType: RemoteCheckType;
  reachability: RemoteHostReachability;
  lastAttemptAt: number | null;
  lastOkAt: number | null;
  failureCategory: RemoteFailureCategory | null;
  lastError: string | null;
  enumerationComplete: boolean;
  hostKeyStatus: RemoteHostKeyStatus;
  /** Only updated after verified trust; never overwritten by a rejected/mismatched observation. */
  trustedHostKeyFingerprint: string | null;
  /** Most recently observed SSH host-key fingerprint (for diagnostics on mismatch/change). */
  observedHostKeyFingerprint: string | null;
  consecutiveFailures: number;
  nextProbeAt: number | null;
  /** Keyed by hostLocalId (`pane_id`) so remote IDs are isolated per machineId. */
  agents: Map<string, CachedRemoteAgent>;
}

export interface RemoteHostMonitorOptions {
  /** Whether a remote-hosts configuration is active. When false, monitor stays idle and unconfigured. */
  configured: boolean;
  config?: RemoteHostsConfig;
  configError?: string | null;
  /** Observer hub ID (defaults to `AM_HUB_ID` or `os.hostname()`). */
  observer?: string;
  runner?: RemoteProbeRunner;
  now?: () => number;
  /** Deterministic/injectable RNG in [0, 1) for backoff jitter. */
  rng?: () => number;
  /** Scheduler tick interval in ms (defaults to 1_000 ms). */
  schedulerTickMs?: number;
  /** Saved machine config sync interval in ms (defaults to 30_000 ms). */
  machineSyncMs?: number;
  /** Optional callback invoked when remote inventory or host reachability changes. */
  onChange?: () => void;
}

/** Computes exponential backoff with bounded symmetric jitter. */
export function computeBackoffDelayMs(
  consecutiveFailures: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  jitterRatio: number,
  rng: () => number = Math.random,
): number {
  const exp = Math.max(0, consecutiveFailures - 1);
  const raw = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, exp));
  const clampedRng = Math.min(1, Math.max(0, rng()));
  const jitter = raw * jitterRatio * (clampedRng * 2 - 1);
  return Math.max(1_000, Math.round(raw + jitter));
}

function titleOfRawAgent(a: RemoteRawAgent): string {
  return a.name || a.terminal_title_stripped || a.title || a.pane_id;
}

class ProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`remote probe timed out after ${timeoutMs} ms`);
    this.name = "ProbeTimeoutError";
  }
}

class ProbeAbortedError extends Error {
  constructor() {
    super("remote probe superseded or aborted");
    this.name = "ProbeAbortedError";
  }
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted) throw new ProbeAbortedError();
  const controller = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  let onParentAbort: (() => void) | null = null;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        onParentAbort = () => {
          controller.abort();
          reject(new ProbeAbortedError());
        };
        if (parentSignal) {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
        timer = setTimeout(() => {
          controller.abort();
          reject(new ProbeTimeoutError(timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && onParentAbort) parentSignal.removeEventListener("abort", onParentAbort);
  }
}

export class RemoteHostMonitor {
  private readonly configured: boolean;
  private config: RemoteHostsConfig;
  private configError: string | null;
  private readonly observer: string;
  private readonly runner: RemoteProbeRunner;
  private readonly now: () => number;
  private readonly rng: () => number;
  private readonly schedulerTickMs: number;
  private readonly machineSyncMs: number;
  private readonly onChange?: () => void;

  private readonly hosts = new Map<string, HostState>();
  private readonly inFlight = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly pendingQueue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private readonly idleWaiters = new Set<() => void>();

  private machineListError: string | null = null;
  private lastMachineSyncAt: number | null = null;
  private syncingMachines = false;
  private revision = 0;
  private started = false;
  private stopped = false;
  private tickTimer: NodeJS.Timeout | null = null;

  constructor(opts: RemoteHostMonitorOptions) {
    this.configured = opts.configured;
    this.config = opts.config ?? emptyRemoteHostsConfig();
    this.configError = opts.configError ?? null;
    this.observer = (opts.observer ?? process.env.AM_HUB_ID ?? os.hostname()).trim() || "local-hub";
    this.runner = opts.runner ?? createHerdrRemoteRunner();
    this.now = opts.now ?? (() => Date.now());
    this.rng = opts.rng ?? Math.random;
    this.schedulerTickMs = Math.max(100, opts.schedulerTickMs ?? 1_000);
    this.machineSyncMs = Math.max(1_000, opts.machineSyncMs ?? 30_000);
    this.onChange = opts.onChange;
  }

  /** True when the monitor has user configuration or state worth exposing on snapshots. */
  get isConfigured(): boolean {
    return this.configured;
  }

  /** Current operating hub status (enforces one operating hub at a time). */
  getHubStatus(): RemoteHubStatus {
    if (!this.configured) {
      return {
        observer: this.observer,
        designatedHubId: this.config.designatedHubId,
        role: "unconfigured",
        note: "Remote host monitoring is not configured.",
      };
    }
    if (this.config.designatedHubId && this.config.designatedHubId !== this.observer) {
      return {
        observer: this.observer,
        designatedHubId: this.config.designatedHubId,
        role: "standby",
        note: `Standby hub (${this.observer}): remote probing is designated to ${this.config.designatedHubId}.`,
      };
    }
    return {
      observer: this.observer,
      designatedHubId: this.config.designatedHubId ?? this.observer,
      role: "active",
      note: null,
    };
  }

  /** Replaces the runtime configuration (for config reloads or tests) without touching local registry state. */
  updateConfig(config: RemoteHostsConfig, configError: string | null = null): void {
    this.config = config;
    this.configError = configError;
    this.bumpRevision();
  }

  /** Starts background periodic machine sync and bounded async probing. Never blocks callers. */
  start(): void {
    if (this.started || !this.configured) return;
    this.started = true;
    this.stopped = false;
    void this.tick();
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, this.schedulerTickMs);
    this.tickTimer.unref?.();
  }

  /** Stops timers and aborts any in-flight probes cleanly. */
  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.pendingQueue.length = 0;
    this.queuedSet.clear();
    for (const ctrl of this.activeControllers.values()) ctrl.abort();
    this.activeControllers.clear();
    this.inFlight.clear();
    this.resolveIdleWaitersIfIdle();
  }

  /** One scheduler tick: syncs saved machines when due, then enqueues due active hosts. */
  async tick(): Promise<void> {
    if (this.stopped || this.getHubStatus().role !== "active") return;
    const t = this.now();
    if (this.lastMachineSyncAt === null || t - this.lastMachineSyncAt >= this.machineSyncMs) {
      await this.syncSavedMachines();
    }
    this.probeDueHosts();
  }

  /**
   * Synchronizes saved `herdr machine list --json` profiles with explicit M4a associations.
   * Handles newly saved machines, renames, target/session changes, disables, removals, and re-additions explicitly.
   */
  async syncSavedMachines(): Promise<void> {
    if (this.stopped || this.syncingMachines) return;
    if (this.getHubStatus().role !== "active") return;
    this.syncingMachines = true;
    const t = this.now();
    try {
      const saved = await runWithTimeout(
        (signal) => this.runner.listSavedMachines({ timeoutMs: this.config.polling.timeoutMs, signal }),
        this.config.polling.timeoutMs,
      );
      this.lastMachineSyncAt = this.now();
      this.machineListError = null;
      this.reconcileSavedMachines(saved, this.now());
    } catch (err) {
      this.lastMachineSyncAt = t;
      this.machineListError = err instanceof Error ? err.message : String(err);
      this.bumpRevision();
    } finally {
      this.syncingMachines = false;
    }
  }

  /** Enqueues all active, enabled, monitored hosts whose `nextProbeAt` is due (or null). */
  probeDueHosts(force = false): number {
    if (this.stopped || this.getHubStatus().role !== "active") return 0;
    const t = this.now();
    let enqueued = 0;
    for (const host of this.hosts.values()) {
      if (host.lifecycleState !== "active" || !host.enabled || !host.monitor) continue;
      if (!force && host.nextProbeAt !== null && t < host.nextProbeAt) continue;
      if (this.enqueueHost(host.machineId)) enqueued++;
    }
    return enqueued;
  }

  /** Convenience helper for tests/manual refresh: syncs saved machines, triggers due probes, and waits for idle. */
  async probeNow(force = true): Promise<RemoteInventorySnapshot> {
    await this.syncSavedMachines();
    this.probeDueHosts(force);
    await this.waitForIdle();
    return this.getSnapshot();
  }

  /** Resolves once all currently queued and in-flight probes have settled. */
  waitForIdle(): Promise<void> {
    if (this.inFlight.size === 0 && this.pendingQueue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }

  /** Pure synchronous snapshot read safe to call inside Agent Manager's 5 s refresh loop. */
  getSnapshot(now = this.now()): RemoteInventorySnapshot {
    const staleAfterMs = this.config.polling.staleAfterMs;
    const machines: RemoteHostView[] = [];
    const agents: RemoteAgentView[] = [];

    const sortedHosts = [...this.hosts.values()].sort(
      (a, b) => a.label.localeCompare(b.label) || a.machineId.localeCompare(b.machineId),
    );

    for (const host of sortedHosts) {
      const inventoryAge = host.lastOkAt === null ? null : Math.max(0, now - host.lastOkAt);
      const historyState = this.historyStateOf(host);
      const hostAgents = [...host.agents.values()].sort((a, b) => a.paneId.localeCompare(b.paneId));
      let staleAgentCount = 0;

      for (const a of hostAgents) {
        const age = Math.max(0, now - a.lastSeenAt);
        const isStale = !host.enumerationComplete || host.reachability !== "online" || age > staleAfterMs;
        if (isStale) staleAgentCount++;
        agents.push({
          qualifiedId: formatRemoteQualifiedId(host.machineId, a.hostLocalId),
          machineId: host.machineId,
          hostLocalId: a.hostLocalId,
          machineLabel: host.label,
          workstreamIds: [...host.workstreamIds],
          paneId: a.paneId,
          workspaceId: a.workspaceId,
          tabId: a.tabId,
          terminalId: a.terminalId,
          kind: a.kind,
          title: a.title,
          status: a.status,
          cwd: a.cwd,
          focused: a.focused,
          agentSession: a.agentSession,
          firstSeenAt: a.firstSeenAt,
          lastSeenAt: a.lastSeenAt,
          stale: isStale,
          inventoryAge: age,
          readOnly: true,
        });
      }

      const hostStale =
        hostAgents.length > 0 &&
        (!host.enumerationComplete || host.reachability !== "online" || (inventoryAge !== null && inventoryAge > staleAfterMs));

      machines.push({
        machineId: host.machineId,
        label: host.label,
        previousLabel: host.previousLabel,
        renamedAt: host.renamedAt,
        target: host.target,
        session: host.session,
        enabled: host.enabled,
        lifecycleState: host.lifecycleState,
        removedAt: host.removedAt,
        workstreamIds: [...host.workstreamIds],
        observer: this.observer,
        checkType: host.checkType,
        reachability: host.reachability,
        historyState,
        lastAttemptAt: host.lastAttemptAt,
        lastOkAt: host.lastOkAt,
        failureCategory: host.failureCategory,
        lastError: host.lastError,
        inventoryAge,
        stale: hostStale,
        enumerationComplete: host.enumerationComplete,
        hostKeyStatus: host.hostKeyStatus,
        hostKeyFingerprint: host.trustedHostKeyFingerprint,
        trustedHostKeyFingerprint: host.trustedHostKeyFingerprint,
        observedHostKeyFingerprint: host.observedHostKeyFingerprint,
        expectedHostKeyFingerprint: host.expectedHostKeyFingerprint,
        consecutiveFailures: host.consecutiveFailures,
        nextProbeAt: host.nextProbeAt,
        inFlight: this.inFlight.has(host.machineId),
        agentCount: hostAgents.length,
        staleAgentCount,
      });
    }

    return {
      generatedAt: now,
      hub: this.getHubStatus(),
      machines,
      agents,
      machineListError: this.machineListError,
      configError: this.configError,
      revision: this.revision,
    };
  }

  private historyStateOf(host: HostState): RemoteHostHistoryState {
    if (host.lastAttemptAt === null && host.lastOkAt === null) return "never_probed";
    if (host.reachability === "online") return "online";
    if (host.lastOkAt !== null) return "previously_online";
    return "never_online";
  }

  /**
   * Invalidates cached observations, timestamps, and agent rows when the destination identity
   * changes (retarget, remote session change, or remove -> re-add), and supersedes any in-flight probe.
   */
  private resetHostObservation(host: HostState, opts: { isEnabled: boolean; resetHostKey: boolean }): void {
    host.generation += 1;
    this.abortInFlight(host.machineId);
    host.agents.clear();
    host.checkType = "none";
    host.reachability = opts.isEnabled ? "never_probed" : "disabled";
    host.lastAttemptAt = null;
    host.lastOkAt = null;
    host.failureCategory = null;
    host.lastError = null;
    host.enumerationComplete = false;
    host.consecutiveFailures = 0;
    host.nextProbeAt = null;
    if (opts.resetHostKey) {
      host.trustedHostKeyFingerprint = null;
      host.observedHostKeyFingerprint = null;
      host.hostKeyStatus = "unverified";
    }
  }

  private abortInFlight(machineId: string): void {
    const ctrl = this.activeControllers.get(machineId);
    if (ctrl) {
      this.activeControllers.delete(machineId);
      this.inFlight.delete(machineId);
      ctrl.abort();
    }
  }

  private reconcileSavedMachines(saved: SavedHerdrMachine[], now: number): void {
    const assocById = new Map<string, RemoteHostAssociation>(this.config.hosts.map((h) => [h.machineId, h]));
    const savedById = new Map<string, SavedHerdrMachine>(saved.map((m) => [m.id, m]));
    let changed = false;

    // 1. Add or update saved machines that are explicitly configured (or allowed via monitorUnassociatedSavedMachines).
    for (const m of saved) {
      const assoc = assocById.get(m.id);
      if (!assoc && !this.config.monitorUnassociatedSavedMachines) continue;

      const desiredMonitor = assoc ? assoc.monitor !== false : true;
      const desiredWs = assoc ? [...assoc.workstreamIds] : [];
      const desiredFp = assoc?.expectedHostKeyFingerprint ?? null;
      const desiredKnownHosts = assoc?.knownHostsFile ?? null;
      const isEnabled = m.enabled && desiredMonitor;
      const existing = this.hosts.get(m.id);

      if (!existing) {
        this.hosts.set(m.id, {
          machineId: m.id,
          generation: 1,
          label: m.label,
          previousLabel: null,
          renamedAt: null,
          target: m.target,
          session: m.session,
          enabled: isEnabled,
          lifecycleState: isEnabled ? "active" : "disabled",
          removedAt: null,
          workstreamIds: desiredWs,
          expectedHostKeyFingerprint: desiredFp,
          knownHostsFile: desiredKnownHosts,
          monitor: desiredMonitor,
          checkType: "none",
          reachability: isEnabled ? "never_probed" : "disabled",
          lastAttemptAt: null,
          lastOkAt: null,
          failureCategory: null,
          lastError: null,
          enumerationComplete: false,
          hostKeyStatus: "unverified",
          trustedHostKeyFingerprint: null,
          observedHostKeyFingerprint: null,
          consecutiveFailures: 0,
          nextProbeAt: null,
          agents: new Map(),
        });
        changed = true;
        continue;
      }

      // Track destination/lifecycle transitions before mutating fields so old observations never leak across them.
      const wasRemoved = existing.lifecycleState === "removed";
      const targetChanged = existing.target !== m.target;
      const sessionChanged = existing.session !== m.session;
      const pinChanged = existing.expectedHostKeyFingerprint !== desiredFp;
      const knownHostsChanged = existing.knownHostsFile !== desiredKnownHosts;

      if (existing.label !== m.label) {
        existing.previousLabel = existing.label;
        existing.label = m.label;
        existing.renamedAt = now;
        changed = true;
      }

      if (JSON.stringify(existing.workstreamIds) !== JSON.stringify(desiredWs)) {
        existing.workstreamIds = desiredWs;
        changed = true;
      }

      existing.target = m.target;
      existing.session = m.session;
      existing.expectedHostKeyFingerprint = desiredFp;
      existing.knownHostsFile = desiredKnownHosts;
      existing.monitor = desiredMonitor;

      if (wasRemoved) {
        // Fresh lifecycle after removal: clear old observation, age, agents, and trust baseline.
        existing.lifecycleState = isEnabled ? "active" : "disabled";
        existing.enabled = isEnabled;
        existing.removedAt = null;
        this.resetHostObservation(existing, { isEnabled, resetHostKey: true });
        changed = true;
        continue;
      }

      if (targetChanged || sessionChanged) {
        // Retargeting (A -> B) or switching remote session changes the remote inventory scope:
        // drop previous destination's agents, online state, lastOkAt/inventoryAge, and reject in-flight probes.
        // Retargeting also clears the SSH host-key trust baseline; session change on the same host keeps it.
        existing.enabled = isEnabled;
        existing.lifecycleState = isEnabled ? "active" : "disabled";
        this.resetHostObservation(existing, { isEnabled, resetHostKey: targetChanged });
        changed = true;
        continue;
      }

      if (pinChanged || knownHostsChanged) {
        existing.generation += 1;
        this.abortInFlight(existing.machineId);
        existing.trustedHostKeyFingerprint = null;
        existing.observedHostKeyFingerprint = null;
        existing.hostKeyStatus = "unverified";
        existing.nextProbeAt = null;
        changed = true;
      }

      if (existing.enabled !== isEnabled) {
        existing.enabled = isEnabled;
        existing.generation += 1;
        this.abortInFlight(existing.machineId);
        if (!isEnabled) {
          existing.lifecycleState = "disabled";
          existing.reachability = "disabled";
          existing.nextProbeAt = null;
          existing.enumerationComplete = false;
        } else {
          existing.lifecycleState = "active";
          existing.reachability = "never_probed";
          existing.failureCategory = null;
          existing.lastError = null;
          existing.consecutiveFailures = 0;
          existing.nextProbeAt = null;
        }
        changed = true;
      }
    }

    // 2. Ensure explicitly configured machines missing from `herdr machine list --json` are marked removed.
    for (const assoc of this.config.hosts) {
      if (savedById.has(assoc.machineId)) continue;
      const existing = this.hosts.get(assoc.machineId);
      if (!existing) {
        this.hosts.set(assoc.machineId, {
          machineId: assoc.machineId,
          generation: 1,
          label: assoc.labelHint ?? assoc.machineId,
          previousLabel: null,
          renamedAt: null,
          target: "",
          session: "",
          enabled: false,
          lifecycleState: "removed",
          removedAt: now,
          workstreamIds: [...assoc.workstreamIds],
          expectedHostKeyFingerprint: assoc.expectedHostKeyFingerprint ?? null,
          knownHostsFile: assoc.knownHostsFile ?? null,
          monitor: assoc.monitor !== false,
          checkType: "none",
          reachability: "removed",
          lastAttemptAt: null,
          lastOkAt: null,
          failureCategory: null,
          lastError: "saved herdr machine not found in herdr machine list",
          enumerationComplete: false,
          hostKeyStatus: "unknown",
          trustedHostKeyFingerprint: null,
          observedHostKeyFingerprint: null,
          consecutiveFailures: 0,
          nextProbeAt: null,
          agents: new Map(),
        });
        changed = true;
      }
    }

    // 3. Mark any previously tracked machine no longer returned by `herdr machine list --json` as removed.
    for (const host of this.hosts.values()) {
      if (savedById.has(host.machineId)) continue;
      if (host.lifecycleState !== "removed") {
        host.generation += 1;
        this.abortInFlight(host.machineId);
        host.lifecycleState = "removed";
        host.reachability = "removed";
        host.enabled = false;
        host.removedAt = now;
        host.nextProbeAt = null;
        host.enumerationComplete = false;
        host.lastError = "saved herdr machine was removed";
        // Clear cached agents on explicit removal so deleted machines do not leave ghost live entries.
        host.agents.clear();
        changed = true;
      }
    }

    if (changed) this.bumpRevision();
  }

  private enqueueHost(machineId: string): boolean {
    if (this.inFlight.has(machineId) || this.queuedSet.has(machineId)) return false;
    this.queuedSet.add(machineId);
    this.pendingQueue.push(machineId);
    this.drainQueue();
    return true;
  }

  private drainQueue(): void {
    if (this.stopped) return;
    const maxConcurrency = this.config.polling.maxConcurrency;
    while (this.inFlight.size < maxConcurrency && this.pendingQueue.length > 0) {
      const machineId = this.pendingQueue.shift()!;
      this.queuedSet.delete(machineId);
      const host = this.hosts.get(machineId);
      if (!host || host.lifecycleState !== "active" || !host.enabled || !host.monitor) continue;
      if (this.inFlight.has(machineId)) continue;
      this.inFlight.add(machineId);
      void this.probeSingleHost(machineId);
    }
    this.resolveIdleWaitersIfIdle();
  }

  private async probeSingleHost(machineId: string): Promise<void> {
    const controller = new AbortController();
    this.activeControllers.set(machineId, controller);
    const timeoutMs = this.config.polling.timeoutMs;
    const attemptAt = this.now();
    const host = this.hosts.get(machineId);
    if (!host || host.lifecycleState !== "active" || !host.enabled) {
      this.finishHostProbe(machineId, controller);
      return;
    }

    const attemptGeneration = host.generation;
    const machineSnapshot: SavedHerdrMachine = {
      id: host.machineId,
      label: host.label,
      target: host.target,
      session: host.session,
      enabled: host.enabled,
    };
    const knownHostsFile = host.knownHostsFile;
    const expectedFp = host.expectedHostKeyFingerprint;
    // Always compare against the trusted baseline only (never an observed/rejected fingerprint).
    const trustedFp = host.trustedHostKeyFingerprint;

    const isStaleAttempt = (): boolean =>
      this.stopped ||
      controller.signal.aborted ||
      host.generation !== attemptGeneration ||
      host.lifecycleState !== "active" ||
      !host.enabled ||
      host.target !== machineSnapshot.target ||
      host.session !== machineSnapshot.session ||
      host.knownHostsFile !== knownHostsFile ||
      host.expectedHostKeyFingerprint !== expectedFp;

    host.lastAttemptAt = attemptAt;
    this.bumpRevision();

    try {
      const idCheck = validateMachineId(machineSnapshot.id);
      const targetCheck = validateSshTarget(machineSnapshot.target);
      const sessionCheck = validateHerdrSession(machineSnapshot.session || "default");
      if (!idCheck.ok || !targetCheck.ok || !sessionCheck.ok) {
        const reason = !idCheck.ok
          ? idCheck.reason
          : !targetCheck.ok
            ? targetCheck.reason
            : !sessionCheck.ok
              ? sessionCheck.reason
              : "invalid target";
        if (isStaleAttempt()) return;
        this.recordFailure(host, {
          at: this.now(),
          checkType: "host_key_verify",
          reachability: "transport_unreachable",
          failureCategory: "invalid_target",
          error: reason,
        });
        return;
      }

      // Step 1: Strict noninteractive host-key verification before touching remote SSH/herdr.
      const requiredPin = expectedFp ?? trustedFp;
      let hk: HostKeyCheckResult;
      try {
        hk = await runWithTimeout(
          (signal) =>
            this.runner.verifyHostKey(machineSnapshot, {
              knownHostsFile,
              pinnedFingerprint: requiredPin,
              timeoutMs,
              signal,
            }),
          timeoutMs,
          controller.signal,
        );
      } catch (err) {
        if (err instanceof ProbeAbortedError || isStaleAttempt()) return;
        const isTimeout = err instanceof ProbeTimeoutError;
        this.recordFailure(host, {
          at: this.now(),
          checkType: "host_key_verify",
          reachability: isTimeout ? "transport_unreachable" : "host_key_error",
          failureCategory: isTimeout ? "timeout" : "host_key_unverified",
          error: err instanceof Error ? err.message : String(err),
          hostKeyStatus: isTimeout ? host.hostKeyStatus : "unverified",
        });
        return;
      }
      if (isStaleAttempt()) return;

      if (hk.policyEnforceable === false) {
        this.recordFailure(host, {
          at: this.now(),
          checkType: "host_key_verify",
          reachability: "host_key_error",
          failureCategory: "host_key_unverified",
          error: hk.error ?? "transport cannot enforce noninteractive known_hosts/host-key pin policy",
          hostKeyStatus: "unverified",
          observedHostKeyFingerprint: hk.fingerprints[0] ?? null,
        });
        return;
      }

      const hkDecision = this.evaluateHostKey(hk, expectedFp, trustedFp);
      if (!hkDecision.ok) {
        this.recordFailure(host, {
          at: this.now(),
          checkType: "host_key_verify",
          reachability: "host_key_error",
          failureCategory: hkDecision.failureCategory,
          error: hkDecision.error,
          hostKeyStatus: hkDecision.hostKeyStatus,
          observedHostKeyFingerprint: hkDecision.observedFingerprint,
        });
        return;
      }

      host.observedHostKeyFingerprint = hkDecision.verifiedFingerprint;

      // Step 2: Noninteractive remote agent enumeration over a transport pinned to the verified host key.
      let listRes: RemoteAgentListResult;
      try {
        listRes = await runWithTimeout(
          (signal) =>
            this.runner.listRemoteAgents(machineSnapshot, {
              knownHostsFile,
              pinnedFingerprint: hkDecision.verifiedFingerprint,
              timeoutMs,
              signal,
            }),
          timeoutMs,
          controller.signal,
        );
      } catch (err) {
        if (err instanceof ProbeAbortedError || isStaleAttempt()) return;
        const isTimeout = err instanceof ProbeTimeoutError;
        this.recordFailure(host, {
          at: this.now(),
          checkType: "ssh_host_key_and_herdr_agent_list",
          reachability: "transport_unreachable",
          failureCategory: isTimeout ? "timeout" : "probe_error",
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      if (isStaleAttempt()) return;

      if (listRes.policyEnforced === false) {
        this.recordFailure(host, {
          at: this.now(),
          checkType: "ssh_host_key_and_herdr_agent_list",
          reachability: "host_key_error",
          failureCategory: "host_key_unverified",
          error: listRes.ok
            ? "enumerating transport did not enforce noninteractive known_hosts/host-key pin policy"
            : listRes.error,
          hostKeyStatus: "unverified",
        });
        return;
      }

      if (listRes.ok && listRes.complete) {
        host.hostKeyStatus = "verified";
        host.trustedHostKeyFingerprint = hkDecision.verifiedFingerprint;
        host.observedHostKeyFingerprint = hkDecision.verifiedFingerprint;
        this.recordCompleteSuccess(host, listRes.agents, this.now(), "ssh_host_key_and_herdr_agent_list");
        return;
      }

      // Step 3: If failure was ambiguous and runner supports a policy-enforcing status check, refine it.
      let finalReachability = listRes.reachability;
      let finalCategory = listRes.failureCategory;
      let finalError = listRes.error;
      let finalCheckType: RemoteCheckType = "ssh_host_key_and_herdr_agent_list";
      let machineUnknown = Boolean(listRes.machineUnknown);

      if (listRes.needsStatusCheck && this.runner.checkMachineStatus) {
        try {
          const statusRes = await runWithTimeout(
            (signal) =>
              this.runner.checkMachineStatus!(machineSnapshot, {
                knownHostsFile,
                pinnedFingerprint: hkDecision.verifiedFingerprint,
                timeoutMs: Math.min(timeoutMs, 5_000),
                signal,
              }),
            Math.min(timeoutMs, 5_000),
            controller.signal,
          );
          if (statusRes.policyEnforced !== false) {
            finalCheckType = "herdr_machine_status";
            if (statusRes.reachability && statusRes.reachability !== "online") finalReachability = statusRes.reachability;
            if (statusRes.failureCategory) finalCategory = statusRes.failureCategory;
            if (statusRes.error) finalError = statusRes.error;
            if (statusRes.machineUnknown) machineUnknown = true;
          }
        } catch (err) {
          if (err instanceof ProbeAbortedError || isStaleAttempt()) return;
          // Keep the original classification from agent list when status refinement itself fails.
        }
      }
      if (isStaleAttempt()) return;

      const updatedHostKeyStatus: RemoteHostKeyStatus | undefined =
        finalCategory === "host_key_changed"
          ? "changed"
          : finalCategory === "host_key_unverified"
            ? "unverified"
            : undefined;

      this.recordFailure(host, {
        at: this.now(),
        checkType: finalCheckType,
        reachability: finalReachability,
        failureCategory: finalCategory,
        error: finalError,
        hostKeyStatus: updatedHostKeyStatus,
      });

      if (machineUnknown) {
        this.lastMachineSyncAt = null;
      }
    } finally {
      this.finishHostProbe(machineId, controller);
    }
  }

  private evaluateHostKey(
    hk: HostKeyCheckResult,
    expectedFp: string | null,
    trustedFp: string | null,
  ):
    | { ok: true; verifiedFingerprint: string }
    | {
        ok: false;
        failureCategory: "host_key_changed" | "host_key_unverified";
        hostKeyStatus: RemoteHostKeyStatus;
        observedFingerprint: string | null;
        error: string;
      } {
    const observed = hk.fingerprints[0] ?? null;
    if (hk.status === "changed") {
      return {
        ok: false,
        failureCategory: "host_key_changed",
        hostKeyStatus: "changed",
        observedFingerprint: observed,
        error: hk.error ?? "SSH host key changed",
      };
    }
    if (hk.status === "unverified" || hk.status === "error" || hk.fingerprints.length === 0 || !observed) {
      return {
        ok: false,
        failureCategory: "host_key_unverified",
        hostKeyStatus: hk.status === "error" ? "unknown" : "unverified",
        observedFingerprint: observed,
        error: hk.error ?? "SSH host key is not verified in known_hosts",
      };
    }
    if (expectedFp) {
      if (!hk.fingerprints.includes(expectedFp)) {
        return {
          ok: false,
          failureCategory: "host_key_changed",
          hostKeyStatus: "mismatch",
          observedFingerprint: observed,
          error: `SSH host key fingerprint mismatch (expected ${expectedFp}, saw ${hk.fingerprints.join(", ")})`,
        };
      }
      return { ok: true, verifiedFingerprint: expectedFp };
    }
    if (trustedFp && !hk.fingerprints.includes(trustedFp)) {
      return {
        ok: false,
        failureCategory: "host_key_changed",
        hostKeyStatus: "changed",
        observedFingerprint: observed,
        error: `SSH host key changed from ${trustedFp} to ${hk.fingerprints.join(", ")}`,
      };
    }
    return { ok: true, verifiedFingerprint: trustedFp ?? observed };
  }

  /** Reconciles disappeared remote agents ONLY after a complete successful enumeration. */
  private recordCompleteSuccess(host: HostState, rawAgents: RemoteRawAgent[], completedAt: number, checkType: RemoteCheckType): void {
    const nextAgents = new Map<string, CachedRemoteAgent>();
    for (const a of rawAgents) {
      const hostLocalId = a.pane_id;
      const prev = host.agents.get(hostLocalId);
      const cwd = a.foreground_cwd || a.cwd || null;
      nextAgents.set(hostLocalId, {
        hostLocalId,
        paneId: a.pane_id,
        workspaceId: a.workspace_id,
        tabId: a.tab_id,
        terminalId: a.terminal_id ?? null,
        kind: a.agent ?? "unknown",
        title: titleOfRawAgent(a),
        status: a.agent_status,
        cwd,
        focused: a.focused,
        agentSession: a.agent_session?.value ?? null,
        firstSeenAt: prev?.firstSeenAt ?? completedAt,
        lastSeenAt: completedAt,
      });
    }
    host.agents = nextAgents;
    host.checkType = checkType;
    host.reachability = "online";
    host.lastOkAt = completedAt;
    host.failureCategory = null;
    host.lastError = null;
    host.enumerationComplete = true;
    host.consecutiveFailures = 0;
    host.nextProbeAt = completedAt + this.config.polling.intervalMs;
    this.bumpRevision();
  }

  /**
   * Records a probe failure while retaining previously cached agents as stale with their original timestamps
   * (for the SAME destination) and preserving `trustedHostKeyFingerprint` untouched.
   */
  private recordFailure(
    host: HostState,
    info: {
      at: number;
      checkType: RemoteCheckType;
      reachability: RemoteHostReachability;
      failureCategory: RemoteFailureCategory;
      error: string;
      hostKeyStatus?: RemoteHostKeyStatus;
      observedHostKeyFingerprint?: string | null;
    },
  ): void {
    host.checkType = info.checkType;
    host.reachability = info.reachability;
    host.failureCategory = info.failureCategory;
    host.lastError = info.error.slice(0, 300);
    host.enumerationComplete = false;
    if (info.hostKeyStatus !== undefined) host.hostKeyStatus = info.hostKeyStatus;
    if (info.observedHostKeyFingerprint !== undefined) {
      host.observedHostKeyFingerprint = info.observedHostKeyFingerprint;
    }
    // Never overwrite host.trustedHostKeyFingerprint on a failed or rejected probe.
    host.consecutiveFailures += 1;
    const delay = computeBackoffDelayMs(
      host.consecutiveFailures,
      this.config.polling.baseBackoffMs,
      this.config.polling.maxBackoffMs,
      this.config.polling.jitterRatio,
      this.rng,
    );
    host.nextProbeAt = info.at + delay;
    // Cached host.agents are deliberately retained untouched (stale retention on partial/failed enumeration).
    this.bumpRevision();
  }

  private finishHostProbe(machineId: string, controller: AbortController): void {
    if (this.activeControllers.get(machineId) === controller) {
      this.activeControllers.delete(machineId);
      this.inFlight.delete(machineId);
      this.bumpRevision();
    }
    this.drainQueue();
    this.resolveIdleWaitersIfIdle();
  }

  private bumpRevision(): void {
    this.revision += 1;
    this.onChange?.();
  }

  private resolveIdleWaitersIfIdle(): void {
    if (this.inFlight.size > 0 || this.pendingQueue.length > 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }
}
