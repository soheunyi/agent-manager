// Two phone tasks of one project must not run the same work twice. Everything is simulated: the "cluster" is a list
// or a local file. Nothing opens a connection, starts a chat or submits a job.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectExecutionGuard, type BudgetAnswer, type ExecutionAuthority, type Guarded, type JobScope } from "../server/projectExecutionGuard.ts";
import type { MainRef, TaskEvent } from "../server/taskHandback.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const MAIN: MainRef = { enrollment: "laptop-1", chat: "codex-app:main" };
const TRAIN = sha("train.sbatch"), SEED1 = sha("seed 1");

/** Stands for the user's authenticated answers. Only the test writes them. */
class Answers implements ExecutionAuthority {
  readonly budgets = new Map<string, BudgetAnswer>();
  readonly jobs: JobScope[] = [];
  asked: JobScope[] = [];
  budget(id: string) { return this.budgets.get(id) ?? null; }
  job(scope: JobScope) {
    this.asked.push(scope);
    const at = this.jobs.findIndex((j) => JSON.stringify(j) === JSON.stringify(scope));
    return at < 0 ? null : { id: `permit-${at}`, scope: this.jobs[at]! };
  }
}

let dir: string, file: string, answers: Answers, opened: ProjectExecutionGuard[], children: ChildProcess[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "execution-guard-"));
  file = join(dir, "execution.db");
  answers = new Answers();
  opened = [];
  children = [];
});
afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  for (const guard of opened) try { guard.close(); } catch { /* closed by the test */ }
  rmSync(dir, { recursive: true, force: true });
});

const handle = (authority: ExecutionAuthority = answers) => {
  const guard = new ProjectExecutionGuard(file, authority);
  opened.push(guard);
  return guard;
};
const why = (done: Guarded) => (done.result === "refused" ? done.reason : done.result);
const sent = (done: Guarded) => done.effects.flatMap((e) => (e.type === "job.submit" ? [e.submission] : []));

/** A task whose assistant works and may use 4 units on cluster-a. */
function working(guard: ProjectExecutionGuard, task: string, { project = "project-1", limit = 4, resource = "cluster-a" } = {}) {
  guard.open(task, project, MAIN);
  guard.tell({ type: "user.message", task, id: `${task}-m1`, digest: sha("please train") });
  guard.tell({ type: "assistant.started", task, run: 1, session: `${task}-s1` });
  allow(guard, task, `${task}-yes`, { project, limit, resource });
}
function allow(guard: ProjectExecutionGuard, task: string, id: string, { project = "project-1", limit = 4, resource = "cluster-a", allowed = true } = {}) {
  const answer = { project, task, resource, script: null, limit, allowed };
  for (const [old, a] of answers.budgets) if (a.task === task && a.resource === resource) answers.budgets.delete(old);
  answers.budgets.set(id, answer);
  return guard.tell({ type: "user.decided", task, id, resource, script: null, limit, allowed });
}
type Ask = Partial<Omit<JobScope, "task" | "submission">> & { decision?: string; permitted?: boolean };
function submit(guard: ProjectExecutionGuard, task: string, submission: string, ask: Ask = {}) {
  const { decision = `${task}-yes`, permitted = true, project = "project-1", resource = "cluster-a", script = TRAIN, inputs = SEED1, units = 1, rerunOf = null } = ask;
  if (permitted) answers.jobs.push({ project, task, submission, resource, script, inputs, units, rerunOf });
  return guard.tell({ type: "assistant.submits", task, run: 1, submission, decision, resource, script, inputs, units }, rerunOf);
}
const ended = (task: string, submission: string, jobId = `id-${submission}`, outcome = "COMPLETED"): TaskEvent =>
  ({ type: "job.reported", task, submission, jobId, status: "ended", outcome });

