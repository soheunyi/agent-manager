// A local operator reserves exact tasks. The device endpoint can only pull its
// own reservations. No control-plane enrollment or launch route is exposed.
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_DISPATCH_CAP } from "./decide.ts";
import { uniqueId, validText } from "../../shared/hubProtocol.ts";
import { runnerKey, remoteSessionKey, type RunnerRef, type RemoteSession } from "../../shared/herdrDispatchProtocol.ts";

export type Scope = {
  runner: RunnerRef;
  workstream: string;
  role: "cpu" | "hub";
};

export type Task = {
  id: string;
  idea: string;
  coordinator: string;
  coordinatorGeneration: number;
  worktree: string;
  generation: number;
  revision: string;
  purpose: "cpu-task" | "emergency-relay";
  transferId?: string;
  provider: RemoteSession["provider"];
  brief: string;
};

export type Grant = Scope & { task: Task };
export type ApprovalContext = Scope & { task: Omit<Task, "brief"> };
function approvalContext(grant: Grant): ApprovalContext {
  const { brief, ...task } = grant.task;
  return { ...scopeOf(grant), task };
}
export type Outcome = { result: "rejected" | "uncertain" } | { result: "started"; session: RemoteSession };
export const heldDispatchStates = "('reserved','claimed','starting','uncertain','started')";
// Ownership ledgers can predate dispatch. A diagnostic must never install
// the optional runner tables or infer a stop from a missing heartbeat.
export function hasHeldDispatch(db: DatabaseSync, worktree: string) {
  if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='dispatch_operations'").get())
    return false;
  return !!db.prepare(`SELECT 1 FROM main.dispatch_operations WHERE worktree=? AND state IN ${heldDispatchStates}`)
    .get(worktree);
}

