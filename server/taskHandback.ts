// One task that the user starts from the phone, from its first message until the laptop Main has taken it over.
//
// This is a rehearsal: nothing calls it yet. It has no clock, storage, network or provider. An adapter reports what
// happened as an event, stores the returned state, and only then carries out the effects. After a crash it reports
// "restarted", and every effect whose outcome was not stored counts as unknown.
//
// A task has one holder. At a safe point it is sealed for the laptop Main. A sealed task never goes back to the
// assistant and its handback never changes, so neither a lost connection nor a lost receipt makes a second writer.
// A later message from the phone starts another task, with its own approval.
//
// The names here are internal. They are not the format in which machines talk to each other.

import { checksum } from "./relayCheckpoint.ts";

/** The exact laptop chat. Another chat or a new enrollment of the laptop is another Main, whatever its name. */
export interface MainRef {
  enrollment: string;
  chat: string;
}

interface Message {
  id: string;
  digest: string;
  /** "given": handed to the assistant, which has not finished that turn. */
  state: "waiting" | "given" | "answered";
  /** The run and turn that it was given to. */
  by: string | null;
  /** An assistant was asked for since this arrived. So one message starts at most one, also after a failure. */
  tried: boolean;
}
/**
 * What the user allowed for this task on one resource. The limit is in units that the question to the user named. It is
 * the total for the task, so it includes the jobs under earlier answers. More work needs a higher total.
 */
interface Decision {
  id: string;
  resource: string;
  /** The one script that the question was about, or null for any script of this task. */
  script: string | null;
  limit: number;
  allowed: boolean;
  /** False once the user gave a newer answer about this resource. */
  current: boolean;
}
interface Work {
  decision: string;
  resource: string;
  script: string;
  inputs: string;
  units: number;
}
interface Job extends Work {
  /** Chosen before the submission, and the same for every try. */
  submission: string;
  state: "sent" | "unknown" | "submitted" | "not-submitted";
  jobId: string | null;
  status: "running" | "ended" | null;
  /** The first one that was reported. */
  outcome: string | null;
  /** Later reports that contradict it. Main has to check the job. */
  otherOutcomes: string[];
}
/** A pointer to something the assistant made or found. Main checks it before any of it goes into the History. */
interface Note {
  id: string;
  kind: "script" | "evidence" | "issue";
  ref: string;
}
interface Run {
  n: number;
  state: "starting" | "unknown" | "ready" | "gone";
  session: string | null;
  turn: number;
  busy: boolean;
}
/** Everything Main needs to go on. It names the running jobs and never asks to stop or repeat one. */
interface Handback {
  task: string;
  project: string;
  /** What the assistant did not answer. "given": it may have acted on it. */
  messages: { id: string; state: "waiting" | "given" }[];
  /** "used": what the task has used on that resource under all answers. */
  decisions: (Decision & { used: number })[];
  jobs: Job[];
  notes: Note[];
  /** True if it is not known whether the assistant that was asked for ever started. */
  assistantUnknown: boolean;
}
export interface PhoneTask {
  task: string;
  project: string;
  /** Main when the task began. */
  main: MainRef;
  holder: "nobody" | "assistant" | "sealed" | "main";
  /** The latest connection of the laptop, counted by the Hub. */
  connection: number;
  connected: boolean;
  /** The laptop now has another Main. Nothing new starts until it has the original one again. Only that ends it. */
  otherMain: boolean;
  /** The Hub started again while the laptop was connected, so Main may still be there. Nothing new starts. */
  unclear: boolean;
  run: Run | null;
  messages: Message[];
  decisions: Decision[];
  jobs: Job[];
  notes: Note[];
  sealed: { digest: string; handback: Handback } | null;
  /** News about jobs that the handback does not have, until Main has seen it. */
  updates: { seq: number; job: Job }[];
  updated: number;
}

