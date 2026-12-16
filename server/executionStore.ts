// Standalone, durable execution records. Nothing imports this file yet.
//
// It models tasks (deduplicated by workstream and idempotency key), attempts
// (queue, start, running, unknown, abandon, crash recovery) and the first
// result of an attempt. The first result is final. It is written in the same
// transaction as one pending outbox receipt for that result.
//
// Not in this file: owner or worker claims, receipt delivery, delivery claims
// and their recovery, conflict records or their resolution, and any wiring to
// the server. The store never calls a service.
//
// Single-writer assumption: one process owns the file. The constructor runs
// recover(), which treats every "starting" attempt as left over from a crash.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const ROOT_SCOPE = "root";
// The combined scope must pass the same check as any scope given to submitTask.
export const ideaScope = (ideaId: string): string => scopeOf(`idea:${text(ideaId, "ideaId")}`);

export type AttemptState = "queued" | "starting" | "running" | "unknown" | "succeeded" | "failed" | "abandoned";
export type ResultStatus = "succeeded" | "failed";
export interface Outcome { status: ResultStatus; result: Json }
// The worker session that an attempt was started on.
export interface WorkerRef { worker: string; session: string }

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
// Created only together with the first result. Delivery is out of scope, so
// every receipt in this version stays pending.
export interface Receipt {
  seq: number; receiptId: string; workstream: string; scope: string; taskId: string; attemptId: string;
  kind: "attempt-result"; state: "pending";
  payload: { status: ResultStatus; digest: string; result: Json };
  createdAt: number;
}

export interface ExecutionStoreOptions {
  now?: () => number;
  // Fault injection for tests: runs inside a transaction just before COMMIT.
  hooks?: { beforeCommit?: (operation: string) => void };
}

const SCHEMA_VERSION = 1;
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
function workerOf(value: unknown): WorkerRef {
  if (typeof value !== "object" || value === null) throw new TypeError("worker must be { worker, session }");
  const w = value as Record<string, unknown>;
  return { worker: text(w.worker, "worker"), session: text(w.session, "session") };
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
const sameWorker = (a: WorkerRef, b: WorkerRef) => a.worker === b.worker && a.session === b.session;

export class ExecutionStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly hooks: NonNullable<ExecutionStoreOptions["hooks"]>;
  // Attempts that crash recovery moved to unknown when this store opened.
  readonly recovered: string[];

  constructor(path: string, options: ExecutionStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.hooks = options.hooks ?? {};
    if (path !== ":memory:") privateFile(path);
    this.db = new DatabaseSync(path);
    // Any failure after the open closes the handle before it reaches the caller.
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
      // Check the version before WAL is enabled, so a rejected file is not changed.
      const version = Number(q(this.db.prepare("PRAGMA user_version").get())?.user_version ?? 0);
      if (!Number.isInteger(version) || version < 0 || version > SCHEMA_VERSION) throw new Error("Unsupported execution store version");
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
      if (version === 0) this.tx("createSchema", () => this.db.exec(SCHEMA));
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
  beginStart(args: { attemptId: string; worker: WorkerRef }):
    | { kind: "started"; mayDispatch: true; attempt: Attempt }
    | { kind: "already-started"; mayDispatch: false; attempt: Attempt }
    | { kind: "invalid-state"; state: AttemptState } | { kind: "not-found" } {
    const worker = workerOf(args.worker);
    return this.tx("beginStart", () => {
      const a = this.attemptRow(args.attemptId);
      if (!a) return { kind: "not-found" };
      if (a.worker && sameWorker(a.worker, worker)) return { kind: "already-started", mayDispatch: false, attempt: a };
      if (a.state !== "queued") return { kind: "invalid-state", state: a.state };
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
  // the worker may still report.
  recover(): string[] {
    return this.tx("recover", () => {
      const ids = this.db.prepare("SELECT attempt_id FROM attempts WHERE state='starting' ORDER BY attempt_id").all().map(r => String(q(r)!.attempt_id));
      this.db.prepare("UPDATE attempts SET state='unknown', reason='crash-recovery', updated_at=? WHERE state='starting'").run(this.now());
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
      return { kind: "recorded", attempt: this.attemptRow(a.attemptId)!, receipt: this.receiptRow(receiptId)!, afterUnknown: a.state === "unknown" };
    });
  }

  // ----- receipts (read only) ---------------------------------------------

  pendingReceipts(limit = 100): Receipt[] {
    if (!Number.isInteger(limit) || limit < 1) throw new RangeError("limit must be a positive integer");
    return this.db.prepare("SELECT receipt_id FROM outbox WHERE state='pending' ORDER BY seq LIMIT ?").all(limit)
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
    const r = q(this.db.prepare(`SELECT a.*, r.status AS r_status, r.digest AS r_digest, r.result AS r_result, r.recorded_at AS r_at
      FROM attempts a LEFT JOIN results r ON r.attempt_id=a.attempt_id WHERE a.attempt_id=?`).get(attemptId));
    if (!r) return null;
    return {
      attemptId: String(r.attempt_id), taskId: String(r.task_id), attemptKey: String(r.attempt_key), number: Number(r.number),
      state: String(r.state) as AttemptState, reason: r.reason === null ? null : String(r.reason),
      worker: r.worker === null ? null : { worker: String(r.worker), session: String(r.worker_session) },
      result: r.r_status === null ? null : {
        status: String(r.r_status) as ResultStatus, result: JSON.parse(String(r.r_result)) as Json,
        digest: String(r.r_digest), recordedAt: Number(r.r_at),
      },
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }
  private receiptRow(receiptId: string): Receipt | null {
    const r = q(this.db.prepare("SELECT * FROM outbox WHERE receipt_id=?").get(receiptId));
    if (!r) return null;
    return {
      seq: Number(r.seq), receiptId: String(r.receipt_id), workstream: String(r.workstream), scope: String(r.scope),
      taskId: String(r.task_id), attemptId: String(r.attempt_id), kind: "attempt-result", state: "pending",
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
PRAGMA user_version=${SCHEMA_VERSION};
`;
