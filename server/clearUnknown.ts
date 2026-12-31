// Closes one worker job whose outcome is unknown, after a person checked what happened to it. Runs only while the
// server is stopped, under the same writer lock as the server. Without a confirmation code it changes no job.
//
// Nothing here decides that a worker ended. A lost Herdr connection, a missing record or a pane that still exists
// refuses, and elapsed time is never evidence. The ledger closes the job through its own abandonAttempt step.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifiedHerdrCodexSession } from "./codexThreads.ts";
import { normalizeWorkerKind } from "./dispatch/decide.ts";
import { ExecutionStore, LOCAL_PROTOCOL } from "./executionStore.ts";
import { DEFAULT_SOCKET, listAgents, listPanes, type HerdrAgent, type HerdrPane } from "./herdr.ts";
import { trialStore, trialStoreIdentity } from "./localTrialCore.ts";
import { inspectStoppedMode, matchesMember, reserveModeAwareService, type LocalMode } from "./registryWriter.ts";
import { sameProject } from "./reviewProject.ts";
import { herdrAgentToView } from "./snapshot.ts";
import { trialBackup } from "./trialBackup.ts";

export interface JobRow {
  id: string; task: string; state: string; reason: string | null; updatedAt: number;
  workstream: string; scope: string; protocol: string | null; label: string | null; completion: string | null;
  agent: string | null; ownerGeneration: number | null;
  worker: string | null; session: string | null;
  machine: string | null; pane: string | null; provider: string | null; generation: number | null;
}
/** The worker's own record, as the server last saw it. */
export interface WorkerRow { session: string | null; pane: string | null; endedAt: number | null }
export interface Preview {
  project: string; idea: string | null;
  /** The chat that asked for this job is still the connected chat of the persistent agent. */
  sameChat: boolean;
  job: JobRow; worker: WorkerRow | null;
  /** Every other open job of the project, in queue order. */
  others: JobRow[];
  /** Reasons that forbid clearing. Empty means that a person can decide. */
  refusals: string[];
  /** Covers everything above. Any change gives another code. Null while there is a refusal. */
  code: string | null;
}
export interface Cleared { changed: boolean; backup: string | null }
export interface Live { agents: HerdrAgent[]; panes: HerdrPane[] }
export type ReadLive = () => Promise<Live>;

const NOTE_LIMIT = 200;

export async function readHerdr(socket = process.env.AM_HERDR_SOCKET ?? DEFAULT_SOCKET): Promise<Live> {
  const [agents, panes] = await Promise.all([listAgents(socket), listPanes(null, socket)]);
  if (!Array.isArray(agents) || !Array.isArray(panes)) throw Error("Herdr sent an incomplete list");
  return { agents, panes };
}

function readOnly<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    return fn(db);
  } finally { db.close(); }
}
const registry = <T>(fn: (db: DatabaseSync) => T): T =>
  readOnly(join(homedir(), ".config", "agent-manager", "registry.db"), fn);

/** Holds the server's own writer lock while `fn` runs, so no server can start in between. */
async function stopped<T>(fn: (mode: Readonly<LocalMode>, store: string) => Promise<T>): Promise<T> {
  let lock: ReturnType<typeof reserveModeAwareService>;
  try {
    inspectStoppedMode(); // Fails on a missing profile. The call below would create one.
    lock = reserveModeAwareService();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw Error("No Project Atlas data on this machine.");
    if (/already active/.test(String(err)))
      throw Error("The server is running. Stop it with Ctrl-C in its terminal, then run this again.");
    throw err;
  }
  try {
    const { mode } = lock;
    if (!mode) throw Error("Workers are not turned on here, so there is no worker job to clear.");
    const store = trialStore(mode.instance);
    registry(db => {
      const receipt = db.prepare("SELECT * FROM local_trial WHERE instance=?").get(mode.instance);
      if (!receipt || receipt.workstream !== mode.workstream || receipt.generation !== mode.generation ||
          !sameProject(receipt.project, mode.project) || receipt.store !== trialStoreIdentity(store, receipt.store) ||
          !(mode.members ?? []).every(member => matchesMember(db, member)))
        throw Error("The job record does not belong to this profile. Nothing was changed.");
    });
    return await fn(mode, store);
  } finally { lock.db.close(); }
}