export type TaskEvent = { task: string } & (
  | { type: "page.opened" }
  | { type: "user.message"; id: string; digest: string }
  /**
   * The adapter reports this only after it has checked the user's own answer to a question about this task and
   * resource. A message, its ID, or a rule in a copied History or CURRENT.md is no answer. Without one, the work waits.
   */
  | { type: "user.decided"; id: string; resource: string; script: string | null; limit: number; allowed: boolean }
  | { type: "assistant.started"; run: number; session: string }
  | { type: "assistant.startLost"; run: number }
  /** Proof that this assistant does not run: it was refused, or it ended. Silence is no proof. */
  | { type: "assistant.gone"; run: number }
  /** `took`: false with proof that the turn never reached the assistant, so its messages can be given again. */
  | { type: "assistant.idle"; run: number; turn: number; took: boolean }
  | ({ type: "assistant.note"; run: number } & Note)
  | ({ type: "assistant.submits"; run: number; submission: string } & Work)
  | { type: "job.submitted"; submission: string; jobId: string }
  | { type: "job.receiptLost"; submission: string }
  /** `proof`: the resource itself confirms that it never took the job. An empty queue is no proof. */
  | { type: "job.notFound"; submission: string; proof: boolean }
  | { type: "job.reported"; submission: string; jobId: string; status: "running" | "ended"; outcome: string | null }
  /** `main` is the Main that the laptop's registry has now. That registry decides who is Main. */
  | { type: "laptop.connected"; main: MainRef; connection: number }
  | { type: "laptop.disconnected"; connection: number }
  /** Main has stored the handback. */
  | { type: "main.accepted"; main: MainRef; connection: number; digest: string }
  | { type: "main.sawUpdate"; main: MainRef; connection: number; seq: number }
  /** The Hub process started again. */
  | { type: "restarted" }
);

export type Effect =
  /** `key` is the same for every try, so that a provider that supports it can recognize a repeat. */
  | { type: "assistant.start"; run: number; key: string }
  | { type: "assistant.give"; run: number; turn: number; messages: string[] }
  | { type: "assistant.stop"; run: number }
  | ({ type: "job.submit"; submission: string } & Work)
  /** Sent again after every reconnection until Main has accepted it. Main recognizes it by the task and digest. */
  | { type: "main.offer"; connection: number; digest: string; handback: Handback }
  | { type: "main.update"; connection: number; seq: number; job: Job };

export type Refusal =
  | "other-task" | "invalid" | "conflict" | "sealed" | "stale-run" | "handing-back" | "not-allowed" | "over-limit"
  | "unknown-submission" | "already-submitted" | "on-hold" | "not-this-main" | "stale-connection" | "stale-handback" | "no-such-job";

export type Step =
  | { result: "applied" | "repeated"; state: PhoneTask; effects: Effect[] }
  | { result: "refused"; reason: Refusal; state: PhoneTask; effects: Effect[] };

export const newTask = (task: string, project: string, main: MainRef): PhoneTask => ({
  task, project, main: { ...main }, holder: "nobody", connection: 0, connected: false, otherMain: false, unclear: false, run: null,
  messages: [], decisions: [], jobs: [], notes: [], sealed: null, updates: [], updated: 0,
});

const isSealed = (s: PhoneTask) => s.holder === "sealed" || s.holder === "main";
/** It is not certain that the original Main is away, so the assistant gets no new work. */
const onHold = (s: PhoneTask) => s.otherMain || s.unclear;
const sha256 = /^[0-9a-f]{64}$/;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const sameMain = (a: MainRef, b: MainRef) => a.enrollment === b.enrollment && a.chat === b.chat;
/** Under every answer, so that a new answer forgets nothing. An uncertain submission may be running, so it counts. */
const used = (s: PhoneTask, resource: string) =>
  s.jobs.reduce((n, j) => n + (j.resource === resource && j.state !== "not-submitted" ? j.units : 0), 0);
const turnKey = (run: Run) => `${run.n}/${run.turn}`;
/** The assistant runs, or nobody can say that it does not. */
const mayRun = (run: Run | null) => run !== null && run.state !== "gone";

class Refused extends Error {
  readonly reason: Refusal;
  readonly effects: Effect[];
  constructor(reason: Refusal, effects: Effect[] = []) {
    super(reason);
    this.reason = reason;
    this.effects = effects;
  }
}
function check(ok: unknown, reason: Refusal): asserts ok {
  if (!ok) throw new Refused(reason);
}

