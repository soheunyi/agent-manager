import type { FreshQuota } from "./codexWorkerAccounts/fresh.ts";
import type { Snapshot } from "../shared/types.ts";
import type { Registry } from "./registry.ts";
import type { WorkerLifecycle } from "./workerLifecycle.ts";
import type { WorkerEvent } from "./health.ts";
import type { DispatchRuntime } from "./dispatch/runtime.ts";
import type { ExceptionItem } from "./mainExceptions.ts";
import { IdeaScheduler, initializeDispatchBindings, type PoolAuthority } from "./dispatch/ideaScheduler.ts";
import { ExecutionStore } from "./executionStore.ts";
import { ideaOwners, type LocalPolicy } from "./ideaOwnership.ts";
import { ideaMapRequests } from "./ideaMapRequests.ts";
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
  workstream: string;
  phase: "active" | "draining";
  path: string;
  alert(item: ExceptionItem): Promise<void>;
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
  const enabled = (scope: string) => scope === ws && profile.enabledLocal(ws);
  if (!enabled(ws) || runtime.sharedPool || !io.machine.trim() ||
      (phase !== "active" && phase !== "draining")) throw Error("Invalid local service");
  initializeDispatchBindings(registry);
  const owners = ideaOwners(registry.getDatabase(), profile);
  const store = new ExecutionStore(io.path, { deliveryTarget: owners.target });
  let recovered = false;
  let closed = false;
  const valid = () => !closed && enabled(ws);
  const admit = () => valid() && recovered && phase === "active";
  const scheduler = new IdeaScheduler(store, registry, runtime, {
    retireCompleted: phase === "active",
    reviewed: io.reviewed, resume: io.resume, codex: io.quota ? "fresh" : "off", machine: io.machine, live: io.live, account: io.account,
    enabled: workstream => !closed && enabled(workstream),
    permits: owner => admit() && owner.workstream === ws && owners.permits(owner),
  }, io.quota);
  const host = ideaDelivery({
    inbox:io.inbox,
    current(workstream, scope) {
      if (!valid() || workstream !== ws || !scope.startsWith("idea:")) return null;
      return owners.byIdea(scope.slice(5));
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
  async function reconcile() {
    if (!valid()) return;
    const notices: ExceptionItem[] = [];
    for (const a of store.openAttempts(ws)) {
      if (a.state === "unknown") notices.push({ kind: "uncertain-execution", id: a.attemptId });
      if (a.state === "queued" && admit() && !scheduler.local.queued(ws, a.attemptId))
        notices.push({ kind: "worker-unavailable", id: a.attemptId });
    }
    for (const c of store.unknownDeliveries()) if (c.target.workstream === ws)
      notices.push({ kind: "uncertain-delivery", id: c.receiptId });
    for (const c of store.localCandidates(ws)) if (!owners.target(ws, c.scope))
      notices.push({ kind: "uncertain-delivery", id: c.receiptId });
    for (const item of notices) if (valid()) await io.alert(item);
  }

  const pending = new Set<Promise<void>>();
  function pump() {
    if (!recovered || !valid()) return;
    // Do not serialize result delivery behind a launch or a slow recipient.
    const task = Promise.allSettled([
      forwardResults(store, ws, host),
      admit() ? scheduler.drain(ws) : Promise.resolve(0),
    ]).then(async results => {
      if (results[0].status === "rejected") io.issue("delivery-error");
      if (results[1].status === "rejected") {
        io.issue("scheduler-error");
        const head = store.openAttempts(ws).find(a => a.state === "queued" && scheduler.local.queued(ws, a.attemptId));
        if (head && valid()) await io.alert({ kind: "worker-unavailable", id: head.attemptId });
      }
      // A refused continuation can produce a receipt inside this drain
      // without a worker event to trigger the next delivery pass.
      if (io.resume && valid() && store.localCandidates(ws).length)
        await forwardResults(store, ws, host);
      await reconcile();
    }).catch(() => io.issue("reconciliation-error")).finally(() => pending.delete(task));
    pending.add(task);
  }

  const requests = new IdeaRequests({
    lookup: thread => admit() ? owners.byThread(thread) : null,
    codex: io.quota ? (io.resume ? "resume" : "fresh") : "off", store, local: scheduler.local, review:io.review, map: ideaMapRequests(registry, store, owners),
    schedule: workstream => { if (workstream === ws) pump(); },
    reply: io.reply ?? replyToIdea, issue: io.issue,
  }, io.read);
  return {
    requests, store, pump, scheduler, owners, admit,
    recover(s: Snapshot, lifecycle: WorkerLifecycle) {
      if (recovered || !valid() || !s.workstreams?.some(w => w.id === ws))
        throw Error("Invalid recovery");
      scheduler.restore(ws, s, lifecycle);
      recovered = true;
    },
    terminal(s: Snapshot, id: string, e: WorkerEvent) {
      if (recovered && id === ws && valid()) return scheduler.terminal(s, id, e);
    },
    async settle() { while (pending.size) await Promise.allSettled([...pending]); },
    async close() {
      closed = true;
      while (pending.size) await Promise.allSettled([...pending]);
      store.close();
    },
  };
}
