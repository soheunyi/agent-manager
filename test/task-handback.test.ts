// A task from the phone, from its first message until the laptop Main has it. Simulated events only: nothing here
// starts a chat, opens a connection or submits a job.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newTask, step, type Effect, type MainRef, type PhoneTask, type Step, type TaskEvent } from "../server/taskHandback.ts";

type Simulated = TaskEvent extends infer E ? (E extends { task: string } ? Omit<E, "task"> : never) : never;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const MAIN: MainRef = { enrollment: "laptop-1", chat: "codex-app:main" };
const CLUSTER = "cluster-a", TRAIN = sha("train.sbatch");

/** Keeps only what would be on disk between two events. */
function simulate() {
  let saved = JSON.stringify(newTask("task-1", "project-1", MAIN));
  const effects: Effect[] = [];
  const tell = (event: Simulated, task = "task-1"): Step => {
    const done = step(JSON.parse(saved) as PhoneTask, { ...event, task } as TaskEvent);
    saved = JSON.stringify(done.state);
    effects.push(...done.effects);
    return done;
  };
  return {
    tell, effects,
    get state() { return JSON.parse(saved) as PhoneTask; },
    sent: <T extends Effect["type"]>(type: T) => effects.filter((e): e is Extract<Effect, { type: T }> => e.type === type),
  };
}
type Sim = ReturnType<typeof simulate>;
const message = (id: string, text = id): Simulated => ({ type: "user.message", id, digest: sha(text) });
const yes = (over: object = {}): Simulated => ({ type: "user.decided", id: "yes-1", resource: CLUSTER, script: null, limit: 4, allowed: true, ...over });
const submit = (submission: string, over: object = {}): Simulated =>
  ({ type: "assistant.submits", run: 1, submission, decision: "yes-1", resource: CLUSTER, script: TRAIN, inputs: sha(submission), units: 1, ...over });
const connect = (connection: number, main = MAIN): Simulated => ({ type: "laptop.connected", main, connection });
const accept = (sim: Sim, connection: number, over: object = {}): Simulated =>
  ({ type: "main.accepted", main: MAIN, connection, digest: sim.state.sealed!.digest, ...over });
const why = (done: Step) => (done.result === "refused" ? done.reason : done.result);
const jobs = (sim: Sim) => Object.fromEntries(sim.state.jobs.map((j) => [j.submission, [j.state, j.jobId]]));

/** The assistant works on the first message and may submit. */
function working() {
  const sim = simulate();
  sim.tell(message("m1"));
  sim.tell({ type: "assistant.started", run: 1, session: "s1" });
  sim.tell(yes());
  return sim;
}
const finishTurn = (sim: Sim, turn = 1) => sim.tell({ type: "assistant.idle", run: 1, turn, took: true });