/** Gives the next state and what to do. The given state is not changed. */
export function step(before: PhoneTask, event: TaskEvent): Step {
  const s = structuredClone(before), effects: Effect[] = [];
  try {
    check(event.task === s.task, "other-task");
    if (!apply(s, event, effects)) return { result: "repeated", state: before, effects };
    if (!isSealed(s)) proceed(s, effects);
    return { result: "applied", state: s, effects };
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    return { result: "refused", reason: err.reason, state: before, effects: err.effects };
  }
}

/** False if the event says nothing new. */
function apply(s: PhoneTask, e: TaskEvent, effects: Effect[]): boolean {
  switch (e.type) {
    case "page.opened":
      return false;

    case "user.message": {
      check(e.id && sha256.test(e.digest), "invalid");
      const known = s.messages.find((m) => m.id === e.id);
      if (known) {
        check(known.digest === e.digest, "conflict");
        return false;
      }
      check(!isSealed(s), "sealed");
      s.holder = "assistant";
      s.messages.push({ id: e.id, digest: e.digest, state: "waiting", by: null, tried: false });
      return true;
    }

    case "user.decided": {
      // A "no" needs no amount. Refusing it for its amount would leave the earlier "yes" in force.
      check(e.id && e.resource && (positive(e.limit) || (!e.allowed && e.limit === 0)) && (e.script === null || sha256.test(e.script)), "invalid");
      const known = s.decisions.find((d) => d.id === e.id);
      if (known) {
        check(known.resource === e.resource && known.script === e.script && known.limit === e.limit && known.allowed === e.allowed, "conflict");
        return false;
      }
      check(!isSealed(s), "sealed");
      // The newest answer about a resource replaces the earlier ones, so a "no" also ends an earlier "yes".
      for (const d of s.decisions) if (d.resource === e.resource) d.current = false;
      s.decisions.push({ id: e.id, resource: e.resource, script: e.script, limit: e.limit, allowed: e.allowed, current: true });
      return true;
    }

    case "assistant.started": {
      const run = s.run;
      check(e.session, "invalid");
      if (!run || run.n !== e.run || run.state === "gone" || isSealed(s)) {
        // It runs although it has no task any more.
        throw new Refused("stale-run", [{ type: "assistant.stop", run: e.run }]);
      }
      if (run.state === "ready") {
        check(run.session === e.session, "conflict");
        return false;
      }
      run.state = "ready";
      run.session = e.session;
      return true;
    }

    case "assistant.startLost": {
      const run = s.run;
      check(run?.n === e.run, "stale-run");
      if (run.state !== "starting") return false;
      run.state = "unknown";
      return true;
    }

    case "assistant.gone": {
      const run = s.run;
      check(run?.n === e.run, "stale-run");
      if (run.state === "gone") return false;
      run.state = "gone";
      run.busy = false;
      return true;
    }

    case "assistant.idle": {
      const run = s.run;
      check(run?.n === e.run && run.state === "ready", "stale-run");
      if (!run.busy || run.turn !== e.turn) return false;
      run.busy = false;
      for (const m of s.messages) if (m.by === turnKey(run)) m.state = e.took ? "answered" : "waiting";
      return true;
    }

    case "assistant.note": {
      check(!isSealed(s), "sealed");
      check(s.run?.n === e.run && s.run.state === "ready", "stale-run");
      check(e.id && e.ref && ["script", "evidence", "issue"].includes(e.kind), "invalid");
      const known = s.notes.find((n) => n.id === e.id);
      if (known) {
        check(known.kind === e.kind && known.ref === e.ref, "conflict");
        return false;
      }
      s.notes.push({ id: e.id, kind: e.kind, ref: e.ref });
      return true;
    }

    case "assistant.submits": {
      const { submission, decision, resource, script, inputs, units } = e;
      const work: Work = { decision, resource, script, inputs, units };
      const same = (j: Job) => j.resource === resource && j.script === script && j.inputs === inputs;
      check(submission && resource && sha256.test(script) && sha256.test(inputs) && positive(units), "invalid");
      check(!isSealed(s), "sealed");
      check(s.run?.n === e.run && s.run.state === "ready", "stale-run");
      const known = s.jobs.find((j) => j.submission === submission);
      if (known) {
        check(same(known) && known.decision === decision && known.units === units, "conflict");
        return false;
      }
      check(!onHold(s), "on-hold");
      check(!s.connected, "handing-back");
      // The same work under a new ID looks like a retry, whatever became of the first job. Only proof that the
      // resource never took it frees the work. Running an ended job again needs a new task.
      const earlier = s.jobs.find((j) => same(j) && j.state !== "not-submitted");
      check(!earlier || earlier.state === "submitted", "unknown-submission");
      check(!earlier, "already-submitted");
      const allowed = s.decisions.find((d) => d.id === decision);
      check(allowed?.allowed && allowed.current && allowed.resource === resource && (allowed.script ?? script) === script, "not-allowed");
      check(used(s, resource) + units <= allowed.limit, "over-limit");
      s.jobs.push({ submission, ...work, state: "sent", jobId: null, status: null, outcome: null, otherOutcomes: [] });
      effects.push({ type: "job.submit", submission, ...work });
      return true;
    }

    case "job.submitted": {
      const job = jobOf(s, e.submission);
      check(e.jobId, "invalid");
      if (job.jobId !== null) {
        check(job.jobId === e.jobId, "conflict");
        return false;
      }
      check(isFree(s, job, e.jobId), "conflict");
      // Also after "not-submitted": a job that exists is a fact, whatever was concluded before.
      job.state = "submitted";
      job.jobId = e.jobId;
      tell(s, job, effects);
      return true;
    }

    case "job.receiptLost": {
      const job = jobOf(s, e.submission);
      if (job.state !== "sent") return false;
      job.state = "unknown";
      return true;
    }

    case "job.notFound": {
      const job = jobOf(s, e.submission);
      check(job.state !== "submitted", "conflict");
      if (!e.proof || job.state === "not-submitted") return false;
      job.state = "not-submitted";
      tell(s, job, effects);
      return true;
    }

    case "job.reported": {
      const job = jobOf(s, e.submission);
      check(e.jobId && ["running", "ended"].includes(e.status) && (e.outcome === null || (e.outcome && e.status === "ended")), "invalid");
      check(job.jobId === null ? isFree(s, job, e.jobId) : job.jobId === e.jobId, "conflict");
      // A report that says less takes nothing back: neither the end of a job nor its outcome.
      if (job.status === e.status && (e.outcome === null || e.outcome === job.outcome || job.otherOutcomes.includes(e.outcome))) return false;
      if (job.status === "ended" && e.status === "running") return false;
      if (job.outcome !== null && e.outcome !== null) job.otherOutcomes = [...job.otherOutcomes, e.outcome]; // The sealed handback shares the old list.
      else Object.assign(job, { state: "submitted", jobId: e.jobId, status: e.status, outcome: e.outcome });
      tell(s, job, effects);
      return true;
    }

    case "laptop.connected": {
      // A late number must not bring back a connection that ended.
      check(positive(e.connection) && e.connection >= s.connection, "stale-connection");
      const same = sameMain(e.main, s.main);
      // An equal number is a repeat, or news that the laptop got another Main. That news also counts if it arrives
      // after the end of this connection: it is the latest that is known about the laptop. The original Main
      // needs a new connection, because its late event can be older than the end.
      if (e.connection === s.connection && (same || s.otherMain)) {
        check(!same || s.connected, "stale-connection");
        return false;
      }
      s.connection = e.connection;
      s.connected = same;
      s.otherMain = !same;
      s.unclear = false;
      if (same && s.holder === "sealed") effects.push(offerOf(s));
      if (same) for (const u of s.updates) effects.push({ type: "main.update", connection: s.connection, ...u });
      return true;
    }

    case "laptop.disconnected":
      // The end of an earlier connection says nothing about the present one.
      if (e.connection !== s.connection || !(s.connected || s.unclear)) return false;
      s.connected = s.unclear = false;
      return true;

    case "main.accepted":
      fromMain(s, e);
      check(s.sealed && e.digest === s.sealed.digest, "stale-handback");
      if (s.holder === "main") return false;
      s.holder = "main";
      return true;

    case "main.sawUpdate": {
      fromMain(s, e);
      const left = s.updates.filter((u) => u.seq !== e.seq);
      if (left.length === s.updates.length) return false;
      s.updates = left;
      return true;
    }

    case "restarted":
      if (s.run?.state === "starting") s.run.state = "unknown";
      for (const j of s.jobs) if (j.state === "sent") j.state = "unknown";
      s.unclear ||= s.connected;
      s.connected = false;
      if (isSealed(s) && mayRun(s.run)) effects.push({ type: "assistant.stop", run: s.run!.n });
      return true;
  }
}

