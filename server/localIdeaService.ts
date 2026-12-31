import type { FreshQuota } from "./codexWorkerAccounts/fresh.ts";
import type { Snapshot } from "../shared/types.ts";
import type { Registry } from "./registry.ts";
import type { WorkerLifecycle } from "./workerLifecycle.ts";
import type { WorkerEvent } from "./health.ts";
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import type { ExceptionItem } from "./mainExceptions.ts";
import { IdeaScheduler, initializeDispatchBindings, type PoolAuthority } from "./dispatch/ideaScheduler.ts";
import { ExecutionStore, LOCAL_PROTOCOL } from "./executionStore.ts";
import { ideaOwners, syncLinkedIdeas, type LocalPolicy } from "./ideaOwnership.ts";
import { ideaMapRequests } from "./ideaMapRequests.ts";
import { agyId } from "./agyIdea.ts";
import { claudeHost } from "./claudeIdea.ts";
import type { IdeaBinding } from "./ideaCaller.ts";
import { IdeaRequests, type RequestHost } from "./ideaRequests.ts";
import { ideaDelivery } from "./ideaDelivery.ts";
import { forwardResults } from "./resultRouting.ts";
import { replyToIdea } from "./codexDirect.ts";
import type { RoleObservation } from "./roleUsage.ts";

type Dependencies = Pick<PoolAuthority,"machine"|"live"|"account"|"resume"|"reviewed"> & {
  registry: Registry;
  quota?: FreshQuota;
  runtime: DispatchRuntime;
  profile: LocalPolicy;
  // The current Main. Its generation never repeats, even if the same chat is replaced and restored.
  main?(workstream: string): Pick<IdeaBinding, "agent" | "threadId" | "generation"> | null;
  workstream: string;
  members?: readonly string[];
  phase: "active" | "draining";
  path: string;
  herdrHealthy?(): boolean;
  onMapChange?(): void;
  alert(item: ExceptionItem, workstream?: string): Promise<void>;
  issue(reason: string): void;
  observe?(row: RoleObservation): void;
  review?: RequestHost["review"];
  inbox?: import("./desktopTrial.ts").Inbox;
  reply?: RequestHost["reply"];
  read?: ConstructorParameters<typeof IdeaRequests>[1];
  connect?: Parameters<typeof ideaDelivery>[1];
};

