// Durable execution records. The host owns dispatch and delivery transports.
//
// It models tasks (deduplicated by workstream and idempotency key), attempts
// (queue, start, running, unknown, abandon, crash recovery) and the first
// result of an attempt. The first result is final. It is written in the same
// transaction as one pending outbox receipt for that result.
//
// Delivery claims are separate from immutable outbox contents. Only a new,
// committed claim permits an external send. The store never calls a service.
// The caller authenticates operator decisions and supplies current bindings.
//
// Single-writer assumption: one process owns the file. The constructor runs
// recover(), which treats every "starting" attempt as left over from a crash.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { completion, route, type Report } from "./resultRouting.ts";
import { DatabaseSync } from "node:sqlite";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const ROOT_SCOPE = "root";
// The combined scope must pass the same check as any scope given to submitTask.
export const ideaScope = (ideaId: string): string => scopeOf(`idea:${text(ideaId, "ideaId")}`);

export type AttemptState = "queued" | "starting" | "running" | "unknown" | "succeeded" | "failed" | "abandoned";
export type ResultStatus = "succeeded" | "failed";
export interface Outcome { status: ResultStatus; result: Json }
// The worker session that an attempt was started on.
export interface Placement {
  machine: string; pane: string; provider: "claude" | "codex" | "agy";
  accountKey: "primary" | "second" | null;
}
export interface Assignment extends Placement { generation: number }
export interface WorkerRef { worker: string; session: string; assignment?: Assignment }
export const LOCAL_PROTOCOL = "agent-manager-local-v1";


export interface Task {
  taskId: string; workstream: string; scope: string; idempotencyKey: string;
  payload: Json; payloadDigest: string; createdAt: number;
}
export interface AttemptResult { status: ResultStatus; result: Json; digest: string; recordedAt: number }
export interface Attempt {
  attemptId: string; taskId: string; attemptKey: string; number: number; state: AttemptState;
  reason: string | null; worker: WorkerRef | null; result: AttemptResult | null;
  createdAt: number; updatedAt: number;
}
// Created only together with the first result. Public state is derived from
// the active delivery claim. The v1 outbox row itself never changes.
export interface Receipt {
  seq: number; receiptId: string; workstream: string; scope: string; taskId: string; attemptId: string;
  kind: "attempt-result"; state: "pending" | "claimed" | "unknown" | "delivered";
  payload: { status: ResultStatus; digest: string; result: Json };
  createdAt: number;
}

export interface DeliveryTarget {
  workstream: string; scope: string; agent: string; generation: number;
}
export interface DeliveryClaim {
  claimId: number; receiptId: string; target: DeliveryTarget; claimedAt: number;
  state: "claimed" | "unknown" | "delivered" | "absent";
  updatedAt: number; evidence: string | null; resolutionEvidence: string | null;
}

export interface ExecutionStoreOptions {
  // Trusted, synchronous lookup of the currently linked owner. Missing or
  // ambiguous bindings must return null. No caller-provided actor strings.
  deliveryTarget?: (workstream: string, scope: string) => DeliveryTarget | null;
  now?: () => number;
  // Fault injection for tests: runs inside a transaction just before COMMIT.
  hooks?: { beforeCommit?: (operation: string) => void };
}

const SCHEMA_VERSION = 3;
const MAX_BYTES = 256 * 1024;
const OPEN_STATES: readonly AttemptState[] = ["queued", "starting", "running", "unknown"];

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
function placementOf(value: Placement): Placement {
  const { machine, pane, provider, accountKey } = value;
  if (!text(machine, "machine").trim() || !text(pane, "pane").trim() ||
      !["claude", "codex", "agy"].includes(provider) ||
      (provider === "codex" ? accountKey !== "primary" && accountKey !== "second" : accountKey !== null))
    throw new TypeError("invalid local placement");
  return { machine, pane, provider, accountKey };
}
function workerOf(value: unknown): WorkerRef {
  if (typeof value !== "object" || value === null) throw new TypeError("worker must be { worker, session }");
  const w = value as Record<string, unknown>;
  const ref: WorkerRef = { worker: text(w.worker, "worker"), session: text(w.session, "session") };
  if (w.assignment !== undefined) {
    const a = w.assignment as Assignment;
    const generation = a.generation;
    if (!Number.isSafeInteger(generation) || generation < 1) throw new TypeError("invalid assignment generation");
    ref.assignment = { ...placementOf(a), generation };
  }
  return ref;
}
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw new TypeError("JSON too deep");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("JSON numbers must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    // map() would skip holes and emit invalid JSON.
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new TypeError("JSON arrays must not be sparse");
      parts.push(canonical(value[i], depth + 1));
    }
    return `[${parts.join(",")}]`;
  }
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
export const receiptIdFor = (attemptId: string) => id("rcp", attemptId, "attempt-result");

type Row = Record<string, string | number | null>;
const q = (value: unknown) => value as Row | undefined;
const sameWorker = (a: WorkerRef, b: WorkerRef) => a.worker === b.worker && a.session === b.session &&
  a.assignment?.generation === b.assignment?.generation && a.assignment?.accountKey === b.assignment?.accountKey &&
  a.assignment?.machine === b.assignment?.machine && a.assignment?.pane === b.assignment?.pane &&
  a.assignment?.provider === b.assignment?.provider;