function fromMain(s: PhoneTask, e: { main: MainRef; connection: number }) {
  check(sameMain(e.main, s.main), "not-this-main");
  check(s.connected && e.connection === s.connection, "stale-connection");
}

function jobOf(s: PhoneTask, submission: string): Job {
  const job = s.jobs.find((j) => j.submission === submission);
  check(job, "no-such-job");
  return job;
}

/** One job cannot be the answer to two submissions. */
const isFree = (s: PhoneTask, job: Job, jobId: string) => !s.jobs.some((j) => j !== job && j.resource === job.resource && j.jobId === jobId);

/** The handback never changes, so what happens to a job after it is told apart. */
function tell(s: PhoneTask, job: Job, effects: Effect[]) {
  if (!isSealed(s)) return;
  const update = { seq: ++s.updated, job: { ...job } };
  // The newest news about a job says everything.
  s.updates = [...s.updates.filter((u) => u.job.submission !== job.submission), update];
  if (s.connected) effects.push({ type: "main.update", connection: s.connection, ...update });
}

const offerOf = (s: PhoneTask): Effect => ({ type: "main.offer", connection: s.connection, ...s.sealed! });

/** What follows from the state while the task is not sealed. */
function proceed(s: PhoneTask, effects: Effect[]) {
  if (onHold(s)) return;
  const waiting = s.messages.filter((m) => m.state === "waiting"), run = s.run;
  if (s.connected) {
    // The safe point: no turn runs, and every submission has an outcome, if only "unknown". An assistant that may
    // not have started got no message yet, so it has no work. Running jobs go on.
    if (s.holder === "nobody" || run?.busy || s.jobs.some((j) => j.state === "sent")) return;
    const handback = handbackOf(s);
    s.holder = "sealed";
    s.sealed = { digest: checksum(JSON.stringify(handback)), handback };
    effects.push(offerOf(s));
    if (mayRun(run)) effects.push({ type: "assistant.stop", run: run!.n });
  } else if (!mayRun(run)) {
    if (!waiting.some((m) => !m.tried)) return;
    for (const m of waiting) m.tried = true;
    s.run = { n: (run?.n ?? 0) + 1, state: "starting", session: null, turn: 0, busy: false };
    effects.push({ type: "assistant.start", run: s.run.n, key: `${s.task}/run-${s.run.n}` });
  } else if (run!.state === "ready" && !run!.busy && waiting.length > 0) {
    run!.busy = true;
    run!.turn++;
    for (const m of waiting) Object.assign(m, { state: "given", by: turnKey(run!) });
    effects.push({ type: "assistant.give", run: run!.n, turn: run!.turn, messages: waiting.map((m) => m.id) });
  }
}

function handbackOf(s: PhoneTask): Handback {
  return {
    task: s.task,
    project: s.project,
    messages: s.messages.flatMap(({ id, state }) => (state === "answered" ? [] : [{ id, state }])),
    decisions: s.decisions.map((d) => ({ ...d, used: used(s, d.resource) })),
    jobs: s.jobs.map((j) => ({ ...j })),
    notes: s.notes.map((n) => ({ ...n })),
    assistantUnknown: s.run?.state === "starting" || s.run?.state === "unknown",
  };
}
