// Standalone, durable execution ledger. Nothing imports this file yet.
//
// It models: task dedupe, attempts (queue, start, unknown, recovery), results
// with outbox receipts written in one transaction, and a delivery claim before
// any external delivery. The store never calls a service. Where an outcome is
// ambiguous (execution or delivery), the state becomes "unknown" and stays
// there until evidence arrives or a fenced owner decides by hand. There is no
// automatic resubmission and no automatic redelivery.
//
// Single-writer assumption: one process owns the file. `recover()` (run on
// open) treats every "starting" attempt and every "claimed" receipt as left
// over from a crash.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const ROOT_SCOPE = "root";
export const ideaScope = (ideaId: string): string => `idea:${text(ideaId, "ideaId")}`;

// Ownership is fenced per logical scope: one Idea chat or the workstream root.
export interface OwnerFence { workstream: string; scope: string; owner: string; generation: number }
export interface WorkerFence { worker: string; session: string; generation: number }

export type AttemptState = "queued" | "starting" | "running" | "unknown" | "succeeded" | "failed" | "abandoned";
export type ReceiptState = "pending" | "claimed" | "unknown" | "delivered";
export type ConflictKind = "payload-mismatch" | "scope-mismatch" | "outcome-mismatch" | "late-outcome";
export type Outcome = { status: "succeeded" | "failed"; result: Json };

export interface Task {
  taskId: string; workstream: string; scope: string; idempotencyKey: string;
  payload: Json; payloadDigest: string; owner: string; ownerGeneration: number; createdAt: number;
}
export interface Attempt {
  attemptId: string; taskId: string; attemptKey: string; number: number; state: AttemptState;
  reason: string | null; ownerGeneration: number; worker: WorkerFence | null;
  outcome: { status: "succeeded" | "failed"; result: Json; digest: string; revision: number } | null;
  createdAt: number; updatedAt: number;
}
export interface Receipt {
  seq: number; receiptId: string; workstream: string; scope: string; taskId: string; attemptId: string;
  kind: "attempt-result" | "attempt-corrected"; state: ReceiptState; claims: number; reason: string | null;
  payload: { revision: number; status: "succeeded" | "failed"; digest: string; result: Json };
  createdAt: number;
}
export interface Conflict {
  conflictId: string; workstream: string; scope: string; taskId: string; attemptId: string | null;
  kind: ConflictKind; incoming: Json; status: "open" | "resolved"; resolution: string | null; createdAt: number;
}

export type StaleOwner = { kind: "stale-owner"; current: OwnerFence | null };
export type StaleWorker = { kind: "stale-worker"; current: WorkerFence | null };
export type OwnerClaim = { kind: "claimed"; fence: OwnerFence } | { kind: "held"; current: OwnerFence };
export type WorkerClaim = { kind: "claimed"; fence: WorkerFence } | { kind: "held"; current: WorkerFence };

export interface ExecutionStoreOptions {
  now?: () => number;
  // Fault injection for tests: runs inside a transaction just before COMMIT.
  hooks?: { beforeCommit?: (operation: string) => void };
}

const MAX_BYTES = 256 * 1024;
const OPEN: AttemptState[] = ["queued", "starting", "running", "unknown"];

