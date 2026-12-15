import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pollSlurm } from "./remoteHerdrRunner.ts";
import type { HostEventAlertInput } from "./notificationDispatcher.ts";

export interface Cluster {
  alias: string;
  fingerprint: string;
}

interface Job {
  id: string;
  state: string;
}
interface Finished extends Job {
  end: string;
  receivedAt: number;
}
interface ClusterLog {
  lastPoll: number;
  queue: Job[];
  finished: Finished[];
}

const day = 86400000;
const terminal = new Set(["BOOT_FAIL", "CANCELLED", "COMPLETED", "DEADLINE", "FAILED",
  "NODE_FAIL", "OUT_OF_MEMORY", "PREEMPTED", "REVOKED", "TIMEOUT", "SPECIAL_EXIT"]);

// An attempt can end without the job ending. Retain these records across
// restarts, but wait for a definitive outcome before notifying the user.
const requeueable = new Set(["PREEMPTED", "SPECIAL_EXIT", "BOOT_FAIL", "NODE_FAIL"]);

// Slurm can compress pending array indices, including steps, comma-separated
// ranges and a concurrency cap. Keep the identifier intact rather than expanding it.
const jobId = /^\d+(?:[_+]\d+|_\[\d+(?:-\d+(?::\d+)?)?(?:,\d+(?:-\d+(?::\d+)?)?)*(?:%\d+)?\])?$/;

function validJob(row: Job | null): boolean {
  return typeof row?.id === "string" && jobId.test(row.id) &&
    typeof row.state === "string" && /^[A-Z_]+$/.test(row.state);
}

function validFinished(row: Finished): boolean {
  return validJob(row) && terminal.has(row.state) && Number.isSafeInteger(row.receivedAt) && row.receivedAt >= 0 &&
    typeof row.end === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(row.end);
}

export function parsePoll(text: string) {
  const sections = text.trimEnd().split(/^AM_ACCOUNTING\r?$/m);
  if (sections.length !== 2 || !/^AM_DONE$/.test(sections[1]!.trim().split(/\r?\n/).at(-1)!)) {
    throw new Error("Incomplete Slurm poll");
  }
  const queue: Job[] = [];
  const ended: (Job & { end: string })[] = [];
  function rows(section: string) { return section.trim().split(/\r?\n/).filter(Boolean); }
  for (const line of rows(sections[0]!)) {
    const match = /^([^|]+)\|([A-Z_]+)$/.exec(line.trim());
    if (!match || !jobId.test(match[1]!)) throw new Error("Unexpected queue entry");
    queue.push({ id: match[1]!, state: match[2]! });
  }
  const accounting = rows(sections[1]!).slice(0, -1);
  let skipped = 0;
  for (const line of accounting) {
    const match = /^([^|]+)\|([A-Z_]+)(?: by \d+)?\|(Unknown|None|\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)$/.exec(line.trim());
    if (!match || !jobId.test(match[1]!)) {
      skipped++;
      continue;
    }
    const [, id, state, end] = match;
    if (terminal.has(state!) && end!.includes("T")) ended.push({ id: id!, state: state!, end: end! });
  }
  if (skipped) {
    console.warn("Skipped malformed Slurm accounting rows:", skipped);
    // A wholly unreadable response must not advance the last successful poll.
    if (skipped === accounting.length) throw new Error("No readable accounting rows");
  }
  return { queue, ended };
}

/** Queue disappearance alone cannot distinguish completion from stale data. */
export class SlurmWatcher {
  private logs = new Map<string, ClusterLog>();
  private abort = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private pending?: Promise<void>;
  private readonly clusters: Cluster[];
  private readonly dir: string;
  private readonly poll: typeof pollSlurm;

  constructor(clusters: Cluster[], dir: string, poll = pollSlurm) {
    this.clusters = clusters;
    this.dir = dir;
    this.poll = poll;
    for (const { alias, fingerprint } of clusters) {
      if (typeof alias !== "string" || typeof fingerprint !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(alias) || this.logs.has(alias) ||
          !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new Error("Invalid or duplicate cluster");
      const file = this.file(alias);
      const log: ClusterLog = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) :
        { lastPoll: 0, queue: [], finished: [] };
      if (!log || !Number.isSafeInteger(log.lastPoll) || log.lastPoll < 0 ||
          !Array.isArray(log.queue) || !log.queue.every(validJob) ||
          !Array.isArray(log.finished) || !log.finished.every(validFinished)) {
        throw new Error("Invalid cluster history");
      }
      this.logs.set(alias, log);
    }
  }

  private file(alias: string) { return path.join(this.dir, alias + ".json"); }

  start() {
    if (!this.timer && !this.pending && !this.abort.signal.aborted) void this.tick();
  }

  private async tick() {
    await this.refresh();
    if (!this.abort.signal.aborted) this.timer = setTimeout(() => void this.tick(), 60_000);
  }

  stop() {
    this.abort.abort();
    clearTimeout(this.timer);
  }

  refresh() {
    return this.pending ??= this.run().finally(() => { this.pending = undefined; });
  }

  private async run() {
    for (const cluster of this.clusters) {
      if (this.abort.signal.aborted) return;
      const old = this.logs.get(cluster.alias)!;
      const minutes = old.lastPoll ? Math.min(1440, Math.max(15, Math.ceil((Date.now() - old.lastPoll) / 60000) + 5)) : 15;
      try {
        const result = await this.poll(cluster, minutes, this.abort.signal);
        if (this.abort.signal.aborted) return;
        const { queue, ended } = parsePoll(result);
        const now = Date.now();
        const finished = old.finished.filter(job => now - job.receivedAt < 2 * day);
        // Slurm timestamps have second precision. An attempt must not mask
        // a definitive outcome reported for the same second.
        const identity = (job: Job & { end: string }) =>
          job.id + ":" + job.end + (requeueable.has(job.state) ? ":" + job.state : "");
        const known = new Set(finished.map(identity));
        for (const job of ended) {
          const key = identity(job);
          if (!known.has(key)) finished.push({ ...job, receivedAt: now });
          known.add(key);
        }
        const next = { lastPoll: now, queue, finished };
        fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const file = this.file(cluster.alias);
        const temp = file + "." + randomUUID();
        try {
          fs.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
          fs.renameSync(temp, file);
        } finally {
          fs.rmSync(temp, { force: true });
        }
        this.logs.set(cluster.alias, next);
      } catch {
        if (!this.abort.signal.aborted) console.warn("Slurm poll failed for " + cluster.alias + ". Retaining last confirmed state.");
      }
    }
  }

  alerts(now = Date.now()): HostEventAlertInput[] {
    const result: HostEventAlertInput[] = [];
    for (const [alias, log] of this.logs) {
      for (const job of log.finished) {
        if (requeueable.has(job.state) || !Number.isFinite(job?.receivedAt) || now - job.receivedAt >= day) continue;
        result.push({
          machineId: alias, eventCode: "job_" + job.id + "_" + job.end,
          category: job.state === "COMPLETED" ? "Job completed" : "Job ended: " + job.state,
        });
      }
    }
    return result;
  }
}
