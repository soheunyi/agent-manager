import { useCallback, useEffect, useState } from "react";
import type { ExperimentLogSourceView, WorkstreamExperimentLogsResponse } from "../../shared/types.ts";
import { listExperimentLogs } from "./api.ts";

/** Null while it is not known what is registered: before the first answer, and after a failed one. */
export type LogSources = readonly ExperimentLogSourceView[] | null;

/** Whether to show a way to the logs of a project, or of one Idea. Not knowing counts as yes, so nothing gets out of reach. */
export function mayHaveLogs(sources: LogSources, ideaId?: string): boolean {
  return sources === null || sources.some((s) => ideaId === undefined || s.ideaId === ideaId);
}

/**
 * What is known of each project's logs, shared by its page and the logs panel. It outlives both, so that coming back to a
 * project does not show a tab and take it away again. Questions are numbered: an answer to one that is not after `settled`
 * is out of date.
 */
interface Known { sources: LogSources; asked: number; settled: number; readers: Set<(next: LogSources) => void> }
const projects = new Map<string, Known>();
function knownOf(wsId: string): Known {
  let known = projects.get(wsId);
  if (!known) projects.set(wsId, (known = { sources: null, asked: 0, settled: 0, readers: new Set() }));
  return known;
}
function settle(known: Known, question: number, sources: LogSources) {
  known.settled = question;
  known.sources = sources;
  for (const reader of known.readers) reader(sources);
}

/** Asks what is registered in a project. Everyone who shows its logs hears the answer, unless a later one is there already. */
export async function readLogs(wsId: string): Promise<WorkstreamExperimentLogsResponse> {
  const known = knownOf(wsId), mine = ++known.asked;
  try {
    const answer = await listExperimentLogs(wsId);
    if (mine > known.settled) settle(known, mine, answer.sources);
    return answer;
  } catch (err) {
    if (mine > known.settled) settle(known, mine, null);
    throw err;
  }
}

/** What is known of a project's logs. `onSources` takes a change that was just made, which every open question is older than. */
export function useKnownLogs(wsId: string): { sources: LogSources; onSources: (next: LogSources | ((now: LogSources) => LogSources)) => void } {
  const [sources, setSources] = useState<LogSources>(() => knownOf(wsId).sources);
  const onSources = useCallback((next: LogSources | ((now: LogSources) => LogSources)) => {
    const known = knownOf(wsId);
    settle(known, known.asked, typeof next === "function" ? next(known.sources) : next);
  }, [wsId]);
  useEffect(() => {
    const known = knownOf(wsId);
    setSources(known.sources);
    known.readers.add(setSources);
    return () => {
      known.readers.delete(setSources);
    };
  }, [wsId]);
  return { sources, onSources };
}

/** The same, and asks again on each `visit`. */
export function useLogSources(wsId: string, visit: string | null): ReturnType<typeof useKnownLogs> {
  const known = useKnownLogs(wsId);
  useEffect(() => {
    readLogs(wsId).catch(() => {
      // Then it is not known, and the panel says why.
    });
  }, [wsId, visit]);
  return known;
}
