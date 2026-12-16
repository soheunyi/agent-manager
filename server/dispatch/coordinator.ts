// DispatchCoordinator: serialized dispatch, drain and slot reservation per workstream.

import { resumeArgs } from "../open.ts";
import { effortArgs } from "../roleDefaults.ts";
import {
  DEFAULT_DISPATCH_CAP, DispatchError,
  PaneRejectedError,
  WORKERS_TAB_LABEL,
  buildDispatchPrompt,
  decideDispatch,
  idleUnavailableReason,
  slotIdentity,
  slotForPane,
  workerLaunchArgs,
  type DispatchDecision,
  type DispatchRequest,
  type DispatchSlot,
  type ExecutorDefaults,
  type ExecutorTier,
  type WorkerKind,
} from "./decide.ts";
import { DispatchQueue, type QueuedDispatch } from "./queue.ts";
import {
  workerNameForLabel,
  type DispatchExecutor,
  type DispatchRunInput,
  type DispatchRunResult,
  type DrainInput,
  type DrainResult,
  type SlotReservation,
  type StartInPaneResult,
} from "./placement.ts";
import type { DispatchedWorkerRow } from "./slots.ts";

// Only a refusal before any pane input or launch can be retried as a capacity wait.
export class SharedCapacityUnavailable extends DispatchError {
  constructor(message = "waiting for verified shared worker capacity") {
    super(409, "shared_capacity", message);
  }
}

function queueItemKey(workstreamId: string, id: string): string {
  return `${workstreamId}\u0000${id}`;
}

/**
 * Coordinates pure decisions, queueing at cap, per-workstream serialization, slot reservations
 * (to guard against overlapping calls and stale caller snapshots), and execution via `DispatchExecutor`.
 *
 * Reservation lifecycle and release rules (reconciled on every `dispatch`, `drain`, or `reconcile` call):
 * 1. Stale caller snapshots (unchanged baseline `idleSince`, or missing a newly split `new-slot` pane)
 *    keep the reservation active so subsequent calls cannot double-book the pane or allocate past cap=6.
 * 2. A fresh snapshot releases a reservation automatically when any of the following hold:
 *    - The pane enters `"stopped"`, or disappears after previously being observed in a snapshot (closed).
 *    - The pane was observed `"working"`/`"blocked"` after reservation (`observedWorking = true`) and
 *      later reports `"idle"` or `"done"` with `turnEnded !== false` and no waiting message.
 *    - The pane reports `"idle"` or `"done"` (with `turnEnded !== false`, no waiting message) and its
 *      `idleSince` is later than both the reservation timestamp and the original idle observation.
 * 3. Conservative `"failed_occupied"` reservations from partial executor failures follow the same fresh
 *    observation release rules (recovery to post-failure idle/done, stopped, or closed), or can be
 *    cleared explicitly via `release(workstreamId, paneId)` after external pane cleanup.
 */
export class DispatchCoordinator {
  readonly executor: DispatchExecutor;
  readonly queue: DispatchQueue;
  private readonly workstreamReservations = new Map<string, Map<string, SlotReservation>>();
  /** Queue items that left the queue by starting, for a clear `dispatch-cancel` error. */
  private readonly startedQueueItems = new Map<string, { workstreamId: string; pane: string }>();
  /** Queue items whose start is in progress (drain awaits executeDecision); keyed by workstream and ID. */
  private readonly startingQueueItems = new Set<string>();
  private readonly locks = new Map<string, Promise<void>>();

  readonly defaults: ExecutorDefaults;

  constructor(executor: DispatchExecutor, queue: DispatchQueue = new DispatchQueue(), defaults: ExecutorDefaults = {}) {
    this.executor = executor;
    this.queue = queue;
    this.defaults = defaults;
  }

  /** Launch args for a worker: model args plus the tier's default effort flag for the kind. */
  private launchArgsFor(kind: WorkerKind, model: string | null, tier: ExecutorTier | undefined): string[] {
    return [...workerLaunchArgs(kind, model), ...effortArgs(kind, this.defaults[tier ?? "light"]?.[kind]?.effort)];
  }

  async withWorkstreamLock<T>(workstreamId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(workstreamId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.catch(() => undefined).then(() => gate);
    this.locks.set(workstreamId, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(workstreamId) === next) {
        this.locks.delete(workstreamId);
      }
    }
  }