describe("the same work in two tasks", () => {
  it("is submitted once, whichever handle asks and whatever IDs it uses", () => {
    const a = handle(), b = handle();
    working(a, "task-1");
    working(b, "task-2");
    expect(sent(submit(a, "task-1", "j1"))).toEqual(["j1"]);
    const second = submit(b, "task-2", "j2");
    expect(second).toEqual({ result: "refused", reason: "work-held", effects: [], holder: { task: "task-1", submission: "j1" } });
    expect(b.read("task-2")!.jobs).toEqual([]);
    expect(sent(submit(b, "task-2", "j3", { inputs: sha("seed 2") }))).toEqual(["j3"]);
  });

  it.each([
    ["the reply was lost", [{ type: "job.receiptLost", task: "task-1", submission: "j1" }]],
    ["a queue does not list it", [{ type: "job.receiptLost", task: "task-1", submission: "j1" }, { type: "job.notFound", task: "task-1", submission: "j1", proof: false }]],
    ["it runs", [{ type: "job.submitted", task: "task-1", submission: "j1", jobId: "77" }]],
    ["it was recovered", [{ type: "job.receiptLost", task: "task-1", submission: "j1" }, { type: "job.reported", task: "task-1", submission: "j1", jobId: "77", status: "running", outcome: null }]],
  ] as [string, TaskEvent[]][])("is held while %s", (_name, events) => {
    const guard = handle();
    working(guard, "task-1");
    submit(guard, "task-1", "j1");
    for (const e of events) guard.tell(e);
    working(guard, "task-2");
    expect(why(submit(guard, "task-2", "j2"))).toBe("work-held");
    expect(why(submit(guard, "task-2", "j2", { rerunOf: "j1" }))).toBe("work-held");
  });

  it("is held after the first task went back to Main, until Main's job ended", () => {
    const guard = handle();
    working(guard, "task-1");
    submit(guard, "task-1", "j1");
    guard.tell({ type: "job.submitted", task: "task-1", submission: "j1", jobId: "77" });
    guard.tell({ type: "assistant.idle", task: "task-1", run: 1, turn: 1, took: true });
    guard.tell({ type: "laptop.connected", task: "task-1", main: MAIN, connection: 1 });
    guard.tell({ type: "main.accepted", task: "task-1", main: MAIN, connection: 1, digest: guard.read("task-1")!.sealed!.digest });
    expect(guard.read("task-1")!.holder).toBe("main");
    working(guard, "task-2");
    expect(why(submit(guard, "task-2", "j2"))).toBe("work-held");
    guard.tell(ended("task-1", "j1", "77"));
    expect(sent(submit(guard, "task-2", "j3", { rerunOf: "j1" }))).toEqual(["j3"]);
  });

  it("is the same work on another resource, and other work in another project", () => {
    const guard = handle();
    working(guard, "task-1");
    submit(guard, "task-1", "j1");
    working(guard, "task-2", { resource: "cluster-a-login2" });
    expect(why(submit(guard, "task-2", "j2", { resource: "cluster-a-login2" }))).toBe("work-held");
    working(guard, "task-3", { project: "project-2" });
    expect(why(submit(guard, "task-3", "j3", { project: "project-2" }))).toBe("applied");
  });

  it("is free after proof that no job exists, and held again if that job turns up", () => {
    const guard = handle();
    working(guard, "task-1");
    submit(guard, "task-1", "j1");
    guard.tell({ type: "job.notFound", task: "task-1", submission: "j1", proof: true });
    working(guard, "task-2");
    expect(why(submit(guard, "task-2", "j2"))).toBe("applied");
    guard.tell(ended("task-2", "j2"));
    guard.tell({ type: "job.submitted", task: "task-1", submission: "j1", jobId: "77" });
    working(guard, "task-3");
    const third = submit(guard, "task-3", "j3", { rerunOf: "j2" });
    expect(third).toMatchObject({ reason: "work-held", holder: { task: "task-1", submission: "j1" } });
  });
});