// One per stopped-profile pin. Call recover before the first worker poll,
// then pump after worker events and periodically for queued work. Only the
// server constructs the host. The HTTP caller cannot choose any of its inputs.
export function localIdeaService(io: Dependencies) {
  const { registry, runtime, profile, workstream: ws, phase } = io;
  const scopes = new Set([ws,...(io.members??[])]);
  const enabled = (scope: string) => scopes.has(scope) && profile.enabledLocal(scope);
  if (!enabled(ws) || runtime.sharedPool || !io.machine.trim() ||
      (phase !== "active" && phase !== "draining")) throw Error("Invalid local service");
  initializeDispatchBindings(registry);
  const owners = ideaOwners(registry.getDatabase(), profile);
  const store = new ExecutionStore(io.path, { deliveryTarget: owners.target });
  const projectReadySet = new Set<string>();
  const recovered = new Set<string>();
  const herdrHealthy = io.herdrHealthy ?? (() => true);
  let closed = false;
  const projectValid = (id: string) => !closed && projectReadySet.has(id) && enabled(id);
  const projectActive = (id = ws) => projectValid(id) && phase === "active";
  const valid = (id: string) => !closed && recovered.has(id) && enabled(id);
  // Startup recovery completed and active phase: keeps an in-flight launch from stranding on one failed background poll.
  const workersStarted = (id = ws) => valid(id) && phase === "active";
  const admit = (id = ws) => workersStarted(id) && herdrHealthy();
  function syncLinks(id: string, thread?: string) {
    if (!projectActive(id)) return;
    try { syncLinkedIdeas(registry.getDatabase(), profile, id, thread); }
    catch { io.issue("idea-link-sync"); }
  }
  const scheduler = new IdeaScheduler(store, registry, runtime, {
    retireCompleted: phase === "active",
    reviewed: io.reviewed && ((agent,label) =>
      registry.dispatchedWorkers(ws).some(r=>r.agent_id===agent) && io.reviewed!(agent,label)),
    resume: io.resume, codex: io.quota ? "fresh" : "off", machine: io.machine, live: io.live, account: io.account,
    enabled: workstream => !closed && enabled(workstream),
    canDrain: workstream => admit(workstream),
    permits: owner => workersStarted(owner.workstream) && owners.permits(owner),
    permitsCancel: owner => projectActive(owner.workstream) && owners.permits(owner),
  }, io.quota);
  const host = ideaDelivery({
    inbox:io.inbox,
    current(workstream, scope) {
      if (!projectValid(workstream) || !scope.startsWith("idea:")) return null;
      const owner=owners.byIdea(scope.slice(5));
      return owner?.workstream===workstream ? owner : null;
    },
    observe(event, ids, turn) {
      const who = { role: "idea", provider: "codex" } as const;
      if (event === "wake-requested" && ids[0])
        io.observe?.({ ...who, channel: "wakeRequest", id: ids[0] });
      if (event === "turn-started" && turn)
        io.observe?.({ ...who, channel: "confirmedWake", id: turn, tokens: null });
    },
  }, io.connect);

  // Main's durable receipt is keyed by kind and item. Never equate a failed
  // send with an absence or retry a possibly delivered worker result.
  const alert = (id:string,item:ExceptionItem) => id===ws ? io.alert(item) : io.alert(item,id);
  async function reconcile(ws:string) {
    if (!projectValid(ws)) return;
    const notices: ExceptionItem[] = [];
    for (const a of store.openAttempts(ws)) {
      if (a.state === "unknown") notices.push({ kind: "uncertain-execution", id: a.attemptId });
    }
    for (const c of store.unknownDeliveries()) if (c.target.workstream === ws)
      notices.push({ kind: "uncertain-delivery", id: c.receiptId });
    for (const c of store.localCandidates(ws)) if (!owners.target(ws, c.scope))
      notices.push({ kind: "uncertain-delivery", id: c.receiptId });
    for (const item of notices) if (projectValid(ws)) await alert(ws,item);
  }

  // A revoked or replaced pin cannot recover for this attempt. Separate
  // that durable fact from a temporarily unverifiable desktop session.
  // This check only classifies alerts. It never grants dispatch authority.
  function originalPinPresent(ws: string, taskId: string) {
    const task = store.getTask(taskId);
    const body = task?.payload;
    if (!task || !task.scope.startsWith("idea:") || !body || typeof body !== "object" ||
        Array.isArray(body) || body.protocol !== LOCAL_PROTOCOL || typeof body.agent !== "string" ||
        typeof body.generation !== "number") return false;
    return !!registry.getDatabase().prepare(`SELECT 1 FROM idea_owner_pins
      WHERE instance=? AND workstream=? AND idea=? AND agent=? AND generation=?`)
      .get(profile.instance, ws, task.scope.slice(5), body.agent, body.generation);
  }

  // A drain can be shared by several pumps. Count its outcome only once,
  // independently of slow result deliveries, and never schedule an extra launch.
  const observed = new WeakSet<Promise<number>>();
  const stalled = new Map<string, Map<string, number>>();
  async function checkQueue(ws: string, drain: Promise<number>, rejected: boolean) {
    if (rejected) io.issue("scheduler-error");
    if (!admit(ws)) return;
    const previous = stalled.get(ws);
    const next = new Map<string, number>();
    const now = performance.now();
    const failed = new Set(runtime.coordinator.reservations(ws)
      .filter(r => r.status === "failed_occupied").map(r => r.attemptId));
    const due: string[] = [];
    const skipped = scheduler.skippedAttempts(drain);
    // Only use the head as a fallback when the scheduler has no identified failure.
    let checkHead = rejected && skipped.failures.size === 0;
    for (const a of store.openAttempts(ws)) {
      if (a.state !== "queued") continue;
      const id = a.attemptId;
      if (failed.has(id)) {
        // A partial launch is concrete evidence, even on the first pass.
        due.push(id);
        checkHead = false;
        continue;
      }
      if (scheduler.local.queued(ws, id)) {
        // A healthy capacity wait alone is never evidence of a stall.
        const fallbackHead = checkHead && !skipped.has(id);
        if (!fallbackHead && !skipped.failures.has(id)) continue;
        checkHead = false;
      } else if (!originalPinPresent(ws, a.taskId)) {
        due.push(id);
        continue;
      }
      const since = previous?.get(id) ?? now;
      next.set(id, since);
      // Allow startup churn to settle before the next regular one-minute poll.
      if (now - since >= 45_000) due.push(id);
    }
    stalled.set(ws, next);
    for (const id of due) {
      if (!admit(ws) || stalled.get(ws) !== next) break;
      if (store.getAttempt(id)?.state === "queued")
        await alert(ws, { kind: "worker-unavailable", id });
    }
  }

  const pending = new Set<Promise<void>>();
  // Deliver already-stored completed results and reconcile existing alerts without Herdr.
  function deliverStored(ws = io.workstream) {
    if (!projectValid(ws)) return;
    const task = forwardResults(store, ws, host)
      .then(() => reconcile(ws), () => { io.issue("delivery-error"); return reconcile(ws); })
      .catch(() => io.issue("reconciliation-error"))
      .finally(() => pending.delete(task));
    pending.add(task);
  }
  function pump(ws=io.workstream) {
    if (!projectValid(ws)) return;
    // Do not serialize result delivery behind a launch or a slow recipient.
    const delivery = forwardResults(store, ws, host);
    const drain = admit(ws) ? scheduler.drain(ws) : undefined;
    if (drain && !observed.has(drain)) {
      observed.add(drain);
      const check = drain.then(() => checkQueue(ws, drain, false), () => checkQueue(ws, drain, true))
        .catch(() => io.issue("reconciliation-error")).finally(() => pending.delete(check));
      pending.add(check);
    }
    const task = Promise.allSettled([delivery, drain]).then(async results => {
      if (results[0].status === "rejected") io.issue("delivery-error");
      // A refused continuation can produce a receipt inside this drain
      // without a worker event to trigger the next delivery pass.
      if (io.resume && projectValid(ws) && store.localCandidates(ws).length)
        await forwardResults(store, ws, host);
      await reconcile(ws);
    }).catch(() => io.issue("reconciliation-error")).finally(() => pending.delete(task));
    pending.add(task);
  }

  // Main is found from the registry, never from the request, and needs the same native chat as an Idea.
  function mainChat(thread: string): IdeaBinding | null {
    const agy = agyId(thread), claude = claudeHost(thread);
    const source = agy ? "agy-app" : claude ? "claude-app" : "codex-app";
    const verify = agy ? profile.agy : claude ? profile.claude : profile.primary;
    for (const id of projectReadySet) {
      const main = projectActive(id) ? io.main?.(id) : null;
      if (main?.threadId !== thread) continue;
      const row = registry.get(main.agent);
      if (row?.source !== source || (row.role !== "user-interface" && row.role !== "unassigned") ||
          registry.dispatchedWorkers(undefined, true).some(w => w.agent_id === main.agent) ||
          verify?.(thread, main.agent) !== true) return null;
      return { threadId: thread, agent: main.agent, workstream: id, idea: id, generation: main.generation };
    }
    return null;
  }

  const requests = new IdeaRequests({
    lookup: thread => {
      // A chat can request work between saving the link and the next poll.
      let binding = owners.byThread(thread);
      if (!binding) {
        for (const id of projectReadySet) syncLinks(id, thread);
        binding = owners.byThread(thread);
      }
      if (!binding) return mainChat(thread);
      return projectActive(binding.workstream) ? binding : null;
    },
    workersAvailable: (workstream, op) => {
      if (op === "status" || op === "cancel") return projectActive(workstream) ? "ready" : "unavailable";
      if (admit(workstream)) return "ready";
      return projectActive(workstream) && !herdrHealthy() ? "herdr-disconnected" : "unavailable";
    },
    codex: io.quota ? (io.resume ? "resume" : "fresh") : "off", store, local: scheduler.local, review:io.review,
    map: ideaMapRequests(registry, store, owners, mainChat, { onChange: io.onMapChange }),
    schedule: workstream => pump(workstream),
    reply: io.reply ?? replyToIdea, issue: io.issue,
  }, io.read);
  return {
    requests, store, pump, deliverStored, scheduler, owners, admit, projectActive, syncLinks,
    projectReady: (id = ws) => projectValid(id),
    workersRecovered: (id = ws) => valid(id),
    activateProject(s: Snapshot, id = io.workstream) {
      if (closed || !enabled(id) || !s.workstreams?.some(w => w.id === id))
        throw Error("Invalid project activation");
      if (!projectReadySet.has(id)) {
        projectReadySet.add(id);
        syncLinks(id);
      }
    },
    recover(s: Snapshot, lifecycle: WorkerLifecycle, ws=io.workstream) {
      if (recovered.has(ws) || closed || !enabled(ws) || !s.workstreams?.some(w => w.id === ws))
        throw Error("Invalid recovery");
      scheduler.restore(ws, s, lifecycle);
      projectReadySet.add(ws);
      recovered.add(ws);
      syncLinks(ws);
    },
    terminal(s: Snapshot, id: string, e: WorkerEvent) {
      if (valid(id)) return scheduler.terminal(s, id, e);
    },
    async settle() { while (pending.size) await Promise.allSettled([...pending]); },
    async close() {
      closed = true;
      while (pending.size) await Promise.allSettled([...pending]);
      store.close();
    },
  };
}