describe("starting the assistant", () => {
  it("takes a message, never a visit to the page or a connection", () => {
    const sim = simulate();
    sim.tell({ type: "page.opened" });
    sim.tell(connect(1));
    sim.tell({ type: "laptop.disconnected", connection: 1 });
    expect([sim.effects, sim.state.holder]).toEqual([[], "nobody"]);
    sim.tell(message("m1"));
    expect(sim.effects).toEqual([{ type: "assistant.start", run: 1, key: "task-1/run-1" }]);
  });

  it("happens once for a message that the browser sends again, and for more messages meanwhile", () => {
    const sim = simulate();
    sim.tell(message("m1"));
    expect(why(sim.tell(message("m1")))).toBe("repeated");
    expect(why(sim.tell(message("m1", "other words")))).toBe("conflict");
    sim.tell(message("m2"));
    sim.tell({ type: "assistant.started", run: 1, session: "s1" });
    sim.tell({ type: "assistant.started", run: 1, session: "s1" });
    sim.tell(message("m2"));
    expect(sim.effects).toEqual([
      { type: "assistant.start", run: 1, key: "task-1/run-1" },
      { type: "assistant.give", run: 1, turn: 1, messages: ["m1", "m2"] },
    ]);
  });

  it("is not repeated while it is unknown, and after a proven failure only for a message that had no start yet", () => {
    const sim = simulate();
    sim.tell(message("m1"));
    sim.tell({ type: "assistant.startLost", run: 1 });
    sim.tell(message("m2"));
    expect(sim.sent("assistant.start")).toHaveLength(1);
    sim.tell({ type: "assistant.gone", run: 1 });
    sim.tell({ type: "assistant.gone", run: 2 });
    for (const id of ["m1", "m2"]) sim.tell(message(id));
    expect(sim.sent("assistant.start").map((e) => e.key)).toEqual(["task-1/run-1", "task-1/run-2"]);
    sim.tell(message("m3"));
    sim.tell({ type: "assistant.started", run: 3, session: "s3" });
    expect(sim.sent("assistant.start")).toHaveLength(3);
    expect(sim.sent("assistant.give")).toEqual([{ type: "assistant.give", run: 3, turn: 1, messages: ["m1", "m2", "m3"] }]);
    // The first one answers after all. It gets no work and is stopped.
    expect(why(sim.tell({ type: "assistant.started", run: 1, session: "s1" }))).toBe("stale-run");
    expect(sim.sent("assistant.stop")).toEqual([{ type: "assistant.stop", run: 1 }]);
  });

  it("is unknown after a restart of the Hub, and its late answer is still taken", () => {
    const sim = simulate();
    sim.tell(message("m1"));
    sim.tell({ type: "restarted" });
    expect(sim.state.run!.state).toBe("unknown");
    sim.tell({ type: "assistant.started", run: 1, session: "s1" });
    expect(sim.effects.map((e) => e.type)).toEqual(["assistant.start", "assistant.give"]);
  });

  it("goes to Main alone if the laptop is there", () => {
    const sim = simulate();
    sim.tell(connect(1));
    sim.tell(message("m1"));
    expect(sim.effects.map((e) => e.type)).toEqual(["main.offer"]);
    expect(sim.state.sealed!.handback.messages).toEqual([{ id: "m1", state: "waiting" }]);
  });

  it("gives a message again only with proof that it never arrived, and keeps one that an ended assistant had", () => {
    const sim = working();
    sim.tell({ type: "restarted" });
    expect(sim.sent("assistant.give")).toHaveLength(1);
    sim.tell({ type: "assistant.idle", run: 1, turn: 1, took: false });
    expect(sim.sent("assistant.give").map((e) => [e.turn, e.messages])).toEqual([[1, ["m1"]], [2, ["m1"]]]);
    sim.tell({ type: "assistant.gone", run: 1 });
    sim.tell(message("m2"));
    sim.tell({ type: "assistant.started", run: 2, session: "s2" });
    sim.tell({ type: "assistant.idle", run: 2, turn: 1, took: true });
    sim.tell(connect(1));
    expect(sim.state.sealed!.handback.messages).toEqual([{ id: "m1", state: "given" }]);
  });
});

describe("what the user allowed", () => {
  it("covers this task, resource and script up to its limit, and nothing without an answer", () => {
    const sim = working();
    expect(why(sim.tell(submit("a", { decision: "none" })))).toBe("not-allowed");
    expect(why(sim.tell(submit("a", { resource: "cluster-b" })))).toBe("not-allowed");
    expect(why(sim.tell(submit("a", { units: 5 })))).toBe("over-limit");
    expect(why(sim.tell(submit("a")))).toBe("applied");
    expect(why(sim.tell(yes({ id: "yes-2" }), "task-2"))).toBe("other-task");
    expect(why(sim.tell(submit("b"), "task-2"))).toBe("other-task");
    sim.tell(yes({ id: "yes-3", resource: "cluster-b", script: TRAIN }));
    expect(why(sim.tell(submit("c", { decision: "yes-3", resource: "cluster-b", script: sha("changed") })))).toBe("not-allowed");
    expect(why(sim.tell(submit("c", { decision: "yes-3", resource: "cluster-b" })))).toBe("applied");
    expect(sim.sent("job.submit").map((e) => e.submission)).toEqual(["a", "c"]);
  });

  it("ends with a later no, which a repeat of the earlier yes does not undo", () => {
    const sim = working();
    sim.tell(yes({ id: "no-1", allowed: false }));
    expect(why(sim.tell(yes()))).toBe("repeated");
    expect(why(sim.tell(submit("a")))).toBe("not-allowed");
    expect(why(sim.tell(submit("a", { decision: "no-1" })))).toBe("not-allowed");
    expect(why(sim.tell(yes({ limit: 40 })))).toBe("conflict");
  });

  it("ends with a no that names no amount, also after a restart and a repeat of either answer", () => {
    const sim = working();
    sim.tell(submit("a"));
    sim.tell({ type: "job.submitted", submission: "a", jobId: "77" });
    const no = yes({ id: "no-1", allowed: false, limit: 0 });
    expect(why(sim.tell(no))).toBe("applied");
    sim.tell({ type: "restarted" });
    expect([why(sim.tell(no)), why(sim.tell(yes()))]).toEqual(["repeated", "repeated"]);
    expect(why(sim.tell(submit("b")))).toBe("not-allowed");
    expect(why(sim.tell(submit("b", { decision: "no-1" })))).toBe("not-allowed");
    expect(sim.sent("job.submit").map((e) => e.submission)).toEqual(["a"]);
    // A later yes still counts the job from before the no.
    sim.tell(yes({ id: "yes-2", limit: 1 }));
    expect(why(sim.tell(submit("b", { decision: "yes-2" })))).toBe("over-limit");
    sim.tell(yes({ id: "yes-3", limit: 2 }));
    expect(why(sim.tell(submit("b", { decision: "yes-3" })))).toBe("applied");
  });

  it("ends only on the resource that the no names", () => {
    const sim = working();
    sim.tell(yes({ id: "b", resource: "cluster-b" }));
    sim.tell(yes({ id: "no-1", allowed: false, limit: 0 }));
    expect(why(sim.tell(submit("a")))).toBe("not-allowed");
    expect(why(sim.tell(submit("a", { decision: "b", resource: "cluster-b" })))).toBe("applied");
  });

  it("needs a positive whole amount for a yes", () => {
    const sim = working();
    for (const limit of [0, -1, 1.5]) expect(why(sim.tell(yes({ id: "yes-2", limit })))).toBe("invalid");
    expect(why(sim.tell(yes({ id: "no-1", allowed: false, limit: -1 })))).toBe("invalid");
    expect(why(sim.tell(submit("a")))).toBe("applied");
  });

  it("counts a submission with an unknown result against the limit", () => {
    const sim = working();
    sim.tell(submit("a", { units: 3 }));
    sim.tell({ type: "job.receiptLost", submission: "a" });
    expect(why(sim.tell(submit("b", { units: 2 })))).toBe("over-limit");
    sim.tell({ type: "job.notFound", submission: "a", proof: true });
    expect(why(sim.tell(submit("b", { units: 2 })))).toBe("applied");
  });
});

