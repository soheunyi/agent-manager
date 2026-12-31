import { loadClaudeReport, readClaudeReport } from "./claudeReport.ts";
import { homedir } from "node:os";
import { accountHome } from "../codexWorkerAccounts/accounts.ts";
import { loadCodexReport } from "../codexWorkerAccounts/probe.ts";
import { readCodexReport } from "./codexReport.ts";
import { loadAgyReport } from "./agySession.ts";
import { readAgyReport } from "./agyReport.ts";
import type { FreshQuota, ResumeSecondary } from "../codexWorkerAccounts/fresh.ts";
import type { Snapshot, AgentView } from "../../shared/types.ts";
import type { WorkerEvent } from "../health.ts";
import type { HerdrAgent } from "../herdr.ts";
import { verifiedHerdrCodexSession } from "../codexThreads.ts";
import { herdrAgentToView } from "../snapshot.ts";
import type { Registry } from "../registry.ts";
import { livePaneOf } from "../snapshot.ts";
import type { WorkerLifecycle } from "../workerLifecycle.ts";
import type { ExecutionStore, DeliveryTarget, Placement, Attempt } from "../executionStore.ts";
import { DispatchError, isSlotAvailable, normalizeWorkerKind, slotIdentity, type DispatchSlot } from "./decide.ts";
import type { DispatchRuntime } from "./runtime.ts";
import { DispatchSkips, LocalExecution, withoutCodex } from "./localExecution.ts";

export interface PoolAuthority {
  retireCompleted?: boolean;
  reviewed?(agent: string, label: string): boolean;
  machine: string;
  codex?: "fresh" | "off";
  resume?: ResumeSecondary;
  enabled(ws: string): boolean;
  /** Gates starting new queued launches without aborting an already-verified in-flight launch on a transient poll glitch. */
  canDrain?(ws: string): boolean;
  permits(owner: DeliveryTarget): boolean;
  permitsCancel?(owner: DeliveryTarget): boolean;
  account(agent: string, session: string): "primary" | "second" | null;
  live(): Promise<HerdrAgent[]>;
}

// The execution ledger owns starts. This is only the identity of the
// current dispatch row. Even an identical legacy reassignment unbinds it.
export function initializeDispatchBindings(registry: Registry) {
  registry.getDatabase().exec(`
    CREATE TABLE IF NOT EXISTS local_dispatch_binding(
      agent TEXT PRIMARY KEY, attempt TEXT NOT NULL, generation INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS unbind_dispatch_update AFTER UPDATE ON dispatch_workers
      BEGIN DELETE FROM local_dispatch_binding WHERE agent IN (OLD.agent_id,NEW.agent_id); END;
    CREATE TRIGGER IF NOT EXISTS unbind_dispatch_delete AFTER DELETE ON dispatch_workers
      BEGIN DELETE FROM local_dispatch_binding WHERE agent=OLD.agent_id; END;
    CREATE TRIGGER IF NOT EXISTS unbind_dispatch_insert AFTER INSERT ON dispatch_workers
      BEGIN DELETE FROM local_dispatch_binding WHERE agent=NEW.agent_id; END;
  `);
}

export class IdeaScheduler {
  readonly local: LocalExecution;
  private readonly store: ExecutionStore;
  private readonly registry: Registry;
  private readonly runtime: DispatchRuntime;
  private readonly dual: boolean;
  private readonly policy: PoolAuthority;
  private readonly draining = new Map<string, Promise<number>>();
  private readonly skippedByDrain = new WeakMap<Promise<number>, DispatchSkips>();
  private readonly dirty = new Set<string>();