describe("a deliberate rerun", () => {
  function done() {
    const guard = handle();
    working(guard, "task-1");
    submit(guard, "task-1", "j1");
    guard.tell(ended("task-1", "j1", "id-j1", "FAILED"));
    working(guard, "task-2");
    return guard;
  }

  it("names the ended job and has its own permission. A retry does neither", () => {
    const guard = done();
    expect(submit(guard, "task-2", "j2")).toMatchObject({ reason: "work-ended", holder: { task: "task-1", submission: "j1" } });
    // The permission for an ordinary job does not cover a rerun.
    expect(why(submit(guard, "task-2", "j2", { rerunOf: "j1", permitted: false }))).toBe("no-job-permission");
    expect(sent(submit(guard, "task-2", "j2", { rerunOf: "j1" }))).toEqual(["j2"]);
  });

  it("happens once for one ended job, and then names the newer one", () => {
    const guard = done();
    submit(guard, "task-2", "j2", { rerunOf: "j1" });
    working(guard, "task-3");
    expect(why(submit(guard, "task-3", "j3", { rerunOf: "j1" }))).toBe("work-held");
    guard.tell(ended("task-2", "j2"));
    expect(submit(guard, "task-3", "j3", { rerunOf: "j1" })).toMatchObject({ reason: "work-ended", holder: { submission: "j2" } });
    expect(why(submit(guard, "task-3", "j3", { rerunOf: "j2" }))).toBe("applied");
  });

  it("is refused in the task that ran the work, also under another name of the cluster", () => {
    const guard = handle();
    working(guard, "task-1");
    allow(guard, "task-1", "yes-b", { resource: "cluster-b" });
    submit(guard, "task-1", "j1");
    expect(why(submit(guard, "task-1", "j2", { resource: "cluster-b", decision: "yes-b" }))).toBe("work-held");
    guard.tell(ended("task-1", "j1"));
    for (const rerunOf of ["j1", null]) {
      const again = submit(guard, "task-1", "j2", { resource: "cluster-b", decision: "yes-b", rerunOf });
      expect(again).toEqual({ result: "refused", reason: "already-submitted", effects: [], holder: { task: "task-1", submission: "j1" } });
    }
    expect(guard.read("task-1")!.jobs.map((j) => j.submission)).toEqual(["j1"]);
  });

  it("is refused in the first task after another task repeated the work", () => {
    const guard = done();
    allow(guard, "task-1", "yes-b", { resource: "cluster-b" });
    submit(guard, "task-2", "j2", { rerunOf: "j1" });
    const back = { resource: "cluster-b", decision: "yes-b", rerunOf: "j2" };
    expect(why(submit(guard, "task-1", "j3", back))).toBe("work-held");
    guard.tell(ended("task-2", "j2"));
    expect(submit(guard, "task-1", "j3", back)).toMatchObject({ reason: "already-submitted", holder: { task: "task-1", submission: "j1" } });
    // A third task may still repeat it.
    working(guard, "task-3");
    expect(why(submit(guard, "task-3", "j4", { rerunOf: "j2" }))).toBe("applied");
  });

  it("is possible in a task whose own job certainly never existed, until that job turns up", () => {
    const guard = handle();
    working(guard, "task-1");
    allow(guard, "task-1", "yes-b", { resource: "cluster-b" });
    submit(guard, "task-1", "j1");
    guard.tell({ type: "job.notFound", task: "task-1", submission: "j1", proof: true });
    working(guard, "task-2");
    submit(guard, "task-2", "j2");
    guard.tell(ended("task-2", "j2"));
    const back = { resource: "cluster-b", decision: "yes-b", rerunOf: "j2" };
    guard.tell(ended("task-1", "j1"));
    expect(submit(guard, "task-1", "j3", back)).toMatchObject({ reason: "already-submitted", holder: { submission: "j1" } });
  });

  it("is not needed to try again after proof that no job exists, on any resource", () => {
    const guard = handle();
    working(guard, "task-1");
    allow(guard, "task-1", "yes-b", { resource: "cluster-b" });
    submit(guard, "task-1", "j1");
    guard.tell({ type: "job.notFound", task: "task-1", submission: "j1", proof: true });
    expect(sent(submit(guard, "task-1", "j2", { resource: "cluster-b", decision: "yes-b" }))).toEqual(["j2"]);
    guard.tell({ type: "job.notFound", task: "task-1", submission: "j2", proof: true });
    working(guard, "task-2");
    submit(guard, "task-2", "j3");
    guard.tell(ended("task-2", "j3"));
    expect(sent(submit(guard, "task-1", "j4", { rerunOf: "j3" }))).toEqual(["j4"]);
  });

  it("is refused if there is nothing to repeat", () => {
    const guard = handle();
    working(guard, "task-1");
    expect(why(submit(guard, "task-1", "j1", { rerunOf: "j0" }))).toBe("conflict");
  });
});

