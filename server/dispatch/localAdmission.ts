// Internal adapter, disabled until the server supplies verified local authority.
// Only the prompt carries work. Binding an empty CLI is not an execution receipt.
import type { WorkerLaunch } from "../codexWorkerAccounts/fresh.ts";
import { ExecutionStore, ideaScope, type Attempt, type Json, LOCAL_PROTOCOL, type DeliveryTarget as OwnerFence, type Placement, type Task } from "../executionStore.ts";
import { completion as validateCompletion, type Completion } from "../resultRouting.ts";
import { DispatchError, WORKER_KINDS, type DispatchRequest } from "./decide.ts";

export type { Completion } from "../resultRouting.ts";
export interface LocalAuthority {
  codex?: "fresh" | "off";
  resume?(owner: OwnerFence, prior: string, cwd: string): Promise<WorkerLaunch>;
  // Derived from the current authenticated binding, including mode and mount state.
  permits(owner: OwnerFence): boolean;
  // Cancelling queued durable records needs an active owner pin, not live Herdr.
  permitsCancel?(owner: OwnerFence): boolean;
  // Check fresh readiness and live identity against registry before input.
  // Codex requires a verified account for this exact agent and session.
  verify(owner: OwnerFence, agent: string, session: string, pane: string, phase: "before-assignment" | "before-prompt", resume?: { prior: string; attempt: string }): Promise<Placement | null>;
}

function denied(reason: string): never {
  throw new DispatchError(409, "local_execution_refused", reason);
}

type LocalRequest = Pick<DispatchRequest, "idea" | "label" | "brief" | "kind" | "model" | "tier" | "tierReason"> & {
  /** Prior local attempt ID, never a caller-selected pane or label. */
  followUp?: string | null;
};

const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
function selection(input: LocalRequest) {
  const { idea, label, brief, kind = null, model = null, tier = null, tierReason = null, followUp = null } = input;
  if (!text(idea) || !text(label) || !text(brief) ||
      (kind !== null && !WORKER_KINDS.some(k => k === kind)) ||
      (tier !== null && tier !== "light" && tier !== "heavy") ||
      ((tier === "heavy" || tierReason !== null) && !text(tierReason)) ||
      (model !== null && (!kind || !text(model) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(model))) ||
      (followUp !== null && (!text(followUp) || !/^att_[0-9a-f]{32}$/.test(followUp)))) denied("invalid worker selection");
  return { idea, label, brief, kind, model, tier, tierReason, followUp };
}

function forWorker(attempt: string, text: string) {
  return text + "\n\nEnd with a short final report. First line AM-RESULT " + attempt +
    " followed by a space and either OK or FAILED. Then your report. Last line AM-END. No code fences.";
}

export class LocalAdmission {
  private readonly store: ExecutionStore;
  protected readonly authority: LocalAuthority;
  constructor(store: ExecutionStore, authority: LocalAuthority) {
    this.store = store;
    this.authority = authority;
  }

  private authorize(owner: OwnerFence) {
    if (!this.authority.permits(owner)) denied("local ownership or mode changed");
  }

  private unpack(task: Task) {
    const value = task.payload as { protocol: string; agent: string; generation: number;
      request: { request: LocalRequest; completion: Completion } };
    if (value?.protocol !== LOCAL_PROTOCOL || !text(value.agent) || !Number.isSafeInteger(value.generation) ||
        value.generation < 1 || !value.request?.request || !text(value.request.request.idea) ||
        task.scope !== "idea:" + value.request.request.idea) denied("unexpected execution route or scope");
    const request = selection(value.request.request);
    let completion: Completion | undefined;
    try { completion = validateCompletion({ completion: value.request.completion }); }
    catch { denied("invalid completion mode"); }
    if (!completion) denied("invalid completion mode");
    return { owner: { workstream: task.workstream, scope: task.scope, agent: value.agent, generation: value.generation },
      request, completion };
  }