  private wsMap(workstreamId: string): Map<string, SlotReservation> {
    let map = this.workstreamReservations.get(workstreamId);
    if (!map) {
      map = new Map<string, SlotReservation>();
      this.workstreamReservations.set(workstreamId, map);
    }
    return map;
  }

  /** Lists active slot reservations (optionally filtered to one workstream). */
  reservations(workstreamId?: string): SlotReservation[] {
    if (workstreamId !== undefined) {
      return [...(this.workstreamReservations.get(workstreamId)?.values() ?? [])].map((r) => ({ ...r }));
    }
    const out: SlotReservation[] = [];
    for (const map of this.workstreamReservations.values()) {
      for (const r of map.values()) out.push({ ...r });
    }
    return out;
  }

  /** Explicitly releases a slot reservation (e.g. after external cleanup of a failed pane). */
  release(workstreamId: string, paneId: string): boolean {
    const map = this.workstreamReservations.get(workstreamId);
    if (!map) return false;
    const deleted = map.delete(paneId);
    if (map.size === 0) this.workstreamReservations.delete(workstreamId);
    return deleted;
  }

  /** Recheck failed launches whose occupancy cannot be determined from the dispatch rows. */
  async reconcileRestorePanes(
    wsId: string, rows: readonly DispatchedWorkerRow[], slots: readonly DispatchSlot[],
    occupiedPanes: () => Promise<ReadonlySet<string>>,
  ): Promise<void> {
    const uncertain: SlotReservation[] = [];
    for (const res of this.workstreamReservations.get(wsId)?.values() ?? []) {
      if (res.accountKey === "second" || res.restorePhase === "unassigned") {
        uncertain.push(res);
      } else if (res.restorePhase === "assigned") {
        if (!rows.some(row => row.agent_id === res.agentId)) this.release(wsId, res.pane);
        else if (!slots.some(s => s.pane === res.pane && s.agentId === res.agentId && s.state !== "stopped")) uncertain.push(res);
      }
    }
    if (!uncertain.length) return;
    const occupied = await occupiedPanes().catch(() => null);
    if (!occupied) return; // Retry on the next refresh. An unavailable inventory cannot prove a pane is free.
    for (const res of uncertain) {
      if (!occupied.has(res.pane) && this.workstreamReservations.get(wsId)?.get(res.pane) === res) {
        this.release(wsId, res.pane);
      }
    }
  }

  /** Updates a busy reservation's tracked agent/session when its worker rotates session in place. */
  rebindReservationAgent(paneId: string, fromAgentId: string, toAgentId: string, toSessionId: string | null): void {
    for (const map of this.workstreamReservations.values()) {
      const res = map.get(paneId);
      if (res && res.status === "busy" && res.agentId === fromAgentId) {
        res.agentId = toAgentId;
        res.sessionId = toSessionId;
      }
    }
  }

  /**
   * Reconciles stored reservations for `workstreamId` against `freshSlots` and returns the effective
   * slot list (releasing completed/stopped/closed reservations and overlaying active/failed ones).
   */
  reconcile(workstreamId: string, freshSlots: readonly DispatchSlot[]): DispatchSlot[] {
    const map = this.workstreamReservations.get(workstreamId);
    if (!map || map.size === 0) {
      return freshSlots.map((s) => ({ ...s }));
    }

    const overlaid = new Map<string, DispatchSlot>();

    for (const [pane, res] of [...map.entries()]) {
      const snap = res.restorePhase === "assigned"
        ? freshSlots.find(s => s.pane === pane && s.agentId === res.agentId)
        : slotForPane(freshSlots, pane);
      if (res.accountKey === "second" || res.restorePhase === "unassigned" || (res.restorePhase === "assigned" && snap?.state === "stopped")) {
        // A restore can resurrect the same row in the same pane. Its pre-launch stopped
        // snapshot can recur during this drain. Only fresh inventory proves that it exited.
        overlaid.set(pane, this.reservationAsSlot(res, snap ?? null));
        continue;
      }
      if (!snap) {
        if (!res.isNewSlot || res.observedInSnapshot) {
          // Existing or previously-observed pane is no longer listed -> closed/removed.
          map.delete(pane);
          continue;
        }
        // Newly split slot has not appeared in caller snapshot yet: keep it counted and busy.
        overlaid.set(pane, this.reservationAsSlot(res, null));
        continue;
      }

      res.observedInSnapshot = true;

      if (snap.state === "stopped") {
        map.delete(pane);
        continue;
      }

      if (snap.state === "working" || snap.state === "blocked") {
        res.observedWorking = true;
        overlaid.set(pane, this.reservationAsSlot(res, snap));
        continue;
      }

      if (snap.state === "idle" || snap.state === "done") {
        const turnReady = snap.turnEnded !== false && !snap.waitingMessage && (snap.waitingMessages ?? 0) === 0;
        const idleBaseline = Math.max(res.reservedAt, res.baseline?.idleSince ?? res.reservedAt);
        const advancedPastBaseline = snap.idleSince !== null && snap.idleSince > idleBaseline;

        if (turnReady && (res.observedWorking || advancedPastBaseline)) {
          map.delete(pane);
          continue;
        }
        // The turn ended but messages wait (Herdr readiness recorded why). Keep the reservation until
        // they are read, but show the idle worker as it is, so dispatch defers instead of opening a pane.
        if (snap.turnEnded !== false && snap.unavailableReason && (res.observedWorking || advancedPastBaseline)) {
          overlaid.set(pane, { ...snap });
          continue;
        }
      }

      // Stale snapshot (or unknown/booting state before turn completes): preserve reservation overlay.
      overlaid.set(pane, this.reservationAsSlot(res, snap));
    }

    if (map.size === 0) this.workstreamReservations.delete(workstreamId);

    // Count the reservation once even if the pane also has rows from earlier workers.
    return [...freshSlots.filter(s => !overlaid.has(s.pane)).map(s => ({ ...s })), ...overlaid.values()];
  }