describe("permission", () => {
  it("needs the exact job and the budget together", () => {
    const guard = handle();
    working(guard, "task-1", { limit: 2 });
    expect(why(submit(guard, "task-1", "j1", { permitted: false }))).toBe("no-job-permission");
    expect(answers.asked).toEqual([{ project: "project-1", task: "task-1", submission: "j1", resource: "cluster-a", script: TRAIN, inputs: SEED1, units: 1, rerunOf: null }]);
    expect(guard.read("task-1")!.jobs).toEqual([]);
    // With permission for the job, but not within the budget.
    expect(why(submit(guard, "task-1", "j1", { units: 3 }))).toBe("over-limit");
    expect(why(submit(guard, "task-1", "j1", { decision: "other" }))).toBe("not-allowed");
    expect(why(submit(guard, "task-1", "j1"))).toBe("applied");
  });

  it("does not stretch to another submission, amount, script, input, resource, task or project", () => {
    const real: JobScope = { project: "project-1", task: "task-1", submission: "j1", resource: "cluster-a", script: TRAIN, inputs: SEED1, units: 1, rerunOf: null };
    const wrong: Partial<JobScope>[] = [
      { submission: "j0" }, { units: 2 }, { script: sha("other") }, { inputs: sha("other") }, { resource: "cluster-b" }, { task: "task-0" }, { project: "project-0" }, { rerunOf: "j0" },
    ];
    // A careless source that always finds something. The guard compares it.
    let found: JobScope = real;
    const guard = handle({ budget: (id) => answers.budget(id), job: () => ({ id: "permit", scope: found }) });
    working(guard, "task-1");
    for (const change of wrong) {
      found = { ...real, ...change };
      expect(why(submit(guard, "task-1", "j1")), JSON.stringify(change)).toBe("no-job-permission");
    }
    found = real;
    expect(why(submit(guard, "task-1", "j1"))).toBe("applied");
  });

  it("takes a budget only as the user gave it", () => {
    const guard = handle();
    working(guard, "task-1");
    const event = { type: "user.decided", task: "task-1", id: "b2", resource: "cluster-b", script: null, limit: 1, allowed: true } as const;
    expect(why(guard.tell(event))).toBe("not-verified");
    const real: BudgetAnswer = { project: "project-1", task: "task-1", resource: "cluster-b", script: null, limit: 1, allowed: true };
    for (const change of [{ limit: 2 }, { allowed: false }, { resource: "cluster-a" }, { script: TRAIN }, { task: "task-2" }, { project: "project-2" }]) {
      answers.budgets.set("b2", { ...real, ...change });
      expect(why(guard.tell(event)), JSON.stringify(change)).toBe("not-verified");
    }
    answers.budgets.set("b2", real);
    expect(why(guard.tell(event))).toBe("applied");
  });

  it("ends with a no, also one that the task has not heard of, and after a restart", () => {
    const guard = handle();
    working(guard, "task-1");
    working(guard, "task-2");
    allow(guard, "task-1", "no", { limit: 0, allowed: false });
    answers.budgets.delete("task-2-yes");
    guard.close();
    const next = handle();
    next.restarted();
    expect(why(submit(next, "task-1", "j1"))).toBe("not-allowed");
    expect(why(submit(next, "task-2", "j2"))).toBe("not-verified");
    // The old yes arrives again.
    expect(why(next.tell({ type: "user.decided", task: "task-1", id: "task-1-yes", resource: "cluster-a", script: null, limit: 4, allowed: true }))).toBe("not-verified");
  });

  it("keeps what each task used across a new answer, a rerun and a restart", () => {
    const guard = handle();
    working(guard, "task-1", { limit: 2 });
    submit(guard, "task-1", "j1", { units: 2 });
    guard.tell(ended("task-1", "j1"));
    guard.close();
    const next = handle();
    next.restarted();
    allow(next, "task-1", "again", { limit: 2 });
    expect(why(submit(next, "task-1", "j2", { inputs: sha("seed 2"), decision: "again" }))).toBe("over-limit");
    working(next, "task-2", { limit: 1 });
    expect(why(submit(next, "task-2", "j3", { units: 2, rerunOf: "j1" }))).toBe("over-limit");
  });
});

describe("repeats and mixed-up IDs", () => {
  it("give no second effect for the same request", () => {
    const guard = handle();
    working(guard, "task-1");
    submit(guard, "task-1", "j1");
    expect(submit(guard, "task-1", "j1")).toEqual({ result: "repeated", effects: [] });
    expect(why(submit(guard, "task-1", "j1", { rerunOf: "j0" }))).toBe("conflict");
    expect(why(guard.open("task-1", "project-1", MAIN))).toBe("repeated");
    expect(why(guard.open("task-1", "project-2", MAIN))).toBe("conflict");
    expect(why(guard.open("task-1", "project-1", { ...MAIN, chat: "codex-app:new" }))).toBe("conflict");
    expect(why(guard.tell({ type: "page.opened", task: "task-9" }))).toBe("no-such-task");
  });

  it("do not give one submission ID or one job ID to two tasks", () => {
    const guard = handle();
    for (const task of ["task-1", "task-2"]) working(guard, task);
    submit(guard, "task-1", "j1");
    expect(submit(guard, "task-2", "j1", { inputs: sha("seed 2") })).toMatchObject({ reason: "conflict", holder: { task: "task-1", submission: "j1" } });
    submit(guard, "task-2", "j2", { inputs: sha("seed 2") });
    guard.tell({ type: "job.submitted", task: "task-1", submission: "j1", jobId: "77" });
    expect(why(guard.tell({ type: "job.submitted", task: "task-2", submission: "j2", jobId: "77" }))).toBe("conflict");
    expect(why(guard.tell(ended("task-2", "j2", "77")))).toBe("conflict");
    expect(guard.read("task-2")!.jobs[0]).toMatchObject({ state: "sent", jobId: null });
    // Another cluster can use the same number.
    working(guard, "task-3", { resource: "cluster-b" });
    submit(guard, "task-3", "j3", { resource: "cluster-b", inputs: sha("seed 3") });
    expect(why(guard.tell({ type: "job.submitted", task: "task-3", submission: "j3", jobId: "77" }))).toBe("applied");
  });
});

