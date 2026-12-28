import { useCallback, useEffect, useState } from "react";
import type { MessageView } from "../../../shared/types.ts";
import { listMessages } from "../api.ts";

const REFRESH_MS = 45_000;
/** While a message sent just now has not been picked up, the user is watching for it. */
const WATCH_MS = 4_000;
const WATCH_FOR_MS = 3 * 60_000;

export interface MessageLog {
  to: string;
  messages: MessageView[];
}

export interface MessageState {
  logs: MessageLog[] | null;
  /** Whose messages `logs` are, also when they could not be loaded. After a change of agents it lags until the first answer. */
  of: string;
  failed: boolean;
}

/** After a failure the messages last loaded stay, but never those of other agents. */
export function afterLoad(prev: MessageState, key: string, logs: MessageLog[], failed: boolean): MessageState {
  return { logs: !failed ? logs : prev.of === key ? prev.logs : null, of: key, failed };
}

/** The latest messages to these agents. The snapshot does not carry them, so they are read again now and then, and when `version` changes. */
export function useMessages(agentIds: readonly string[], version = ""): MessageState & { reload: () => void } {
  const [state, setState] = useState<MessageState>({ logs: null, of: "", failed: false });
  const [turn, setTurn] = useState(0);
  const key = agentIds.join(" ");
  const watch = (state.logs ?? []).some((l) => l.messages.some((m) =>
    m.via === "web" && m.outcome === "queued" && m.readAt === null && Date.now() - m.sentAt < WATCH_FOR_MS));
  useEffect(() => {
    let current = true;
    const ids = key ? key.split(" ") : [];
    const load = async () => {
      const results = await Promise.allSettled(ids.map((id) => listMessages(id)));
      if (!current) return;
      const logs = results.flatMap((r, i) => (r.status === "fulfilled" ? [{ to: ids[i]!, messages: r.value }] : []));
      const failed = ids.length > 0 && logs.length === 0;
      setState((prev) => afterLoad(prev, key, logs, failed));
    };
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, watch ? WATCH_MS : REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [key, turn, version, watch]);
  return { ...state, reload: useCallback(() => setTurn((n) => n + 1), []) };
}
