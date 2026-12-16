// Internal adapter, disabled until the server supplies verified local authority.
// Only the prompt carries work. Binding an empty CLI is not an execution receipt.
import { ExecutionStore, ideaScope, type Attempt, type Json, LOCAL_PROTOCOL, type DeliveryTarget as OwnerFence, type WorkerRef, type Placement, type Task } from "../executionStore.ts";
import { completion as validateCompletion, type Completion } from "../resultRouting.ts";
import { DispatchError, type DispatchRequest, type DispatchSlot } from "./decide.ts";
import { DispatchCoordinator } from "./coordinator.ts";
import type { DispatchRunInput } from "./placement.ts";

export type { Completion } from "../resultRouting.ts";
export interface LocalAuthority {
  // Derived from the current authenticated binding, including mode and mount state.
  permits(owner: OwnerFence): boolean;
  // Check fresh readiness and live identity against registry before input.
  // Codex requires a verified account for this exact agent and session.
  verify(owner: OwnerFence, agent: string, session: string, pane: string): Promise<Placement | null>;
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
  const start = lines.findLastIndex(line => /^(?:●|•|⏺)\s+AM-RESULT /.test(line));
  if (lines.slice(0, start).some(line => line.endsWith("AM-RESULT " + id + " OK") ||
      line.endsWith("AM-RESULT " + id + " FAILED"))) return null;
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
    if (!this.authority.permits(owner)) denied("local ownership or mode changed");
  }

  private unpack(task: Task) {
    const value = task.payload as { protocol: string; agent: string; generation: number;
      request: { request: LocalRequest; completion: Completion } };
    if (value?.protocol !== LOCAL_PROTOCOL || task.scope !== ideaScope(value.request.request.idea))
      denied("unexpected execution route or scope");
    return { owner: { workstream: task.workstream, scope: task.scope, agent: value.agent, generation: value.generation },
      request: value.request.request, completion: value.request.completion };
  }

  private owned(owner: OwnerFence, attempt: Attempt) {
    const task = this.store.getTask(attempt.taskId)!;
    const actual = this.unpack(task).owner;
    return actual.workstream === owner.workstream && actual.scope === owner.scope &&
      actual.agent === owner.agent && actual.generation === owner.generation;
  }

  private previous(owner: OwnerFence, id: string) {
    const attempt = this.store.getAttempt(id);
    if (!attempt?.worker?.assignment || !this.owned(owner, attempt) ||
        typeof attempt.result?.result !== "string") denied("unavailable follow-up");
    if (attempt.worker.assignment.accountKey === "second")
      denied("secondary sessions do not support reuse");
    return { worker: attempt.worker, result: attempt.result.result };
  }

  submit(owner: OwnerFence, key: string, input: LocalRequest, completion: Completion = "individual"): Attempt {
    this.authorize(owner);
    if (owner.scope !== ideaScope(input.idea) || !input.label.trim() || !input.brief.trim())
      denied("invalid Idea assignment");
    const mode = validateCompletion({ completion });
    if (!mode) denied("invalid completion mode");
    // Whitelist fields. Do not persist caller-supplied actor IDs, restore args or hooks.
    const { idea, label, brief, kind = null, model = null, tier = null, tierReason = null, followUp = null } = input;
    if (followUp !== null) this.previous(owner, followUp);
    const request = { idea, label, brief, kind, model, tier, tierReason, followUp };
    const payload: Json = { request, completion: mode };
    const task = this.store.submitLocalTask(owner, key, payload);
    if (task.kind === "mismatch") denied("task key unavailable");
    const queued = this.store.queueAttempt({ taskId: task.task.taskId, attemptKey: "initial" });
    if (queued.kind !== "queued" && queued.kind !== "duplicate") denied("cannot queue attempt");
    return queued.attempt;
  }

  cancel(owner: OwnerFence, attemptId: string) {
    this.authorize(owner);
    const attempt = this.store.getAttempt(attemptId);
    if (!attempt || attempt.state !== "queued" || !this.owned(owner, attempt))
      denied("only queued attempts can be cancelled");
    const result = this.store.abandonAttempt({ attemptId, reason: "cancelled while queued" });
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
    const payload = this.unpack(task);
    const { owner } = payload;
    const check = () => {
      this.authorize(owner);
      if (this.store.getAttempt(head.attemptId)?.state !== "queued") denied("attempt left queue");
    };
    check();
    // An independently enrolled secondary is fresh-only. These panes count
    // toward the same cap but must never be offered for restart or reuse.
    const slots: DispatchSlot[] = input.slots.map(s =>
      "accountKey" in s && s.accountKey === "second" && s.state !== "stopped"
        ? { ...s, state: "working", turnEnded: false, idleSince: null } : { ...s });
    for (const a of active) {
      if (!a.worker) continue;
      const slot = slots.find(s => s.agentId === a.worker!.worker && s.sessionId === a.worker!.session);
      if (!slot || slot.state === "stopped") denied("reconcile missing worker before dispatch");
      slot.state = "working";
      slot.turnEnded = false;
      slot.idleSince = null;
    }
    const request: DispatchRequest = { ...payload.request, actorId: owner.agent };
    let pinned: Placement | undefined;
    if (payload.request.followUp) {
      const { worker, result } = this.previous(owner, payload.request.followUp);
      const latest = this.store.latestAssignment(worker.worker);
      const candidates = slots.filter(s => s.agentId === worker.worker && s.sessionId === worker.session &&
        s.state !== "stopped" && s.dispatchStarted !== false && typeof s.lastTask === "object" &&
        s.lastTask?.idea === request.idea);
      const slot = candidates.length === 1 && latest?.attemptId === payload.request.followUp ? candidates[0] : undefined;
      if (worker.assignment?.provider === "codex") {
        pinned = worker.assignment;
        if (!slot || slot.pane !== pinned.pane || slot.kind !== "codex" ||
            !("accountKey" in slot) || slot.accountKey !== pinned.accountKey)
          denied("original Codex worker binding unavailable");
      }
      if (slot && slots.filter(s => s.pane === slot.pane && s.state !== "stopped").length === 1) {
        request.followUp = { pane: slot.pane, summary: result };
      } else {
        if (pinned) denied("ambiguous Codex assignment");
        // Never resolve a stale session via a reused label or an arbitrary pane.
        // Keep the continuation non-fresh for quota selection, without a
        // target that could accidentally resolve to a different worker.
        request.followUp = { summary: result };
        request.brief += "\n\nPrior worker report:\n" + result;
      }
    }
    return this.coordinator.dispatch({ ...input, slots, request,
      local: {
        check,
        prompt: async (agent, session, pane, provider, text, send) => {
          if (!agent || !session) denied("worker not verified");
          const placement = await this.authority.verify(owner, agent, session, pane);
          if (!placement || placement.pane !== pane || placement.provider !== provider) denied("worker not verified");
          if (pinned && (placement.provider !== "codex" || placement.accountKey !== pinned.accountKey ||
              placement.machine !== pinned.machine)) denied("changed Codex assignment");
          if (payload.request.followUp && !pinned && placement.accountKey === "second")
            denied("secondary quota is for fresh workers or verified continuations only");
          check();
          const attemptId = head.attemptId;
          const start = this.store.beginStart({ attemptId, worker: { worker: agent, session }, placement });
          if (start.kind !== "started") denied("attempt unavailable: " + start.kind);
          const worker = start.attempt.worker!;
          try {
            await send(forWorker(attemptId, text));
            const ack = this.store.markRunning({ attemptId, worker });
            // An unusually fast completion may have been committed during send.
            if (ack.kind !== "running" && !(ack.kind === "invalid-state" &&
                (ack.state === "succeeded" || ack.state === "failed"))) denied("prompt not confirmed");
          } catch (error) {
            this.store.markUnknown({ attemptId, reason: "prompt or acknowledgment uncertain" });
            throw error;
          }
        },
      },
    });
  }

  // Capture holds the original attempt and worker generation, never a pane lookup.
  finish(attemptId: string, worker: WorkerRef, verifiedTail: string | null) {
    const attempt = this.store.getAttempt(attemptId);
    const assigned = attempt?.worker;
    if (!attempt || !assigned || assigned.worker !== worker.worker || assigned.session !== worker.session ||
        !assigned.assignment || assigned.assignment.generation !== worker.assignment?.generation ||
        assigned.assignment.provider !== worker.assignment.provider || assigned.assignment.machine !== worker.assignment.machine ||
        assigned.assignment.accountKey !== worker.assignment.accountKey || assigned.assignment.pane !== worker.assignment.pane) denied("unmatched worker report");
    const outcome = verifiedTail && readLocalReport(attemptId, verifiedTail);
    if (outcome) return this.store.recordResult({ attemptId, worker, outcome });
    return this.store.markUnknown({ attemptId, reason: "verified result not available" });
  }
}