describe("the file", () => {
  it("gives out no effect if the state could not be stored", () => {
    const guard = handle(), other = new DatabaseSync(file);
    working(guard, "task-1");
    other.exec("CREATE TRIGGER full BEFORE INSERT ON reservations BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => submit(guard, "task-1", "j1")).toThrow("disk full");
    other.exec("DROP TRIGGER full");
    // Also if the work was already reserved when the second write failed.
    other.exec("CREATE TRIGGER full BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    expect(() => submit(guard, "task-1", "j1")).toThrow("disk full");
    other.exec("DROP TRIGGER full");
    expect(other.prepare("SELECT count(*) AS n FROM reservations").get()!.n).toBe(0);
    other.close();
    expect(guard.read("task-1")!.jobs).toEqual([]);
    expect(sent(submit(guard, "task-1", "j1"))).toEqual(["j1"]);
  });

  it("reserves nothing if the source of permission fails", () => {
    const guard = handle({ budget: (id) => answers.budget(id), job: () => { throw new Error("offline"); } });
    working(guard, "task-1");
    expect(() => submit(guard, "task-1", "j1")).toThrow("offline");
    expect(sent(submit(handle(), "task-1", "j1"))).toEqual(["j1"]);
  });

  it("is private, and no other database is opened or changed", () => {
    handle();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const registry = join(dir, "registry.db"), db = new DatabaseSync(registry);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE workstreams(id TEXT)");
    db.close();
    chmodSync(registry, 0o600);
    const before = readFileSync(registry);
    expect(() => new ProjectExecutionGuard(registry, answers)).toThrow("belongs to something else");
    expect(readFileSync(registry).equals(before)).toBe(true);
    expect([existsSync(registry + "-wal"), existsSync(registry + "-journal")]).toEqual([false, false]);
    symlinkSync(file, join(dir, "link.db"));
    expect(() => new ProjectExecutionGuard(join(dir, "link.db"), answers)).toThrow("private");
    chmodSync(file, 0o644);
    expect(() => handle()).toThrow("private");
    chmodSync(file, 0o600);
    chmodSync(dir, 0o755);
    expect(() => handle()).toThrow("private");
    chmodSync(dir, 0o700);
  });

  it.each(["a live registry with a write-ahead log", "a registry without one", "no database"])("is refused untouched if it is %s", (kind) => {
    const other = join(dir, "other.db"), db = kind === "no database" ? null : new DatabaseSync(other);
    db?.exec(`PRAGMA journal_mode=${kind.includes("log") ? "WAL" : "DELETE"}; CREATE TABLE workstreams(id TEXT); INSERT INTO workstreams VALUES('main')`);
    if (!db) writeFileSync(other, "not a database".repeat(20));
    for (const name of readdirSync(dir)) chmodSync(join(dir, name), 0o600);
    const files = () => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, sha(readFileSync(join(dir, name), "latin1"))]));
    const before = files();
    expect(Object.keys(before)).toHaveLength(kind.includes("log") ? 3 : 1);
    expect(() => new ProjectExecutionGuard(other, answers)).toThrow("belongs to something else");
    expect(files()).toEqual(before);
    db?.close();
  });

  it("is refused if a newer version made it", () => {
    handle().close();
    const db = new DatabaseSync(file);
    db.exec("PRAGMA user_version=2");
    db.close();
    expect(() => handle()).toThrow("Unsupported");
  });
});