  private owned(owner: OwnerFence, attempt: Attempt) {
    const task = this.store.getTask(attempt.taskId)!;
    const actual = this.unpack(task).owner;
    return actual.workstream === owner.workstream && actual.scope === owner.scope &&
      actual.agent === owner.agent && actual.generation === owner.generation;
  }

  private previous(owner: OwnerFence, id: string, request: LocalRequest) {
    const attempt = this.store.getAttempt(id);
    if (!attempt?.worker?.assignment || !this.owned(owner, attempt) ||
        typeof attempt.result?.result !== "string") denied("unavailable follow-up");
    const pin = attempt.worker.assignment;
    const secondary = pin.provider === "codex" && pin.accountKey === "second";
    if (secondary) {
      const prior = this.unpack(this.store.getTask(attempt.taskId)!).request;
      if (!this.authority.resume || this.authority.codex !== "fresh" ||
          request.label !== prior.label || (request.kind && request.kind !== "codex"))
        denied("secondary sessions require an explicit same-task continuation");
    } else if (this.authority.codex && (pin.provider === "codex" || request.kind === "codex")) {
      denied("Codex trial workers only accept fresh jobs");
    }
    return { worker: attempt.worker, result: attempt.result.result, assignment: pin, secondary };
  }

  submit(owner: OwnerFence, key: string, input: LocalRequest, completion: Completion = "individual"): Attempt {
    this.authorize(owner);
    if (!text(input.idea) || owner.scope !== ideaScope(input.idea))
      denied("invalid Idea assignment");
    const mode = validateCompletion({ completion });
    if (!mode) denied("invalid completion mode");
    // Whitelist fields. Do not persist caller-supplied actor IDs, restore args or hooks.
    const request = selection(input);
    const { followUp, kind } = request;
    if (kind === "codex" && this.authority.codex && ((followUp && !this.authority.resume) || this.authority.codex === "off"))
      denied("fresh Codex launch unavailable");
    if (followUp !== null) {
      const previous = this.previous(owner, followUp, request);
      if (previous.worker.assignment?.provider === "codex" && kind && kind !== "codex")
        denied("pinned Codex continuation requires Codex");
    }
    const payload: Json = { request, completion: mode };
    const task = this.store.submitLocalTask(owner, key, payload);
    if (task.kind === "mismatch") denied("task key unavailable");
    const queued = this.store.queueAttempt({ taskId: task.task.taskId, attemptKey: "initial" });
    if (queued.kind !== "queued" && queued.kind !== "duplicate") denied("cannot queue attempt");
    return queued.attempt;
  }

  cancel(owner: OwnerFence, attemptId: string) {
    const permitsCancel = this.authority.permitsCancel ?? this.authority.permits;
    if (!permitsCancel(owner)) denied("local ownership or mode changed");
    const attempt = this.store.getAttempt(attemptId);
    // A confirmed replacement may explicitly cancel inherited queued work
    // in its own Idea. It never automatically executes the prior instruction.
    if (!attempt || attempt.state !== "queued") denied("only queued attempts can be cancelled");
    const source = this.unpack(this.store.getTask(attempt.taskId)!).owner;
    if (source.workstream !== owner.workstream || source.scope !== owner.scope ||
        (!this.owned(owner, attempt) && (owner.generation <= source.generation || permitsCancel(source))))
      denied("only queued attempts can be cancelled");
    const result = this.store.abandonAttempt({ attemptId, reason: "cancelled while queued" });
    if (result.kind !== "abandoned") denied("assignment changed");
    return result.attempt;
  }