  private reservationAsSlot(res: SlotReservation, snap: DispatchSlot | null): DispatchSlot {
    const effectiveState =
      res.status === "failed_occupied"
        ? snap?.state === "working" || snap?.state === "blocked"
          ? snap.state
          : "unknown"
        : snap?.state === "blocked"
          ? "blocked"
          : "working";

    return {
      ...(snap ?? {}),
      pane: res.pane,
      state: effectiveState,
      idleSince: null,
      turnEnded: false,
      kind: res.kind,
      model: res.model,
      launchArgs: res.launchArgs,
      lastTask: { label: res.label, idea: res.idea },
      agentId: res.agentId ?? snap?.agentId ?? null,
      sessionId: res.sessionId ?? snap?.sessionId ?? null,
      dispatchStarted: true,
    };
  }

  private recordReservation(res: SlotReservation): void {
    this.wsMap(res.workstreamId).set(res.pane, res);
  }

  private async executeDecision(
    decision: Exclude<DispatchDecision, { action: "queue" }>,
    ctx: {
      workstreamId: string;
      workspaceId?: string | null;
      workspaceName?: string | null;
      cwd?: string | null;
      prepareAgy?: DispatchRunInput["prepareAgy"];
      local?: DispatchRunInput["local"];
      rawSlots: readonly DispatchSlot[];
      request: DispatchRequest;
      now: number;
    },
  ): Promise<{ paneId: string; agentId: string | null }> {
    ctx.local?.check();
    if (decision.action === "reuse-chat") {
      const raw = slotForPane(ctx.rawSlots, decision.pane);
      const rawId = raw ? slotIdentity(raw) : null;
      const baseline = raw
        ? { state: raw.state, idleSince: raw.idleSince, sessionId: raw.sessionId ?? null }
        : null;
      const launchArgs = raw?.launchArgs
        ? Array.isArray(raw.launchArgs)
          ? [...raw.launchArgs]
          : [raw.launchArgs]
        : this.launchArgsFor(decision.kind, decision.model, decision.tier);

      const recordReuseFailure = () => {
        this.recordReservation({
          pane: decision.pane,
          workstreamId: ctx.workstreamId,
          status: "failed_occupied",
          kind: decision.kind,
          model: decision.model,
          launchArgs,
          label: ctx.request.label,
          idea: ctx.request.idea,
          agentId: raw?.agentId ?? null,
          sessionId: raw?.sessionId ?? null,
          reservedAt: ctx.now,
          isNewSlot: false,
          observedInSnapshot: Boolean(raw),
          observedWorking: false,
          baseline,
        });
      };

      try {
        await this.executor.verifyOccupant?.({
          mode: "reuse",
          paneId: decision.pane,
          workstreamId: ctx.workstreamId,
          expectedAgentId: raw?.agentId ?? null,
          expectedKind: rawId?.kind ?? decision.kind,
          expectedModel: rawId?.model ?? decision.model,
          expectedSessionId: raw?.sessionId ?? null,
        });
      } catch (err) {
        if (!ctx.local && !(err instanceof PaneRejectedError) && !(err instanceof DispatchError && err.code === "worker_input_pending")) recordReuseFailure();
        throw err;
      }

      ctx.local?.check();
      const assign = () => this.executor.assign({
        paneId: decision.pane,
        agentId: raw?.agentId ?? null,
        sessionId: raw?.sessionId ?? null,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        task: ctx.request.brief.trim().slice(0, 300),
        bindLocal: ctx.local?.bind,
        actorId: ctx.request.actorId ?? null,
        provenance: "dispatch",
        followUp: true,
      });

      if (!ctx.local) await assign();
      let sent = false;
      try {
        const text = ctx.request.brief.trim();
        if (ctx.local) await ctx.local.prompt(raw?.agentId ?? null, raw?.sessionId ?? null,
          decision.pane, decision.kind, text, assign, msg => {
            sent = true;
            return this.executor.prompt(decision.pane, msg);
          });
        else await this.executor.prompt(decision.pane, text);
      } catch (err) {
        // Prompt may have timed out after partial delivery; hold pane conservatively.
        if (sent || !ctx.local) recordReuseFailure();
        throw err;
      }

      this.recordReservation({
        pane: decision.pane,
        workstreamId: ctx.workstreamId,
        status: "busy",
        kind: decision.kind,
        model: decision.model,
        launchArgs,
        label: ctx.request.label,
        idea: ctx.request.idea,
        agentId: raw?.agentId ?? null,
        sessionId: raw?.sessionId ?? null,
        reservedAt: ctx.now,
        isNewSlot: false,
        observedInSnapshot: Boolean(raw),
        observedWorking: false,
        baseline,
      });
      return { paneId: decision.pane, agentId: raw?.agentId ?? null };
    }

    const restore = ctx.request.restore;
    const args = restore ? resumeArgs(restore.kind, restore.sessionId) : [];
    if (!args) throw new DispatchError(409, "invalid_session", "invalid worker resume session");
    let profileArgs: string[];
    if (restore && !ctx.request.model && !ctx.request.tier) {
      // Older dispatch rows predate saved profiles. Leave their model and effort to the CLI,
      // but restore the worker's non-interactive edit mode for Antigravity.
      profileArgs = restore.profileArgs ?? (restore.kind === "agy" ? ["--mode", "accept-edits"] : []);
    } else {
      profileArgs = this.launchArgsFor(decision.kind, decision.model, decision.tier);
    }
    args.push(...profileArgs);

    let agySession: string | undefined;
    if (ctx.local && ctx.prepareAgy && decision.kind === "agy" && !restore && decision.action === "new-slot") {
      try {
        agySession = await ctx.prepareAgy(ctx.cwd ?? "");
        args.unshift("--conversation", agySession);
      } catch {
        // Only this refusal precedes any pane allocation or worker launch.
        throw new DispatchError(409, ctx.request.reviewAuthor ? "review_agy_not_started" : "local_deferred",
          "Antigravity session preparation unavailable");
      }
      ctx.local.check();
    }
    const launch = ctx.local?.resume
      ? await ctx.local.resume(ctx.cwd ?? null)
      : decision.kind === "codex" && decision.action === "new-slot" && !restore && !ctx.request.followUp
        ? await ctx.local?.quota?.launch(ctx.cwd ?? null, decision.model) : undefined;
    if (launch) ctx.local?.check();
    let paneId: string;
    let replaceExisting: boolean;
    let isNewSlot: boolean;
    let confirm: ((agent: string) => void) | undefined;
    let onUnusedShell: (() => void) | undefined;
    if (decision.action === "new-slot") {
      const created = await this.executor.splitWorkerPane({
        ...(launch && { launch, attemptId: ctx.local?.attemptId }),
        workstreamId: ctx.workstreamId,
        workspaceId: ctx.workspaceId ?? null,
        workspaceName: ctx.workspaceName ?? null,
        cwd: ctx.cwd ?? null,
        tabLabel: WORKERS_TAB_LABEL,
        ...(ctx.local && { excluded: ctx.local.excluded }),
      });
      paneId = typeof created === "string" ? created : created.paneId;
      if (typeof created !== "string") ({ confirm, onUnusedShell } = created);
      replaceExisting = false;
      isNewSlot = true;
    } else {
      paneId = decision.pane;
      replaceExisting = true;
      isNewSlot = false;
    }

    const raw = slotForPane(ctx.rawSlots, paneId);
    const rawId = raw ? slotIdentity(raw) : null;
    const expectedOccupant = replaceExisting
      ? {
          agentId: raw?.agentId ?? null,
          kind: rawId?.kind ?? decision.kind,
          model: rawId?.model ?? null,
          sessionId: raw?.sessionId ?? null,
        }
      : null;
    const baseline = raw
      ? { state: raw.state, idleSince: raw.idleSince, sessionId: raw.sessionId ?? null }
      : null;
    let started: StartInPaneResult | void = undefined;
    let assigned = false;
    let starting = false;
    let reservedAt = ctx.now;

    try {
      if (replaceExisting) {
        await this.executor.verifyOccupant?.({
          mode: "restart",
          paneId,
          workstreamId: ctx.workstreamId,
          expectedAgentId: expectedOccupant?.agentId ?? null,
          expectedKind: expectedOccupant?.kind ?? decision.kind,
          expectedModel: expectedOccupant?.model ?? null,
          expectedSessionId: expectedOccupant?.sessionId ?? null,
        });
      }

      ctx.local?.check();
      starting = true;
      started = await this.executor.startInPane({
        ...(agySession && { agySession }),
        ...(launch && { launch }),
        paneId,
        name: workerNameForLabel(ctx.request.label, paneId),
        kind: decision.kind,
        model: decision.model,
        args,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        replaceExisting,
        expectedOccupant,
        ...(onUnusedShell && { onUnusedShell }),
        restore,
        provenance: "dispatch",
      });

      if (launch && started?.sessionId !== launch.session) throw Error("Codex launch binding changed");
      ctx.local?.check();
      const assign = () => this.executor.assign({
        paneId,
        agentId: started?.agentId ?? null,
        sessionId: started?.sessionId ?? null,
        replacedAgentIds: started?.replacedAgentIds,
        profileArgs,
        workstreamId: ctx.workstreamId,
        ideaId: ctx.request.idea,
        label: ctx.request.label,
        task: ctx.request.brief.trim().slice(0, 300),
        bindLocal: ctx.local?.bind,
        actorId: ctx.request.actorId ?? null,
        provenance: "dispatch",
        followUp: Boolean(ctx.request.followUp),
      });

      const bind = async () => {
        await assign();
        assigned = true;
        reservedAt = this.executor.now?.() ?? ctx.now;
      };
      const promptText = buildDispatchPrompt(ctx.request.brief, decision.handoff);
      if (ctx.local) await ctx.local.prompt(started?.agentId ?? null, started?.sessionId ?? null,
        paneId, decision.kind, promptText, bind, msg => this.executor.prompt(paneId, msg));
      else {
        await bind();
        await this.executor.prompt(paneId, promptText);
      }
      if (started?.agentId) confirm?.(started.agentId);
      started?.onPrompted?.();
    } catch (err) {
      if (ctx.local && !starting) {
        onUnusedShell?.();
        throw err;
      }
      if (err instanceof SharedCapacityUnavailable) throw err;
      if (expectedOccupant?.agentId) this.executor.replacementFailed?.(expectedOccupant.agentId);
      if (!started && err instanceof PaneRejectedError) throw err; // No input reached the pane.
      if (!started && err instanceof DispatchError && (err.code === "worker_input_pending" || (restore && err.code === "restore_conflict"))) throw err;
      // Split already created a pane or startInPane already disrupted the existing pane:
      // hold a conservative reservation so concurrent/subsequent calls neither reuse it nor exceed cap.
      this.recordReservation({
        ...(launch && { accountKey: launch.key }),
        ...(ctx.local?.attemptId && { attemptId: ctx.local.attemptId }),
        pane: paneId,
        workstreamId: ctx.workstreamId,
        status: "failed_occupied",
        // An unassigned replacement has no dispatch row. Only fresh pane
        // inventory can prove it exited, even if the old row is stopped.
        restorePhase: ctx.local && !assigned ? "unassigned" :
          restore ? (assigned ? "assigned" : "unassigned") : undefined,
        kind: decision.kind,
        model: decision.model,
        launchArgs: args,
        label: ctx.request.label,
        idea: ctx.request.idea,
        agentId: started?.agentId ?? null,
        sessionId: started?.sessionId ?? launch?.session ?? restore?.sessionId ?? null,
        reservedAt,
        isNewSlot,
        observedInSnapshot: !restore && Boolean(raw),
        observedWorking: false,
        baseline,
      });
      throw err;
    }

    this.recordReservation({
      ...(launch && { accountKey: launch.key, attemptId: ctx.local?.attemptId }),
      pane: paneId,
      workstreamId: ctx.workstreamId,
      status: "busy",
      restorePhase: restore ? "assigned" : undefined,
      kind: decision.kind,
      model: decision.model,
      launchArgs: args,
      label: ctx.request.label,
      idea: ctx.request.idea,
      agentId: started?.agentId ?? null,
      sessionId: started?.sessionId ?? null,
      reservedAt,
      isNewSlot,
      observedInSnapshot: !restore && Boolean(raw),
      observedWorking: false,
      baseline,
    });

    return { paneId, agentId: started?.agentId ?? null };
  }

