import { useCallback, useEffect, useRef, useState } from "react";
import type { ExperimentLogSourceView } from "../../shared/types.ts";
import { listExperimentLogs } from "./api.ts";

/** Null while it is not known what is registered: before the first answer, and after a failed one. */
export type LogSources = readonly ExperimentLogSourceView[] | null;

/** Whether to show a way to the logs of a project, or of one Idea. Not knowing counts as yes, so nothing gets out of reach. */
export function mayHaveLogs(sources: LogSources, ideaId?: string): boolean {
  return sources === null || sources.some((s) => ideaId === undefined || s.ideaId === ideaId);
}

/** The last answer for each project, so that coming back to one does not show a tab and take it away again. */
const lastAnswer = new Map<string, LogSources>();

/** The logs registered in a project. They are read again on each `visit`, and `onSources` takes what the logs panel has just read. */
export function useLogSources(wsId: string, visit: string | null): { sources: LogSources; onSources: (next: LogSources) => void } {
  const [sources, setSources] = useState<LogSources>(() => lastAnswer.get(wsId) ?? null);
  const answers = useRef(0);
  const onSources = useCallback((next: LogSources) => {
    answers.current++;
    lastAnswer.set(wsId, next);
    setSources(next);
  }, [wsId]);
  useEffect(() => {
    let live = true;
    const before = answers.current;
    // The panel can register or remove a log while this answer is on its way, which is then out of date.
    const take = (next: LogSources) => live && answers.current === before && onSources(next);
    listExperimentLogs(wsId).then((r) => take(r.sources), () => take(null));
    return () => {
      live = false;
    };
  }, [wsId, visit, onSources]);
  return { sources, onSources };
}
