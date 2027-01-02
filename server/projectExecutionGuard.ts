// Keeps the phone tasks of all projects (taskHandback.ts) on disk, and lets the same work run only once per project.
//
// This is a rehearsal: nothing calls it yet. It starts no assistant and submits no job. It gives the effects back only
// after the new state is on disk. So a crash can lose a submission, but it never repeats one: after a restart the
// work is held until there is proof of what became of it.
//
// It needs a file of its own. Never put these tables in the Hub registry (docs/task-handback.md).

import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { newTask, step, type Effect, type MainRef, type PhoneTask, type Refusal, type TaskEvent } from "./taskHandback.ts";

/** What the user allowed for one task on one resource. See `user.decided`. */
export interface BudgetAnswer {
  project: string;
  task: string;
  resource: string;
  script: string | null;
  limit: number;
  allowed: boolean;
}
/** One exact job. */
export interface JobScope {
  project: string;
  task: string;
  submission: string;
  resource: string;
  script: string;
  /** The hash of everything else that decides what runs. The adapter makes it from the real call, not the assistant. */
  inputs: string;
  units: number;
  /** The ended job that this one repeats on purpose. */
  rerunOf: string | null;
}
/**
 * The only source of permission. It reads records that the user's own authenticated answers made, or a standing rule
 * of the user. An assistant must not be able to write them, and project text (History, CURRENT.md, Notes, messages)
 * is never a source. Both functions are asked in the transaction that reserves the work.
 */
export interface ExecutionAuthority {
  /** The answer with this ID, only while it is in force. Null after a newer answer or a withdrawal. */
  budget(id: string): BudgetAnswer | null;
  /** The permission for exactly this job. Null means hold the job and ask the user. */
  job(scope: JobScope): { id: string; scope: JobScope } | null;
}

export type GuardRefusal =
  | Refusal | "no-such-task" | "not-verified"
  /** Another submission of this work may run, or its result is unknown. */
  | "work-held"
  /** The work ended before. Only a request that names its latest run may repeat it. */
  | "work-ended"
  | "no-job-permission";
export type Guarded =
  | { result: "applied" | "repeated"; effects: Effect[] }
  /** `holder`: the submission that stands in the way, for the message to the user. */
  | { result: "refused"; reason: GuardRefusal; effects: Effect[]; holder?: { task: string; submission: string } };

type Job = PhoneTask["jobs"][number];
type Submits = Extract<TaskEvent, { type: "assistant.submits" }>;

const APPLICATION = 0x41744578; // "AtEx"
const VERSION = 1;
// A reservation never changes. What became of it is in the task's state.
const SCHEMA = `
CREATE TABLE tasks(task TEXT PRIMARY KEY, project TEXT NOT NULL, state TEXT NOT NULL) STRICT;
CREATE TABLE reservations(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, submission TEXT NOT NULL UNIQUE, task TEXT NOT NULL REFERENCES tasks(task),
  project TEXT NOT NULL, script TEXT NOT NULL, inputs TEXT NOT NULL, scope TEXT NOT NULL,
  budget TEXT NOT NULL, permission TEXT NOT NULL, rerun_of TEXT
) STRICT;
CREATE INDEX reserved_work ON reservations(project, script, inputs);
PRAGMA application_id=${APPLICATION};
PRAGMA user_version=${VERSION};`;

export class ProjectExecutionGuard {
  private readonly db: DatabaseSync;
  private readonly authority: ExecutionAuthority;