  /** Marks panes that failed the point-of-action check so the next decision tries another idle pane. */
  private withRejectedPanes(slots: readonly DispatchSlot[], rejected: ReadonlyMap<string, PaneRejectedError>): DispatchSlot[] {
    if (rejected.size === 0) return [...slots];
    return slots.map(s => {
      const err = rejected.get(s.pane);
      if (!err) return s;
      // The pane left idle since the snapshot: treat it as busy, not as an idle worker that blocks a new pane.
      if (err.reason === "not_idle") return { ...s, state: "working", turnEnded: false, idleSince: null, unavailableReason: undefined };
      const composerUnsafe = s.composerUnsafe || err.reason === "draft" || err.reason === "unreadable_input";
      return { ...s, pendingUserInput: true, unavailableReason: err.message, ...(composerUnsafe ? { composerUnsafe } : {}) };
    });
  }

  private async dropQueued(item: QueuedDispatch, error: string): Promise<void> {
    this.queue.remove(item.workstreamId, item.id);
    await this.executor.notifyDropped?.(item, error);
  }

  private async drainUnlocked(input: DrainInput, deferred = new Set<string>()): Promise<DrainResult> {
    const dispatched: DrainResult["dispatched"] = [];
    let failed: DrainResult["failed"] = null;

    for (const head of this.queue.list(input.workstreamId)) {
      // dispatch-cancel can remove a later item while an earlier one starts.
      if (!this.queue.list(input.workstreamId).some(item => item.id === head.id)) continue;
      const rejectedPanes = new Map<string, PaneRejectedError>();
      let stop = false;
      // Retries the same item on another idle pane when a pane fails the point-of-action check.
      for (;;) {
      const effectiveSlots = this.withRejectedPanes(this.reconcile(input.workstreamId, input.slots), rejectedPanes);
      let decision: DispatchDecision;
      try {
        if (head.request.restore) this.executor.verifyRestore?.(head.request.restore, head.request.idea);
        decision = decideDispatch({
          slots: effectiveSlots,
          request: head.request,
          queuedHandoff: head.handoff,
          usage: input.usage,
          cap: input.cap,
          warmWindowMs: input.warmWindowMs,
          now: input.now,
          defaults: this.defaults,
        });
      } catch (err) {
        if (!(err instanceof DispatchError)) throw err;
        failed ??= { item: head, error: err.message };
        if (err.code === "restore_auth" && head.request.restore) {
          head.waitingForSignIn = head.request.restore.kind;
          deferred.add(head.id);
          break;
        }
        if (err.status >= 500) { stop = true; break; }
        await this.dropQueued(head, err.message);
        break;
      }

      delete head.waitingForSignIn;
      delete head.waitingForWorkerInput;
      delete head.waitingForSharedCapacity;
      if (decision.action === "queue") {
        head.reason = decision.reason;
        if (!decision.needsFreePane) {
          head.waitingForWorkerInput = effectiveSlots.some(slot => slot.pendingUserInput || idleUnavailableReason(slot) !== null);
          if (rejectedPanes.size > 0) failed ??= { item: head, error: decision.reason };
          stop = true;
          break;
        }
        // This job cannot use an occupied idle pane. Later jobs may use one under ordinary dispatch rules.
        deferred.add(head.id);
        break;
      }

      // Preserve pre-computed handoff if the queued item already built one and the live follow-up path needed one.
      const effectiveDecision =
        decision.action !== "reuse-chat" && !decision.handoff && head.handoff
          ? { ...decision, handoff: head.handoff }
          : decision;

      // dispatch-cancel is not serialized with drain. Start only an item that is still queued, and
      // mark the start so a cancel during it is refused instead of reporting a false success.
      if (!this.queue.list(input.workstreamId).some(item => item.id === head.id)) break;
      const startingKey = queueItemKey(input.workstreamId, head.id);
      this.startingQueueItems.add(startingKey);
      try {
        const { paneId } = await this.executeDecision(effectiveDecision, {
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          rawSlots: input.slots,
          request: head.request,
          now: input.now,
        });
        this.queue.remove(input.workstreamId, head.id);
        this.startedQueueItems.set(head.id, { workstreamId: input.workstreamId, pane: paneId });
        dispatched.push({ item: head, paneId, decision: effectiveDecision });
        break;
      } catch (err) {
        if (err instanceof PaneRejectedError && effectiveDecision.action !== "new-slot" && !rejectedPanes.has(err.pane)) {
          rejectedPanes.set(err.pane, err);
          continue;
        }
        const error = err instanceof Error ? err.message : String(err);
        if (err instanceof SharedCapacityUnavailable) {
          head.waitingForSharedCapacity = true;
          head.reason = error;
          stop = true;
          break;
        }
        failed ??= { item: head, error };
        if (err instanceof DispatchError && err.code === "worker_input_pending") {
          head.waitingForWorkerInput = true;
          stop = true;
          break;
        }
        // The launch may have succeeded even if verification or prompting failed. Never replay it.
        if (head.request.restore || this.executor.sharedCapacity) {
          await this.dropQueued(head, error);
          break;
        }
        stop = true;
        break;
      } finally {
        this.startingQueueItems.delete(startingKey);
      }
      }
      if (stop) break;
    }

    return {
      dispatched,
      failed,
      remaining: this.queue.size(input.workstreamId),
    };
  }