type State = "reserved" | "claimed" | "starting" | "cancelled" | "released" | Outcome["result"];
type Row = {
  id: string;
  runner: string;
  digest: string;
  grant_json: string | null;
  state: State;
  receipt: string | null;
  updated: number;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const uuid = (id: unknown) => typeof id === "string" && uniqueId.test(id);
const gen = (n: number) => Number.isSafeInteger(n) && n >= 0;
const digestPattern = /^[a-f0-9]{64}$/;
function requireCheck(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid or stale dispatch request");
}
function exact(o: unknown, fields: string[]) {
  requireCheck(
    o &&
      typeof o === "object" &&
      !Array.isArray(o) &&
      Object.keys(o).length === fields.length &&
      fields.every((name) => Object.hasOwn(o, name)),
  );
}
function identity(r: RunnerRef) {
  exact(r, ["machine", "enrollment", "executor", "herdr"]);
  runnerKey(r);
  return { machine: r.machine, enrollment: r.enrollment, executor: r.executor, herdr: r.herdr };
}
function scopeOf(scope: Scope): Scope {
  requireCheck(uuid(scope.workstream) && (scope.role === "cpu" || scope.role === "hub"));
  return { runner: identity(scope.runner), workstream: scope.workstream, role: scope.role };
}
export function dispatchDigest(input: Grant) {
  const scope = scopeOf(input),
    t = input.task;
  exact(input, ["runner", "workstream", "role", "task"]);
  exact(t, [
    "id",
    "idea",
    "coordinator",
    "coordinatorGeneration",
    "worktree",
    "generation",
    "revision",
    "purpose",
    "provider",
    "brief",
    ...(scope.role === "hub" ? ["transferId"] : []),
  ]);
  requireCheck(
    [t.id, t.idea, t.coordinator, t.worktree].every(uuid) &&
      gen(t.generation) &&
      gen(t.coordinatorGeneration) &&
      typeof t.revision === "string" &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(t.revision) &&
      ["codex", "claude", "agy"].includes(t.provider) &&
      validText(t.brief),
  );
  requireCheck(
    scope.role === "cpu"
      ? t.purpose === "cpu-task"
      : t.purpose === "emergency-relay" && uuid(t.transferId) && t.generation > 0,
  );
  return hash(
    JSON.stringify([
      scope,
      t.id,
      t.idea,
      t.coordinator,
      t.coordinatorGeneration,
      t.worktree,
      t.generation,
      t.revision,
      t.purpose,
      t.transferId,
      t.provider,
      t.brief,
    ]),
  );
}

export class RemoteAuthority {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  // Must read the local decision for this exact digest, current coordinator,
  // owner generation and remaining capacity inside the same transaction.
  private readonly permitted: (grant: ApprovalContext, digest: string) => boolean;
  constructor(db: DatabaseSync, permitted: (grant: ApprovalContext, digest: string) => boolean, now = Date.now) {
    if (typeof permitted !== "function") throw new Error("A dispatch approval policy is required");
    this.db = db;
    this.now = now;
    this.permitted = permitted;
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_runners (
        runner TEXT PRIMARY KEY, machine TEXT NOT NULL, scope TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL,
        active INTEGER NOT NULL, seq INTEGER NOT NULL, received INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS dispatch_active_machine ON dispatch_runners(machine) WHERE active=1;
      CREATE TABLE IF NOT EXISTS dispatch_operations (
        id TEXT PRIMARY KEY, runner TEXT NOT NULL, workstream TEXT NOT NULL, worktree TEXT NOT NULL,
        provider TEXT NOT NULL, digest TEXT NOT NULL, grant_json TEXT, state TEXT NOT NULL,
        receipt TEXT, updated INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS dispatch_one_writer ON dispatch_operations(worktree)
        WHERE state IN ${heldDispatchStates};
      CREATE TABLE IF NOT EXISTS dispatch_release_reports (
        id TEXT PRIMARY KEY REFERENCES dispatch_operations(id), state TEXT NOT NULL, receipt TEXT
      );
      CREATE INDEX IF NOT EXISTS dispatch_queue ON dispatch_operations(runner,state);
    `);
  }

  private write<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private row(id: string) {
    return this.db.prepare("SELECT * FROM dispatch_operations WHERE id=?").get(id) as unknown as
      | (Row & { provider: string })
      | undefined;
  }

  enroll(scope: Scope) {
    exact(scope, ["runner", "workstream", "role"]);
    const key = runnerKey(scope.runner),
      token = "amr_" + randomBytes(32).toString("hex");
    this.db
      .prepare("INSERT INTO dispatch_runners VALUES(?,?,?,?,1,0,NULL)")
      .run(key, scope.runner.machine, JSON.stringify(scopeOf(scope)), hash(token));
    return token;
  }

  revoke(runner: RunnerRef) {
    const key = runnerKey(runner);
    this.write(() => {
      this.db.prepare("UPDATE dispatch_runners SET active=0 WHERE runner=?").run(key);
      this.db
        .prepare(
          `UPDATE dispatch_operations SET state=CASE WHEN state='reserved' THEN 'cancelled' ELSE 'uncertain' END,
        grant_json=NULL,updated=? WHERE runner=? AND state IN ('reserved','claimed','starting')`,
        )
        .run(this.now(), key);
    });
  }

  reserve(grant: Grant) {
    const digest = dispatchDigest(grant),
      key = runnerKey(grant.runner),
      { task } = grant;
    return this.write(() => {
      const runner = this.db.prepare("SELECT * FROM dispatch_runners WHERE runner=? AND active=1").get(key);
      requireCheck(runner?.scope === JSON.stringify(scopeOf(grant)));
      const prior = this.row(task.id);
      if (prior) {
        requireCheck(prior.digest === digest);
        return prior.state;
      }
      const now = this.now();
      requireCheck(typeof runner.received === "number" && now >= runner.received && now - runner.received < 45000);
      requireCheck(this.permitted(approvalContext(grant), digest) === true);
      // The normal workstream policy also accounts for local slots. This
      // ceiling prevents remote-only overcommit even across multiple devices.
      const used = this.db
        .prepare(
          `SELECT count(*) AS n FROM dispatch_operations
        WHERE workstream=? AND state IN ${heldDispatchStates}`,
        )
        .get(grant.workstream);
      requireCheck(Number(used?.n) < DEFAULT_DISPATCH_CAP);
      this.db
        .prepare("INSERT INTO dispatch_operations VALUES(?,?,?,?,?,?,?,'reserved',NULL,?)")
        .run(task.id, key, grant.workstream, task.worktree, task.provider, digest, JSON.stringify(grant), now);
      return "reserved" as const;
    });
  }

  // Neither a timeout nor losing a device proves that its worker stopped.
  // A local operator must reconcile the exact operation before freeing a slot.
  resolve(id: string, digest: string, proof: "cancel-before-claim" | "confirmed-stopped") {
    this.write(() => {
      const row = this.row(id);
      requireCheck(row && row.digest === digest);
      const reserved = row.state === "reserved";
      requireCheck(
        reserved
          ? proof === "cancel-before-claim"
          : ["claimed", "starting", "uncertain", "started"].includes(row.state) && proof === "confirmed-stopped",
      );
      // A receipt or its acknowledgment can still be in transit. Keep the
      // exact reporting state separate from the terminal checkout decision.
      if (!reserved) {
        this.db.prepare("INSERT INTO dispatch_release_reports VALUES(?,?,?)").run(id, row.state, row.receipt);
      }
      this.db
        .prepare("UPDATE dispatch_operations SET state=?,grant_json=NULL,updated=? WHERE id=?")
        .run(reserved ? "cancelled" : "released", this.now(), id);
    });
  }

  status(id: string) {
    const row = this.row(id);
    if (!row) return;
    return { id, digest: row.digest, state: row.state, updated: row.updated, session: row.receipt };
  }

  exchange(token: string, body: unknown) {
    requireCheck(typeof token === "string" && /^amr_[a-f0-9]{64}$/.test(token));
    const request = body as {
      op: string;
      runner: RunnerRef;
      seq: number;
      id: string;
      digest: string;
      outcome: Outcome;
    };
    const { op, runner, seq, id, digest, outcome } = request;
    requireCheck(["poll", "claim", "begin", "report"].includes(op) && gen(seq) && seq > 0);
    exact(request, [
      "op",
      "runner",
      "seq",
      ...(op === "poll" ? [] : ["id", "digest"]),
      ...(op === "report" ? ["outcome"] : []),
    ]);
    const key = runnerKey(identity(runner));
    return this.write(() => {
      const now = this.now();
      const device = this.db
        .prepare("SELECT * FROM dispatch_runners WHERE token_hash=? AND active=1 AND runner=? AND seq<?")
        .get(hash(token), key, seq);
      requireCheck(device);
      this.db.prepare("UPDATE dispatch_runners SET seq=?,received=? WHERE runner=?").run(seq, now, key);
      if (op === "poll") {
        const next = this.db
          .prepare(
            "SELECT id,digest FROM dispatch_operations WHERE runner=? AND state='reserved' ORDER BY rowid LIMIT 1",
          )
          .get(key);
        return { seq, offer: next ?? null };
      }
      requireCheck(uuid(id) && typeof digest === "string" && digestPattern.test(digest));
      const row = this.row(id);
      requireCheck(row && row.runner === key && row.digest === digest);
      if (op === "claim") {
        requireCheck(row.state === "reserved" && row.grant_json);
        const grant = JSON.parse(row.grant_json) as Grant;
        const valid =
          typeof device.received === "number" &&
          now >= device.received &&
          now - device.received < 45000 &&
          dispatchDigest(grant) === digest &&
          this.permitted(approvalContext(grant), digest) === true;
        // Clear text at claim. If the reply is lost, never offer the brief again.
        this.db
          .prepare("UPDATE dispatch_operations SET state=?,grant_json=?,updated=? WHERE id=?")
          .run(valid ? "claimed" : "cancelled", valid ? JSON.stringify(approvalContext(grant)) : null, now, id);
        return { seq, grant: valid ? grant : null };
      }
      if (op === "begin") {
        requireCheck(row.state === "claimed" && row.grant_json);
        const context = JSON.parse(row.grant_json) as ApprovalContext;
        const allowed = now >= row.updated && now - row.updated < 45000 && this.permitted(context, digest) === true;
        this.db
          .prepare("UPDATE dispatch_operations SET state=?,grant_json=NULL,updated=? WHERE id=?")
          .run(allowed ? "starting" : "cancelled", now, id);
        return { seq, begin: allowed ? id : null };
      }
      requireCheck(outcome && ["started", "uncertain", "rejected"].includes(outcome.result));
      exact(outcome, outcome.result === "started" ? ["result", "session"] : ["result"]);
      let receipt = null;
      if (outcome.result === "started") {
        exact(outcome.session, ["machine", "enrollment", "executor", "herdr", "pane", "provider", "session"]);
        requireCheck(runnerKey(outcome.session) === key && row.provider === outcome.session.provider);
        receipt = remoteSessionKey(outcome.session);
      }
      // An offline runner may reconnect after the operator has confirmed
      // a stop. Authenticate its late receipt without restoring the grant.
      const released = row.state === "released";
      const report = released
        ? this.db.prepare("SELECT state,receipt FROM dispatch_release_reports WHERE id=?").get(id)
        : row;
      requireCheck(report);
      if (report.state === "claimed") requireCheck(outcome.result === "rejected");
      if (report.state === "starting") requireCheck(outcome.result !== "rejected");
      if (report.state !== "starting" && report.state !== "claimed") {
        requireCheck(report.state === outcome.result && report.receipt === receipt);
      } else if (released) {
        this.db
          .prepare("UPDATE dispatch_release_reports SET state=?,receipt=? WHERE id=?")
          .run(outcome.result, receipt, id);
      } else {
        this.db
          .prepare("UPDATE dispatch_operations SET state=?,receipt=?,grant_json=NULL,updated=? WHERE id=?")
          .run(outcome.result, receipt, now, id);
      }
      return { seq, ack: id };
    });
  }
}
