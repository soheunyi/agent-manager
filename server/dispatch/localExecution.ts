import type { AccountKey } from "../codexWorkerAccounts/accounts.ts";
import type { FreshQuota } from "../codexWorkerAccounts/fresh.ts";
import type { Attempt, ExecutionStore, WorkerRef } from "../executionStore.ts";
import type { DispatchCoordinator } from "./coordinator.ts";
import { DispatchError, slotIdentity, type DispatchRequest, type DispatchSlot } from "./decide.ts";
import type { DispatchRunInput } from "./placement.ts";
import { LocalAdmission, type LocalAuthority } from "./localAdmission.ts";
import { readAgyReport } from "./agyReport.ts";
import { readClaudeReport } from "./claudeReport.ts";
import { readCodexReport } from "./codexReport.ts";

const profiles = { agy: readAgyReport, claude: readClaudeReport, codex: readCodexReport };
type Pool = Omit<DispatchRunInput, "request" | "local">;
// An empty usage list makes the router consider every provider.
export function withoutCodex(usage: Pool["usage"]): Pool["usage"] {
  const rest = usage.filter(u => u.provider !== "codex");
  return rest.length ? rest : (["claude", "agy"] as const).map(provider => ({
    provider, plan: null, windows: [], updatedAt: null, stale: true, headroom: null, note: null,
  }));
}

function hold(reason: string): never {
  throw new DispatchError(409, "local_held", reason);
}

// Reconcile reservations against genuine observations. An exclusion only
// constrains selection, never the observed working edge of a reservation.
export function exclusions(db: ExecutionStore, live: DispatchSlot[], active: Attempt[]) {
  const excluded = new Set<string>();
  for (const slot of live) {
    const prior = slot.agentId ? db.latestAssignment(slot.agentId)?.worker?.assignment : null;
    const codex = slotIdentity(slot).kind === "codex" || slot.kind === "codex";
    if (!slot.sessionId || (codex && slot.accountKey !== "primary") || slot.accountKey === "second" ||
        prior?.accountKey === "second" || live.some(other => other !== slot && (
          other.pane === slot.pane || (slot.agentId && other.agentId === slot.agentId) ||
          (slot.sessionId && other.sessionId === slot.sessionId)))) excluded.add(slot.pane);
  }
  for (const a of active) {
    const w = a.worker;
    if (!w) {
      if (a.state !== "queued") hold("missing worker identity");
      continue;
    }
    const pin = w.assignment;
    if (!pin || !live.some(s => s.dispatchStarted !== false && s.pane === pin.pane &&
        s.agentId === w.worker && s.sessionId === w.session && slotIdentity(s).kind === pin.provider))
      hold("reconcile missing worker before dispatch");
    excluded.add(pin.pane);
  }
  return excluded;
}

// A scheduler pass skips both capacity waits and failed attempts. Only the
// latter are evidence for a stall alert. Scheduling reads the full set.
export class DispatchSkips extends Set<string> {
  readonly failures = new Set<string>();
}

export class LocalExecution extends LocalAdmission {
  private readonly bind?: (agent:string, attempt:string, generation:number)=>void;
  private readonly quota?: FreshQuota;
  private readonly ledger: ExecutionStore;
  private readonly coordinator: DispatchCoordinator;
  constructor(store: ExecutionStore, coordinator: DispatchCoordinator, authority: LocalAuthority, bind?: LocalExecution["bind"], quota?: FreshQuota) {
    super(store, authority);
    this.quota = quota;
    this.ledger = store;
    this.bind = bind;
    this.coordinator = coordinator;
  }