  constructor(store: ExecutionStore, registry: Registry, runtime: DispatchRuntime, policy: PoolAuthority, quota?: FreshQuota) {
    if (!policy.machine.trim() || runtime.sharedPool) throw new Error("Not an isolated local pool");
    initializeDispatchBindings(registry);
    const db = registry.getDatabase();
    const bound = db.prepare("SELECT 1 FROM local_dispatch_binding WHERE agent=? AND attempt=? AND generation=?");
    const bind = db.prepare("INSERT INTO local_dispatch_binding VALUES(?,?,?)");
    this.store = store;
    this.registry = registry;
    this.runtime = runtime;
    this.policy = policy;
    // Disabling new launches must not discard a verified in-flight result.
    this.dual = !!quota || policy.codex === "off";
    if (policy.codex && (policy.codex === "fresh") !== !!quota) throw Error("Invalid Codex launch policy");
    this.local = new LocalExecution(store, runtime.coordinator, {
      codex: policy.codex,
      resume: quota && policy.codex === "fresh" && policy.resume
        ? (owner, prior, cwd) => this.resumeClosed(owner, prior, cwd) : undefined,
      permits: owner => policy.enabled(owner.workstream) && policy.permits(owner),
      permitsCancel: policy.permitsCancel
        ? owner => policy.enabled(owner.workstream) && policy.permitsCancel!(owner)
        : undefined,
      verify: async (owner, agent, session, pane, phase, resume) => {
        const placement = await this.verify(owner, agent, session, pane, phase, resume?.prior);
        if (!placement) return null;
        // The same Idea may have reused the session through legacy dispatch.
        // Before assignment check the previous attempt, before input the new one.
        const last = store.latestAssignment(agent);
        // Closing a dispatch removes the active binding. Only a proven
        // closed predecessor can grant a new generation on another pane.
        if (resume) return placement.accountKey === "second" &&
          this.runtime.ownsSecondaryLaunch(owner.workstream, pane, session, resume.attempt) &&
          this.secondarySource(owner, resume.prior, agent, session, false) ? placement : null;
        if (last && (!last.worker?.assignment || !bound.get(agent,last.attemptId,last.worker.assignment.generation)))
          return null;
        return placement;
      },
    }, (agent,attempt,generation) => { bind.run(agent,attempt,generation); }, quota);
  }

  private account(id: string, session: string) {
    const key = this.policy.account(id, session);
    if (!this.dual) return key === "primary" ? key : null;
    return key && this.registry.codexWorkerAccount(id, session) === key ? key : null;
  }

  private secondarySource(owner: DeliveryTarget, prior: string, id: string, session: string, stopped: boolean) {
    const a = this.store.latestAssignment(id);
    const pin = a?.worker?.assignment;
    const row = this.registry.get(id);
    const dispatch = this.registry.dispatchedWorkers(owner.workstream, true).find(r => r.agent_id === id);
    return a?.attemptId === prior && a.worker?.session === session && pin?.provider === "codex" &&
      pin.machine === this.policy.machine && pin.accountKey === "second" && this.account(id, session) === "second" &&
      row?.source === "herdr" && row.kind === "codex" && row.agent_session === session && !row.session_unknown &&
      (row.ended_at !== null) === stopped && dispatch?.closed_at != null &&
      this.registry.agentIdeas().get(id) === owner.scope.slice(5) &&
      this.registry.agentIdeaLabels().get(id) === dispatch.label &&
      !this.runtime.coordinator.reservations().some(r => r.agentId === id || r.sessionId === session);
  }

  private async resumeClosed(owner: DeliveryTarget, prior: string, cwd: string) {
    const attempt = this.store.getAttempt(prior);
    const w = attempt?.worker;
    // A completed worker can disappear between health polls without a
    // stopped event. Reconcile only the exact finished generation, under
    // the workstream lock, before the usual closed-session checks.
    if (w?.assignment?.accountKey === "second" && attempt?.result && this.policy.resume) {
      const live = await this.policy.live();
      const pin = w.assignment;
      const row = this.registry.get(w.worker);
      const dispatch = this.registry.dispatchedWorkers(owner.workstream).find(d=>d.agent_id===w.worker);
      if (dispatch && this.policy.permits(owner) && pin.machine===this.policy.machine &&
          row?.ended_at && row.ended_at>=dispatch.last_task_at && row.pane_id===pin.pane &&
          row.agent_session===w.session && !row.session_unknown && this.account(w.worker,w.session)==="second" &&
          this.store.latestAssignment(w.worker)?.attemptId===prior &&
          !live.some(r=>r.pane_id===pin.pane || r.agent_session?.value===w.session) &&
          !this.runtime.coordinator.reservations().some(r=>r.agentId===w.worker || r.sessionId===w.session) &&
          this.registry.getDatabase().prepare("SELECT 1 FROM local_dispatch_binding WHERE agent=? AND attempt=? AND generation=?")
            .get(w.worker,prior,pin.generation))
        this.registry.closeDispatched(w.worker,row.ended_at);
    }
    if (!w || !this.policy.resume || !this.secondarySource(owner, prior, w.worker, w.session, true))
      throw Error("Secondary worker not verified closed");
    const launch = await this.policy.resume(w.session, cwd);
    const live = await this.policy.live();
    if (launch.key !== "second" || launch.session !== w.session ||
        live.some(row => row.agent_session?.value === w.session) ||
        !this.secondarySource(owner, prior, w.worker, w.session, true))
      throw Error("Secondary continuation changed");
    return { ...launch, resumedWorker: w.worker };
  }