describe("a submission whose SSH reply was lost", () => {
  it.each(["job.receiptLost", "restarted"] as const)("is not sent again, also not under a new ID (%s)", (type) => {
    const sim = working(), inputs = sha("seed 1");
    sim.tell(submit("a", { inputs }));
    sim.tell(type === "restarted" ? { type } : { type, submission: "a" });
    expect(jobs(sim)).toEqual({ a: ["unknown", null] });
    expect(why(sim.tell(submit("a", { inputs })))).toBe("repeated");
    expect(why(sim.tell(submit("b", { inputs })))).toBe("unknown-submission");
    // A queue that does not list it proves nothing.
    sim.tell({ type: "job.notFound", submission: "a", proof: false });
    expect(why(sim.tell(submit("b", { inputs })))).toBe("unknown-submission");
    expect(sim.sent("job.submit")).toHaveLength(1);
    sim.tell({ type: "job.submitted", submission: "a", jobId: "77" });
    expect(jobs(sim)).toEqual({ a: ["submitted", "77"] });
  });

  it("keeps its first job ID, and never takes that of another submission", () => {
    const sim = working();
    sim.tell(submit("a"));
    sim.tell(submit("b"));
    sim.tell({ type: "job.submitted", submission: "a", jobId: "77" });
    sim.tell({ type: "job.receiptLost", submission: "b" });
    expect(why(sim.tell({ type: "job.submitted", submission: "a", jobId: "78" }))).toBe("conflict");
    expect(why(sim.tell({ type: "job.submitted", submission: "b", jobId: "77" }))).toBe("conflict");
    expect(why(sim.tell({ type: "job.reported", submission: "b", jobId: "77", status: "running", outcome: null }))).toBe("conflict");
    expect(why(sim.tell({ type: "job.notFound", submission: "a", proof: true }))).toBe("conflict");
    expect(jobs(sim)).toEqual({ a: ["submitted", "77"], b: ["unknown", null] });
  });
});

