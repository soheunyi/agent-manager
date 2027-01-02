// Opt-in laptop service. The host supplies trusted bindings and explicitly drives delivery.
// Nothing here builds a projection, starts a server or sends anything to the Hub.
import { createHash } from "node:crypto";
import path from "node:path";
import { ResearchQueue, type LocalWork, type Observation } from "./researchQueue.ts";
import { watchResearch } from "./researchWatch.ts";
import { matchesRoot, readResearchSource, researchRevision, rootIdentity } from "./researchSource.ts";

interface Project {
  readonly projectId: string;
  readonly root: string;
  /** A selection stamp distinguishes a later choice of the same folder while stopped. */
  readonly chosenAt?: number;
}

export type ResearchInventory =
  | { state: "complete"; sourceGeneration: number; projects: readonly Project[] }
  | { state: "unavailable" | "partial" };

export interface ResearchSyncOptions {
  /** Dedicated private directory, separate for each laptop profile. */
  directory: string;
  storePin: string;
  home: string;
  /** Only an authoritative complete set can retire a binding. Never filter out unreadable roots. */
  bindings(): ResearchInventory | Promise<ResearchInventory>;
  /** Schedule a local pass when work is newly eligible, including after a revoke. */
  onPending?(): void;
  /** Synchronous check of the host's committed selection, without reading project files. */
  bindingCurrent?(project: Readonly<Project>): boolean;
}

type Capture = Extract<Awaited<ReturnType<typeof readResearchSource>>, { metadata: unknown }>;
/** Available to the local adapter during this attempt only. No file enumeration or paths. */
export interface CheckedChange extends Pick<Capture, "metadata" | "localText"> {
  /** Repeat after asynchronous work and before an effect. False means discard the result. */
  revalidate(): Promise<boolean>;
}

/** Laptop adapter only. Return the offered ticket after confirmation, null for retry.
 * Recheck the signal before committing. Never export the local observation or ticket. */
export type DeliverResearch = (work: LocalWork, signal: AbortSignal, checked?: CheckedChange) => Promise<number | null>;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function validResearchProject({ projectId, root, chosenAt }: Project) {
  return typeof projectId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId) &&
    typeof root === "string" && path.isAbsolute(root) && !root.includes("\0") && path.resolve(root) === root &&
    (chosenAt === undefined || Number.isSafeInteger(chosenAt));
}

function fingerprint(home: string, { root, chosenAt }: Project) {
  return digest(JSON.stringify(chosenAt === undefined ? [home, root] : [home, root, chosenAt]));
}

