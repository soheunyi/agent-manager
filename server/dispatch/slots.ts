// Registry contract, slot building from dispatched rows, git diff stat.

import { execFile } from "node:child_process";
import type { AgentView } from "../../shared/types.ts";
import type { Registry, WorkerRunEndKind, WorkerRunRow } from "../registry.ts";
import { livePaneOf } from "../snapshot.ts";
import { parseLaunchArgs, type DispatchSlot } from "./decide.ts";

// ---------- Shared Registry Contract & Production Runtime Wiring ----------

export interface DispatchedWorkerRow {
  agent_id: string;
  workstream_id: string;
  task: string | null;
  label: string | null;
  started_at: number;
  last_task_at: number;
  closed_at: number | null;
}

export interface DispatchRegistry {
  markDispatched(agentId: string, workstreamId: string, label: string | null, task: string | null, now?: number): void;
  dispatchedWorkers(workstreamId?: string, includeClosed?: boolean): DispatchedWorkerRow[];
  closeDispatched(agentId: string, now?: number): void;
  recordWorkerRun?(input: {
    agentId: string;
    workstreamId: string;
    ideaId?: string | null;
    label?: string | null;
    dispatchedAt?: number;
  }): WorkerRunRow;
  maxWorkerRunId?(): number;
  closePreRestartWorkerRuns?(maxId: number): number;
  openWorkerRuns?(agentId?: string): WorkerRunRow[];
  closeWorkerRun?(agentId: string, endKind: WorkerRunEndKind, endedAt: number | null, runId: number): boolean;
}

export function dispatchRegistryOf(reg: Registry | null | undefined): DispatchRegistry | null {
  if (!reg) return null;
  const candidate = reg as Registry & Partial<DispatchRegistry>;
  if (
    typeof candidate.markDispatched === "function" &&
    typeof candidate.dispatchedWorkers === "function" &&
    typeof candidate.closeDispatched === "function"
  ) {
    return {
      markDispatched: (agentId, workstreamId, label, task, now) =>
        candidate.markDispatched!(agentId, workstreamId, label, task, now),
      dispatchedWorkers: (workstreamId, includeClosed) => candidate.dispatchedWorkers!(workstreamId, includeClosed),
      closeDispatched: (agentId, now) => candidate.closeDispatched!(agentId, now),
      ...(typeof candidate.recordWorkerRun === "function"
        ? { recordWorkerRun: (input) => candidate.recordWorkerRun!(input) }
        : {}),
      ...(typeof candidate.maxWorkerRunId === "function"
        ? { maxWorkerRunId: () => candidate.maxWorkerRunId!() }
        : {}),
      ...(typeof candidate.closePreRestartWorkerRuns === "function"
        ? { closePreRestartWorkerRuns: (maxId) => candidate.closePreRestartWorkerRuns!(maxId) }
        : {}),
      ...(typeof candidate.openWorkerRuns === "function"
        ? { openWorkerRuns: (agentId) => candidate.openWorkerRuns!(agentId) }
        : {}),
      ...(typeof candidate.closeWorkerRun === "function"
        ? { closeWorkerRun: (agentId, endKind, endedAt, runId) => candidate.closeWorkerRun!(agentId, endKind, endedAt, runId) }
        : {}),
    };
  }
  return null;
}

export interface TurnEndEvent {
  agent_id: string;
  status: string;
  at: number;
}

/**
 * Returns the epoch ms when the agent's last turn ended, by finding the start of the trailing
 * contiguous `"idle"` / `"done"` run in `status_events` (oldest-first). Returns `null` if empty or
 * the latest recorded status is not `"idle"` / `"done"`.
 */
export function lastTurnEndAt(events: readonly TurnEndEvent[]): number | null {
  if (events.length === 0) return null;
  const last = events[events.length - 1]!;
  if (last.status !== "idle" && last.status !== "done") return null;
  let turnEndAt = last.at;
  for (let i = events.length - 2; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.status === "idle" || ev.status === "done") {
      turnEndAt = ev.at;
    } else {
      break;
    }
  }
  return turnEndAt;
}

export interface BuildSlotsInput {
  rows: readonly DispatchedWorkerRow[];
  agents: readonly AgentView[];
  statusEventsByAgent: ReadonlyMap<string, readonly TurnEndEvent[]>;
  launchArgsByPane?: ReadonlyMap<string, readonly string[] | string>;
  terminalTitlesByPane?: ReadonlyMap<string, string>;
  summariesByAgent?: ReadonlyMap<string, { summary?: string | null; diffStat?: string | null }>;
}