function text(value: unknown, name: string): string {
  // NUL is the id separator, so it may not appear in any identity part.
  if (typeof value !== "string" || value === "" || value.length > 512 || value.includes("\0")) throw new TypeError(`${name} must be a non-empty string without NUL`);
  return value;
}
function scopeOf(value: unknown): string {
  const scope = text(value, "scope");
  if (scope !== ROOT_SCOPE && !(scope.startsWith("idea:") && scope.length > 5)) throw new TypeError("scope must be root or idea:<id>");
  return scope;
}
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new TypeError("JSON too deep");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JSON numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(v => canonical(v, depth + 1)).join(",")}]`;
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError("JSON objects must be plain");
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v, depth + 1)}`).join(",")}}`;
  }
  throw new TypeError("value is not JSON");
}
function encode(value: unknown): { json: string; digest: string } {
  const json = canonical(value);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new RangeError("JSON too large");
  return { json, digest: sha(json) };
}
const sha = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex");
const id = (prefix: string, ...parts: string[]) => `${prefix}_${sha(...parts).slice(0, 32)}`;

export const taskIdFor = (workstream: string, idempotencyKey: string) => id("tsk", workstream, idempotencyKey);
export const attemptIdFor = (taskId: string, attemptKey: string) => id("att", taskId, attemptKey);
export const receiptIdFor = (attemptId: string, kind: string, revision: number) => id("rcp", attemptId, kind, String(revision));

type Row = Record<string, string | number | null>;
const q = (value: unknown) => value as Row | undefined;

export class ExecutionStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly hooks: NonNullable<ExecutionStoreOptions["hooks"]>;
  // Attempts and receipts that crash recovery moved to unknown when this store opened.
  readonly recovered: { attempts: string[]; receipts: string[] };

  constructor(path: string, options: ExecutionStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.hooks = options.hooks ?? {};
    if (path !== ":memory:") privateFile(path);
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    const version = Number(q(this.db.prepare("PRAGMA user_version").get())?.user_version ?? 0);
    if (version > 1) throw new Error("Unsupported execution store version");
    if (version === 0) this.db.exec(`BEGIN IMMEDIATE;${SCHEMA}COMMIT;`);
    this.recovered = this.recover();
  }

  close(): void { this.db.close(); }

  // ----- fences -----------------------------------------------------------

  ownerEpoch(workstream: string, scope: string): OwnerFence | null {
    const r = q(this.db.prepare("SELECT holder, generation FROM epochs WHERE kind='owner' AND workstream=? AND subject=?").get(text(workstream, "workstream"), scopeOf(scope)));
    return r ? { workstream, scope, owner: String(r.holder), generation: Number(r.generation) } : null;
  }
  workerEpoch(workstream: string, worker: string): WorkerFence | null {
    const r = q(this.db.prepare("SELECT holder, generation FROM epochs WHERE kind='worker' AND workstream=? AND subject=?").get(text(workstream, "workstream"), text(worker, "worker")));
    return r ? { worker, session: String(r.holder), generation: Number(r.generation) } : null;
  }

  // Claim a vacant scope, or re-read your own claim. Never takes a scope from
  // another holder: that returns "held" and changes nothing.
  claimOwner(workstream: string, scope: string, owner: string): OwnerClaim {
    text(owner, "owner");
    return this.tx("claimOwner", () => {
      const cur = this.ownerEpoch(workstream, scope);
      if (cur) return cur.owner === owner ? { kind: "claimed", fence: cur } : { kind: "held", current: cur };
      this.db.prepare("INSERT INTO epochs(kind,workstream,subject,holder,generation) VALUES('owner',?,?,?,1)").run(workstream, scope, owner);
      return { kind: "claimed", fence: { workstream, scope, owner, generation: 1 } };
    });
  }
  // Compare-and-swap replacement for a trusted decision. The caller must hold
  // the exact current fence. Only this scope changes; other Ideas keep theirs.
  // Receipts claimed under the old holder become unknown (delivery is ambiguous).
  replaceOwner(args: { expected: OwnerFence; owner: string }): { kind: "replaced"; fence: OwnerFence } | StaleOwner {
    text(args.owner, "owner");
    return this.tx("replaceOwner", () => {
      const { workstream, scope } = args.expected;
      if (!this.ownerCurrent(args.expected)) return { kind: "stale-owner", current: this.ownerEpoch(workstream, scope) };
      const generation = args.expected.generation + 1;
      this.db.prepare("UPDATE epochs SET holder=?, generation=? WHERE kind='owner' AND workstream=? AND subject=?").run(args.owner, generation, workstream, scope);
      this.db.prepare("UPDATE outbox SET state='unknown', reason='owner-replaced' WHERE state='claimed' AND workstream=? AND scope=?").run(workstream, scope);
      return { kind: "replaced", fence: { workstream, scope, owner: args.owner, generation } };
    });
  }
  claimWorker(workstream: string, worker: string, session: string): WorkerClaim {
    text(session, "session");
    return this.tx("claimWorker", () => {
      const cur = this.workerEpoch(workstream, worker);
      if (cur) return cur.session === session ? { kind: "claimed", fence: cur } : { kind: "held", current: cur };
      this.db.prepare("INSERT INTO epochs(kind,workstream,subject,holder,generation) VALUES('worker',?,?,?,1)").run(workstream, worker, session);
      return { kind: "claimed", fence: { worker, session, generation: 1 } };
    });
  }
  // A new worker session. Attempts bound to the old session become unknown:
  // they may or may not have run.
  replaceWorkerSession(args: { workstream: string; expected: WorkerFence; session: string }): { kind: "replaced"; fence: WorkerFence } | StaleWorker {
    text(args.session, "session");
    return this.tx("replaceWorkerSession", () => {
      const cur = this.workerEpoch(args.workstream, args.expected.worker);
      if (!cur || cur.session !== args.expected.session || cur.generation !== args.expected.generation) return { kind: "stale-worker", current: cur };
      const generation = cur.generation + 1;
      this.db.prepare("UPDATE epochs SET holder=?, generation=? WHERE kind='worker' AND workstream=? AND subject=?").run(args.session, generation, args.workstream, cur.worker);
      this.reconcileGenerations();
      return { kind: "replaced", fence: { worker: cur.worker, session: args.session, generation } };
    });
  }

  // ----- tasks ------------------------------------------------------------

  submitTask(args: { workstream: string; idempotencyKey: string; payload: Json; owner: OwnerFence }):
    | { kind: "created" | "duplicate"; task: Task }
    | { kind: "conflict"; task: Task; conflictId: string; conflict: "payload-mismatch" | "scope-mismatch" }
    | StaleOwner {
    const { workstream, idempotencyKey, owner } = args;
    text(workstream, "workstream"); text(idempotencyKey, "idempotencyKey");
    const body = encode(args.payload);
    return this.tx("submitTask", () => {
      if (owner.workstream !== workstream || !this.ownerCurrent(owner)) return { kind: "stale-owner", current: this.ownerEpoch(owner.workstream, owner.scope) };
      const taskId = taskIdFor(workstream, idempotencyKey);
      const existing = this.taskRow(taskId);
      if (!existing) {
        this.db.prepare("INSERT INTO tasks(task_id,workstream,scope,idempotency_key,payload,payload_digest,owner,owner_generation,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(taskId, workstream, owner.scope, idempotencyKey, body.json, body.digest, owner.owner, owner.generation, this.now());
        return { kind: "created", task: this.taskRow(taskId)! };
      }
      // Dedupe is by workstream + key alone. A different scope or payload is reuse with a conflict.
      const conflict = existing.scope !== owner.scope ? "scope-mismatch" : existing.payloadDigest !== body.digest ? "payload-mismatch" : null;
      if (!conflict) return { kind: "duplicate", task: existing };
      // Keep the stored conflict small: a digest, not a second copy of a payload near the size limit.
      const incoming = conflict === "scope-mismatch" ? encode({ scope: owner.scope, payloadDigest: body.digest }) : body;
      const conflictId = this.openConflict(conflict, existing, null, incoming);
      return { kind: "conflict", task: existing, conflictId, conflict };
    });
  }
  getTask(taskId: string): Task | null { return this.taskRow(taskId); }
  getTaskByKey(workstream: string, idempotencyKey: string): Task | null { return this.taskRow(taskIdFor(workstream, idempotencyKey)); }

  // ----- attempts ---------------------------------------------------------

  queueAttempt(args: { taskId: string; attemptKey: string; owner: OwnerFence }):
    | { kind: "queued" | "duplicate"; attempt: Attempt }
    | { kind: "blocked"; reason: "attempt-open" | "task-succeeded"; attempt: Attempt }
    | { kind: "not-found" } | StaleOwner {
    text(args.attemptKey, "attemptKey");
    return this.tx("queueAttempt", () => {
      const task = this.taskRow(args.taskId);
      if (!task) return { kind: "not-found" };
      if (!this.ownerMatchesTask(args.owner, task)) return { kind: "stale-owner", current: this.ownerEpoch(task.workstream, task.scope) };
      const attemptId = attemptIdFor(task.taskId, args.attemptKey);
      const same = this.attemptRow(attemptId);
      if (same) return { kind: "duplicate", attempt: same };
      const all = this.listAttempts(task.taskId);
      const succeeded = all.find(a => a.state === "succeeded");
      if (succeeded) return { kind: "blocked", reason: "task-succeeded", attempt: succeeded };
      const open = all.find(a => OPEN.includes(a.state));
      if (open) return { kind: "blocked", reason: "attempt-open", attempt: open };
      const number = all.length + 1;
      const t = this.now();
      this.db.prepare("INSERT INTO attempts(attempt_id,task_id,attempt_key,number,state,owner_generation,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?,?)")
        .run(attemptId, task.taskId, args.attemptKey, number, args.owner.generation, t, t);
      return { kind: "queued", attempt: this.attemptRow(attemptId)! };
    });
  }

  // Durable intent. mayDispatch is true exactly once per attempt: the caller
  // may send only when it is true. After a crash the attempt is unknown, never
  // queued again.
  beginStart(args: { attemptId: string; owner: OwnerFence; worker: WorkerFence }):
    | { kind: "started"; mayDispatch: true; attempt: Attempt }
    | { kind: "already-started"; mayDispatch: false; attempt: Attempt }
    | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } | StaleOwner | StaleWorker {
    return this.tx("beginStart", () => {
      const found = this.attemptWithTask(args.attemptId);
      if (!found) return { kind: "not-found" };
      const { attempt, task } = found;
      if (!this.ownerMatchesTask(args.owner, task)) return { kind: "stale-owner", current: this.ownerEpoch(task.workstream, task.scope) };
      if (attempt.worker && sameWorker(attempt.worker, args.worker)) return { kind: "already-started", mayDispatch: false, attempt };
      if (attempt.state !== "queued") return { kind: "invalid-state", state: attempt.state };
      const cur = this.workerEpoch(task.workstream, args.worker.worker);
      if (!cur || !sameWorker(cur, args.worker)) return { kind: "stale-worker", current: cur };
      this.db.prepare("UPDATE attempts SET state='starting', worker=?, worker_session=?, worker_generation=?, updated_at=? WHERE attempt_id=?")
        .run(args.worker.worker, args.worker.session, args.worker.generation, this.now(), args.attemptId);
      return { kind: "started", mayDispatch: true, attempt: this.attemptRow(args.attemptId)! };
    });
  }
  markRunning(args: { attemptId: string; worker: WorkerFence }):
    | { kind: "running"; attempt: Attempt } | { kind: "fence-mismatch" } | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    return this.tx("markRunning", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (!a.worker || !sameWorker(a.worker, args.worker)) return { kind: "fence-mismatch" };
      if (a.state === "running") return { kind: "running", attempt: a };
      if (a.state !== "starting") return { kind: "invalid-state", state: a.state };
      this.db.prepare("UPDATE attempts SET state='running', updated_at=? WHERE attempt_id=?").run(this.now(), a.attemptId);
      return { kind: "running", attempt: this.attemptRow(a.attemptId)! };
    });
  }
  markUnknown(args: { attemptId: string; owner: OwnerFence; reason: string }):
    | { kind: "unknown"; attempt: Attempt } | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } | StaleOwner {
    text(args.reason, "reason");
    return this.tx("markUnknown", () => {
      const found = this.attemptWithTask(args.attemptId);
      if (!found) return { kind: "not-found" };
      const { attempt, task } = found;
      if (!this.ownerMatchesTask(args.owner, task)) return { kind: "stale-owner", current: this.ownerEpoch(task.workstream, task.scope) };
      if (attempt.state === "unknown") return { kind: "unknown", attempt };
      if (attempt.state !== "starting" && attempt.state !== "running") return { kind: "invalid-state", state: attempt.state };
      this.db.prepare("UPDATE attempts SET state='unknown', reason=?, updated_at=? WHERE attempt_id=?").run(args.reason, this.now(), attempt.attemptId);
      return { kind: "unknown", attempt: this.attemptRow(attempt.attemptId)! };
    });
  }
  // Manual decision that an unknown (or never-started) attempt is closed. Only
  // after this may a new attemptKey be queued for the task.
  abandonAttempt(args: { attemptId: string; owner: OwnerFence; reason: string }):
    | { kind: "abandoned"; duplicate: boolean; attempt: Attempt } | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } | StaleOwner {
    text(args.reason, "reason");
    return this.tx("abandonAttempt", () => {
      const found = this.attemptWithTask(args.attemptId);
      if (!found) return { kind: "not-found" };
      const { attempt, task } = found;
      if (!this.ownerMatchesTask(args.owner, task)) return { kind: "stale-owner", current: this.ownerEpoch(task.workstream, task.scope) };
      if (attempt.state === "abandoned") return { kind: "abandoned", duplicate: true, attempt };
      if (attempt.state !== "unknown" && attempt.state !== "queued") return { kind: "invalid-state", state: attempt.state };
      this.db.prepare("UPDATE attempts SET state='abandoned', reason=?, updated_at=? WHERE attempt_id=?").run(args.reason, this.now(), attempt.attemptId);
      return { kind: "abandoned", duplicate: false, attempt: this.attemptRow(attempt.attemptId)! };
    });
  }
  getAttempt(attemptId: string): Attempt | null { return this.attemptRow(attemptId); }
  listAttempts(taskId: string): Attempt[] {
    return this.db.prepare("SELECT attempt_id FROM attempts WHERE task_id=? ORDER BY number").all(taskId).map(r => this.attemptRow(String(q(r)!.attempt_id))!);
  }

  // ----- recovery ---------------------------------------------------------

  // Crash recovery. "starting" attempts (intent written, acknowledgement lost)
  // and "claimed" receipts (claim written, delivery ack lost) become unknown.
  // Running attempts stay running: the worker may still report.
  recover(): { attempts: string[]; receipts: string[] } {
    return this.tx("recover", () => {
      const t = this.now();
      const attempts = this.db.prepare("SELECT attempt_id FROM attempts WHERE state='starting'").all().map(r => String(q(r)!.attempt_id));
      this.db.prepare("UPDATE attempts SET state='unknown', reason='crash-recovery', updated_at=? WHERE state='starting'").run(t);
      const receipts = this.db.prepare("SELECT receipt_id FROM outbox WHERE state='claimed'").all().map(r => String(q(r)!.receipt_id));
      this.db.prepare("UPDATE outbox SET state='unknown', reason='crash-recovery' WHERE state='claimed'").run();
      return { attempts: [...attempts, ...this.reconcileGenerations()], receipts };
    });
  }
  private reconcileGenerations(): string[] {
    const sql = `FROM attempts a JOIN tasks t ON t.task_id=a.task_id
      JOIN epochs e ON e.kind='worker' AND e.workstream=t.workstream AND e.subject=a.worker
      WHERE a.state IN ('starting','running') AND e.generation > a.worker_generation`;
    const ids = this.db.prepare(`SELECT a.attempt_id ${sql}`).all().map(r => String(q(r)!.attempt_id));
    for (const attemptId of ids)
      this.db.prepare("UPDATE attempts SET state='unknown', reason='worker-session-changed', updated_at=? WHERE attempt_id=?").run(this.now(), attemptId);
    return ids;
  }

  // ----- outcomes ---------------------------------------------------------

  // One transaction: attempt state, result row and outbox receipt. The worker
  // fence must equal the fence bound at start (the session that actually ran
  // it), even if that session has since been replaced: that is how an unknown
  // attempt is recovered by evidence.
  recordOutcome(args: { attemptId: string; worker: WorkerFence; outcome: Outcome }):
    | { kind: "recorded"; attempt: Attempt; receipt: Receipt; recoveredFromUnknown: boolean }
    | { kind: "duplicate"; attempt: Attempt }
    | { kind: "conflict"; conflictId: string; conflict: "outcome-mismatch" }
    | { kind: "late"; conflictId: string; conflict: "late-outcome" }
    | { kind: "fence-mismatch" } | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    if (args.outcome.status !== "succeeded" && args.outcome.status !== "failed") throw new TypeError("invalid outcome status");
    const body = encode({ status: args.outcome.status, result: args.outcome.result });
    return this.tx("recordOutcome", () => {
      const found = this.attemptWithTask(args.attemptId);
      if (!found) return { kind: "not-found" };
      const { attempt, task } = found;
      if (!attempt.worker || !sameWorker(attempt.worker, args.worker)) return { kind: "fence-mismatch" };
      if (attempt.state === "queued") return { kind: "invalid-state", state: attempt.state };
      if (attempt.state === "abandoned") {
        return { kind: "late", conflictId: this.openConflict("late-outcome", task, attempt.attemptId, body), conflict: "late-outcome" };
      }
      if (attempt.outcome) {
        if (attempt.outcome.digest === body.digest) return { kind: "duplicate", attempt };
        return { kind: "conflict", conflictId: this.openConflict("outcome-mismatch", task, attempt.attemptId, body), conflict: "outcome-mismatch" };
      }
      const recoveredFromUnknown = attempt.state === "unknown";
      const receipt = this.writeOutcome(task, attempt, args.outcome, body.digest);
      return { kind: "recorded", attempt: this.attemptRow(attempt.attemptId)!, receipt, recoveredFromUnknown };
    });
  }

  private writeOutcome(task: Task, attempt: Attempt, outcome: Outcome, digest: string): Receipt {
    const revision = (attempt.outcome?.revision ?? 0) + 1;
    const kind = revision === 1 ? "attempt-result" : "attempt-corrected";
    const t = this.now();
    const resultJson = canonical(outcome.result);
    this.db.prepare("INSERT INTO results(attempt_id,status,digest,result,revision,recorded_at) VALUES(?,?,?,?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET status=excluded.status, digest=excluded.digest, result=excluded.result, revision=excluded.revision, recorded_at=excluded.recorded_at")
      .run(attempt.attemptId, outcome.status, digest, resultJson, revision, t);
    this.db.prepare("UPDATE attempts SET state=?, reason=?, updated_at=? WHERE attempt_id=?")
      .run(outcome.status, attempt.state === "unknown" || attempt.state === "abandoned" ? `outcome-after-${attempt.state}` : attempt.reason, t, attempt.attemptId);
    const receiptId = receiptIdFor(attempt.attemptId, kind, revision);
    const payload = canonical({ revision, status: outcome.status, digest, result: outcome.result });
    this.db.prepare("INSERT INTO outbox(receipt_id,workstream,scope,task_id,attempt_id,kind,state,claims,payload,created_at) VALUES(?,?,?,?,?,?,'pending',0,?,?)")
      .run(receiptId, task.workstream, task.scope, task.taskId, attempt.attemptId, kind, payload, t);
    return this.receiptRow(receiptId)!;
  }

  // ----- conflicts --------------------------------------------------------

  openConflicts(workstream: string, scope?: string): Conflict[] {
    const rows = scope === undefined
      ? this.db.prepare("SELECT * FROM conflicts WHERE workstream=? AND status='open' ORDER BY created_at, conflict_id").all(workstream)
      : this.db.prepare("SELECT * FROM conflicts WHERE workstream=? AND scope=? AND status='open' ORDER BY created_at, conflict_id").all(workstream, scope);
    return rows.map(r => conflictOf(q(r)!));
  }
  getConflict(conflictId: string): Conflict | null {
    const r = q(this.db.prepare("SELECT * FROM conflicts WHERE conflict_id=?").get(conflictId));
    return r ? conflictOf(r) : null;
  }
  // Manual decision by the current owner of the conflict's scope. Payload and
  // scope conflicts can only keep the recorded task. Adopting an outcome writes
  // a new result revision and a receipt in the same transaction.
  resolveConflict(args: { conflictId: string; owner: OwnerFence; decision: "keep-current" | "adopt-incoming" }):
    | { kind: "resolved"; receipt: Receipt | null } | { kind: "already-resolved"; resolution: string | null }
    | { kind: "blocked"; reason: "attempt-open" | "task-succeeded"; attempt: Attempt }
    | { kind: "invalid-decision" } | { kind: "not-found" } | StaleOwner {
    return this.tx("resolveConflict", () => {
      const c = this.getConflict(args.conflictId);
      if (!c) return { kind: "not-found" };
      if (args.owner.workstream !== c.workstream || args.owner.scope !== c.scope || !this.ownerCurrent(args.owner))
        return { kind: "stale-owner", current: this.ownerEpoch(c.workstream, c.scope) };
      if (c.status === "resolved") return { kind: "already-resolved", resolution: c.resolution };
      let receipt: Receipt | null = null;
      if (args.decision === "adopt-incoming") {
        if (c.kind === "payload-mismatch" || c.kind === "scope-mismatch" || !c.attemptId) return { kind: "invalid-decision" };
        const attempt = this.attemptRow(c.attemptId)!;
        const task = this.taskRow(c.taskId)!;
        const incoming = c.incoming as { status: "succeeded" | "failed"; result: Json };
        // Adopting a success must not create a second succeeded attempt or a success beside
        // an open attempt. The conflict stays open; the owner can keep the current state.
        if (incoming.status === "succeeded") {
          const others = this.listAttempts(task.taskId).filter(a => a.attemptId !== attempt.attemptId);
          const done = others.find(a => a.state === "succeeded");
          if (done) return { kind: "blocked", reason: "task-succeeded", attempt: done };
          const open = others.find(a => OPEN.includes(a.state));
          if (open) return { kind: "blocked", reason: "attempt-open", attempt: open };
        }
        const digest = sha(canonical({ status: incoming.status, result: incoming.result }));
        if (attempt.outcome?.digest !== digest) receipt = this.writeOutcome(task, attempt, incoming, digest);
      } else if (args.decision !== "keep-current") return { kind: "invalid-decision" };
      this.db.prepare("UPDATE conflicts SET status='resolved', resolution=?, resolved_at=? WHERE conflict_id=?").run(args.decision, this.now(), c.conflictId);
      return { kind: "resolved", receipt };
    });
  }
  private openConflict(kind: ConflictKind, task: Task, attemptId: string | null, incoming: { json: string; digest: string }): string {
    const conflictId = id("cfl", kind, task.taskId, attemptId ?? "", incoming.digest);
    this.db.prepare("INSERT OR IGNORE INTO conflicts(conflict_id,workstream,scope,task_id,attempt_id,kind,incoming,incoming_digest,status,created_at) VALUES(?,?,?,?,?,?,?,?,'open',?)")
      .run(conflictId, task.workstream, task.scope, task.taskId, attemptId, kind, incoming.json, incoming.digest, this.now());
    return conflictId;
  }

  // ----- outbox: durable delivery claim -----------------------------------

  // Only pending receipts. Claimed, unknown and delivered ones are not listed:
  // a claimed receipt may already be in flight.
  pendingReceipts(limit = 100): Receipt[] {
    return this.db.prepare("SELECT receipt_id FROM outbox WHERE state='pending' ORDER BY seq LIMIT ?").all(limit).map(r => this.receiptRow(String(q(r)!.receipt_id))!);
  }
  unknownReceipts(workstream: string, scope?: string): Receipt[] {
    const rows = scope === undefined
      ? this.db.prepare("SELECT receipt_id FROM outbox WHERE state='unknown' AND workstream=? ORDER BY seq").all(workstream)
      : this.db.prepare("SELECT receipt_id FROM outbox WHERE state='unknown' AND workstream=? AND scope=? ORDER BY seq").all(workstream, scope);
    return rows.map(r => this.receiptRow(String(q(r)!.receipt_id))!);
  }
  receipts(taskId: string): Receipt[] {
    return this.db.prepare("SELECT receipt_id FROM outbox WHERE task_id=? ORDER BY seq").all(taskId).map(r => this.receiptRow(String(q(r)!.receipt_id))!);
  }
  // Write the claim first, deliver second. mayDeliver is true only on the
  // pending -> claimed transition. A crash after the claim leaves the receipt
  // unknown, never pending.
  claimReceipt(args: { receiptId: string; owner: OwnerFence }):
    | { kind: "claimed"; mayDeliver: true; receipt: Receipt }
    | { kind: "not-claimable"; mayDeliver: false; state: ReceiptState; receipt: Receipt }
    | { kind: "not-found" } | StaleOwner {
    return this.tx("claimReceipt", () => {
      const r = this.receiptRow(args.receiptId);
      if (!r) return { kind: "not-found" };
      if (!this.ownerMatchesReceipt(args.owner, r)) return { kind: "stale-owner", current: this.ownerEpoch(r.workstream, r.scope) };
      if (r.state !== "pending") return { kind: "not-claimable", mayDeliver: false, state: r.state, receipt: r };
      this.db.prepare("UPDATE outbox SET state='claimed', claims=claims+1, claimed_at=? WHERE receipt_id=?").run(this.now(), r.receiptId);
      return { kind: "claimed", mayDeliver: true, receipt: this.receiptRow(r.receiptId)! };
    });
  }
  // Delivery acknowledged. Valid from claimed, or from unknown when evidence
  // shows it arrived. A pending receipt cannot be marked: claim it first.
  markReceiptDelivered(args: { receiptId: string; owner: OwnerFence }):
    | { kind: "delivered"; alreadyDelivered: boolean; receipt: Receipt } | { kind: "invalid-state"; state: ReceiptState } | { kind: "not-found" } | StaleOwner {
    return this.tx("markReceiptDelivered", () => {
      const r = this.receiptRow(args.receiptId);
      if (!r) return { kind: "not-found" };
      if (!this.ownerMatchesReceipt(args.owner, r)) return { kind: "stale-owner", current: this.ownerEpoch(r.workstream, r.scope) };
      if (r.state === "delivered") return { kind: "delivered", alreadyDelivered: true, receipt: r };
      if (r.state === "pending") return { kind: "invalid-state", state: r.state };
      this.db.prepare("UPDATE outbox SET state='delivered', reason=NULL, delivered_at=? WHERE receipt_id=?").run(this.now(), r.receiptId);
      return { kind: "delivered", alreadyDelivered: false, receipt: this.receiptRow(r.receiptId)! };
    });
  }
  markReceiptUnknown(args: { receiptId: string; owner: OwnerFence; reason: string }):
    | { kind: "unknown"; receipt: Receipt } | { kind: "invalid-state"; state: ReceiptState } | { kind: "not-found" } | StaleOwner {
    text(args.reason, "reason");
    return this.tx("markReceiptUnknown", () => {
      const r = this.receiptRow(args.receiptId);
      if (!r) return { kind: "not-found" };
      if (!this.ownerMatchesReceipt(args.owner, r)) return { kind: "stale-owner", current: this.ownerEpoch(r.workstream, r.scope) };
      if (r.state === "unknown") return { kind: "unknown", receipt: r };
      if (r.state !== "claimed") return { kind: "invalid-state", state: r.state };
      this.db.prepare("UPDATE outbox SET state='unknown', reason=? WHERE receipt_id=?").run(args.reason, r.receiptId);
      return { kind: "unknown", receipt: this.receiptRow(r.receiptId)! };
    });
  }
  // Manual decision for an unknown delivery. "not-delivered" makes the receipt
  // pending again, so a later claim may deliver it once more.
  resolveReceipt(args: { receiptId: string; owner: OwnerFence; resolution: "delivered" | "not-delivered" }):
    | { kind: "resolved"; receipt: Receipt } | { kind: "invalid-state"; state: ReceiptState } | { kind: "not-found" } | StaleOwner {
    return this.tx("resolveReceipt", () => {
      const r = this.receiptRow(args.receiptId);
      if (!r) return { kind: "not-found" };
      if (!this.ownerMatchesReceipt(args.owner, r)) return { kind: "stale-owner", current: this.ownerEpoch(r.workstream, r.scope) };
      if (r.state !== "unknown") return { kind: "invalid-state", state: r.state };
      if (args.resolution === "delivered") this.db.prepare("UPDATE outbox SET state='delivered', reason='manual-delivered', delivered_at=? WHERE receipt_id=?").run(this.now(), r.receiptId);
      else this.db.prepare("UPDATE outbox SET state='pending', reason='manual-not-delivered' WHERE receipt_id=?").run(r.receiptId);
      return { kind: "resolved", receipt: this.receiptRow(r.receiptId)! };
    });
  }

  // ----- internals --------------------------------------------------------

  private tx<T>(operation: string, fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.hooks.beforeCommit?.(operation);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
  }
  private ownerCurrent(f: OwnerFence): boolean {
    const cur = this.ownerEpoch(f.workstream, f.scope);
    return !!cur && cur.owner === f.owner && cur.generation === f.generation;
  }
  private ownerMatchesTask(f: OwnerFence, task: Task): boolean {
    return f.workstream === task.workstream && f.scope === task.scope && this.ownerCurrent(f);
  }
  private ownerMatchesReceipt(f: OwnerFence, r: Receipt): boolean {
    return f.workstream === r.workstream && f.scope === r.scope && this.ownerCurrent(f);
  }
  private taskRow(taskId: string): Task | null {
    const r = q(this.db.prepare("SELECT * FROM tasks WHERE task_id=?").get(taskId));
    if (!r) return null;
    return {
      taskId: String(r.task_id), workstream: String(r.workstream), scope: String(r.scope), idempotencyKey: String(r.idempotency_key),
      payload: JSON.parse(String(r.payload)) as Json, payloadDigest: String(r.payload_digest), owner: String(r.owner),
      ownerGeneration: Number(r.owner_generation), createdAt: Number(r.created_at),
    };
  }
  private attemptRow(attemptId: string): Attempt | null {
    const r = q(this.db.prepare("SELECT a.*, r.status AS r_status, r.digest AS r_digest, r.result AS r_result, r.revision AS r_revision FROM attempts a LEFT JOIN results r ON r.attempt_id=a.attempt_id WHERE a.attempt_id=?").get(attemptId));
    if (!r) return null;
    return {
      attemptId: String(r.attempt_id), taskId: String(r.task_id), attemptKey: String(r.attempt_key), number: Number(r.number),
      state: String(r.state) as AttemptState, reason: r.reason === null ? null : String(r.reason), ownerGeneration: Number(r.owner_generation),
      worker: r.worker === null ? null : { worker: String(r.worker), session: String(r.worker_session), generation: Number(r.worker_generation) },
      outcome: r.r_status === null ? null : {
        status: String(r.r_status) as "succeeded" | "failed", result: JSON.parse(String(r.r_result)) as Json,
        digest: String(r.r_digest), revision: Number(r.r_revision),
      },
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }
  private attemptWithTask(attemptId: string): { attempt: Attempt; task: Task } | null {
    const attempt = this.attemptRow(attemptId);
    return attempt ? { attempt, task: this.taskRow(attempt.taskId)! } : null;
  }
  private receiptRow(receiptId: string): Receipt | null {
    const r = q(this.db.prepare("SELECT * FROM outbox WHERE receipt_id=?").get(receiptId));
    if (!r) return null;
    return {
      seq: Number(r.seq), receiptId: String(r.receipt_id), workstream: String(r.workstream), scope: String(r.scope),
      taskId: String(r.task_id), attemptId: String(r.attempt_id), kind: String(r.kind) as Receipt["kind"],
      state: String(r.state) as ReceiptState, claims: Number(r.claims), reason: r.reason === null ? null : String(r.reason),
      payload: JSON.parse(String(r.payload)) as Receipt["payload"], createdAt: Number(r.created_at),
    };
  }
}

const sameWorker = (a: WorkerFence, b: WorkerFence) => a.worker === b.worker && a.session === b.session && a.generation === b.generation;

function conflictOf(r: Row): Conflict {
  return {
    conflictId: String(r.conflict_id), workstream: String(r.workstream), scope: String(r.scope), taskId: String(r.task_id),
    attemptId: r.attempt_id === null ? null : String(r.attempt_id), kind: String(r.kind) as ConflictKind,
    incoming: JSON.parse(String(r.incoming)) as Json, status: String(r.status) as "open" | "resolved",
    resolution: r.resolution === null ? null : String(r.resolution), createdAt: Number(r.created_at),
  };
}

// The file is private to this store: owner-only, a regular file, no links.
function privateFile(path: string): void {
  let st;
  try { st = lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    closeSync(openSync(path, "wx", 0o600));
    return;
  }
  if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.uid !== process.getuid?.()) throw new Error("Unsafe execution store file");
}

const SCHEMA = `
CREATE TABLE epochs(
  kind TEXT NOT NULL, workstream TEXT NOT NULL, subject TEXT NOT NULL, holder TEXT NOT NULL, generation INTEGER NOT NULL,
  PRIMARY KEY(kind, workstream, subject)
);
CREATE TABLE tasks(
  task_id TEXT PRIMARY KEY, workstream TEXT NOT NULL, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  payload TEXT NOT NULL, payload_digest TEXT NOT NULL, owner TEXT NOT NULL, owner_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL, UNIQUE(workstream, idempotency_key)
);
CREATE TABLE attempts(
  attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), attempt_key TEXT NOT NULL, number INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','starting','running','unknown','succeeded','failed','abandoned')),
  reason TEXT, owner_generation INTEGER NOT NULL, worker TEXT, worker_session TEXT, worker_generation INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(task_id, attempt_key), UNIQUE(task_id, number)
);
CREATE TABLE results(
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), status TEXT NOT NULL, digest TEXT NOT NULL,
  result TEXT NOT NULL, revision INTEGER NOT NULL, recorded_at INTEGER NOT NULL
);
CREATE TABLE outbox(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE, workstream TEXT NOT NULL, scope TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(task_id), attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id), kind TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','claimed','unknown','delivered')), claims INTEGER NOT NULL DEFAULT 0,
  reason TEXT, payload TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER, delivered_at INTEGER
);
CREATE TABLE conflicts(
  conflict_id TEXT PRIMARY KEY, workstream TEXT NOT NULL, scope TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(task_id),
  attempt_id TEXT, kind TEXT NOT NULL, incoming TEXT NOT NULL, incoming_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','resolved')), resolution TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER
);
PRAGMA user_version=1;
`;