export class ExecutionStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly deliveryTarget: ExecutionStoreOptions["deliveryTarget"];
  private readonly hooks: NonNullable<ExecutionStoreOptions["hooks"]>;
  // Attempts that crash recovery moved to unknown when this store opened.
  readonly recovered: string[];

  constructor(path: string, options: ExecutionStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.hooks = options.hooks ?? {};
    this.deliveryTarget = options.deliveryTarget;
    if (path !== ":memory:") privateFile(path);
    this.db = new DatabaseSync(path);
    // Any failure after the open closes the handle before it reaches the caller.
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
      // Check the version before WAL is enabled, so a rejected file is not changed.
      const version = Number(q(this.db.prepare("PRAGMA user_version").get())?.user_version ?? 0);
      if (!Number.isInteger(version) || version < 0 || version > SCHEMA_VERSION) throw new Error("Unsupported execution store version");
      // Version 1 has no sender and sees every immutable outbox row as
      // pending. Version 2 makes older binaries reject a store with claims.
      const ddl = this.db.prepare("SELECT sql FROM sqlite_master WHERE name=? COLLATE NOCASE");
      const table = ddl.get("delivery_claims");
      const index = ddl.get("delivery_active");
      if (version >= 2 ? table?.sql !== CLAIM_TABLE || index?.sql !== CLAIM_INDEX : table || index)
        throw new Error("Unsupported execution store version or delivery schema");
      const assignments = ddl.get("assignments");
      if (version === 3 ? assignments?.sql !== ASSIGNMENT_SCHEMA : assignments)
        throw new Error("Unsupported execution store version or assignment schema");
      if (version > 0) this.db.prepare(`SELECT t.task_id, a.attempt_id, r.digest, o.receipt_id
        FROM tasks t JOIN attempts a USING(task_id) JOIN results r USING(attempt_id)
        JOIN outbox o USING(attempt_id) LIMIT 0`).all();
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      // Earlier readers cannot enforce account and assignment generations.
      const migration = version === 0 ? "createSchema" : version === 1 ? "deliverySchema" : "assignmentSchema";
      if (version < SCHEMA_VERSION) this.tx(migration, () => {
        if (version === 0) this.db.exec(SCHEMA);
        if (version < 2) this.db.exec(`${CLAIM_TABLE}; ${CLAIM_INDEX};`);
        this.db.exec(`${ASSIGNMENT_SCHEMA}; PRAGMA user_version=${SCHEMA_VERSION};`);
      });
      this.recovered = this.recover();
    } catch (error) {
      try { this.db.close(); } catch { /* keep the original error */ }
      throw error;
    }
  }

  close(): void { this.db.close(); }

  // ----- tasks ------------------------------------------------------------

  // Dedupe is by workstream and idempotency key alone. Reuse of a key with a
  // different scope or payload returns "mismatch" and writes nothing: the
  // stored task is kept as it is.
  submitTask(args: { workstream: string; scope: string; idempotencyKey: string; payload: Json }):
    | { kind: "created" | "duplicate"; task: Task }
    | { kind: "mismatch"; reason: "scope-mismatch" | "payload-mismatch"; task: Task } {
    const workstream = text(args.workstream, "workstream");
    const scope = scopeOf(args.scope);
    const idempotencyKey = text(args.idempotencyKey, "idempotencyKey");
    const body = encode(args.payload);
    return this.tx("submitTask", () => {
      const taskId = taskIdFor(workstream, idempotencyKey);
      const existing = this.taskRow(taskId);
      if (!existing) {
        this.db.prepare("INSERT INTO tasks(task_id,workstream,scope,idempotency_key,payload,payload_digest,created_at) VALUES(?,?,?,?,?,?,?)")
          .run(taskId, workstream, scope, idempotencyKey, body.json, body.digest, this.now());
        return { kind: "created", task: this.taskRow(taskId)! };
      }
      if (existing.scope !== scope) return { kind: "mismatch", reason: "scope-mismatch", task: existing };
      if (existing.payloadDigest !== body.digest) return { kind: "mismatch", reason: "payload-mismatch", task: existing };
      return { kind: "duplicate", task: existing };
    });
  }
  getTask(taskId: string): Task | null { return this.taskRow(taskId); }
  getTaskByKey(workstream: string, idempotencyKey: string): Task | null {
    return this.taskRow(taskIdFor(text(workstream, "workstream"), text(idempotencyKey, "idempotencyKey")));
  }

  /** The caller authenticates the request. The configured registry lookup
   * verifies that the linked owner is still current on submission and start. */
  submitLocalTask(owner: DeliveryTarget, key: string, request: Json) {
    const { workstream, scope, agent, generation } = owner;
    text(workstream, "workstream");
    scopeOf(scope);
    if (!text(agent, "agent").trim() || !Number.isSafeInteger(generation) || generation < 1)
      throw new TypeError("invalid assignment owner");
    const cur = this.deliveryTarget?.(workstream, scope);
    if (!cur || cur.workstream !== workstream || cur.scope !== scope || cur.agent !== agent || cur.generation !== generation)
      throw new Error("stale assignment owner");
    // One process owns this store. Admission and insertion are synchronous.
    // Keep a completed batch closed, but allow exact retries of prior keys.
    const mode = completion(request);
    if (typeof mode === "object" && !this.getTaskByKey(workstream, key)) {
      const members = this.batchMembers(owner, mode.batch);
      if (members.length >= mode.size || members.some(m => m.size !== mode.size))
        throw new Error("Closed or inconsistent result batch");
    }
    return this.submitTask({ workstream, scope, idempotencyKey: key,
      payload: { protocol: LOCAL_PROTOCOL, agent, generation, request } });
  }

  // Queue order does not depend on timestamps, which can repeat or move backwards.
  openAttempts(workstream: string): Attempt[] {
    return this.db.prepare(`SELECT a.attempt_id FROM attempts a JOIN tasks t USING(task_id)
      WHERE t.workstream=? AND a.state IN ('queued','starting','running','unknown') ORDER BY a.rowid`)
      .all(text(workstream, "workstream")).map(row => this.attemptRow(String(row.attempt_id))!);
  }

  latestAssignment(worker: string): Attempt | null {
    const row = this.db.prepare(`SELECT a.attempt_id FROM attempts a JOIN assignments s USING(attempt_id)
      WHERE a.worker=? ORDER BY s.generation DESC LIMIT 1`).get(text(worker, "worker"));
    return row ? this.attemptRow(String(row.attempt_id)) : null;
  }

  // ----- attempts ---------------------------------------------------------

  // At most one open attempt per task, and none after a success. An unknown
  // attempt stays open until a result arrives or abandonAttempt closes it.
  queueAttempt(args: { taskId: string; attemptKey: string }):
    | { kind: "queued" | "duplicate"; attempt: Attempt }
    | { kind: "blocked"; reason: "attempt-open" | "task-succeeded"; attempt: Attempt }
    | { kind: "not-found" } {
    const attemptKey = text(args.attemptKey, "attemptKey");
    return this.tx("queueAttempt", () => {
      const task = this.taskRow(args.taskId);
      if (!task) return { kind: "not-found" };
      const attemptId = attemptIdFor(task.taskId, attemptKey);
      const same = this.attemptRow(attemptId);
      if (same) return { kind: "duplicate", attempt: same };
      const all = this.listAttempts(task.taskId);
      const succeeded = all.find(a => a.state === "succeeded");
      if (succeeded) return { kind: "blocked", reason: "task-succeeded", attempt: succeeded };
      const open = all.find(a => OPEN_STATES.includes(a.state));
      if (open) return { kind: "blocked", reason: "attempt-open", attempt: open };
      const t = this.now();
      this.db.prepare("INSERT INTO attempts(attempt_id,task_id,attempt_key,number,state,created_at,updated_at) VALUES(?,?,?,?,'queued',?,?)")
        .run(attemptId, task.taskId, attemptKey, all.length + 1, t, t);
      return { kind: "queued", attempt: this.attemptRow(attemptId)! };
    });
  }

  // Durable intent, written before the caller sends anything. mayDispatch is
  // true exactly once per attempt. After a crash the attempt becomes unknown,
  // never queued again.
  beginStart(args: { attemptId: string; worker: WorkerRef; placement?: Placement }):
    | { kind: "stale-owner" | "worker-busy" }
    | { kind: "started"; mayDispatch: true; attempt: Attempt }
    | { kind: "already-started"; mayDispatch: false; attempt: Attempt }
    | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    const worker = workerOf(args.worker);
    const placement = args.placement === undefined ? undefined : placementOf(args.placement);
    return this.tx("beginStart", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (a.worker && sameWorker(a.worker, worker)) return { kind: "already-started", mayDispatch: false, attempt: a };
      if (a.state !== "queued") return { kind: "invalid-state", state: a.state };
      if (worker.assignment) throw new TypeError("the store assigns the generation");
      const task = this.taskRow(a.taskId)!;
      const payload = task.payload;
      const local = payload && typeof payload === "object" && !Array.isArray(payload) &&
        payload.protocol === LOCAL_PROTOCOL ? payload : null;
      if (Boolean(local) !== Boolean(placement)) throw new TypeError("local assignment requires a verified placement");
      if (local && placement) {
        const current = this.deliveryTarget?.(task.workstream, task.scope);
        if (!current || current.workstream !== task.workstream || current.scope !== task.scope ||
            current.agent !== local.agent || current.generation !== local.generation) return { kind: "stale-owner" };
      }
      // A missing pane in the current snapshot cannot release an uncertain start.
      // Include old unbound rows when checking a local start, and vice versa.
      const busy = this.db.prepare(`SELECT 1 FROM attempts a LEFT JOIN assignments s USING(attempt_id)
        WHERE a.state IN ('starting','running','unknown') AND (? OR s.generation IS NOT NULL) AND
        (a.worker=? OR (s.machine=? AND s.pane=?) OR
         (a.worker_session=? AND (s.generation IS NULL OR ? IS NULL OR
          (s.machine=? AND s.provider=? AND s.account_key IS ?)))) LIMIT 1`)
        .get(placement ? 1 : 0, worker.worker, placement?.machine ?? null, placement?.pane ?? null,
          worker.session, placement?.machine ?? null, placement?.machine ?? null, placement?.provider ?? null,
          placement?.accountKey ?? null);
      if (busy) return { kind: "worker-busy" };
      if (placement) {
        this.db.prepare("INSERT INTO assignments(attempt_id,machine,pane,provider,account_key) VALUES(?,?,?,?,?)")
          .run(a.attemptId, placement.machine, placement.pane, placement.provider, placement.accountKey);
      }
      this.db.prepare("UPDATE attempts SET state='starting', worker=?, worker_session=?, updated_at=? WHERE attempt_id=?")
        .run(worker.worker, worker.session, this.now(), a.attemptId);
      return { kind: "started", mayDispatch: true, attempt: this.attemptRow(a.attemptId)! };
    });
  }
  markRunning(args: { attemptId: string; worker: WorkerRef }):
    | { kind: "running"; attempt: Attempt } | { kind: "worker-mismatch" }
    | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    const worker = workerOf(args.worker);
    return this.tx("markRunning", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (!a.worker || !sameWorker(a.worker, worker)) return { kind: "worker-mismatch" };
      if (a.state === "running") return { kind: "running", attempt: a };
      if (a.state !== "starting") return { kind: "invalid-state", state: a.state };
      this.db.prepare("UPDATE attempts SET state='running', updated_at=? WHERE attempt_id=?").run(this.now(), a.attemptId);
      return { kind: "running", attempt: this.attemptRow(a.attemptId)! };
    });
  }
  // The caller lost track of a started attempt: it may or may not have run.
  markUnknown(args: { attemptId: string; reason: string }):
    | { kind: "unknown"; attempt: Attempt } | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    const reason = text(args.reason, "reason");
    return this.tx("markUnknown", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (a.state === "unknown") return { kind: "unknown", attempt: a };
      if (a.state !== "starting" && a.state !== "running") return { kind: "invalid-state", state: a.state };
      this.db.prepare("UPDATE attempts SET state='unknown', reason=?, updated_at=? WHERE attempt_id=?").run(reason, this.now(), a.attemptId);
      return { kind: "unknown", attempt: this.attemptRow(a.attemptId)! };
    });
  }
  // A decision that a queued or unknown attempt is closed. Only after this can
  // a new attemptKey be queued for the task. A later result is not recorded.
  abandonAttempt(args: { attemptId: string; reason: string }):
    | { kind: "abandoned"; duplicate: boolean; attempt: Attempt }
    | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    const reason = text(args.reason, "reason");
    return this.tx("abandonAttempt", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (a.state === "abandoned") return { kind: "abandoned", duplicate: true, attempt: a };
      if (a.state !== "queued" && a.state !== "unknown") return { kind: "invalid-state", state: a.state };
      this.db.prepare("UPDATE attempts SET state='abandoned', reason=?, updated_at=? WHERE attempt_id=?").run(reason, this.now(), a.attemptId);
      return { kind: "abandoned", duplicate: false, attempt: this.attemptRow(a.attemptId)! };
    });
  }
  getAttempt(attemptId: string): Attempt | null { return this.attemptRow(attemptId); }
  listAttempts(taskId: string): Attempt[] {
    return this.db.prepare("SELECT attempt_id FROM attempts WHERE task_id=? ORDER BY number").all(taskId)
      .map(r => this.attemptRow(String(q(r)!.attempt_id))!);
  }

  // Crash recovery. A "starting" attempt has its intent written but no
  // acknowledgement, so it becomes unknown. Running attempts stay running:
  // the worker may still report. This also fences all outstanding delivery
  // claims. Never open a second writer or invoke recover during a live send.
  recover(): string[] {
    return this.tx("recover", () => {
      const ids = this.db.prepare("SELECT attempt_id FROM attempts WHERE state='starting' ORDER BY attempt_id").all().map(r => String(q(r)!.attempt_id));
      this.db.prepare("UPDATE attempts SET state='unknown', reason='crash-recovery', updated_at=? WHERE state='starting'").run(this.now());
      this.db.prepare("UPDATE delivery_claims SET state='unknown', updated_at=?, evidence='crash-recovery' WHERE state='claimed'")
        .run(this.now());
      return ids;
    });
  }

  // ----- results ----------------------------------------------------------

  // The first result is final. One transaction writes the result row, the
  // attempt state and one pending receipt; if any write fails, none persists.
  // The worker must be the session bound at start. An unknown attempt accepts
  // its first result as evidence. Every other case writes nothing.
  recordResult(args: { attemptId: string; worker: WorkerRef; outcome: Outcome }):
    | { kind: "recorded"; attempt: Attempt; receipt: Receipt; afterUnknown: boolean }
    | { kind: "duplicate"; attempt: Attempt; receipt: Receipt }
    | { kind: "result-mismatch"; attempt: Attempt }
    | { kind: "late"; attempt: Attempt }
    | { kind: "worker-mismatch" } | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    const worker = workerOf(args.worker);
    const status = args.outcome?.status;
    if (status !== "succeeded" && status !== "failed") throw new TypeError("outcome status must be succeeded or failed");
    const result = encode(args.outcome.result);
    const digest = sha(status, result.json);
    return this.tx("recordResult", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (!a.worker || !sameWorker(a.worker, worker)) return { kind: "worker-mismatch" };
      if (a.result) {
        if (a.result.digest !== digest) return { kind: "result-mismatch", attempt: a };
        return { kind: "duplicate", attempt: a, receipt: this.receiptRow(receiptIdFor(a.attemptId))! };
      }
      if (a.state === "abandoned") return { kind: "late", attempt: a };
      if (a.state !== "starting" && a.state !== "running" && a.state !== "unknown") return { kind: "invalid-state", state: a.state };
      return this.writeOutcome(a, status, result, digest);
    });
  }

  // A scheduler refusal is never a worker reply. It is possible only before
  // beginStart, for the authenticated follow-up of a recorded secondary job.
  refuseContinuation(id: string, owner: DeliveryTarget, prior: string): boolean {
    return this.tx("refuseContinuation", () => {
      const a = this.attemptRow(id);
      if (!a || a.state !== "queued" || a.worker || a.result) return false;
      const task = this.taskRow(a.taskId)!;
      const current = this.deliveryTarget?.(task.workstream, task.scope);
      const matches = (t: Task) => {
        const body = t.payload;
        return t.workstream === owner.workstream && t.scope === owner.scope && body &&
          typeof body === "object" && !Array.isArray(body) && body.protocol === LOCAL_PROTOCOL &&
          body.agent === owner.agent && body.generation === owner.generation;
      };
      const source = this.attemptRow(prior);
      if (!current || current.workstream !== owner.workstream || current.scope !== owner.scope ||
          current.generation !== owner.generation || current.agent !== owner.agent || !matches(task) ||
          source?.worker?.assignment?.accountKey !== "second" || !source.result ||
          !matches(this.taskRow(source.taskId)!)) return false;
      const linked = this.db.prepare("SELECT json_extract(payload,'$.request.request.followUp') AS prior FROM tasks WHERE task_id=?")
        .get(task.taskId);
      if (linked?.prior !== prior) return false;
      const result = encode("The original secondary Codex session, account or quota could not be verified. No brief was sent. Should this task wait or be handled separately? Do not start fresh automatically.");
      this.writeOutcome(a, "failed", result, sha("failed", result.json));
      return true;
    });
  }

  private writeOutcome(a: Attempt, status: ResultStatus, result: ReturnType<typeof encode>, digest: string) {
    const task = this.taskRow(a.taskId)!;
    const t = this.now();
    this.db.prepare("INSERT INTO results(attempt_id,status,digest,result,recorded_at) VALUES(?,?,?,?,?)")
      .run(a.attemptId, status, digest, result.json, t);
    this.db.prepare("UPDATE attempts SET state=?, reason=?, updated_at=? WHERE attempt_id=?")
      .run(status, a.state === "unknown" ? "result-after-unknown" : a.reason, t, a.attemptId);
    const receiptId = receiptIdFor(a.attemptId);
    // Keys in canonical order. result.json is already canonical, so wrapping it adds no depth check.
    const payload = `{"digest":${JSON.stringify(digest)},"result":${result.json},"status":${JSON.stringify(status)}}`;
    this.db.prepare("INSERT INTO outbox(receipt_id,workstream,scope,task_id,attempt_id,kind,state,payload,created_at) VALUES(?,?,?,?,?,'attempt-result','pending',?,?)")
      .run(receiptId, task.workstream, task.scope, task.taskId, a.attemptId, payload, t);
    return { kind: "recorded" as const, attempt: this.attemptRow(a.attemptId)!, receipt: this.receiptRow(receiptId)!, afterUnknown: a.state === "unknown" };
  }

  // ----- delivery ---------------------------------------------------------

  private localRoute(receipt: Receipt) {
    const task = this.taskRow(receipt.taskId)!;
    const body = task.payload;
    return body && typeof body === "object" && !Array.isArray(body) && body.protocol === LOCAL_PROTOCOL
      ? route(task) : undefined;
  }

  // Match the original owner generation for membership, including cancelled
  // members and inserts interrupted before queueAttempt. Delivery itself uses
  // the currently confirmed owner, who may have replaced the original.
  private batchMembers(owner: DeliveryTarget, batch: string) {
    return this.db.prepare(`SELECT t.task_id, json_extract(t.payload,'$.request.completion.size') AS size
      FROM tasks t WHERE t.workstream=? AND t.scope=? AND json_extract(t.payload,'$.protocol')=?
      AND json_extract(t.payload,'$.agent')=? AND json_extract(t.payload,'$.generation')=?
      AND json_extract(t.payload,'$.request.completion.batch')=? ORDER BY t.rowid`)
      .all(owner.workstream, owner.scope, LOCAL_PROTOCOL, owner.agent, owner.generation, batch)
      .map(r => ({ taskId: String(r.task_id), size: r.size }));
  }

  // Query by workstream, skipping quiet successes before loading any results.
  // The unfiltered pendingReceipts() remains available for auditing the outbox.
  localCandidates(workstream: string) {
    // Only one candidate per complete batch. An operator may be reconciling
    // individual claims, so repeat the membership check inside claimReport.
    return this.db.prepare(`WITH local AS (
      SELECT t.scope, json_extract(t.payload,'$.agent') AS owner,
        json_extract(t.payload,'$.generation') AS generation,
        json_extract(t.payload,'$.request.completion') AS mode,
        json_extract(t.payload,'$.request.completion.batch') AS batch,
        json_extract(t.payload,'$.request.completion.size') AS size,
        a.state, o.seq, c.claim_id,
        CASE WHEN a.worker IS NULL AND a.state='failed' THEN 1 ELSE 0 END AS refused
      FROM tasks t LEFT JOIN attempts a USING(task_id) LEFT JOIN outbox o USING(attempt_id)
      LEFT JOIN delivery_claims c ON c.receipt_id=o.receipt_id AND c.state!='absent'
      WHERE t.workstream=? AND json_extract(t.payload,'$.protocol')=?
    ), candidates AS (
      SELECT seq FROM local WHERE claim_id IS NULL AND seq IS NOT NULL AND
        (refused=1 OR mode='individual' OR (mode='record-only' AND state='failed'))
      UNION ALL
      SELECT MIN(CASE WHEN refused=0 THEN seq END) FROM local WHERE batch IS NOT NULL GROUP BY scope,owner,generation,batch
      HAVING COUNT(*)=MIN(size) AND COUNT(CASE WHEN refused=0 THEN claim_id END)=0
        AND COUNT(seq)+SUM(CASE WHEN state='abandoned' THEN 1 ELSE 0 END)=COUNT(*)
    )
    SELECT receipt_id,scope FROM outbox JOIN candidates USING(seq) ORDER BY seq`)
      .all(text(workstream, "workstream"), LOCAL_PROTOCOL)
      .map(r => ({ receiptId: String(r.receipt_id), scope: String(r.scope) }));
  }

  claimReport(receiptId: string, target: DeliveryTarget): { report: Report; claims: DeliveryClaim[] } | null {
    const { workstream, scope, agent, generation } = target;
    if (!text(agent, "agent").trim() || !Number.isSafeInteger(generation) || generation < 1)
      throw new TypeError("invalid delivery target");
    return this.tx("claimReport", () => {
      const first = this.receiptRow(text(receiptId, "receiptId"));
      if (!first || first.state !== "pending" || first.workstream !== workstream || first.scope !== scope) return null;
      const source = this.localRoute(first);
      if (!source || (source.mode === "record-only" && first.payload.status !== "failed")) return null;
      const report: Report = { batch: null, cancelled: [], abandonedAfterStart: [], results: [] };
      // Refusals need an immediate owner decision even in an incomplete
      // batch. The eventual group lists the unstarted member as cancelled.
      const refusal = first.payload.status === "failed" && this.attemptRow(first.attemptId)?.worker === null;
      if (!refusal && typeof source.mode === "object") {
        const { batch, size } = source.mode;
        const members = this.batchMembers({ workstream, scope, agent: source.agent, generation: source.generation }, batch);
        if (members.length !== size) return null;
        report.batch = batch;
        for (const member of members) {
          if (member.size !== size) return null;
          const attempts = this.listAttempts(member.taskId);
          const a = attempts[0];
          // Local v1 creates one initial attempt. Never choose between retries.
          if (attempts.length !== 1 || !a) return null;
          if (a.state === "abandoned" || (!a.worker && a.state === "failed")) {
            (a.worker ? report.abandonedAfterStart : report.cancelled).push(a.attemptId);
            continue;
          }
          const receipt = this.receiptRow(receiptIdFor(a.attemptId));
          if (!receipt || receipt.state !== "pending" || receipt.workstream !== workstream || receipt.scope !== scope)
            return null;
          report.results.push(receipt);
        }
        if (!report.results.some(r => r.receiptId === first.receiptId)) return null;
      } else report.results.push(first);
      const current = this.deliveryTarget?.(workstream, scope);
      if (!current || current.agent !== agent || current.generation !== generation ||
          current.workstream !== workstream || current.scope !== scope) return null;
      const at = this.now();
      const insert = this.db.prepare(`INSERT INTO delivery_claims
        (receipt_id,agent,generation,state,claimed_at,updated_at) VALUES(?,?,?,'claimed',?,?)`);
      const claims = report.results.map(r => {
        const row = insert.run(r.receiptId, agent, generation, at, at);
        r.state = "claimed";
        return this.claimRow(r.receiptId, Number(row.lastInsertRowid))!;
      });
      return { report, claims };
    });
  }

  finishReport(claims: DeliveryClaim[], accepted: boolean) {
    const state = accepted === true ? "delivered" : "unknown";
    return this.tx("finishReport", () => {
      const update = this.db.prepare(`UPDATE delivery_claims SET state=?, evidence=?, updated_at=?
        WHERE receipt_id=? AND claim_id=? AND state='claimed'`);
      for (const claim of claims) {
        const row = update.run(state, state === "delivered" ? "transport-accepted" : "unconfirmed",
          this.now(), claim.receiptId, claim.claimId);
        if (!row.changes) throw new Error("stale report claim");
      }
    });
  }

  // The transaction returns before the caller can send anything. Receipt IDs
  // are stable across retries. A claim ID is unique to one send opportunity.
  claimReceipt(receiptId: string, target: DeliveryTarget):
    | { kind: "claimed"; claim: DeliveryClaim; receipt: Receipt }
    | { kind: "unavailable" } {
    const id = text(receiptId, "receiptId");
    const { workstream, scope, agent, generation } = target;
    text(workstream, "workstream");
    scopeOf(scope);
    if (!text(agent, "agent").trim() || !Number.isSafeInteger(generation) || generation < 1)
      throw new TypeError("invalid delivery target");
    return this.tx("claimReceipt", () => {
      const receipt = this.receiptRow(id);
      if (!receipt || receipt.state !== "pending" || receipt.workstream !== workstream || receipt.scope !== scope)
        return { kind: "unavailable" };
      if (this.localRoute(receipt)) return { kind: "unavailable" };
      const current = this.deliveryTarget?.(workstream, scope);
      if (!current || current.agent !== agent || current.generation !== generation ||
          current.workstream !== workstream || current.scope !== scope) return { kind: "unavailable" };
      const at = this.now();
      const insert = this.db.prepare(`INSERT INTO delivery_claims
        (receipt_id,agent,generation,state,claimed_at,updated_at) VALUES(?,?,?,'claimed',?,?)`)
        .run(id, agent, generation, at, at);
      const claim = this.claimRow(id, Number(insert.lastInsertRowid))!;
      return { kind: "claimed", claim, receipt: { ...receipt, state: "claimed" } };
    });
  }

  // A lost acknowledgment and a known failure both require reconciliation.
  // Never turn an exception, timeout or unrecognized reply into a retry.
  finishDelivery(receiptId: string, claimId: number, outcome: "delivered" | "unknown", evidence: string) {
    if (outcome !== "delivered" && outcome !== "unknown") throw new TypeError("invalid delivery outcome");
    return this.transitionDelivery(receiptId, claimId, "claimed", outcome, evidence);
  }

  // Internal operator boundary. The caller has verified evidence of receipt
  // or definitive absence, including that no send can still complete.
  resolveDelivery(receiptId: string, claimId: number, resolution: "delivered" | "absent", evidence: string) {
    if (resolution !== "delivered" && resolution !== "absent") throw new TypeError("invalid delivery resolution");
    return this.transitionDelivery(receiptId, claimId, "unknown", resolution, evidence);
  }

  private transitionDelivery(receiptId: string, claimId: number, from: "claimed" | "unknown",
                             to: "delivered" | "unknown" | "absent", evidence: string): DeliveryClaim | null {
    text(receiptId, "receiptId");
    if (!Number.isSafeInteger(claimId) || claimId < 1 || !text(evidence, "evidence").trim())
      throw new TypeError("invalid delivery evidence");
    return this.tx(from === "claimed" ? "finishDelivery" : "resolveDelivery", () => {
      const column = from === "claimed" ? "evidence" : "resolution_evidence";
      const updated = this.db.prepare(`UPDATE delivery_claims SET state=?, ${column}=?, updated_at=?
        WHERE receipt_id=? AND claim_id=? AND state=?`).run(to, evidence, this.now(), receiptId, claimId, from);
      return updated.changes ? this.claimRow(receiptId, claimId) : null;
    });
  }

  // On-demand snapshot, never run on the polling path. Count local receipts,
  // not sends (one batch send can acknowledge several results). Only the
  // unique active claim sets the outcome. An absence is proof of no send
  // for that claim, not a duplicate or a second result.
  localDeliveryMetrics(workstream: string) {
    const rows = this.db.prepare(`SELECT o.created_at, r.status, c.state, c.claimed_at, c.updated_at,
        c.resolution_evidence IS NOT NULL AS reconciled,
        json_extract(t.payload,'$.request.completion')='record-only' AS quiet
      FROM outbox o JOIN tasks t USING(task_id) JOIN results r USING(attempt_id)
      LEFT JOIN delivery_claims c ON c.receipt_id=o.receipt_id AND c.state!='absent'
      WHERE o.workstream=? AND json_extract(t.payload,'$.protocol')=?`)
      .all(text(workstream, "workstream"), LOCAL_PROTOCOL);
    const counts = { receipts: rows.length, suppressed: 0, pending: 0, claimed: 0, unknown: 0, delivered: 0 };
    const ms: number[] = [];
    let reconciled = 0, invalidClock = 0;
    for (const row of rows) {
      switch (row.state) {
        case null:
          if (row.quiet && row.status === "succeeded") counts.suppressed++;
          else counts.pending++;
          break;
        case "claimed": counts.claimed++; break;
        case "unknown": counts.unknown++; break;
        case "delivered": {
          counts.delivered++;
          // Resolution time is not transport acknowledgment time.
          if (row.reconciled) { reconciled++; break; }
          const start = Number(row.created_at), claim = Number(row.claimed_at), end = Number(row.updated_at);
          if (![start, claim, end].every(Number.isSafeInteger) || start < 0 || claim < start || end < claim)
            invalidClock++;
          else ms.push(end - start);
          break;
        }
        default: throw new Error("Unexpected delivery claim");
      }
    }
    ms.sort((a,b) => a-b);
    const n = ms.length;
    return { ...counts, reconciled, invalidClock, acknowledgedLatencyMs: {
      samples: n,
      median: n ? (ms[Math.floor((n-1)/2)]! + ms[Math.floor(n/2)]!) / 2 : null,
      p90: n ? ms[Math.ceil(.9*n)-1]! : null,
    } };
  }

  deliveryHistory(receiptId: string): DeliveryClaim[] {
    return this.db.prepare("SELECT claim_id FROM delivery_claims WHERE receipt_id=? ORDER BY claim_id")
      .all(text(receiptId, "receiptId")).map(r => this.claimRow(receiptId, Number(r.claim_id))!);
  }

  unknownDeliveries(): DeliveryClaim[] {
    return this.db.prepare("SELECT receipt_id,claim_id FROM delivery_claims WHERE state='unknown' ORDER BY claim_id")
      .all().map(r => this.claimRow(String(r.receipt_id), Number(r.claim_id))!);
  }

  private claimRow(receiptId: string, claimId: number): DeliveryClaim | null {
    const r = this.db.prepare(`SELECT c.*, o.workstream, o.scope FROM delivery_claims c
      JOIN outbox o ON c.receipt_id=o.receipt_id WHERE c.receipt_id=? AND c.claim_id=?`).get(receiptId, claimId);
    if (!r) return null;
    return {
      receiptId, claimId, state: r.state as DeliveryClaim["state"],
      target: { workstream: String(r.workstream), scope: String(r.scope), agent: String(r.agent), generation: Number(r.generation) },
      claimedAt: Number(r.claimed_at), updatedAt: Number(r.updated_at),
      evidence: r.evidence === null ? null : String(r.evidence),
      resolutionEvidence: r.resolution_evidence === null ? null : String(r.resolution_evidence),
    };
  }

  pendingReceipts(limit = 100): Receipt[] {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    return this.db.prepare(`SELECT receipt_id FROM outbox o WHERE NOT EXISTS
      (SELECT 1 FROM delivery_claims c WHERE c.receipt_id=o.receipt_id AND c.state!='absent') ORDER BY seq LIMIT ?`).all(limit)
      .map(r => this.receiptRow(String(q(r)!.receipt_id))!);
  }
  receipts(taskId: string): Receipt[] {
    return this.db.prepare("SELECT receipt_id FROM outbox WHERE task_id=? ORDER BY seq").all(taskId)
      .map(r => this.receiptRow(String(q(r)!.receipt_id))!);
  }

  // ----- internals --------------------------------------------------------

  private tx<T>(operation: string, fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.hooks.beforeCommit?.(operation);
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
  }
  private taskRow(taskId: string): Task | null {
    const r = q(this.db.prepare("SELECT * FROM tasks WHERE task_id=?").get(taskId));
    if (!r) return null;
    return {
      taskId: String(r.task_id), workstream: String(r.workstream), scope: String(r.scope), idempotencyKey: String(r.idempotency_key),
      payload: JSON.parse(String(r.payload)) as Json, payloadDigest: String(r.payload_digest), createdAt: Number(r.created_at),
    };
  }
  private attemptRow(attemptId: string): Attempt | null {
    const r = q(this.db.prepare(`SELECT a.*, r.status AS r_status, r.digest AS r_digest, r.result AS r_result, r.recorded_at AS r_at,
      s.generation, s.machine, s.pane, s.provider, s.account_key
      FROM attempts a LEFT JOIN results r USING(attempt_id) LEFT JOIN assignments s USING(attempt_id)
      WHERE a.attempt_id=?`).get(attemptId));
    if (!r) return null;
    return {
      attemptId: String(r.attempt_id), taskId: String(r.task_id), attemptKey: String(r.attempt_key), number: Number(r.number),
      state: String(r.state) as AttemptState, reason: r.reason === null ? null : String(r.reason),
      worker: r.worker === null ? null : workerOf({ worker: r.worker, session: r.worker_session,
        assignment: r.generation === null ? undefined : { generation: r.generation, machine: r.machine, pane: r.pane,
          provider: r.provider, accountKey: r.account_key } }),
      result: r.r_status === null ? null : {
        status: String(r.r_status) as ResultStatus, result: JSON.parse(String(r.r_result)) as Json,
        digest: String(r.r_digest), recordedAt: Number(r.r_at),
      },
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }
  private receiptRow(receiptId: string): Receipt | null {
    const r = q(this.db.prepare(`SELECT o.*, COALESCE(c.state, o.state) AS delivery_state FROM outbox o
      LEFT JOIN delivery_claims c ON c.receipt_id=o.receipt_id AND c.state!='absent' WHERE o.receipt_id=?`).get(receiptId));
    if (!r) return null;
    return {
      seq: Number(r.seq), receiptId: String(r.receipt_id), workstream: String(r.workstream), scope: String(r.scope),
      taskId: String(r.task_id), attemptId: String(r.attempt_id), kind: "attempt-result", state: r.delivery_state as Receipt["state"],
      payload: JSON.parse(String(r.payload)) as Receipt["payload"], createdAt: Number(r.created_at),
    };
  }
}