describe("a copy of the closed file in a new private folder", () => {
  /** As a recovery does it: only the image, without any other file of the old folder. */
  function recovered(name: string, image: string | null) {
    const to = join(dir, name);
    mkdirSync(to, { mode: 0o700 });
    if (image) copyFileSync(image, join(to, "execution.db"));
    const guard = new ProjectExecutionGuard(join(to, "execution.db"), answers);
    opened.push(guard);
    return guard;
  }

  it.each([["was lost", true], ["had not arrived when the store closed", false]])("keeps the work held if the reply %s", (_name, told) => {
    const first = handle();
    working(first, "task-1");
    expect(sent(submit(first, "task-1", "j1"))).toEqual(["j1"]);
    if (told) first.tell({ type: "job.receiptLost", task: "task-1", submission: "j1" });
    first.close();
    expect(existsSync(file + "-journal")).toBe(false);

    const guard = recovered("recovered", file);
    expect(guard.restarted()).toEqual([{ task: "task-1", effects: [] }]);
    expect(guard.read("task-1")!.jobs).toMatchObject([{ submission: "j1", state: "unknown", jobId: null }]);
    expect(submit(guard, "task-1", "j1")).toEqual({ result: "repeated", effects: [] });
    const held = { result: "refused", reason: "work-held", effects: [], holder: { task: "task-1", submission: "j1" } };
    for (const [task, resource] of [["task-2", "cluster-a"], ["task-3", "cluster-a-login2"], ["task-4", "cluster-b"]] as const) {
      working(guard, task, { resource });
      expect(submit(guard, task, `${task}-job`, { resource })).toEqual(held);
      expect(submit(guard, task, `${task}-job`, { resource, rerunOf: "j1" })).toEqual(held);
    }
    // The reply turns up after the recovery. The job still holds the work.
    expect(why(guard.tell({ type: "job.submitted", task: "task-1", submission: "j1", jobId: "77" }))).toBe("applied");
    expect(submit(guard, "task-2", "task-2-job")).toEqual(held);
  });

  // Not a wish: this is why the caller of a recovery must refuse a missing or old image before it opens the store.
  it("cannot know a job that the image does not have", () => {
    const first = handle();
    working(first, "task-1");
    first.close();
    const old = join(dir, "old.db");
    copyFileSync(file, old);
    const later = handle();
    submit(later, "task-1", "j1");
    later.close();
    for (const [name, image] of [["from-old", old], ["from-nothing", null]] as const) {
      const guard = recovered(name, image);
      guard.restarted();
      working(guard, "task-2");
      expect(sent(submit(guard, "task-2", `${name}-job`)), name).toEqual([`${name}-job`]);
    }
  });
});

// ---- Separate processes -----------------------------------------------------------------------------------------

/** One Hub process with one task of its own. Its "cluster" is a local file with one line for each job it took. */
const CHILD = `
const { appendFileSync, existsSync } = await import("node:fs");
const { ProjectExecutionGuard } = await import(process.env.GUARD);
const { FILE: file, CLUSTER: cluster, TASK: task, STOP: stop, GO: go, SCRIPT: script, INPUTS: inputs } = process.env;
const main = { enrollment: "laptop-1", chat: "codex-app:main" };
const budget = { project: "project-1", task, resource: "cluster-a", script: null, limit: 1, allowed: true };
const guard = new ProjectExecutionGuard(file, { budget: (id) => (id === task + "-yes" ? budget : null), job: (scope) => ({ id: "permit", scope }) });
guard.open(task, "project-1", main);
guard.tell({ type: "user.message", task, id: "m1", digest: inputs });
guard.tell({ type: "assistant.started", task, run: 1, session: "s1" });
guard.tell({ type: "user.decided", task, id: task + "-yes", resource: "cluster-a", script: null, limit: 1, allowed: true });
console.log("ready");
while (!existsSync(go)) await new Promise((r) => setTimeout(r, 2));
const submission = task + "-job";
const done = guard.tell({ type: "assistant.submits", task, run: 1, submission, decision: task + "-yes", resource: "cluster-a", script, inputs, units: 1 });
for (const e of done.effects) if (e.type === "job.submit") {
  if (stop === "before") process.kill(process.pid, "SIGKILL");
  appendFileSync(cluster, e.submission + "\\n");
  if (stop === "after") process.kill(process.pid, "SIGKILL");
  guard.tell({ type: "job.submitted", task, submission, jobId: "77" });
}
console.log(done.reason ?? done.result);
guard.close();
`;
function hub(task: string, stop = "") {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, NODE_NO_WARNINGS: "1", GUARD: pathToFileURL(join(import.meta.dirname, "../server/projectExecutionGuard.ts")).href,
      FILE: file, CLUSTER: join(dir, "cluster"), TASK: task, STOP: stop, GO: join(dir, "go"), SCRIPT: TRAIN, INPUTS: SEED1,
    },
  });
  children.push(child);
  let out = "", err = "";
  child.stderr.on("data", (d) => { err += d; });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d) => { out += d; if (out.includes("ready")) resolve(); });
    child.on("close", () => reject(new Error(err || "stopped early")));
  });
  const end = new Promise<{ signal: string | null; last: string; err: string }>((resolve) =>
    child.on("close", (_code, signal) => resolve({ signal, last: out.trim().split("\n").at(-1)!, err })));
  return { ready, end };
}
const cluster = () => (existsSync(join(dir, "cluster")) ? readFileSync(join(dir, "cluster"), "utf8").trim().split("\n") : []);

