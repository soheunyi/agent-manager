import { useEffect, useState } from "react";
import type { TimelineResponse } from "../../shared/timeline.ts";
import { readTimeline } from "./api.ts";

/** Window choices in hours. */
export const WINDOWS = [1, 6, 24, 168] as const;
const REFRESH_MS = 30_000;

export function useTimeline(hours: number): { data: TimelineResponse | null; error: string | null } {
  const [data, setData] = useState<TimelineResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () =>
      readTimeline(hours)
        .then((d) => {
          if (!live) return;
          setData(d);
          setError(null);
        })
        .catch((err: unknown) => live && setError(err instanceof Error ? err.message : String(err)));
    void load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [hours]);
  return { data, error };
}