  dispatchNext(ws: string, load: () => Promise<Pool>, skipped = new Set<string>()) {
    let candidate: string | undefined;
    let failure: unknown;
    let restoring: string | undefined;
    return this.coordinator.dispatchLocal(ws, async () => {
      candidate = undefined;
      restoring = undefined;
      const input = await load();
      const active = this.ledger.openAttempts(ws);
      const reserved = new Set<string>();
      for (const id of skipped) {
        const pin = this.queued(ws,id)?.previous?.assignment;
        if (pin && pin.accountKey !== "second") reserved.add(pin.pane);
      }
      // Only the coordinator sees reservations not yet in the snapshot.
      // Warm continuations need no new slot, so let them go first.
      const warm = new Set(active.filter(a => {
        const prior = a.state === "queued" && this.queued(ws,a.attemptId)?.previous;
        return prior && !prior.secondary;
      }));
      active.sort((a,b) => Number(warm.has(b)) - Number(warm.has(a)));
      for (const head of active) {
        if (head.state !== "queued") continue;
        const id = head.attemptId;
        if (skipped.has(id)) continue;
        const job = this.queued(ws, id);
        if (!job) continue;
        const { owner, previous, request: { followUp, ...fields } } = job;
        if (previous?.secondary && !input.cwd) continue;
        const request: DispatchRequest = { ...fields, actorId: owner.agent };
        const live = input.slots.filter(s => s.state !== "stopped");
        const excluded = exclusions(this.ledger, live, active);
        for (const pane of reserved) excluded.add(pane);
        // Never reuse a pane promised to
        // another queued continuation, even for a matching label.
        if (!previous || previous.secondary) {
          for (const a of active) {
            if (a.state !== "queued") continue;
            const prior = this.queued(ws,a.attemptId)?.previous;
            if (prior && !prior.secondary) excluded.add(prior.assignment.pane);
          }
        }
        const pinned = previous?.assignment;
        if (pinned) candidate = id;
        if (previous?.secondary) {
          // A new shell consumes one normal slot, but never participates in
          // provider selection or fresh thread preparation.
          request.kind = "codex";
        } else if (previous) {
          const { worker, result, assignment } = previous;
          const slot = this.ledger.latestAssignment(worker.worker)?.attemptId === followUp &&
            live.find(s => s.agentId === worker.worker && s.sessionId === worker.session &&
              s.dispatchStarted !== false && !excluded.has(s.pane) && s.pane === assignment.pane &&
              slotIdentity(s).kind === assignment.provider && typeof s.lastTask === "object" &&
              s.lastTask?.idea === request.idea);
          if (!slot || (assignment.provider === "codex" && slot.accountKey !== assignment.accountKey))
            hold("original " + (assignment.provider === "codex" ? "Codex " : "") + "worker binding unavailable");
          request.followUp = { pane: slot.pane, summary: result };
        }
        const reservations = this.coordinator.reservations(ws);
        if (reservations.some(r => r.status === "failed_occupied" && r.attemptId === id))
          continue; // Only this attempt is held. Its reservation still consumes capacity.
        const counts = live.flatMap<AccountKey>(s => s.accountKey === "primary" || s.accountKey === "second" ? [s.accountKey] : []);
        for (const r of reservations) {
          if (r.accountKey && !live.some(s => s.pane === r.pane && s.accountKey)) counts.push(r.accountKey);
        }
        const fresh = !previous && !followUp && this.quota;
        // Empty usage means every provider is eligible. Skip a Codex-only
        // head without a project, and keep other providers available.
        // Raw Codex readings cannot compete with a pinned non-Codex job.
        let usage = this.quota && previous && previous.assignment.provider !== "codex"
          ? withoutCodex(input.usage) : input.usage;
        if (fresh && (!input.cwd || !usage.length)) {
          if (request.kind === "codex") continue;
          usage = usage.length ? usage.filter(u => u.provider !== "codex")
            : (["claude", "agy"] as const).map(provider => ({
                provider, plan: null, windows: [], updatedAt: null, stale: true, headroom: null, note: null,
              }));
          if (!usage.length) continue;
        }
        const quota = fresh && input.cwd ? await fresh(usage, counts) : undefined;
        if (quota?.preparationHeld && (request.kind === "codex" || !quota.usage.some(u => !u.authError))) continue;
        // A continuation gets its quota directly from the original home
        // after capacity is available. Never use the primary snapshot for it.
        if (previous?.secondary) usage = [];
        return { ...input, usage: quota?.usage ?? usage, request, ...(pinned && { warmWindowMs: Infinity }), local: {
          excluded, attemptId: id,
          resume: previous?.secondary ? async (cwd) => {
            if (!cwd || !followUp || !this.authority.resume) hold("missing continuation authority");
            return this.authority.resume(owner, followUp, cwd);
          } : undefined,
          quota: quota && {
            ...quota,
            // Only session preparation precedes all pane allocation and input.
            // Yield this queued attempt through the existing per-drain skip set.
            launch: async (cwd, model) => {
              try { return await quota.launch(cwd, model); }
              catch (error) { candidate = id; throw error; }
            },
          },
          bind: agent => {
            const a = this.ledger.latestAssignment(agent);
            if (a?.attemptId !== id || a.state !== "starting" || !a.worker?.assignment) hold("stale assignment");
            this.bind?.(agent,id,a.worker.assignment.generation);
          },
          check: () => { this.check(ws, id); },
          decision: decision => {
            if (previous?.secondary) {
              if (decision.action === "queue") return;
              if (decision.action !== "new-slot" || decision.kind !== "codex") hold("invalid continuation decision");
              restoring = id;
              return;
            }
            if (pinned && (decision.action !== "reuse-chat" || decision.pane !== pinned.pane || decision.kind !== pinned.provider))
              hold("pinned worker not reusable");
          },
          prompt: async (agent, session, pane, provider, text, assign, send) => {
            if (!agent || !session) hold("unverified worker");
            if (previous && (agent !== previous.worker.worker || session !== previous.worker.session ||
                this.ledger.latestAssignment(agent)?.attemptId !== followUp)) hold("worker binding changed");
            await this.start(ws, id, { agent, session, pane, provider, text, assign, send });
          },
        } };
      }
      if (failure) throw failure;
      return null;
    }, error => {
      // Yield only work that demonstrably never started. A changed or
      // uncertain start is not permission to run it again.
      if (!candidate || this.ledger.getAttempt(candidate)?.state !== "queued") return false;
      if (restoring === candidate) {
        const job = this.queued(ws, candidate);
        if (job?.previous?.secondary && job.request.followUp &&
            this.ledger.refuseContinuation(candidate, job.owner, job.request.followUp)) {
          skipped.add(candidate);
          return true;
        }
        return false;
      }
      skipped.add(candidate);
      if (skipped instanceof DispatchSkips && !(error instanceof DispatchError && error.code === "local_deferred"))
        skipped.failures.add(candidate);
      failure ??= error;
      return true;
    });
  }

  finish(attemptId: string, worker: WorkerRef, verifiedTail: string | null) {
    const current = this.ledger.getAttempt(attemptId)?.worker;
    const pin = current?.assignment;
    const observed = worker.assignment;
    if (!current || current.worker !== worker.worker || current.session !== worker.session ||
        !pin || !observed || pin.generation !== observed.generation || pin.machine !== observed.machine ||
        pin.accountKey !== observed.accountKey || pin.pane !== observed.pane || pin.provider !== observed.provider)
      hold("unmatched worker report");
    const outcome = verifiedTail && profiles[pin.provider](pin.provider, attemptId, verifiedTail);
    return outcome ? this.ledger.recordResult({ attemptId, worker, outcome })
      : this.ledger.markUnknown({ attemptId, reason: "verified result not available" });
  }
}