/** Another thread of this process opens the store and holds the handle open until the end. */
const THREAD = `
const { workerData: { guard, file, flags } } = require("node:worker_threads");
import(guard).then(({ ProjectExecutionGuard }) => {
  const at = new Int32Array(flags), tell = (n) => { Atomics.store(at, n, 1); Atomics.notify(at, n); };
  tell(0);
  Atomics.wait(at, 1, 0);
  const store = new ProjectExecutionGuard(file, { budget: () => null, job: () => null });
  tell(2);
  Atomics.wait(at, 3, 0);
  store.close();
});`;
/** Another process that does not wait: can it write now? */
const WRITER = `
const db = new (require("node:sqlite").DatabaseSync)(process.env.FILE);
db.exec("PRAGMA busy_timeout=0");
try { db.exec("BEGIN IMMEDIATE"); console.log("wrote"); } catch (err) { console.log(err.message); }`;
const openInThread = (flags: ArrayBufferLike) => new Worker(THREAD, {
  eval: true, execArgv: [], env: { NODE_NO_WARNINGS: "1" },
  workerData: { guard: pathToFileURL(join(import.meta.dirname, "../server/projectExecutionGuard.ts")).href, file, flags },
});
const write = () => spawnSync(process.execPath, ["-e", WRITER], { encoding: "utf8", env: { FILE: file, NODE_NO_WARNINGS: "1" } }).stdout.trim();