describe("the return of the laptop", () => {
  it("waits for the turn and the last SSH reply, then hands over by itself and leaves the job running", () => {
    const sim = working();
    sim.tell(submit("a"));
    sim.tell({ type: "assistant.note", run: 1, id: "n1", kind: "script", ref: "train.sbatch@r2" });
    sim.tell(connect(1));
    sim.tell(message("m2"));
    expect(why(sim.tell(submit("b")))).toBe("handing-back");
    finishTurn(sim);
    expect(sim.state.holder).toBe("assistant");
    sim.tell({ type: "job.submitted", submission: "a", jobId: "77" });
    expect(sim.state.holder).toBe("sealed");
    sim.tell(accept(sim, 1));
    expect(sim.state.holder).toBe("main");
    const [offer] = sim.sent("main.offer");
    expect(offer!.digest).toBe(sha(JSON.stringify(offer!.handback)));
    expect(offer!.handback).toMatchObject({
      task: "task-1", project: "project-1", assistantUnknown: false,
      messages: [{ id: "m2", state: "waiting" }],
      decisions: [{ id: "yes-1", resource: CLUSTER, limit: 4, used: 1, allowed: true }],
      jobs: [{ submission: "a", script: TRAIN, state: "submitted", jobId: "77" }],
      notes: [{ id: "n1", kind: "script", ref: "train.sbatch@r2" }],
    });
    expect(sim.effects.map((e) => e.type)).toEqual(["assistant.start", "assistant.give", "job.submit", "main.offer", "assistant.stop"]);
  });

  it("passes on a submission that is still unknown, and tells Main later what became of it", () => {
    const sim = working();
    sim.tell(submit("a"));
    sim.tell({ type: "job.receiptLost", submission: "a" });
    finishTurn(sim);
    sim.tell(connect(1));
    expect(sim.state.sealed!.handback.jobs).toMatchObject([{ submission: "a", state: "unknown", jobId: null }]);
    sim.tell(accept(sim, 1));
    sim.tell({ type: "laptop.disconnected", connection: 1 });
    sim.tell({ type: "job.submitted", submission: "a", jobId: "77" });
    sim.tell({ type: "job.reported", submission: "a", jobId: "77", status: "ended", outcome: "COMPLETED" });
    expect(sim.sent("main.update")).toEqual([]);
    for (const n of [2, 3]) sim.tell(connect(n));
    expect(sim.sent("main.update").map((e) => [e.connection, e.seq, e.job.jobId, e.job.outcome])).toEqual([[2, 2, "77", "COMPLETED"], [3, 2, "77", "COMPLETED"]]);
    sim.tell({ type: "main.sawUpdate", main: MAIN, connection: 3, seq: 2 });
    sim.tell(connect(4));
    expect(sim.sent("main.update")).toHaveLength(2);
  });

  it("tells a connected Main at once how a job goes on, and never that an ended job runs", () => {
    const sim = working();
    const report = (status: "running" | "ended", outcome: string | null = null) => sim.tell({ type: "job.reported", submission: "a", jobId: "77", status, outcome });
    sim.tell(submit("a"));
    report("running");
    finishTurn(sim);
    sim.tell(connect(1));
    sim.tell(accept(sim, 1));
    report("ended", "FAILED");
    expect(why(report("running"))).toBe("repeated");
    expect(sim.sent("main.update").map((e) => [e.connection, e.job.status, e.job.outcome])).toEqual([[1, "ended", "FAILED"]]);
  });

  it("needs a new connection after a restart of the Hub", () => {
    const sim = working();
    finishTurn(sim);
    sim.tell(connect(1));
    sim.tell({ type: "restarted" });
    expect(why(sim.tell(accept(sim, 1)))).toBe("stale-connection");
    sim.tell(connect(2));
    expect(why(sim.tell(accept(sim, 2)))).toBe("applied");
  });

  it("does nothing if the laptop leaves before the safe point", () => {
    const sim = working();
    sim.tell(connect(1));
    sim.tell(message("m2"));
    sim.tell({ type: "laptop.disconnected", connection: 1 });
    finishTurn(sim);
    expect(sim.state.holder).toBe("assistant");
    expect(sim.sent("assistant.give").at(-1)).toMatchObject({ turn: 2, messages: ["m2"] });
    expect(why(sim.tell(submit("a")))).toBe("applied");
    expect(sim.sent("main.offer")).toEqual([]);
  });

  it("offers the same handback after every reconnection, and Main takes it once", () => {
    const sim = working();
    finishTurn(sim);
    for (const n of [1, 2, 3]) {
      sim.tell(connect(n));
      sim.tell(connect(n));
      if (n < 3) sim.tell({ type: "laptop.disconnected", connection: n });
    }
    sim.tell({ type: "laptop.disconnected", connection: 2 }); // Late, about an earlier connection.
    expect(sim.sent("main.offer").map((e) => e.connection)).toEqual([1, 2, 3]);
    expect(new Set(sim.sent("main.offer").map((e) => e.digest)).size).toBe(1);
    expect(why(sim.tell(accept(sim, 3)))).toBe("applied");
    expect(why(sim.tell(accept(sim, 3)))).toBe("repeated");
    sim.tell(connect(4));
    expect(sim.sent("main.offer")).toHaveLength(3);
    expect([sim.sent("assistant.start").length, sim.sent("assistant.stop").length]).toEqual([1, 1]);
  });

  it("never goes back to the assistant once it is sealed, also if the reply of Main was lost", () => {
    const sim = working();
    finishTurn(sim);
    sim.tell(connect(1));
    const { digest } = sim.state.sealed!;
    sim.tell({ type: "laptop.disconnected", connection: 1 });
    sim.tell({ type: "restarted" });
    expect(why(sim.tell(message("m2")))).toBe("sealed");
    expect(why(sim.tell(message("m1")))).toBe("repeated");
    expect(why(sim.tell(submit("a")))).toBe("sealed");
    expect(why(sim.tell(yes({ id: "yes-2" })))).toBe("sealed");
    expect(why(sim.tell({ type: "assistant.started", run: 1, session: "s1" }))).toBe("stale-run");
    sim.tell(connect(2));
    expect(sim.state.sealed!.digest).toBe(digest);
    expect(why(sim.tell(accept(sim, 2)))).toBe("applied");
    expect(sim.sent("job.submit")).toEqual([]);
  });

  it("does not wait for an assistant that may never have started", () => {
    const sim = simulate();
    sim.tell(message("m1"));
    sim.tell({ type: "assistant.startLost", run: 1 });
    sim.tell(connect(1));
    expect(sim.state.sealed!.handback).toMatchObject({ assistantUnknown: true, messages: [{ id: "m1", state: "waiting" }] });
    expect(sim.sent("assistant.stop")).toHaveLength(1);
  });
});

