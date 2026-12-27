import { useCallback, useEffect, useState } from "react";
import type { MessageView } from "../../../shared/types.ts";
import { listMessages } from "../api.ts";

const REFRESH_MS = 45_000;

export interface MessageLog {
  to: string;
  messages: MessageView[];
}

/** The latest messages to these agents. The snapshot does not carry them, so they are read again now and then, and when `version` changes. */
export function useMessages(agentIds: readonly string[], version = ""): { logs: MessageLog[] | null; failed: boolean; reload: () => void } {
  const [state, setState] = useState<{ logs: MessageLog[] | null; failed: boolean }>({ logs: null, failed: false });
  const [turn, setTurn] = useState(0);
  const key = agentIds.join(" ");
  useEffect(() => {
    let current = true;
    const ids = key ? key.split(" ") : [];
    const load = async () => {
      const results = await Promise.allSettled(ids.map((id) => listMessages(id)));
      if (!current) return;
      const logs = results.flatMap((r, i) => (r.status === "fulfilled" ? [{ to: ids[i]!, messages: r.value }] : []));
      const failed = ids.length > 0 && logs.length === 0;
      setState((prev) => ({ logs: failed ? prev.logs : logs, failed }));
    };
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [key, turn, version]);
  return { ...state, reload: useCallback(() => setTurn((n) => n + 1), []) };
}