describe("separate processes", () => {
  it("cannot write while a reservation is under way, also if another thread opens the store meanwhile", async () => {
    const at = new Int32Array(new SharedArrayBuffer(16));
    const set = (n: number) => { Atomics.store(at, n, 1); Atomics.notify(at, n); };
    const during: string[] = [];
    const guard = handle({
      budget: (id) => answers.budget(id),
      job: (scope) => {
        during.push(write());
        set(1);
        // The thread does everything that comes before its first lock, and then waits for this transaction.
        during.push(Atomics.wait(at, 2, 0, 700), write());
        return { id: "permit", scope };
      },
    });
    working(guard, "task-1");
    expect(write()).toBe("wrote");
    const thread = openInThread(at.buffer);
    const failed: unknown[] = [], end = new Promise((resolve) => thread.once("exit", resolve));
    thread.on("error", (err) => failed.push(err));
    try {
      await expect.poll(() => Atomics.load(at, 0), { timeout: 10_000 }).toBe(1);
      expect(sent(submit(guard, "task-1", "j1"))).toEqual(["j1"]);
      expect(during).toEqual(["database is locked", "timed-out", "database is locked"]);
      await expect.poll(() => Atomics.load(at, 2), { timeout: 10_000 }).toBe(1);
      expect((await hubOnce("task-2")).last).toBe("work-held");
    } finally {
      set(1);
      set(3);
      await end;
    }
    expect(failed).toEqual([]);
  }, 30_000);

  it("refuse a file that was empty at first and that another program fills meanwhile", async () => {
    const at = new Int32Array(new SharedArrayBuffer(16)), other = new DatabaseSync(file);
    chmodSync(file, 0o600);
    other.exec("BEGIN IMMEDIATE; CREATE TABLE workstreams(id TEXT)");
    expect(statSync(file).size).toBe(0);
    Atomics.store(at, 1, 1);
    const thread = openInThread(at.buffer);
    const failed = new Promise<Error>((resolve) => thread.once("error", resolve));
    await expect.poll(() => Atomics.load(at, 0), { timeout: 10_000 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    other.exec("COMMIT");
    const filled = readFileSync(file);
    expect((await failed).message).toContain("belongs to something else");
    expect(readFileSync(file).equals(filled)).toBe(true);
    other.close();
  }, 30_000);

  it("that ask at the same moment submit the work once", async () => {
    const hubs = [1, 2, 3, 4, 5, 6].map((n) => hub(`task-${n}`));
    await Promise.all(hubs.map((h) => h.ready));
    writeFileSync(join(dir, "go"), "");
    const ends = await Promise.all(hubs.map((h) => h.end));
    expect(ends.map((e) => e.err)).toEqual(ends.map(() => ""));
    expect(ends.map((e) => e.last).sort()).toEqual(["applied", ...Array(5).fill("work-held")]);
    expect(cluster()).toHaveLength(1);
  }, 30_000);

  it.each(["before", "after"])("killed just %s the submission leave the work held for every task", async (stop) => {
    const first = hub("task-1", stop);
    await first.ready;
    writeFileSync(join(dir, "go"), "");
    expect((await first.end).signal).toBe("SIGKILL");
    expect(cluster()).toEqual(stop === "after" ? ["task-1-job"] : []);

    // The next Hub process finds a submission that it knows nothing more about.
    const guard = handle();
    expect(guard.read("task-1")!.jobs).toMatchObject([{ submission: "task-1-job", state: "sent", jobId: null }]);
    expect(guard.restarted().flatMap((t) => t.effects)).toEqual([]);
    expect(guard.read("task-1")!.jobs[0]!.state).toBe("unknown");
    working(guard, "task-2");
    expect(why(submit(guard, "task-2", "retry"))).toBe("work-held");
    expect((await hubOnce("task-3")).last).toBe("work-held");
    expect(cluster()).toHaveLength(stop === "after" ? 1 : 0);

    if (stop === "after") {
      guard.tell({ type: "job.submitted", task: "task-1", submission: "task-1-job", jobId: "77" });
      expect(why(submit(guard, "task-2", "retry"))).toBe("work-held");
    } else {
      guard.tell({ type: "job.notFound", task: "task-1", submission: "task-1-job", proof: true });
      expect(sent(submit(guard, "task-2", "retry"))).toEqual(["retry"]);
    }
  }, 30_000);
});
async function hubOnce(task: string) {
  const child = hub(task);
  await child.ready;
  writeFileSync(join(dir, "go"), "");
  return child.end;
}

// ---- Any order ----------------------------------------------------------------------------------------------------

/** The same numbers in every run. */
function numbers(seed: number) {
  let n = seed;
  return (below: number) => {
    n = (Math.imul(n, 1_103_515_245) + 12_345) >>> 0;
    return (n >>> 8) % below;
  };
}

it("never lets two runs of the same work overlap on a simulated cluster, in any order of events", () => {
  const seen = { submitted: 0, held: 0, reruns: 0, lost: 0, absent: 0, restarts: 0 };
  const tasks = ["task-1", "task-2", "task-3"];
  for (let seed = 1; seed <= 8; seed++) {
    const any = numbers(seed);
    rmSync(file, { force: true });
    answers = new Answers();
    let guards = [handle(), handle()];
    for (const task of tasks) working(guards[0]!, task, { limit: 3 });
    // What really happened, which the guard only learns from events.
    const real = new Map<string, { task: string; inputs: string; took: boolean; ended: boolean }>();
    for (let i = 0; i < 50; i++) {
      const guard = guards[any(2)]!, task = tasks[any(3)]!, at = `seed ${seed}, event ${i}`;
      const [id, job] = [...real][any(real.size || 1)] ?? [];
      switch (any(6)) {
        case 0: case 1: {
          const submission = `j${any(12)}`, inputs = sha(`input ${any(2)}`);
          const old = [...real].filter(([, j]) => j.inputs === inputs && j.took), rerunOf = any(2) ? old.at(-1)?.[0] ?? null : null;
          const done = submit(guard, task, submission, { inputs, rerunOf, permitted: any(5) > 0 });
          seen.held += Number(why(done) === "work-held");
          for (const e of done.effects) {
            expect(e, at).toMatchObject({ type: "job.submit", submission });
            expect(real.has(submission), at).toBe(false);
            expect(old.filter(([, j]) => !j.ended), at).toEqual([]);
            if (old.length) expect(rerunOf, at).not.toBeNull();
            real.set(submission, { task, inputs, took: any(3) > 0, ended: false });
            seen.submitted++;
            seen.reruns += Number(old.length > 0);
          }
          break;
        }
        case 2:
          if (!job) break;
          seen.lost++;
          guard.tell({ type: "job.receiptLost", task: job.task, submission: id! });
          guard.tell({ type: "job.notFound", task: job.task, submission: id!, proof: !job.took });
          seen.absent += Number(!job.took);
          break;
        case 3:
          if (job?.took) guard.tell({ type: "job.submitted", task: job.task, submission: id!, jobId: `id-${id}` });
          break;
        case 4:
          if (!job?.took) break;
          job.ended = true;
          guard.tell(ended(job.task, id!));
          break;
        default:
          if (any(3)) break;
          seen.restarts++;
          for (const g of guards) g.close();
          guards = [handle(), handle()];
          guards[0]!.restarted();
      }
    }
    for (const g of guards) g.close();
  }
  for (const [what, n] of Object.entries(seen)) expect(n, `${what} of ${JSON.stringify(seen)}`).toBeGreaterThan(3);
}, 60_000);