// Read directly. Opening an ExecutionStore records crash recovery, and a preview must not write.
function jobs(store: string): JobRow[] {
  return readOnly(store, db => db.prepare(`SELECT a.attempt_id AS id, a.task_id AS task, a.state, a.reason, a.updated_at AS updatedAt,
      t.workstream, t.scope, json_extract(t.payload,'$.protocol') AS protocol,
      json_extract(t.payload,'$.request.request.label') AS label, json_extract(t.payload,'$.request.completion') AS completion,
      json_extract(t.payload,'$.agent') AS agent, json_extract(t.payload,'$.generation') AS ownerGeneration,
      a.worker, a.worker_session AS session, s.machine, s.pane, s.provider, s.generation
    FROM attempts a JOIN tasks t USING(task_id) LEFT JOIN assignments s USING(attempt_id) ORDER BY a.rowid`)
    .all()) as unknown as JobRow[];
}
const isOpen = (job: JobRow) => ["queued", "starting", "running", "unknown"].includes(job.state);

const STATE: Record<string, string> = {
  queued: "This job has not started, so it is not an unknown one. Cancel it from the chat that asked for it.",
  starting: "This job was starting when the server stopped. Start the server with Herdr running, then stop it and check again.",
  running: "This job still counts as running. Start the server with Herdr running. It collects the result, or marks the job unknown.",
  succeeded: "This job already has a result.",
  failed: "This job already has a result.",
  abandoned: "This job is already closed.",
};

function unverified(job: JobRow, worker: WorkerRow | null, mode: Readonly<LocalMode>): string[] {
  if (job.state !== "unknown") return [STATE[job.state] ?? `Unexpected job state ${job.state}.`];
  if (job.protocol !== LOCAL_PROTOCOL || !job.worker || !job.session || !job.pane || job.machine !== mode.instance)
    return ["The record does not say which worker on this machine got the job."];
  if (!worker?.pane || worker.session !== job.session)
    return ["The worker's own record is missing or changed, so it cannot be matched to this job."];
  if (worker.endedAt === null)
    return ["The server has not yet seen this worker end. Start it with Herdr running and wait for the page to load. It can still collect a missed result, but not always. Then stop it and check again. If the pane is still open, read its result before you close it."];
  return [];
}

function stillThere(job: JobRow, worker: WorkerRow | null, live: Live): string[] {
  const own = new Set([job.pane, worker?.pane]); // They differ after a move.
  const found: string[] = [];
  if ([...live.agents, ...live.panes].some(row => row.agent_session?.value === job.session))
    found.push("The worker's session is open in Herdr. Let it finish, then start the server once with Herdr running. It can still collect the result, but not always.");
  // Also without a recognized agent: the program can still run, or Herdr has not detected it yet.
  const pane = [...live.panes, ...live.agents].find(row => own.has(row.pane_id))?.pane_id;
  if (pane) found.push(`Pane ${pane} still exists in Herdr. Look at what runs there. This command never closes it.`);
  // A worker can move to another pane and show no usable session there.
  for (const row of live.agents) {
    if (own.has(row.pane_id) || normalizeWorkerKind(row.agent) !== job.provider) continue;
    const session = job.provider === "codex" ? verifiedHerdrCodexSession(herdrAgentToView(row)) : row.agent_session?.value;
    if (!session) found.push(`Pane ${row.pane_id} runs ${job.provider} without a known session, so it could be this worker.`);
  }
  return found;
}