  // A Codex daemon can echo another pane's ID. Accept only positively
  // identified native sessions, including on both sides of a capture.
  private unique(pane: string, session: string, provider: Placement["provider"], views: AgentView[]) {
    const rows = views.filter(a => livePaneOf(a));
    if (!session || new Set(rows.map(livePaneOf)).size !== rows.length) return false;
    const matches = rows.filter(a => normalizeWorkerKind(a.kind) === provider &&
      (provider === "codex" ? verifiedHerdrCodexSession(a) : a.herdr?.agentSession) === session);
    return matches.length === 1 && livePaneOf(matches[0]!) === pane && !matches[0]!.sessionUnknown;
  }

  async verify(owner: Pick<DeliveryTarget, "workstream" | "scope">, id: string, session: string, pane: string, phase: "before-assignment" | "before-prompt", resumeOf?: string): Promise<Placement | null> {
    const reg = this.registry;
    const ws = owner.workstream;
    const worker = () => reg.dispatchedWorkers(ws).find(r => r.agent_id === id && r.closed_at == null);
    const assignment = worker();
    const assigned = reg.agentIdeas().get(id);
    // A newly launched CLI must not already belong to another task. Warm
    // sessions require a live dispatch row for the exact same Idea.
    if (resumeOf && (assignment || phase !== "before-assignment" || "idea:" + assigned !== owner.scope)) return null;
    if (!assignment && (phase === "before-prompt" || (assigned && !resumeOf) ||
        reg.dispatchedWorkers().some(r => r.agent_id === id && r.closed_at == null))) return null;
    if (assignment && "idea:" + assigned !== owner.scope) return null;
    const initial = await this.policy.live();
    const before = initial.filter(a => a.pane_id === pane);
    if (before.length !== 1 || !before[0]) return null;
    const observed = { ...before[0] };
    const priorId = observed.agent_session?.value;
    await this.runtime.verifyLocalInput(pane, observed);
    const live = await this.policy.live();
    const rows = live.filter(a => a.pane_id === pane);
    const row = rows[0];
    if (!row || rows.length !== 1 || row.agent !== observed.agent || row.name !== observed.name ||
        row.agent_session?.value !== priorId || row.state_change_seq !== observed.state_change_seq ||
        row.completion_seq !== observed.completion_seq) return null;
    const current = reg.liveByPane(pane);
    const provider = normalizeWorkerKind(current?.kind);
    if (!provider || !row.interactive_ready || row.launch_pending ||
        !["idle","done"].includes(row.agent_status) || !current || current.id !== id ||
        current.session_unknown || current.agent_session !== session || current.ended_at !== null ||
        worker()?.last_task_at !== assignment?.last_task_at || reg.inbox(id).length ||
        reg.agentIdeas().get(id) !== assigned || reg.workstreamOf(id) !== null) return null;
    if (!this.unique(pane,session,provider,initial.map(herdrAgentToView)) ||
        !this.unique(pane,session,provider,live.map(herdrAgentToView))) return null;
    const accountKey = provider === "codex" ? this.account(id, session) : null;
    if (provider === "codex" && !accountKey) return null;
    return { machine: this.policy.machine, provider, accountKey, pane };
  }

  async verifiedPool(ws: string, purpose: "worker" | "review" = "worker") {
    const input = await this.runtime.localPool(ws);
    if (purpose === "review" || this.policy.codex === "off") input.usage = withoutCodex(input.usage);
    if (!input.slots.some(s => s.state !== "stopped")) return input;
    const live = await this.policy.live();
    if (new Set(live.map(row => row.pane_id)).size !== live.length)
      throw Error("Ambiguous live inventory");
    const slots = input.slots.map(s => {
      const kind = slotIdentity(s).kind;
      if (!s.sessionId || !s.agentId || !kind || !this.unique(s.pane,s.sessionId,kind,live.map(herdrAgentToView)))
        return { ...s, sessionId: null };
      return kind === "codex" ? { ...s, accountKey: this.policy.account(s.agentId,s.sessionId) } : s;
    });
    if (!this.policy.retireCompleted) return { ...input, slots };
    return { ...input, slots, retireIdle: (rows: DispatchSlot[], excluded: ReadonlySet<string>, check: () => void) =>
      this.retireIdle(ws, rows, excluded, check) };
  }