// The file and any SQLite sidecar that already exists are private to this
// store: owner-only, a regular file, no links. SQLite creates missing sidecars
// with the main file's mode.
function privateFile(path: string): void {
  for (const suffix of ["-journal", "-wal", "-shm"]) checkPrivate(path + suffix);
  if (!checkPrivate(path)) closeSync(openSync(path, "wx", 0o600));
}
// False when the path does not exist; throws when it exists and is unsafe.
function checkPrivate(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.uid !== process.getuid?.()) throw new Error("Unsafe execution store file");
  return true;
}

// results: one row per attempt, never updated or deleted.
// outbox: one receipt per attempt; this version writes "pending" only.
const SCHEMA = `
CREATE TABLE tasks(
  task_id TEXT PRIMARY KEY, workstream TEXT NOT NULL, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  payload TEXT NOT NULL, payload_digest TEXT NOT NULL, created_at INTEGER NOT NULL,
  UNIQUE(workstream, idempotency_key)
);
CREATE TABLE attempts(
  attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id), attempt_key TEXT NOT NULL, number INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','starting','running','unknown','succeeded','failed','abandoned')),
  reason TEXT, worker TEXT, worker_session TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE(task_id, attempt_key), UNIQUE(task_id, number)
);
CREATE TABLE results(
  attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
  status TEXT NOT NULL CHECK(status IN ('succeeded','failed')), digest TEXT NOT NULL,
  result TEXT NOT NULL, recorded_at INTEGER NOT NULL
);
CREATE TRIGGER results_no_update BEFORE UPDATE ON results BEGIN SELECT RAISE(ABORT, 'results are immutable'); END;
CREATE TRIGGER results_no_delete BEFORE DELETE ON results BEGIN SELECT RAISE(ABORT, 'results are immutable'); END;
CREATE TABLE outbox(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, receipt_id TEXT NOT NULL UNIQUE, workstream TEXT NOT NULL, scope TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(task_id), attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id),
  kind TEXT NOT NULL CHECK(kind='attempt-result'), state TEXT NOT NULL CHECK(state='pending'),
  payload TEXT NOT NULL, created_at INTEGER NOT NULL
);
`;


// Keep settled claims as evidence. A verified absence is the only state
// that permits a new claim for this same immutable outbox receipt.
const CLAIM_TABLE = `CREATE TABLE delivery_claims(
  claim_id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id TEXT NOT NULL REFERENCES outbox(receipt_id),
  agent TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>0),
  state TEXT NOT NULL CHECK(state IN ('claimed','unknown','delivered','absent')),
  claimed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, evidence TEXT, resolution_evidence TEXT
)`;
const CLAIM_INDEX = `CREATE UNIQUE INDEX delivery_active ON delivery_claims(receipt_id) WHERE state!='absent'`;

// Only placement metadata. The state transition on attempts remains the
// sole start record. Both writes commit together before a task prompt.
const ASSIGNMENT_SCHEMA = `CREATE TABLE assignments(
  generation INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id),
  machine TEXT NOT NULL, pane TEXT NOT NULL, provider TEXT NOT NULL, account_key TEXT
)`;