describe("a stale Main", () => {
  const moved: MainRef = { ...MAIN, chat: "codex-app:new" };

  it.each([["another chat", moved], ["a new enrollment of the laptop", { ...MAIN, enrollment: "laptop-2" }]])("gets nothing as %s", (_name, other) => {
    const sim = working();
    finishTurn(sim);
    sim.tell(connect(1, other));
    expect([sim.state.holder, sim.state.otherMain, sim.sent("main.offer")]).toEqual(["assistant", true, []]);
    sim.tell(connect(2));
    expect(why(sim.tell(accept(sim, 2, { main: other })))).toBe("not-this-main");
    expect(sim.state.holder).toBe("sealed");
  });

  it("cannot accept after the laptop has another Main, or through an earlier connection or another handback", () => {
    const sim = working();
    finishTurn(sim);
    sim.tell(connect(1));
    sim.tell(connect(2, moved));
    expect(why(sim.tell(accept(sim, 1)))).toBe("stale-connection");
    expect(why(sim.tell(accept(sim, 2)))).toBe("stale-connection");
    expect(why(sim.tell(connect(1)))).toBe("stale-connection");
    sim.tell(connect(3));
    expect(why(sim.tell(accept(sim, 2)))).toBe("stale-connection");
    expect(why(sim.tell(accept(sim, 3, { digest: sha("other") })))).toBe("stale-handback");
    expect(why(sim.tell(accept(sim, 3)))).toBe("applied");
  });
});

describe("while it is not certain that the original Main is away", () => {
  const other: MainRef = { ...MAIN, chat: "codex-app:new" };
  const work = (sim: Sim) => sim.effects.filter((e) => ["assistant.start", "assistant.give", "job.submit"].includes(e.type)).length;

  it("the assistant gets no new message and submits nothing once the laptop has another Main", () => {
    const sim = working();
    sim.tell(connect(1));
    sim.tell(message("m2"));
    sim.tell(connect(2, other));
    const before = work(sim);
    finishTurn(sim);
    expect(why(sim.tell(submit("a")))).toBe("on-hold");
    sim.tell({ type: "laptop.disconnected", connection: 2 });
    sim.tell({ type: "restarted" });
    expect(why(sim.tell(submit("a")))).toBe("on-hold");
    sim.tell(message("m3"));
    sim.tell({ type: "assistant.gone", run: 1 });
    sim.tell(message("m4"));
    expect([work(sim), sim.sent("main.offer")]).toEqual([before, []]);
    // The original Main is back and gets everything.
    sim.tell(connect(3));
    expect(sim.state.sealed!.handback.messages.map((m) => m.id)).toEqual(["m2", "m3", "m4"]);
    expect(work(sim)).toBe(before);
  });

  it("no assistant starts for a first message, also after a restart", () => {
    const sim = simulate();
    sim.tell(connect(1, other));
    sim.tell(message("m1"));
    sim.tell({ type: "restarted" });
    sim.tell(message("m2"));
    expect([sim.effects, sim.state.messages.length]).toEqual([[], 2]);
    sim.tell(connect(2));
    expect(sim.effects.map((e) => e.type)).toEqual(["main.offer"]);
  });

  it("an assistant that was already asked for gets no message", () => {
    const sim = simulate();
    sim.tell(message("m1"));
    sim.tell(connect(1, other));
    expect(why(sim.tell({ type: "assistant.started", run: 1, session: "s1" }))).toBe("applied");
    expect(sim.sent("assistant.give")).toEqual([]);
  });

  it("a change of Main during the connection counts, and the same connection does not bring the old one back", () => {
    const sim = working();
    sim.tell(connect(1));
    expect(why(sim.tell(connect(1, other)))).toBe("applied");
    finishTurn(sim);
    expect(why(sim.tell(connect(1)))).toBe("stale-connection");
    expect([sim.state.otherMain, sim.state.connected, sim.sent("main.offer")]).toEqual([true, false, []]);
    sim.tell(connect(2));
    expect(sim.state.holder).toBe("sealed");
  });

  it("news of another Main also counts after its connection ended, until the original one has a newer connection", () => {
    const sealed = simulate();
    for (const sim of [simulate(), sealed]) {
      if (sim === sealed) sim.tell(message("m1")); // Starts an assistant, and the task is sealed when Main connects.
      sim.tell(connect(1));
      sim.tell({ type: "laptop.disconnected", connection: 1 });
      expect(why(sim.tell(connect(1)))).toBe("stale-connection");
      expect(sim.state.otherMain).toBe(false);
      expect(why(sim.tell(connect(1, other)))).toBe("applied");
      const before = work(sim);
      sim.tell({ type: "laptop.disconnected", connection: 1 });
      sim.tell({ type: "restarted" });
      expect(why(sim.tell(connect(1)))).toBe("stale-connection");
      if (sim !== sealed) sim.tell(message("m1"));
      expect([sim.state.otherMain, work(sim)]).toEqual([true, before]);
      sim.tell(connect(2));
      expect([sim.state.otherMain, sim.sent("main.offer").at(-1)!.connection]).toEqual([false, 2]);
    }
  });

  it("news of another Main from before the latest connection holds nothing", () => {
    const sim = simulate();
    sim.tell(connect(1));
    sim.tell(connect(2));
    sim.tell({ type: "laptop.disconnected", connection: 2 });
    expect(why(sim.tell(connect(1, other)))).toBe("stale-connection");
    sim.tell(message("m1"));
    expect(sim.effects.map((e) => e.type)).toEqual(["assistant.start"]);
  });

  it("a restart of the Hub during a connection holds the work until the laptop is back or certainly gone", () => {
    for (const back of [true, false]) {
      const sim = simulate();
      sim.tell(connect(1));
      sim.tell({ type: "restarted" });
      sim.tell({ type: "restarted" });
      sim.tell(message("m1"));
      expect(sim.effects).toEqual([]);
      sim.tell(back ? connect(2) : { type: "laptop.disconnected", connection: 1 });
      expect(sim.effects.map((e) => e.type)).toEqual([back ? "main.offer" : "assistant.start"]);
    }
  });

  it("a restart in the middle of a turn does not let it submit", () => {
    const sim = working();
    sim.tell(connect(1));
    sim.tell({ type: "restarted" });
    expect(why(sim.tell(submit("a")))).toBe("on-hold");
    sim.tell({ type: "laptop.disconnected", connection: 1 });
    expect(why(sim.tell(submit("a")))).toBe("applied");
  });
});

