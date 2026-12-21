// Internal adapter, disabled until the server supplies verified local authority.
// Only the prompt carries work. Binding an empty CLI is not an execution receipt.
import { ExecutionStore, ideaScope, type Attempt, type Json, type OwnerFence, type WorkerFence } from "../executionStore.ts";
import { DispatchError, type DispatchRequest, type DispatchSlot } from "./decide.ts";
import { DispatchCoordinator } from "./coordinator.ts";
import type { DispatchRunInput } from "./placement.ts";

export type Completion = "individual" | "record-only" | { batch: string; size: number };
export interface LocalAuthority {
  // Derived from the current authenticated binding, including mode and mount state.
  permits(owner: OwnerFence): boolean;
  // Fresh live identity and readiness check immediately before task input.
  verify(owner: OwnerFence, agent: string, session: string, pane: string): Promise<boolean>;
}

function denied(reason: string): never {
  throw new DispatchError(409, "local_execution_refused", reason);
}

type LocalRequest = Pick<DispatchRequest, "idea" | "label" | "brief" | "kind" | "model" | "tier" | "tierReason"> & {
  /** Prior local attempt ID, never a caller-selected pane or label. */
  followUp?: string;
};

function forWorker(attempt: string, text: string) {
  return text + "\n\nEnd with a short final report. First line AM-RESULT " + attempt +
    " followed by a space and either OK or FAILED. Then your report. Last line AM-END. No code fences.";
}

// Use only a tail already checked by worker lifecycle on both sides of the read.
// An echoed instruction, stale reply, partial screen, or ambiguous outcome is not a result.
export function readLocalReport(id: string, tail: string) {
  const lines = tail.replace(/\r\n/g, "\n").split("\n").map(line => line.trim());
  const start = lines.findIndex(line => /^(?:●|•|⏺)\s+AM-RESULT /.test(line));
  if (start < 0) return null;
  const header = lines[start]!.replace(/^(?:●|•|⏺)\s+/, "");
  const status = header === "AM-RESULT " + id + " OK" ? "succeeded" :
    header === "AM-RESULT " + id + " FAILED" ? "failed" : null;
  if (!status || lines.slice(start + 1).some(line => line.includes("AM-RESULT "))) return null;
  const end = lines.indexOf("AM-END", start + 1);
  if (end <= start + 1 || lines.slice(end + 1).some(line => line && !/^(?:[─━═>›❯]+|(?:accept-edits|auto|plan|default)\s+·\s+Gemini\b.*|⏵⏵ .*\(shift\+tab to cycle\))$/.test(line))) return null;
  const body = lines.slice(start + 1, end);
  if (body.some(line => /^(?:[>›❯●•⏺]|AM-END)/.test(line) || /[\x00-\x08\x0b-\x1f]/.test(line))) return null;
  const result = body.join("\n").trim();
  if (!result || Buffer.byteLength(result) > 32000) return null;
  return { status, result } as const;
}

export class LocalExecution {
  private readonly store: ExecutionStore;
  private readonly authority: LocalAuthority;
  private readonly coordinator: DispatchCoordinator;
  constructor(store: ExecutionStore, coordinator: DispatchCoordinator, authority: LocalAuthority) {
    this.store = store;
    this.authority = authority;
    this.coordinator = coordinator;
  }

  private authorize(owner: OwnerFence) {
    const cur = this.store.ownerEpoch(owner.workstream, owner.scope);
    if (!cur || cur.owner !== owner.owner || cur.generation !== owner.generation ||
        !this.authority.permits(owner)) denied("local ownership or mode changed");
  }

  private previous(owner: OwnerFence, id: string) {
    const attempt = this.store.getAttempt(id);
    const task = attempt && this.store.getTask(attempt.taskId);
    if (!task || !attempt?.worker || !attempt.outcome || task.workstream !== owner.workstream ||
        task.scope !== owner.scope || task.owner !== owner.owner || attempt.ownerGeneration !== owner.generation ||
        typeof attempt.outcome.result !== "string") denied("unavailable follow-up");
    return { worker: attempt.worker, result: attempt.outcome.result };
  }

  submit(owner: OwnerFence, key: string, input: LocalRequest, completion: Completion = "individual"): Attempt {
    this.authorize(owner);
    if (owner.scope !== ideaScope(input.idea) || !input.label.trim() || !input.brief.trim())
      denied("invalid Idea assignment");
    if (typeof completion === "object" && (!completion.batch.trim() ||
        !Number.isSafeInteger(completion.size) || completion.size < 1)) denied("invalid batch");
    // Whitelist fields. Do not persist caller-supplied actor IDs, restore args or hooks.
    const { idea, label, brief, kind = null, model = null, tier = null, tierReason = null, followUp = null } = input;
    if (followUp !== null) this.previous(owner, followUp);
    const request = { idea, label, brief, kind, model, tier, tierReason, followUp };
    const payload: Json = { route: "local", request, completion };
    const task = this.store.submitTask({ workstream: owner.workstream, owner, idempotencyKey: key, payload });
    if (task.kind === "conflict" || task.kind === "stale-owner") denied("task key unavailable");
    if (task.task.ownerGeneration !== owner.generation) denied("previous owner assignment requires reconciliation");
    const queued = this.store.queueAttempt({ taskId: task.task.taskId, owner, attemptKey: "initial" });
    if (queued.kind !== "queued" && queued.kind !== "duplicate") denied("cannot queue attempt");
    return queued.attempt;
  }