  async dispatch(input: DispatchRunInput): Promise<DispatchRunResult> {
    return this.withWorkstreamLock(input.workstreamId, () => this.dispatchUnlocked(input));
  }

  // Read both the worker pool and durable FIFO only after acquiring the
  // same lock used by legacy dispatch and drains. Never retain the callback.
  dispatchLocal(ws: string, load: () => Promise<DispatchRunInput | null>, skip?: (error:unknown)=>boolean) {
    return this.withWorkstreamLock(ws, async () => {
      for (;;) {
        try {
          const input = await load();
          if (!input) return null;
          if (!input.local || input.workstreamId !== ws) throw Error("Invalid local dispatch");
          try { return await this.dispatchUnlocked(input); }
          finally { input.local.quota?.release(); }
        } catch (error) {
          if (!skip?.(error)) throw error;
        }
      }
    });
  }

  private async dispatchUnlocked(input: DispatchRunInput): Promise<DispatchRunResult> {
      const deferred = new Set<string>();
      input.local?.check();
      if (input.local && this.queue.size(input.workstreamId)) {
        throw new DispatchError(409, "legacy_queue", "reconcile the existing queue before local dispatch");
      }
      // Drain waiting FIFO items first if capacity/slots became available before handling the new arrival.
      if (this.queue.size(input.workstreamId) > 0) {
        await this.drainUnlocked({
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          slots: input.slots,
          usage: input.usage,
          cap: input.cap,
          warmWindowMs: input.warmWindowMs,
          now: input.now,
        }, deferred);
      }
      const waitingAhead = this.queue.list(input.workstreamId).some(item => !deferred.has(item.id));

      if (input.request.restore) this.executor.verifyRestore?.(input.request.restore, input.request.idea);
      const rejectedPanes = new Map<string, PaneRejectedError>();
      // Retries on another idle pane when the chosen pane fails the point-of-action check.
      for (;;) {
      const effectiveSlots = this.withRejectedPanes(this.reconcile(input.workstreamId, input.slots), rejectedPanes);
      const decision = decideDispatch({
        slots: effectiveSlots,
        request: input.request,
        excludedPanes: input.local?.excluded,
        noReplacement: !!input.local,
        usage: input.usage,
        cap: input.cap,
        warmWindowMs: input.warmWindowMs,
        now: input.now,
        defaults: this.defaults,
      });

      input.local?.decision(decision);
      if (input.local && decision.action === "fresh-session")
        throw new DispatchError(409, "local_deferred", "waiting for an empty pane");
      if (input.local && decision.action === "queue") {
        // Only a fresh request under real pressure can release a completed
        // slot. Wait for a new inventory before allocating the returned shell.
        if (!input.request.followUp && effectiveSlots.filter(s => s.state !== "stopped" &&
            s.dispatchStarted !== false).length >= (input.cap ?? DEFAULT_DISPATCH_CAP))
          await input.retireIdle?.(effectiveSlots, input.local.excluded, input.local.check).catch(() => {
            // Retirement never launches a worker. Re-read inventory before any new assignment.
            throw new DispatchError(409, "local_deferred", "Idle worker exit not confirmed");
          });
        throw new DispatchError(409, "local_deferred", decision.reason);
      }
      // The review ledger retries on wake. Keep one queue entry per head and respect older work.
      if (input.request.reviewAuthor && (decision.action === "queue" || waitingAhead)) {
        const why = decision.action === "queue" && decision.reason.startsWith("no idle worker")
          ? decision.reason
          : "waiting for worker capacity";
        throw new DispatchError(409, "review_deferred", `review deferred: ${why}`);
      }

      // Keep strict FIFO order if prior queued items are still waiting ahead of this arrival.
      if (decision.action === "queue" || waitingAhead) {
        const queuedDecision: Extract<DispatchDecision, { action: "queue" }> =
          decision.action === "queue"
            ? decision
            : {
                action: "queue",
                reason: "waiting behind earlier queued workstream tasks",
                ...("handoff" in decision && decision.handoff !== undefined ? { handoff: decision.handoff } : {}),
              };
        const queued = this.queue.enqueue(input.workstreamId, input.request, input.now, queuedDecision.handoff);
        queued.reason = queuedDecision.reason;
        if (!queuedDecision.needsFreePane && effectiveSlots.some(slot => slot.pendingUserInput || idleUnavailableReason(slot) !== null)) {
          queued.waitingForWorkerInput = true;
        }
        return { status: "queued", decision: queuedDecision, queued };
      }

      try {
        const assignment = await this.executeDecision(decision, {
          prepareAgy: input.prepareAgy,
          local: input.local,
          workstreamId: input.workstreamId,
          workspaceId: input.workspaceId,
          workspaceName: input.workspaceName,
          cwd: input.cwd,
          rawSlots: input.slots,
          request: input.request,
          now: input.now,
        });
        return { status: "dispatched", ...assignment, decision };
      } catch (err) {
        if (input.local) throw err;
        if (err instanceof SharedCapacityUnavailable) {
          if (input.request.reviewAuthor)
            throw new DispatchError(409, "review_deferred", "review deferred: " + err.message);
          const queued = this.queue.enqueue(input.workstreamId, input.request, input.now, "handoff" in decision ? decision.handoff : undefined);
          queued.waitingForSharedCapacity = true;
          queued.reason = err.message;
          return { status: "queued", decision: { action: "queue", reason: err.message }, queued };
        }
        if (!(err instanceof PaneRejectedError) || decision.action === "new-slot" || rejectedPanes.has(err.pane)) throw err;
        rejectedPanes.set(err.pane, err);
      }
      }
  }

  /**
   * Removes a dispatch that is still waiting in the queue. An item that is starting now or has
   * started cannot be cancelled; the error says which, and names the pane of a started item.
   */
  cancelQueued(workstreamId: string, id: string): QueuedDispatch {
    if (this.startingQueueItems.has(queueItemKey(workstreamId, id))) {
      throw new DispatchError(409, "dispatch_starting", `queued dispatch ${id} is starting now; it can no longer be cancelled`);
    }
    const item = this.queue.list(workstreamId).find(i => i.id === id);
    if (item) {
      this.queue.remove(workstreamId, id);
      return item;
    }
    const started = this.startedQueueItems.get(id);
    if (started && started.workstreamId === workstreamId) {
      throw new DispatchError(409, "dispatch_started", `queued dispatch ${id} already started in pane ${started.pane}; it can no longer be cancelled`);
    }
    throw new DispatchError(404, "unknown_dispatch", `no queued dispatch ${id} in this workstream`);
  }

  async drain(input: DrainInput): Promise<DrainResult> {
    return await this.withWorkstreamLock(input.workstreamId, () => this.drainUnlocked(input));
  }
}