  private async retireIdle(ws: string, slots: DispatchSlot[], excluded: ReadonlySet<string>, check: () => void) {
    const rows = this.registry.dispatchedWorkers(ws);
    const eligible = (s: DispatchSlot) => {
      const id = s.agentId;
      // A Codex title or daemon session alone cannot authorize /exit.
      if (s.kind === "codex" || slotIdentity(s).kind === "codex") return false;
      if (!id || !s.sessionId || !isSlotAvailable(s) || excluded.has(s.pane) || s.accountKey === "second" ||
          this.registry.inbox(id).length ||
          this.runtime.coordinator.reservations(ws).some(r => r.pane === s.pane || r.agentId === id)) return false;
      const row = rows.find(r => r.agent_id === id && r.closed_at == null);
      if (!row || !this.registry.dispatchedWorkers(ws).some(r => r.agent_id === id && r.closed_at == null &&
          r.last_task_at === row.last_task_at && r.label === row.label)) return false;
      const last = this.store.latestAssignment(id);
      if (!last) return row.label && this.policy.reviewed?.(id, row.label);
      const pin = last.worker?.assignment;
      if (!pin || pin.pane !== s.pane || last.worker?.session !== s.sessionId ||
          !["succeeded","failed"].includes(last.state) || !last.result ||
          !this.registry.getDatabase().prepare("SELECT 1 FROM local_dispatch_binding WHERE agent=? AND attempt=? AND generation=?")
            .get(id,last.attemptId,pin.generation)) return false;
      return !this.store.openAttempts(ws).some(a => a.state === "queued" &&
        this.local.queued(ws,a.attemptId)?.previous?.worker.worker === id);
    };
    const pick = [...slots].sort((a,b) => (a.idleSince ?? Infinity) - (b.idleSince ?? Infinity)).find(eligible);
    if (!pick) return;
    await this.runtime.retireIdle(pick, () => {
      check();
      if (!this.policy.enabled(ws) || !eligible(pick)) throw new DispatchError(409,"local_deferred","Worker changed");
    });
  }

  // A failed candidate can yield to another job without rejecting the drain.
  // Keep the final pass tied to its own promise, even if a new drain starts.
  skippedAttempts(drain: Promise<number>) {
    return this.skippedByDrain.get(drain) ?? new DispatchSkips();
  }

  drain(ws: string): Promise<number> {
    const running = this.draining.get(ws);
    if (running) {
      this.dirty.add(ws);
      return running;
    }
    const next: Promise<number> = Promise.resolve().then(async () => {
      try {
        let count = 0;
        do {
          this.dirty.delete(ws);
          const skipped = new DispatchSkips();
          this.skippedByDrain.set(next, skipped);
          while (this.policy.enabled(ws) && (this.policy.canDrain?.(ws) ?? true) && this.store.openAttempts(ws).some(a => a.state === "queued")) {
            const started = await this.local.dispatchNext(ws, () => this.verifiedPool(ws), skipped).finally(() => this.runtime.releaseLocalReservations(ws)).catch(err => {
              if (err instanceof DispatchError && err.code === "local_deferred") return null;
              throw err;
            });
            if (!started || started.status !== "dispatched") break;
            count++;
          }
        } while (this.dirty.has(ws));
        return count;
      } finally {
        this.draining.delete(ws);
        this.dirty.delete(ws);
      }
    });
    this.draining.set(ws, next);
    return next;
  }