  /** `file` must be new or made by this class. Another handle, thread or process may have it open and be writing. */
  constructor(file: string, authority: ExecutionAuthority) {
    this.authority = authority;
    this.db = openPrivate(resolve(file));
    try {
      // The reservation must survive a power loss, also on a Mac, where a plain fsync does not reach the disk.
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON;");
      this.write(() => {
        if (!this.db.prepare("SELECT 1 FROM sqlite_schema").get()) this.db.exec(SCHEMA);
        // Again under the lock: the file was empty before, and another program can have filled it since.
        if (this.db.prepare("PRAGMA application_id").get()?.application_id !== APPLICATION) throw new Error(FOREIGN);
        if (this.db.prepare("PRAGMA user_version").get()?.user_version !== VERSION) throw new Error("Unsupported execution guard version");
      });
      this.db.exec("PRAGMA journal_mode=DELETE");
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close() { this.db.close(); }

  /** `main` is the Main that the laptop's registry has. Tell a new task about a present connection before its first message. */
  open(task: string, project: string, main: MainRef): Guarded {
    return this.write(() => {
      if (!task || !project) return refused("invalid");
      const known = this.load(task);
      if (known) {
        const same = known.project === project && known.main.enrollment === main.enrollment && known.main.chat === main.chat;
        return same ? { result: "repeated", effects: [] } : refused("conflict");
      }
      this.db.prepare("INSERT INTO tasks VALUES(?,?,?)").run(task, project, JSON.stringify(newTask(task, project, main)));
      return { result: "applied", effects: [] };
    });
  }

  read(task: string): PhoneTask | null { return this.load(task); }

  /** `rerunOf` belongs to "assistant.submits": the ended submission to repeat on purpose. Carry out the effects once. */
  tell(event: TaskEvent, rerunOf: string | null = null): Guarded {
    return this.write(() => this.apply(event, rerunOf));
  }

  /** Call this once when the Hub starts, before anything else. Every submission without a stored result becomes unknown. */
  restarted(): { task: string; effects: Effect[] }[] {
    return this.write(() => this.db.prepare("SELECT task FROM tasks ORDER BY rowid").all().map((row) => {
      const task = String(row.task);
      return { task, effects: this.apply({ type: "restarted", task }, null).effects };
    }));
  }

  private apply(event: TaskEvent, rerunOf: string | null): Guarded {
    const before = this.load(event.task);
    if (!before) return refused("no-such-task");
    if (event.type === "user.decided" && !this.verified(before, event)) return refused("not-verified");
    const done = step(before, event);
    if (done.result === "refused") return { result: "refused", reason: done.reason, effects: done.effects };
    if (event.type === "assistant.submits") {
      const no = done.result === "applied" ? this.reserve(before, event, rerunOf) : this.sameRequest(event, rerunOf);
      if (no) return no;
    }
    if ((event.type === "job.submitted" || event.type === "job.reported") && done.result === "applied") {
      const job = done.state.jobs.find((j) => j.submission === event.submission)!;
      const other = this.otherWith(job);
      if (other) return refused("conflict", other);
    }
    if (done.result === "applied") this.db.prepare("UPDATE tasks SET state=? WHERE task=?").run(JSON.stringify(done.state), before.task);
    return { result: done.result, effects: done.effects };
  }

  /** The whole answer must match, so that a caller cannot change its task, resource, script or amount. */
  private verified(s: PhoneTask, a: { id: string; resource: string; script: string | null; limit: number; allowed: boolean }): boolean {
    const real = this.authority.budget(a.id);
    return real !== null && real.project === s.project && real.task === s.task && real.resource === a.resource &&
      real.script === a.script && real.limit === a.limit && real.allowed === a.allowed;
  }

  /** Runs after the task's own rules allowed the job. Null if the work is now reserved for it. */
  private reserve(s: PhoneTask, e: Submits, rerunOf: string | null): Guarded | null {
    const { submission, resource, script, inputs, units } = e;
    const taken = this.db.prepare("SELECT task FROM reservations WHERE submission=?").get(submission);
    if (taken) return refused("conflict", { task: String(taken.task), submission });
    // Neither the task, the request nor the resource is part of the work. The same script with the same inputs on
    // another cluster, or under another name of the same cluster, would also be a second run.
    let latest: { task: string; submission: string } | null = null;
    let own: { task: string; submission: string } | null = null;
    const rows = this.db.prepare("SELECT task, submission FROM reservations WHERE project=? AND script=? AND inputs=? ORDER BY seq")
      .all(s.project, script, inputs);
    for (const row of rows) {
      const holder = { task: String(row.task), submission: String(row.submission) };
      const job = this.load(holder.task)?.jobs.find((j) => j.submission === holder.submission);
      if (!job) throw new Error("A reservation has no job");
      if (job.state === "not-submitted") continue;
      if (job.status !== "ended") return refused("work-held", holder);
      latest = holder;
      if (holder.task === s.task) own = holder;
    }
    // A rerun needs a new task. The task itself compares its jobs by resource, so it misses another name or cluster.
    if (own) return refused("already-submitted", own);
    if (rerunOf !== (latest?.submission ?? null)) return latest ? refused("work-ended", latest) : refused("conflict");

    // The budget can have been withdrawn since the task heard of it.
    const budget = s.decisions.find((d) => d.id === e.decision)!;
    if (!this.verified(s, budget)) return refused("not-verified");
    const scope: JobScope = { project: s.project, task: s.task, submission, resource, script, inputs, units, rerunOf };
    const permission = this.authority.job({ ...scope });
    if (!permission?.id || !sameScope(permission.scope, scope)) return refused("no-job-permission");
    this.db.prepare("INSERT INTO reservations(submission,task,project,script,inputs,scope,budget,permission,rerun_of) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(submission, s.task, s.project, script, inputs, JSON.stringify(scope), budget.id, permission.id, rerunOf);
    return null;
  }

  private sameRequest(e: Submits, rerunOf: string | null): Guarded | null {
    const known = this.db.prepare("SELECT rerun_of FROM reservations WHERE submission=?").get(e.submission);
    return known?.rerun_of === rerunOf ? null : refused("conflict");
  }

  /** One job cannot be the answer to two submissions, whatever their task or project. */
  private otherWith(job: Job): { task: string; submission: string } | null {
    for (const { task } of this.db.prepare("SELECT task FROM tasks").all()) {
      const other = this.load(String(task))!.jobs.find((j) => j.submission !== job.submission && j.resource === job.resource && j.jobId === job.jobId);
      if (other) return { task: String(task), submission: other.submission };
    }
    return null;
  }

  private load(task: string): PhoneTask | null {
    const row = this.db.prepare("SELECT state FROM tasks WHERE task=?").get(task);
    return row ? JSON.parse(String(row.state)) as PhoneTask : null;
  }

  /** One writer at a time, also across processes. If this throws, no effect was given out. */
  private write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }
}

const refused = (reason: GuardRefusal, holder?: { task: string; submission: string }): Guarded =>
  ({ result: "refused", reason, effects: [], ...(holder && { holder }) });

const sameScope = (a: JobScope, b: JobScope) =>
  a.project === b.project && a.task === b.task && a.submission === b.submission && a.resource === b.resource &&
  a.script === b.script && a.inputs === b.inputs && a.units === b.units && a.rerunOf === b.rerunOf;

const FOREIGN = "This file belongs to something else";

/**
 * Only SQLite may open this file in this process. POSIX drops all locks of a process on a file as soon as the process
 * closes it once, also through another descriptor or in another thread. Then another process could write in the middle
 * of a transaction here. SQLite knows this and waits with closing, but a plain open and close in Node does not.
 */
function openPrivate(file: string): DatabaseSync {
  const own = (path: string, kind: "isFile" | "isDirectory") => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st[kind]() || st.uid !== process.getuid?.() || st.mode & 0o077 || (kind === "isFile" && st.nlink !== 1)))
      throw new Error("Expected private execution guard storage");
    return st;
  };
  const folder = dirname(file);
  if (!own(folder, "isDirectory")) throw new Error("Expected a private folder for the execution guard");
  own(file + "-journal", "isFile");
  const known = own(file, "isFile");
  // Another database must be refused before SQLite opens it, because that could already change it. So another process
  // reads the header. An empty file is new, or its first transaction has not ended yet.
  if (known?.size) {
    const head = execFileSync("/usr/bin/head", ["-c", "72", file], { env: {}, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    if (head.length < 72 || head.toString("latin1", 0, 16) !== "SQLite format 3\0" || head.readUInt32BE(68) !== APPLICATION) throw new Error(FOREIGN);
  }
  // With "modeof", SQLite makes a new file with the mode of the private folder, whatever the umask is.
  const db = new DatabaseSync(`${pathToFileURL(file).href}?modeof=${encodeURIComponent(folder)}`);
  try {
    if (!known) chmodSync(file, 0o600);
    own(file, "isFile");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