  // Scheduler only. Read the authoritative attempt by ID. A stale owner can
  // hold its own job without preventing another Idea from running.
  queued(workstream: string, attemptId: string) {
    const attempt = this.store.getAttempt(attemptId);
    if (attempt?.state !== "queued") return null;
    const task = this.store.getTask(attempt.taskId)!;
    if (task.workstream !== workstream) return null;
    try {
      const { owner, request } = this.unpack(task);
      if (!this.authority.permits(owner)) return null;
      if (request.kind === "codex" && this.authority.codex && ((request.followUp && !this.authority.resume) || this.authority.codex === "off"))
        return null;
      const previous = request.followUp ? this.previous(owner, request.followUp, request) : null;
      return { owner, request, previous };
    } catch (error) {
      // Skip another protocol or malformed job, never an I/O failure.
      if (error instanceof DispatchError && error.code === "local_execution_refused") return null;
      throw error;
    }
  }

  check(workstream: string, attemptId: string) {
    const current = this.queued(workstream, attemptId);
    if (!current) denied("attempt left queue or authority changed");
    return current;
  }

  // No slot selection here. The caller holds the workstream lock and
  // supplies an already selected worker, a registry update and a single send.
  async start(workstream: string, attemptId: string, target: {
    agent: string; session: string; pane: string; provider: Placement["provider"];
    text: string; assign(): Promise<void>; send(text: string): Promise<void>;
  }) {
    const { owner, request, previous } = this.check(workstream, attemptId);
    const { agent, session, pane, provider, text, assign, send } = target;
    if (!agent || !session || !text.trim()) denied("unverified prompt target");
    const verify = (phase: "before-assignment" | "before-prompt") =>
      previous?.secondary && phase === "before-assignment"
        ? this.authority.verify(owner, agent, session, pane, phase, { prior: request.followUp!, attempt: attemptId })
        : this.authority.verify(owner, agent, session, pane, phase);
    const verified = await verify("before-assignment");
    if (!verified || verified.pane !== pane || verified.provider !== provider) denied("worker not verified");
    const placement = { ...verified };
    if (previous && !previous.secondary && placement.accountKey === "second") denied("secondary quota is fresh-only");
    if (previous?.assignment.provider === "codex") {
      const pin = previous.assignment;
      if (provider !== pin.provider || placement.accountKey !== pin.accountKey || (!previous.secondary && pane !== pin.pane) ||
          agent !== previous.worker.worker || session !== previous.worker.session || placement.machine !== pin.machine ||
          this.store.latestAssignment(agent)?.attemptId !== request.followUp) denied("changed Codex assignment");
    }
    const confirm = async () => {
      const final = await verify("before-prompt");
      if (!final || final.provider !== provider || final.accountKey !== placement.accountKey ||
          final.machine !== placement.machine || final.pane !== pane) denied("worker changed during assignment");
    };
    // A warm continuation already has a binding to verify. Finish both live
    // checks before advancing that binding so a refusal remains queued.
    const pinned = previous && !previous.secondary && previous.worker.worker === agent && previous.worker.session === session &&
      previous.assignment.pane === pane && previous.assignment.provider === provider;
    if (pinned) {
      await confirm();
      if (this.store.latestAssignment(agent)?.attemptId !== request.followUp) denied("changed continuation");
    }
    this.check(workstream, attemptId);
    const start = this.store.beginStart({ attemptId, worker: { worker: agent, session }, placement });
    if (start.kind !== "started") denied("attempt unavailable: " + start.kind);
    const worker = start.attempt.worker!;
    try {
      await assign();
      if (!pinned) await confirm();
      this.authorize(owner);
      if (this.store.getAttempt(attemptId)?.state !== "starting") denied("attempt not starting");
      await send(forWorker(attemptId, text));
      const ack = this.store.markRunning({ attemptId, worker });
      // A verified report can arrive before the transport acknowledgment.
      if (ack.kind !== "running" && !(ack.kind === "invalid-state" &&
          (ack.state === "succeeded" || ack.state === "failed"))) denied("prompt not confirmed");
    } catch (error) {
      this.store.markUnknown({ attemptId, reason: "assignment or prompt acknowledgment uncertain" });
      throw error;
    }
  }
}
