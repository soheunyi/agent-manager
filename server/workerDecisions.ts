// Optional internal policy. A terminal's generic "blocked" state supplies no
// provider request ID or atomic response operation. It always stays with the
// user. Never send keys, accept free-form commands or grant lasting permission.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LOCAL_PROTOCOL, type DeliveryTarget, type ExecutionStore, type WorkerRef } from "./executionStore.ts";

export type WorkerDecision = {
  requestId: string;
  // Host-computed digest of the exact structured action and option effects,
  // including the current user directive revision. Never supplied by the Idea.
  actionDigest: string;
  attemptId: string;
  worker: WorkerRef;
  prompt: string;
  // Only opaque, provider-issued choices. The trusted host resolves the
  // effects, independent of any worker or model's description of risk.
  options: { id: string; label: string }[];
  kind: "question" | "approval";
};

export interface DecisionHost {
  // Trusted provider adapter, never a screen scrape or a worker-supplied body.
  pending(attemptId: string): WorkerDecision | null;
  permits(owner: DeliveryTarget): boolean;
  // Resolve against the user's current grants and the provider's full
  // structured action. Deny anything outside the existing assignment,
  // including new permissions, external effects and persistent approvals.
  classify(request: WorkerDecision, option: string): "in-scope-choice" | "delegated-read-once" |
    "delegated-isolated-check-once" | "user";
  // Compare-and-answer must be atomic for this provider request. Check guard
  // immediately before the effect. A user reply/cancellation supersedes it.
  // A transport without this primitive must return null from pending().
  answerIfPending(request: WorkerDecision, option: string, guard: () => boolean):
    Promise<"accepted" | "superseded" | "unknown">;
}

type Decision = "accepted" | "superseded" | "unknown" | "user";
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// No prompt content, transcript, token or free-form answer in the journal.
// Use an explicitly enabled, single-writer local profile only.
export function initializeDecisions(db: DatabaseSync) {
  db.exec(`CREATE TABLE worker_decisions(
    request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, choice_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('unknown','accepted','superseded'))
  ) STRICT`);
}

export function workerDecisions(store: ExecutionStore, db: DatabaseSync, host: DecisionHost) {
  const state = db.prepare("SELECT state FROM worker_decisions WHERE request_key=?");
  function inspect(attemptId: string) {
    const attempt = store.getAttempt(attemptId);
    if (!attempt?.worker?.assignment || attempt.state !== "running") return null;
    const task = store.getTask(attempt.taskId);
    const p = task?.payload;
    if (!task || !task.scope.startsWith("idea:") || !p || typeof p !== "object" || Array.isArray(p) ||
        p.protocol !== LOCAL_PROTOCOL || !text(p.agent) || typeof p.generation !== "number" ||
        !Number.isSafeInteger(p.generation) || p.generation < 1) return null;
    const owner = { agent: p.agent, generation: p.generation, workstream: task.workstream, scope: task.scope };
    const r = host.pending(attemptId);
    const w = attempt.worker;
    const a = attempt.worker.assignment;
    const b = r?.worker?.assignment;
    if (!r || r.attemptId !== attemptId || !text(r.requestId) || !text(r.prompt) ||
        !text(r.actionDigest) || !/^[0-9a-f]{64}$/.test(r.actionDigest) ||
        !b || w.worker !== r.worker.worker || w.session !== r.worker.session ||
        a.generation !== b.generation || a.pane !== b.pane || a.machine !== b.machine ||
        a.provider !== b.provider || a.accountKey !== b.accountKey ||
        !Array.isArray(r.options) || !r.options.length ||
        !r.options.every(o => text(o?.id) && text(o.label)) ||
        new Set(r.options.map(o => o.id)).size !== r.options.length ||
        (r.kind !== "question" && r.kind !== "approval") || !host.permits(owner)) return null;
    const options = r.options.map(o => {
      const scope = host.classify(r, o.id);
      return r.kind === "question" ? scope === "in-scope-choice" :
        scope === "delegated-read-once" || scope === "delegated-isolated-check-once";
    });
    // Mixed, unknown or sensitive choices are a user decision as a whole.
    if (!options.every(Boolean)) return null;
    const key = digest([attemptId, a.generation, r.requestId]);
    const fingerprint = digest([key, owner, r.actionDigest, r.kind, r.prompt, r.options]);
    return { key, fingerprint, owner, request: structuredClone(r) };
  }

  return {
    route(attemptId: string) {
      const item = inspect(attemptId);
      if (!item) return { to: "user" } as const;
      const prior = state.get(item.key);
      if (prior) return { to: "reconcile", state: prior.state } as const;
      return { to: "idea", owner: item.owner, request: item.request, fingerprint: item.fingerprint } as const;
    },
    // Caller is derived from a verified native command, never an actor field.
    async answer(caller: DeliveryTarget, attemptId: string, fingerprint: string, option: string): Promise<Decision> {
      function current() {
        const item = inspect(attemptId);
        if (!item || item.fingerprint !== fingerprint || item.owner.scope !== caller.scope ||
            item.owner.workstream !== caller.workstream || item.owner.agent !== caller.agent ||
            item.owner.generation !== caller.generation || !item.request.options.some(o => o.id === option)) return null;
        return item;
      }
      const item = current();
      if (!item) return "user";
      if (db.isTransaction) throw Error("Decision requires an independent commit");
      // Commit uncertainty first. A crash, timeout or overlapping answer
      // cannot cause the next observer to repeat an action.
      const claim = db.prepare("INSERT OR IGNORE INTO worker_decisions VALUES(?,?,?,'unknown')")
        .run(item.key, item.fingerprint, digest(option));
      if (!claim.changes) return "unknown";
      let outcome: Decision;
      try {
        outcome = await host.answerIfPending(item.request, option, () => !!current());
      } catch { return "unknown"; }
      if (outcome !== "accepted" && outcome !== "superseded") return "unknown";
      db.prepare("UPDATE worker_decisions SET state=? WHERE request_key=? AND state='unknown'").run(outcome, item.key);
      return outcome;
    },
  };
}
