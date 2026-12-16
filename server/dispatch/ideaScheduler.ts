import type { Snapshot, AgentView } from "../../shared/types.ts";
import type { WorkerEvent } from "../health.ts";
import type { HerdrAgent } from "../herdr.ts";
import { resolveLiveHerdrPaneSession } from "../routerActions.ts";
import { codexPaneSession, verifiedHerdrCodexSession } from "../codexThreads.ts";
import { herdrAgentToView } from "../snapshot.ts";
import type { Registry } from "../registry.ts";
import { livePaneOf } from "../snapshot.ts";
import type { WorkerLifecycle } from "../workerLifecycle.ts";
import type { ExecutionStore, DeliveryTarget, Placement, Attempt } from "../executionStore.ts";
import { DispatchError, normalizeWorkerKind, slotIdentity } from "./decide.ts";
import type { DispatchRuntime } from "./runtime.ts";
import { LocalExecution } from "./localExecution.ts";

export interface PoolAuthority {
  machine: string;
  enabled(ws: string): boolean;
  permits(owner: DeliveryTarget): boolean;
  account(agent: string, session: string): "primary" | "second" | null;
  live(): Promise<HerdrAgent[]>;
  codexNames?(): ReadonlyMap<string, string>;
}

export class IdeaScheduler {
  readonly local: LocalExecution;
  private readonly store: ExecutionStore;
  private readonly registry: Registry;
  private readonly runtime: DispatchRuntime;
  private readonly policy: PoolAuthority;
  private readonly draining = new Map<string, Promise<number>>();
  private readonly dirty = new Set<string>();

  constructor(store: ExecutionStore, registry: Registry, runtime: DispatchRuntime, policy: PoolAuthority) {
    if (!policy.machine.trim() || runtime.sharedPool) throw new Error("Not an isolated local pool");
    this.store = store;
    this.registry = registry;
    this.runtime = runtime;
    this.policy = policy;
    this.local = new LocalExecution(store, runtime.coordinator, {
      permits: owner => policy.enabled(owner.workstream) && policy.permits(owner),
      verify: (owner, agent, session, pane, phase) => this.verify(owner, agent, session, pane, phase),
    });
  }

  private verifiedSession(pane: string, session: string, provider: Placement["provider"], list: HerdrAgent[]) {
    const names = this.policy.codexNames?.();
    const identity = resolveLiveHerdrPaneSession(pane, list, names);
    if (normalizeWorkerKind(identity.kind) !== provider || identity.sessionId !== session) return false;
    if (provider !== "codex") return !list.some(a => a.pane_id !== pane &&
      normalizeWorkerKind(a.agent) === provider && a.agent_session?.value === session);
    const views = list.map(herdrAgentToView);
    return views.filter(v => v.kind === "codex").every(v => {
      const native = verifiedHerdrCodexSession(v);
      const alias = codexPaneSession(v, views, names);
      if (v.herdr?.paneId === pane) return (!native || native === session) &&
        (alias.status === "matched" ? alias.sessionId === session : alias.status === "none" && native === session);
      return native !== session && !(alias.status === "matched" && alias.sessionId === session);
    });
  }

  private async verify(owner: DeliveryTarget, id: string, session: string, pane: string, phase: "before-assignment" | "before-prompt"): Promise<Placement | null> {
    const reg = this.registry;
    const ws = owner.workstream;
    const worker = () => reg.dispatchedWorkers(ws).find(r => r.agent_id === id && r.closed_at == null);
    const assignment = worker();
    const assigned = reg.agentIdeas().get(id);
    // A newly launched CLI must not already belong to another task. Warm
    // sessions require a live dispatch row for the exact same Idea.
    if (!assignment && (phase === "before-prompt" || assigned ||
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
    if (!this.verifiedSession(pane,session,provider,initial) ||
        !this.verifiedSession(pane,session,provider,live)) return null;
    const accountKey = provider === "codex" ? this.policy.account(id, session) : null;
    if (provider === "codex" && accountKey !== "primary") return null;
    return { machine: this.policy.machine, provider, accountKey, pane };
  }

  drain(ws: string): Promise<number> {
    const running = this.draining.get(ws);
    if (running) {
      this.dirty.add(ws);
      return running;
    }
    const next = Promise.resolve().then(async () => {
      let count = 0;
      do {
        this.dirty.delete(ws);
        while (this.policy.enabled(ws) && this.store.openAttempts(ws).some(a => a.state === "queued")) {
          const started = await this.local.dispatchNext(ws, async () => {
            const input = await this.runtime.localPool(ws);
            if (!input.slots.some(s => s.state !== "stopped")) return input;
            const live = await this.policy.live();
            if (new Set(live.map(row => row.pane_id)).size !== live.length)
              throw Error("Ambiguous live inventory");
            const slots = input.slots.map(s => {
              const kind = slotIdentity(s).kind;
              if (!s.sessionId || !s.agentId || !kind || !this.verifiedSession(s.pane,s.sessionId,kind,live))
                return { ...s, sessionId: null };
              return kind === "codex" ? { ...s, accountKey: this.policy.account(s.agentId,s.sessionId) } : s;
            });
            const verifyReplacement = async (pane: string) => {
              const slot = slots.find(s => s.pane === pane && s.state !== "stopped");
              const kind = slot && slotIdentity(slot).kind;
              const now = await this.policy.live();
              if (!kind || !slot?.agentId || !slot.sessionId ||
                  new Set(now.map(row => row.pane_id)).size !== now.length ||
                  !this.verifiedSession(pane,slot.sessionId,kind,now) ||
                  (kind === "codex" && this.policy.account(slot.agentId,slot.sessionId) !== "primary"))
                throw new DispatchError(409,"local_held","replacement identity changed");
            };
            return { ...input, slots, verifyReplacement };
          }).finally(() => this.runtime.releaseLocalReservations(ws)).catch(err => {
            if (err instanceof DispatchError && err.code === "local_deferred") return null;
            throw err;
          });
          if (!started || started.status !== "dispatched") break;
          count++;
        }
      } while (this.dirty.has(ws));
      return count;
    }).finally(() => {
      this.draining.delete(ws);
      this.dirty.delete(ws);
    });
    this.draining.set(ws, next);
    return next;
  }

  private match(ws: string, attempt: Attempt, agent: AgentView | undefined) {
    const w = attempt.worker;
    const placement = w?.assignment;
    if (!agent || !w || !placement || !this.policy.enabled(ws) || placement.machine !== this.policy.machine ||
        agent.id !== w.worker || agent.stopped || agent.sessionUnknown || agent.session?.id !== w.session ||
        normalizeWorkerKind(agent.kind) !== placement.provider || livePaneOf(agent) !== placement.pane ||
        (placement.provider === "codex" && (placement.accountKey !== "primary" ||
          this.policy.account(w.worker, w.session) !== placement.accountKey))) return false;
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
      const agent = s.agents.find(row => row.id === a.worker!.worker);
      if (this.match(ws, a, agent)) lifecycle.restored(a.worker.worker, ws, a.worker.assignment.pane);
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
    const agent = s.agents.find(row => row.id === e.agentId);
    const verified = e.kind === "finished" && this.match(ws, a, agent);
    const pane = worker.assignment!.pane;
    const current = () => {
      const row = this.registry.liveByPane(pane);
      return row?.id === worker.worker && row.agent_session === worker.session && !row.session_unknown;
    };
    return (tail: string | null) => {
      if (this.store.latestAssignment(worker.worker)?.attemptId !== a.attemptId) return;
      this.local.finish(a.attemptId, worker, verified && current() && this.match(ws, a, agent) ? tail : null);
    };
  }
}