describe("the same work under a new ID", () => {
  const inputs = sha("seed 1");

  it.each(["running", "ended"] as const)("is refused after the lost submission turned out to be %s", (status) => {
    const sim = working();
    sim.tell(submit("j", { inputs }));
    sim.tell({ type: "job.receiptLost", submission: "j" });
    sim.tell({ type: "job.reported", submission: "j", jobId: "77", status, outcome: null });
    expect(why(sim.tell(submit("k", { inputs })))).toBe("already-submitted");
    sim.tell(yes({ id: "yes-2", limit: 9 }));
    expect(why(sim.tell(submit("k", { inputs, decision: "yes-2" })))).toBe("already-submitted");
    expect(sim.sent("job.submit").map((e) => e.submission)).toEqual(["j"]);
  });

  it("is refused after an ordinary receipt, and free only with proof that no job exists", () => {
    const sim = working();
    sim.tell(submit("j", { inputs }));
    sim.tell({ type: "job.submitted", submission: "j", jobId: "77" });
    expect(why(sim.tell(submit("k", { inputs })))).toBe("already-submitted");
    const free = working();
    free.tell(submit("j", { inputs }));
    free.tell({ type: "job.notFound", submission: "j", proof: true });
    expect(why(free.tell(submit("k", { inputs })))).toBe("applied");
    // The first job exists after all. Both are facts now, and a third one is refused.
    free.tell({ type: "job.submitted", submission: "j", jobId: "77" });
    expect(why(free.tell(submit("l", { inputs })))).not.toBe("applied");
  });
});