  private match(ws: string, attempt: Attempt, views: AgentView[]) {
    const w = attempt.worker;
    const placement = w?.assignment;
    const agent = views.find(row => row.id === w?.worker);
    if (!agent || !w || !placement || !this.policy.enabled(ws) || placement.machine !== this.policy.machine ||
        !this.unique(placement.pane,w.session,placement.provider,views) ||
        this.store.latestAssignment(w.worker)?.attemptId !== attempt.attemptId || agent.stopped || agent.sessionUnknown || agent.session?.id !== w.session ||
        normalizeWorkerKind(agent.kind) !== placement.provider || livePaneOf(agent) !== placement.pane ||
        (placement.provider === "codex" && (!placement.accountKey ||
          this.account(w.worker, w.session) !== placement.accountKey))) return false;
    const task = this.store.getTask(attempt.taskId);
    return task?.workstream === ws && task.scope === "idea:" + agent.ideaId &&
      this.registry.agentIdeas().get(w.worker) === agent.ideaId &&
      this.registry.dispatchedWorkers(ws).some(row => row.agent_id === w.worker && row.closed_at == null);
  }

  // Called once at startup with a complete local snapshot, before admitting
  // any new requests. Running and uncertain attempts never receive a new prompt.
  restore(ws: string, s: Snapshot, lifecycle: WorkerLifecycle) {
    if (!this.policy.enabled(ws) || !["herdr","registry"].every(source => s.health.some(h => h.source === source && h.ok)))
      throw new Error("Recovery requires a healthy local snapshot");
    for (const a of this.store.openAttempts(ws)) {
      if (!a.worker?.assignment) continue;
      if (this.match(ws, a, s.agents)) lifecycle.restored(a.worker.worker, ws, a.worker.assignment.pane);
      else this.store.markUnknown({ attemptId: a.attemptId, reason: "worker missing or replaced on restart" });
    }
  }

  terminal(s: Snapshot, ws: string, e: WorkerEvent) {
    if (!e.agentId || e.kind === "blocked" || !this.policy.enabled(ws)) return;
    const a = this.store.openAttempts(ws).find(row => row.worker?.worker === e.agentId);
    // When a stopped pane has another occupant, health uses the old agent
    // key as its display ref. Only the original worker ID can mark it unknown.
    if (!a?.worker?.assignment || (e.kind === "finished" && a.worker.assignment.pane !== e.ref) ||
        (e.finishedAt !== undefined && e.finishedAt < a.createdAt)) return;
    const worker = a.worker;
    const verified = e.kind === "finished" && this.match(ws, a, s.agents);
    const pin = worker.assignment!;
    let native: ReturnType<typeof readAgyReport> = null;
    return {
      inspect: async (tail: string) => {
        if (verified && pin.provider==="claude" && !readClaudeReport("claude",a.attemptId,tail)) {
          const cwd=this.runtime.workstreamCwd(s,ws);
          if (cwd) native=await loadClaudeReport(cwd,worker.session,a.attemptId).catch(()=>null);
          return;
        }
        if (verified && pin.provider==="codex" && pin.accountKey && !readCodexReport("codex",a.attemptId,tail)) {
          const cwd=this.runtime.workstreamCwd(s,ws);
          if (cwd) native=await loadCodexReport(accountHome(homedir(),pin.accountKey),cwd,worker.session,a.attemptId).catch(()=>null);
          return;
        }
        if (!verified || pin.provider !== "agy" || readAgyReport("agy",a.attemptId,tail)) return;
        const cwd = this.runtime.workstreamCwd(s,ws);
        if (cwd) native = await loadAgyReport(cwd,worker.session,a.attemptId).catch(()=>null);
      },
      accepts: (rows: HerdrAgent[]) => verified &&
        this.unique(pin.pane,worker.session,pin.provider,rows.map(herdrAgentToView)),
      record: (tail: string | null) => {
        if (this.store.latestAssignment(worker.worker)?.attemptId !== a.attemptId) return;
        const current = verified && this.match(ws,a,s.agents);
        // A null tail means the post-read identity or completion sequence changed.
        if (native && current && tail !== null)
          this.store.recordResult({attemptId:a.attemptId,worker,outcome:native});
        else this.local.finish(a.attemptId,worker,current ? tail : null);
        if (current && pin.accountKey === "second") {
          // No warm reuse, even if shutdown fails. The reservation outlives result capture.
          void this.runtime.retireSecond(pin.pane, worker.worker, worker.session, () =>
            this.store.latestAssignment(worker.worker)?.attemptId === a.attemptId && this.match(ws,a,s.agents))
            .catch(() => console.error("Secondary Codex worker exit unconfirmed. Keeping its slot occupied."));
        }
      },
    };
  }
}