function inventory(input: ResearchInventory, home: string) {
  if (input.state !== "complete" || !Array.isArray(input.projects) ||
      !Number.isSafeInteger(input.sourceGeneration) || input.sourceGeneration < 1) return null;
  const roots = new Map<string, Project>();
  const fingerprints = new Map<string, string>();
  for (const { projectId, root, chosenAt } of input.projects) {
    const project = { projectId, root, chosenAt };
    if (roots.has(projectId) || !validResearchProject(project)) return null;
    roots.set(projectId, project);
    fingerprints.set(projectId, fingerprint(home, project));
  }
  const hash = digest(JSON.stringify([...fingerprints].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  return { source: input.sourceGeneration, hash, roots, fingerprints };
}

interface Active {
  generation: string;
  watch: ReturnType<typeof watchResearch>;
  identity: string | null;
  // Even a durable signal must be checked against a fresh read on restart.
  ready: boolean;
}

export function openResearchSync({ directory, storePin, home, bindings, onPending, bindingCurrent }: ResearchSyncOptions) {
  const queue = new ResearchQueue(home, directory, storePin);
  const active = new Map<string, Active>();
  const sending = new Map<string, { controller: AbortController; generation: string; revoke: boolean }>();
  let roots = new Map<string, Project>();
  let request = 0;
  let awaitingInventory = false;
  let closed = false;

  function checkOpen() {
    if (closed) throw new Error("Research sync is closed");
  }

  function cancel(id: string, includeRevoke = false) {
    const current = sending.get(id);
    if (!current || (current.revoke && !includeRevoke)) return;
    sending.delete(id);
    current.controller.abort();
  }

  function pause(includeRevoke = false) {
    roots.clear();
    for (const entry of active.values()) entry.watch.stop();
    active.clear();
    for (const id of [...sending.keys()]) cancel(id, includeRevoke);
  }

  function observe(id: string, generation: string, signal: AbortSignal, value: Observation, time: number) {
    const entry = active.get(id);
    if (signal.aborted || entry?.generation !== generation) return;
    entry.ready = false;
    try {
      const replaced = queue.enqueue(id, generation, value, time);
      entry.ready = true;
      if (replaced) cancel(id);
      onPending?.();
    } catch (error) {
      cancel(id);
      throw error;
    }
  }

  function applyBindings() {
    const retired: AbortController[] = [];
    for (const { projectId: id, generation, enabled, identity } of queue.bindings()) {
      const previous = active.get(id);
      const root = roots.get(id)?.root;
      if (previous?.generation === generation && enabled && root) continue;
      previous?.watch.stop();
      active.delete(id);
      const attempt = sending.get(id);
      if (attempt && attempt.generation !== generation) {
        sending.delete(id);
        retired.push(attempt.controller);
      }
      if (!enabled || !root) continue;
      const watch = watchResearch({
        root, home,
        rootCurrent: capture => matchesRoot(root, identity, capture),
        onChange: ({ revision, observedAt }, signal) =>
          observe(id, generation, signal, { kind: "change", revision }, observedAt),
        onProblem: (kind, signal) =>
          observe(id, generation, signal, { kind, revision: null }, Date.now()),
        onRevoke: () => {
          if (active.get(id)?.generation === generation) setEnabled(id, false);
        },
      });
      active.set(id, { generation, watch, identity, ready: false });
    }
    // Adapter abort handlers can run synchronously and change the settings again.
    for (const controller of retired) controller.abort();
  }

  /** Call at startup and when the laptop inventory changes. Ignore out-of-order results. */
  async function refresh() {
    checkOpen();
    const mine = ++request;
    let next;
    try {
      // Apply a synchronous snapshot before the next mutation can reattach the same
      // folder. Only asynchronous providers need to yield and guard against late results.
      const input = bindings();
      if ("then" in input) {
        // Until the snapshot arrives, the last selection cannot authorize a
        // checked read or a late reply. Committed revocations can still drain.
        awaitingInventory = true;
        for (const id of [...sending.keys()]) cancel(id);
        next = inventory(await input, home);
      } else next = inventory(input, home);
    } catch {
      next = null;
    }
    if (closed || mine !== request) return false;
    const resume = awaitingInventory;
    awaitingInventory = false;
    try {
      if (!next || !queue.reconcile(next.source, next.hash, next.fingerprints, id => rootIdentity(next.roots.get(id)!.root))) {
        pause();
        return false;
      }
      roots = next.roots;
      applyBindings();
      if (resume && !closed && onPending && queue.pending().some(w => w.kind !== "revoke")) onPending();
      return true;
    } catch (error) {
      pause();
      throw error;
    }
  }

  function setEnabled(projectId: string, enabled: boolean) {
    checkOpen();
    // Persist first. A crash before the watcher stops must still leave a revocation.
    if (typeof enabled !== "boolean") throw new Error("Expected a research sync preference");
    queue.setEnabled(projectId, enabled);
    applyBindings();
  }

  async function offer(work: LocalWork, signal: AbortSignal, controller: AbortController, deliver: DeliverResearch) {
    queue.check();
    if (work.kind !== "change") return deliver(work, signal);
    const id = work.projectId;
    const entry = active.get(id);
    const project = roots.get(id);
    if (!entry || !project || entry.generation !== work.generation) return null;
    const current = (capture?: object) => {
      if (closed || signal.aborted || sending.get(id)?.controller !== controller ||
          active.get(id) !== entry || !entry.ready || (bindingCurrent && !bindingCurrent(project))) return false;
      try { queue.check(); } catch {
        pause(true);
        onPending?.(); // The host also needs to see the failed store check.
        return false;
      }
      if (matchesRoot(project.root, entry.identity, capture)) return true;
      entry.ready = false;
      entry.watch.reconfirm();
      cancel(id);
      return false;
    };

    // The previous revoke can finish before the watch sees an atomic save. A queue
    // ticket alone cannot authorize handing the old observation to the publisher.
    const read = async () => {
      if (!current()) return null;
      const result = await readResearchSource(project.root, home).catch(() => null);
      if (!current(result?.state === "complete" ? result : undefined)) return null;
      if (result?.state === "complete" && researchRevision(result.metadata) === work.revision) return result;
      entry.ready = false;
      entry.watch.reconfirm();
      cancel(id);
      return null;
    };
    const checked = await read();
    if (!checked || !current()) return null;
    return deliver(work, signal, {
      metadata: checked.metadata,
      localText: checked.localText,
      revalidate: async () => (await read()) !== null && current(),
    });
  }

  /** One attempt per project per pass. A stalled project does not block another one's revoke. */
  async function drain(deliver: DeliverResearch, until?: AbortSignal) {
    checkOpen();
    queue.check();
    const generations = new Map(queue.bindings().map(row => [row.projectId, row.generation]));
    const first = new Map<string, LocalWork>();
    for (const work of queue.pending()) {
      if (!first.has(work.projectId)) first.set(work.projectId, work);
    }
    const attempts = [...first.values()].map(async work => {
      const id = work.projectId;
      const generation = generations.get(id);
      if (!generation || until?.aborted || sending.has(id)) return false;
      const entry = active.get(id);
      if (work.kind !== "revoke" && (awaitingInventory || !entry?.ready || work.generation !== entry.generation)) return false;
      const controller = new AbortController();
      const signal = until ? AbortSignal.any([until, controller.signal]) : controller.signal;
      sending.set(id, { controller, generation, revoke: work.kind === "revoke" });
      const release = () => {
        if (sending.get(id)?.controller === controller) sending.delete(id);
      };
      // A connector can lose the reply altogether. Aborting releases the pass even
      // if the previous adapter never settles. Its eventual reply has no deletion path.
      let interrupt!: () => void;
      const interrupted = new Promise<null>(resolve => {
        interrupt = () => { release(); resolve(null); };
      });
      signal.addEventListener("abort", interrupt, { once: true });
      try {
        // Reserve all tickets before calling any adapter that might synchronously change a binding.
        await Promise.resolve();
        if (signal.aborted) return false;
        let reply;
        try {
          reply = await Promise.race([interrupted, offer(Object.freeze(work), signal, controller, deliver)]);
        } catch {
          return false;
        }
        const accepted = !closed && !signal.aborted && sending.get(id)?.controller === controller && reply === work.ticket &&
          queue.acknowledge(work.ticket, generation);
        if (accepted && work.kind === "revoke") onPending?.();
        return accepted;
      } finally {
        signal.removeEventListener("abort", interrupt);
        release();
      }
    });
    return (await Promise.all(attempts)).filter(Boolean).length;
  }

  return {
    // A partial snapshot can establish a first pin, never replace the pin
    // (including a missing one) of an unchanged selection.
    remember(choice: Required<Project>) {
      checkOpen();
      if (!validResearchProject(choice)) throw new Error("Invalid committed selection");
      return queue.selection(choice.projectId, fingerprint(home, choice), rootIdentity(choice.root), true);
    },
    committed(projectId: string, choice: Required<Project> | null, deferred: boolean) {
      checkOpen();
      if (!choice) return queue.selection(projectId, null, null, deferred);
      if (choice.projectId !== projectId || !validResearchProject(choice)) throw new Error("Invalid committed selection");
      return queue.selection(projectId, fingerprint(home, choice), deferred ? null : rootIdentity(choice.root), deferred);
    },
    refresh,
    get sourceGeneration() { return queue.sourceGeneration; },
    suspend() {
      checkOpen();
      request++;
      pause(true);
    },
    setEnabled,
    drain,
    pending: () => queue.pending(),
    async wake() {
      if (await refresh()) for (const entry of active.values()) entry.watch.wake();
    },
    reconnect() {
      checkOpen();
      pause(true);
      return refresh();
    },
    close() {
      if (closed) return;
      closed = true;
      pause(true);
      queue.close();
    },
  };
}