async function inspect(mode: Readonly<LocalMode>, store: string, id: string, read: ReadLive): Promise<Preview> {
  const all = jobs(store);
  const job = all.find(row => row.id === id);
  if (!job) throw Error(`No worker job has the ID ${id}. Run this without an ID to list the unknown ones.`);
  if (![mode, ...(mode.members ?? [])].some(m => m.workstream === job.workstream))
    throw Error("This job belongs to a project whose workers are not turned on here.");
  const known = registry(db => ({
    project: db.prepare("SELECT name FROM workstreams WHERE id=?").get(job.workstream)?.name as string,
    idea: db.prepare("SELECT name FROM ideas WHERE id=? AND workstream_id=?").get(job.scope.slice(5), job.workstream)?.name as string | undefined,
    sameChat: !!db.prepare("SELECT 1 FROM idea_owner_pins WHERE instance=? AND workstream=? AND idea=? AND agent=? AND generation=?")
      .get(mode.instance, job.workstream, job.scope.slice(5), job.agent, job.ownerGeneration),
    worker: (db.prepare("SELECT agent_session AS session, pane_id AS pane, ended_at AS endedAt FROM agents WHERE id=?")
      .get(job.worker) ?? null) as WorkerRow | null,
  }));
  const refusals = unverified(job, known.worker, mode);
  if (!refusals.length) {
    let live: Live | undefined;
    try { live = await read(); }
    catch { refusals.push("Herdr cannot be read now. A lost connection does not show that the worker ended. Start Herdr, then check again."); }
    if (live) refusals.push(...stillThere(job, known.worker, live));
  }
  const seen = { ...known, idea: known.idea ?? null, job, others: all.filter(row => row !== job && row.workstream === job.workstream && isOpen(row)) };
  const code = refusals.length ? null
    : createHash("sha256").update(JSON.stringify([mode.instance, mode.generation, seen])).digest("hex").slice(0, 12);
  return { ...seen, refusals, code };
}

export function listUnknown(): Promise<{ project: string; job: JobRow }[]> {
  return stopped(async (mode, store) => {
    const names = registry(db => new Map(db.prepare("SELECT id,name FROM workstreams").all().map(r => [r.id, String(r.name)])));
    const here = new Set([mode, ...(mode.members ?? [])].map(m => m.workstream));
    return jobs(store).filter(job => job.state === "unknown" && here.has(job.workstream))
      .map(job => ({ project: names.get(job.workstream) ?? job.workstream, job }));
  });
}

export function previewUnknown(id: string, read: ReadLive = readHerdr): Promise<Preview> {
  return stopped((mode, store) => inspect(mode, store, id, read));
}

/** `code` comes from the preview that the person read. `note` says what they checked and stays in the job's record. */
export async function clearUnknown(id: string, code: string, note: string, read: ReadLive = readHerdr): Promise<Cleared> {
  const checked = note.trim();
  if (!checked || checked.length > NOTE_LIMIT || /\p{Cc}/u.test(checked))
    throw Error(`Say in one line, up to ${NOTE_LIMIT} characters, how you checked that the worker ended.`);
  return stopped(async (mode, store) => {
    const confirm = async () => {
      const now = await inspect(mode, store, id, read);
      if (now.job.state === "abandoned") return null;
      if (now.refusals.length) throw Error(["Nothing was changed.", ...now.refusals].join("\n"));
      if (now.code !== code) throw Error("Nothing was changed. The code does not match the current state. Read the preview again.");
      return now;
    };
    if (!await confirm()) return { changed: false, backup: null };
    // Opening the store settles whatever a crash left behind. This command may change only the chosen job.
    if (readOnly(store, db => db.prepare(`SELECT 1 FROM attempts WHERE state='starting'
        UNION ALL SELECT 1 FROM delivery_claims WHERE state='claimed'`).get()))
      throw Error("Nothing was changed. The server did not shut down cleanly. Start it, stop it with Ctrl-C, then check again.");
    const backup = trialBackup(mode, mode.project, "activate");
    const last = await confirm(); // The backup takes time, and Herdr can change meanwhile.
    if (!last) throw Error("The job changed during the backup.");
    const { reason, updatedAt } = last.job;
    const ledger = new ExecutionStore(store);
    try {
      const result = ledger.abandonAttempt({ attemptId: id,
        reason: `cleared by a person: ${checked} (unknown since ${new Date(updatedAt).toISOString()}: ${(reason ?? "no reason").slice(0, 200)})` });
      if (result.kind !== "abandoned") throw Error("Nothing was changed. The job is not unknown any more.");
      return { changed: true, backup };
    } finally { ledger.close(); }
  });
}