  cancel(owner: OwnerFence, attemptId: string) {
    this.authorize(owner);
    const attempt = this.store.getAttempt(attemptId);
    if (!attempt || attempt.state !== "queued" || attempt.ownerGeneration !== owner.generation)
      denied("only queued attempts can be cancelled");
    const result = this.store.abandonAttempt({ owner, attemptId, reason: "cancelled while queued" });
    if (result.kind !== "abandoned") denied("assignment changed");
    return result.attempt;
  }

  // Called by the workstream scheduler. The ledger is the only queue. Preserve
  // unconfirmed worker occupancy even when a registry row disappears on restart.
  async dispatchNext(input: Omit<DispatchRunInput, "request" | "local">) {
    const ws = input.workstreamId;
    const active = this.store.openAttempts(ws);
    const head = active.find(a => a.state === "queued");
    if (!head) return null;
    const task = this.store.getTask(head.taskId)!;
    const owner = { workstream: ws, scope: task.scope, owner: task.owner, generation: task.ownerGeneration };
    const payload = task.payload as { route: string; request: LocalRequest };
    if (payload?.route !== "local" || owner.scope !== ideaScope(payload.request.idea) ||
        owner.generation !== head.ownerGeneration) denied("unexpected execution route or generation");
    const check = () => {
      this.authorize(owner);
      if (this.store.getAttempt(head.attemptId)?.state !== "queued") denied("attempt left queue");
    };
    check();
    const slots: DispatchSlot[] = input.slots.map(s => ({ ...s }));
    for (const a of active) {
      if (!a.worker) continue;
      const slot = slots.find(s => s.agentId === a.worker!.worker && s.sessionId === a.worker!.session);
      if (!slot || slot.state === "stopped") denied("reconcile missing worker before dispatch");
      slot.state = "working";
      slot.turnEnded = false;
      slot.idleSince = null;
    }
    const request: DispatchRequest = { ...payload.request, actorId: owner.owner };
    if (payload.request.followUp) {
      const { worker, result } = this.previous(owner, payload.request.followUp);
      const epoch = this.store.workerEpoch(ws, worker.worker);
      const candidates = slots.filter(s => s.agentId === worker.worker && s.sessionId === worker.session &&
        s.state !== "stopped" && s.dispatchStarted !== false && typeof s.lastTask === "object" &&
        s.lastTask?.idea === request.idea);
      const slot = candidates.length === 1 && epoch?.generation === worker.generation ? candidates[0] : undefined;
      if (slot && slots.filter(s => s.pane === slot.pane && s.state !== "stopped").length === 1) {
        request.followUp = { pane: slot.pane, summary: result };
      } else {
        // Never resolve a stale session via a reused label or an arbitrary pane.
        request.followUp = null;
        request.brief += "\n\nPrior worker report:\n" + result;
      }
    }
    return this.coordinator.dispatch({ ...input, slots, request,
      local: {
        check,
        prompt: async (agent, session, pane, text, send) => {
          if (!agent || !session || !await this.authority.verify(owner, agent, session, pane))
            denied("worker not verified");
          check();
          if (this.store.openAttempts(ws).some(a => a.worker?.worker === agent))
            denied("worker has an unfinished attempt");
          const prev = this.store.workerEpoch(ws, agent);
          const claim = prev ? this.store.replaceWorkerSession({ workstream: ws, expected: prev, session })
            : this.store.claimWorker(ws, agent, session);
          if (claim.kind !== "claimed" && claim.kind !== "replaced") denied("worker generation changed");
          const worker = claim.fence;
          const attemptId = head.attemptId;
          const start = this.store.beginStart({ attemptId, worker, owner });
          if (start.kind !== "started") denied("attempt already claimed");
          try {
            await send(forWorker(attemptId, text));
            this.store.markRunning({ attemptId, worker });
          } catch (error) {
            this.store.markUnknown({ attemptId, owner, reason: "prompt or acknowledgment uncertain" });
            throw error;
          }
        },
      },
    });
  }

  // Capture holds the original attempt and worker generation, never a pane lookup.
  finish(attemptId: string, worker: WorkerFence, verifiedTail: string | null) {
    const attempt = this.store.getAttempt(attemptId);
    const assigned = attempt?.worker;
    if (!attempt || !assigned || assigned.worker !== worker.worker || assigned.session !== worker.session ||
        assigned.generation !== worker.generation) denied("unmatched worker report");
    const outcome = verifiedTail && readLocalReport(attemptId, verifiedTail);
    if (outcome) return this.store.recordOutcome({ attemptId, worker, outcome });
    const task = this.store.getTask(attempt.taskId)!;
    const owner = this.store.ownerEpoch(task.workstream, task.scope)!;
    return this.store.markUnknown({ attemptId, owner, reason: "verified result not available" });
  }
}