describe("a new answer with another limit", () => {
  it.each([
    ["unknown", { type: "job.receiptLost", submission: "j" }],
    ["running", { type: "job.reported", submission: "j", jobId: "77", status: "running", outcome: null }],
    ["ended", { type: "job.reported", submission: "j", jobId: "77", status: "ended", outcome: "FAILED" }],
  ] as [string, Simulated][])("counts the %s job under the earlier answer", (_name, event) => {
    const sim = working();
    sim.tell(submit("j"));
    sim.tell(event);
    sim.tell(yes({ id: "less", limit: 1 }));
    expect(why(sim.tell(submit("k", { decision: "less" })))).toBe("over-limit");
    sim.tell(yes({ id: "more", limit: 2 }));
    expect(why(sim.tell(submit("k", { decision: "more" })))).toBe("applied");
    expect(why(sim.tell(submit("l", { decision: "more" })))).toBe("over-limit");
  });

  it("leaves out a job that certainly does not exist, and one on another resource", () => {
    const sim = working();
    sim.tell(yes({ id: "b", resource: "cluster-b", limit: 1 }));
    sim.tell(submit("j"));
    expect(why(sim.tell(submit("i", { decision: "b", resource: "cluster-b" })))).toBe("applied");
    sim.tell({ type: "job.notFound", submission: "j", proof: true });
    sim.tell(yes({ id: "less", limit: 1 }));
    expect(why(sim.tell(submit("k", { decision: "less" })))).toBe("applied");
  });
});

describe("how a job ended", () => {
  const ended = (outcome: string | null): Simulated => ({ type: "job.reported", submission: "j", jobId: "77", status: "ended", outcome });
  function away() {
    const sim = working();
    sim.tell(submit("j"));
    sim.tell({ type: "job.submitted", submission: "j", jobId: "77" });
    finishTurn(sim);
    sim.tell(connect(1));
    sim.tell({ type: "laptop.disconnected", connection: 1 });
    return sim;
  }
  const news = (sim: Sim) => {
    sim.tell(connect(2));
    return sim.sent("main.update").map(({ job }) => [job.status, job.outcome, job.otherOutcomes]);
  };

  it("is kept when a later report says less", () => {
    const sim = away();
    sim.tell(ended("FAILED"));
    expect(why(sim.tell(ended(null)))).toBe("repeated");
    expect(why(sim.tell({ type: "job.reported", submission: "j", jobId: "77", status: "running", outcome: null }))).toBe("repeated");
    expect(news(sim)).toEqual([["ended", "FAILED", []]]);
  });

  it("is added when a later report says more", () => {
    const sim = away();
    sim.tell(ended(null));
    sim.tell(ended("FAILED"));
    expect(news(sim)).toEqual([["ended", "FAILED", []]]);
  });

  it("goes to Main with each contradiction, in the order of arrival", () => {
    const sim = away();
    for (const outcome of ["FAILED", "COMPLETED", "FAILED", "COMPLETED", null]) sim.tell(ended(outcome));
    expect(news(sim)).toEqual([["ended", "FAILED", ["COMPLETED"]]]);
  });

  it("does not change a handback that is already sealed, also without a trip to disk", () => {
    const sim = working();
    sim.tell(submit("j"));
    sim.tell(ended("FAILED"));
    finishTurn(sim);
    let state = step(sim.state, { ...connect(1), task: "task-1" } as TaskEvent).state;
    state = step(state, { ...ended("COMPLETED"), task: "task-1" } as TaskEvent).state;
    expect(state.jobs[0]!.otherOutcomes).toEqual(["COMPLETED"]);
    expect(sha(JSON.stringify(state.sealed!.handback))).toBe(state.sealed!.digest);
  });

  it("is not accepted for a job that still runs", () => {
    const sim = working();
    sim.tell(submit("j"));
    expect(why(sim.tell({ type: "job.reported", submission: "j", jobId: "77", status: "running", outcome: "FAILED" }))).toBe("invalid");
  });
});

/** The same numbers in every run. */
function numbers(seed: number) {
  let n = seed;
  return (below: number) => {
    n = (Math.imul(n, 1_103_515_245) + 12_345) >>> 0;
    return (n >>> 8) % below;
  };
}