/** Builds `DispatchSlot[]` for `decideDispatch` from active `dispatch_workers` rows, live views, and `status_events`. */
export function buildSlotsFromDispatched(input: BuildSlotsInput): DispatchSlot[] {
  const byId = new Map(input.agents.filter((a) => a.id).map((a) => [a.id, a]));
  const slots: DispatchSlot[] = [];

  for (const row of input.rows) {
    if (row.closed_at !== null && row.closed_at !== undefined) continue;
    const agent = byId.get(row.agent_id);
    const cached = input.summariesByAgent?.get(row.agent_id);

    if (!agent) {
      if (cached) {
        slots.push({
          pane: `stopped:${row.agent_id}`,
          state: "stopped",
          idleSince: null,
          lastTask: {
            id: row.label ?? row.task ?? row.agent_id,
            label: row.label,
            summary: cached.summary ?? null,
            diffStat: cached.diffStat ?? null,
          },
          agentId: row.agent_id,
          lastSummary: cached.summary ?? null,
          lastDiffStat: cached.diffStat ?? null,
          dispatchStarted: true,
        });
      }
      continue;
    }

    const pane = livePaneOf(agent) ?? agent.herdr?.paneId ?? agent.stopped?.paneId ?? "";
    if (!pane) continue;

    const state = agent.stopped ? "stopped" : agent.status;
    const events = input.statusEventsByAgent.get(agent.id) ?? [];
    const idleSince = state === "idle" || state === "done" ? lastTurnEndAt(events) : null;
    const rawArgs = input.launchArgsByPane?.get(pane) ?? input.terminalTitlesByPane?.get(pane) ?? null;
    const parsedTitle = !input.launchArgsByPane?.has(pane) && agent.herdr ? parseLaunchArgs(agent.title) : null;
    const launchArgs = rawArgs ?? (parsedTitle?.model ? agent.title : null);
    const sessionId = agent.session?.id ?? agent.herdr?.agentSession ?? agent.stopped?.agentSession ?? null;

    slots.push({
      pane,
      state,
      idleSince,
      waitingMessages: agent.queued ?? 0,
      kind: agent.kind,
      launchArgs,
      lastTask: {
        id: row.label ?? row.task ?? agent.id,
        label: row.label,
        idea: agent.ideaId ?? null,
        summary: cached?.summary ?? null,
        diffStat: cached?.diffStat ?? null,
      },
      sessionId,
      agentId: agent.id,
      lastSummary: cached?.summary ?? null,
      lastDiffStat: cached?.diffStat ?? null,
      dispatchStarted: true,
    });
  }

  return slots;
}

function gitStdout(cwd: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    // Drop the launching repository's paths and refs. Keep the operator's
    // discovery boundaries and Git configuration, including safe.directory.
    const env = { ...process.env };
    for (const key of [
      "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_IMPLICIT_WORK_TREE",
      "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_QUARANTINE_PATH",
      "GIT_NAMESPACE", "GIT_PREFIX", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE", "GIT_REPLACE_REF_BASE",
    ]) delete env[key];
    const options = {
      cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024,
      env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    };
    execFile("git", args, options, (err, stdout) => {
      if (err) return resolve(null);
      resolve(stdout.trim());
    });
  });
}

/**
 * Runs `git diff --stat` in `cwd` (non-throwing, returns `""` when unavailable).
 * On a branch other than `main`, diffs the working tree against `git merge-base HEAD origin/main`
 * (falling back to `main`, then plain `git diff --stat`) so committed and uncommitted branch
 * changes are shown. When `HEAD` is `main` itself, runs plain `git diff --stat`.
 */
export async function readGitDiffStat(cwd: string | null | undefined, timeoutMs = 5000): Promise<string> {
  if (!cwd) return "";
  const branch = await gitStdout(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs);
  if (branch !== null && branch !== "main") {
    const base =
      (await gitStdout(cwd, ["merge-base", "HEAD", "origin/main"], timeoutMs)) ||
      (await gitStdout(cwd, ["merge-base", "HEAD", "main"], timeoutMs));
    if (base) {
      return (await gitStdout(cwd, ["diff", "--stat", base], timeoutMs)) ?? "";
    }
  }
  return (await gitStdout(cwd, ["diff", "--stat"], timeoutMs)) ?? "";
}