it("keeps its promises in any order of events, with repeats", () => {
  const seen = { sealed: 0, main: 0, jobs: 0, updates: 0, runs: 0, held: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    const any = numbers(seed), sim = simulate();
    const taken = new Set<string>(), jobIds = new Map<string, string>();
    let digest: string | null = null;
    for (const first of [message("m0"), { type: "assistant.started", run: 1, session: "s1" }, yes({ id: "d0", limit: 2 })] as const) sim.tell(first);
    taken.add("m0");
    // The laptop stays away at first, so that there is something to hand over.
    const pick = (away: boolean): Simulated => {
      const run = Math.max(1, (sim.state.run?.n ?? 1) - any(2)), submission = `j${any(5)}`, connection = Math.max(1, sim.state.connection + any(3) - 1);
      const main = any(6) ? MAIN : { ...MAIN, chat: "codex-app:new" };
      const all: Simulated[] = [
        { type: "page.opened" }, message(`m${any(6)}`), message(`m${any(6)}`),
        any(4) ? yes({ id: `d${any(4)}`, limit: 2 }) : yes({ id: `d${any(4)}`, allowed: false, limit: 0 }),
        { type: "assistant.started", run, session: `s${run}` }, { type: "assistant.started", run, session: `s${run}` },
        any(4) ? { type: "assistant.startLost", run } : { type: "assistant.gone", run },
        { type: "assistant.idle", run, turn: sim.state.run?.turn ?? 1, took: any(4) > 0 },
        submit(submission, { run, decision: `d${any(4)}`, inputs: sha(`input ${any(2)}`) }), submit(submission, { run, decision: `d${any(4)}`, inputs: sha(`input ${any(2)}`) }),
        { type: "job.submitted", submission, jobId: `id-${submission}` }, { type: "job.receiptLost", submission },
        { type: "job.notFound", submission, proof: false },
        { type: "job.reported", submission, jobId: `id-${submission}`, ...(any(3) ? { status: "ended", outcome: [null, "FAILED", "COMPLETED"][any(3)]! } : { status: "running", outcome: null }) },
        { type: "restarted" }, ...(away ? [] : [connect(connection, main), { type: "laptop.disconnected", connection } as const]),
        { type: "main.accepted", main, connection, digest: sim.state.sealed?.digest ?? sha("none") },
      ];
      return all[any(all.length)]!;
    };
    for (let i = 0; i < 60; i++) {
      const event = pick(i < 30), before = sim.state, done = sim.tell(event), now = sim.state, at = `seed ${seed}, event ${i}: ${JSON.stringify(event)}`;
      const types = done.effects.map((e) => e.type);
      if (done.result !== "applied") expect(now, at).toEqual(before);
      if (event.type === "user.message" && done.result === "applied") taken.add(event.id);
      // One assistant at a time, and none after the seal.
      if (types.includes("assistant.start")) expect(before.run === null || before.run.state === "gone" || event.type === "assistant.gone", at).toBe(true);
      if (digest !== null) {
        expect(now.sealed!.digest, at).toBe(digest);
        for (const t of ["assistant.start", "assistant.give", "job.submit"] as const) expect(types, at).not.toContain(t);
      }
      // No submission runs over an unknown one or over what the user allowed.
      for (const e of done.effects) if (e.type === "job.submit") {
        expect(before.jobs.filter((j) => j.inputs === e.inputs), at).toEqual([]);
        const decision = before.decisions.find((d) => d.id === e.decision)!;
        expect([decision.allowed, decision.current], at).toEqual([true, true]);
        expect(now.jobs.length, at).toBeLessThanOrEqual(decision.limit);
      }
      // Nothing new starts while another Main, or an unclear one, may have the project.
      if ((before.otherMain || before.unclear) && (now.otherMain || now.unclear)) for (const t of ["assistant.start", "assistant.give", "job.submit"] as const) {
        expect(types, at).not.toContain(t);
        seen.held++;
      }
      // Nothing that is known about a job is lost.
      for (const was of before.jobs) {
        const is = now.jobs.find((j) => j.submission === was.submission)!;
        if (was.jobId) expect(is.jobId, at).toBe(was.jobId);
        if (was.status === "ended") expect(is.status, at).toBe("ended");
        if (was.outcome) expect([is.outcome, ...is.otherOutcomes].slice(0, 1 + was.otherOutcomes.length), at).toEqual([was.outcome, ...was.otherOutcomes]);
      }
      // A repeat changes nothing and asks for no work.
      if (event.type !== "restarted") {
        const again = sim.tell(event);
        expect(sim.state, `repeat of ${at}`).toEqual(now);
        expect(again.effects.filter((e) => e.type !== "assistant.stop"), `repeat of ${at}`).toEqual([]);
      }
      digest = now.sealed?.digest ?? null;
      for (const j of now.jobs) if (j.jobId) jobIds.set(j.submission, j.jobId);
    }
    const end = sim.state, submitted = sim.sent("job.submit").map((e) => e.submission);
    expect(new Set(submitted).size).toBe(submitted.length);
    expect(sim.sent("assistant.start").length).toBeLessThanOrEqual(taken.size);
    expect(end.messages.map((m) => m.id).sort()).toEqual([...taken].sort());
    // Main learns every job ID, from the handback or from the news after it.
    if (end.sealed) for (const [submission, jobId] of jobIds) {
      const told = [...end.sealed.handback.jobs, ...end.updates.map((u) => u.job)];
      expect(told.some((j) => j.submission === submission && j.jobId === jobId), `seed ${seed}`).toBe(true);
    }
    seen.sealed += Number(end.sealed !== null);
    seen.main += Number(end.holder === "main");
    seen.jobs += submitted.length;
    seen.updates += end.updates.length;
    seen.runs += Number((end.run?.n ?? 0) > 1);
  }
  // The sequences reach what they are meant to check.
  for (const [what, n] of Object.entries(seen)) expect(n, `${what} of ${JSON.stringify(seen)}`).toBeGreaterThan(20);
});
