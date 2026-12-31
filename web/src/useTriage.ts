// What was said in the chats and not read yet: which transcripts there are, what one of them says, and marking them as
// read. Marking submits the (sessionId, displayedHighWaterSeq) pairs on the page, so a reply that arrives mid-click is
// never erased.

import { useEffect, useMemo, useRef, useState } from "react";
import type { AttentionTriageSnapshot, MarkReadItem, TranscriptHistoryResponse } from "../../shared/types.ts";
import { mergeFetchedTriage, retainLiveSessions, triageForScope, type TriageScope } from "../../shared/triage.ts";
import { markTriageRead, readTranscriptHistory, readTriage } from "./api.ts";
import { createLatestOnly, nextFetchDelay, TRIAGE_REFETCH_MIN_MS } from "./latestOnly.ts";

type Flash = (msg: string, bad?: boolean) => void;

const TRIAGE_RETRY_MAX_MS = 30_000;
const TRIAGE_RETRY_MIN_WAIT_MS = 1_000;

/**
 * The transcripts of the live snapshot, which are those that need attention or belong to a chat. The scope "all" also
 * reads the rest, for as long as it lasts. `complete` says that they are here.
 */
export function useTriage(liveTriage: AttentionTriageSnapshot | undefined, scope: TriageScope, streamEpoch: number, flash: Flash) {
  // The live snapshot carries only the sessions that need attention. The scope "all" fetches the full list.
  const [fullTriage, setFullTriage] = useState<AttentionTriageSnapshot | null>(null);
  const [complete, setComplete] = useState(false);

  // Fetch only in the scope "all". A revision change schedules one refetch, at most one start
  // per TRIAGE_REFETCH_MIN_MS. Overlapping responses: only the newest-started is applied. Rows already
  // fetched stay listed (triageForScope) while a refetch is pending. Transient failures retry with
  // capped backoff while that scope lasts so omitted rows recover without a revision bump.
  const fetchGate = useRef(createLatestOnly());
  const latestStartedTicket = useRef(0);
  const lastLiveAtTicket = useRef(0);
  const lastLiveSessionIds = useRef<Set<string>>(new Set());
  const observedAtTicket = useRef<Map<string, number>>(new Map());
  const clearedAtTicket = useRef<Map<string, number>>(new Map());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timerIsRetry = useRef(false);
  const retryAttempt = useRef(0);
  const lastStartAt = useRef(0);
  const mountedRef = useRef(true);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const liveTriageRef = useRef(liveTriage);
  liveTriageRef.current = liveTriage;
  const flashRef = useRef(flash);
  flashRef.current = flash;
  const clearScheduledTriage = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    timerIsRetry.current = false;
  };
  const cancelPendingTriage = () => {
    clearScheduledTriage();
    fetchGate.current.cancel();
    retryAttempt.current = 0;
  };
  const scheduleTriageFetch = (delayMs: number, isRetry: boolean) => {
    if (!mountedRef.current || scopeRef.current !== "all") return;
    if (timer.current !== null) return;
    timerIsRetry.current = isRetry;
    timer.current = setTimeout(() => {
      timer.current = null;
      timerIsRetry.current = false;
      if (!mountedRef.current || scopeRef.current !== "all") return;
      lastStartAt.current = Date.now();
      const ticket = fetchGate.current.begin();
      latestStartedTicket.current = ticket;
      readTriage()
        .then((t) => {
          if (!fetchGate.current.accept(ticket)) return;
          retryAttempt.current = 0;
          const observedSnapshot = new Map(observedAtTicket.current);
          const clearedSnapshot = new Map(clearedAtTicket.current);
          const lastLiveSnapshot = lastLiveAtTicket.current;
          const lastLiveIdsSnapshot = new Set(lastLiveSessionIds.current);
          for (const [sid, seenAt] of observedAtTicket.current) {
            if (seenAt < ticket) observedAtTicket.current.delete(sid);
          }
          for (const [sid, clearedAt] of clearedAtTicket.current) {
            if (clearedAt < ticket) clearedAtTicket.current.delete(sid);
          }
          setComplete(true);
          setFullTriage((prev) =>
            mergeFetchedTriage(
              prev,
              t,
              liveTriageRef.current,
              ticket,
              observedSnapshot,
              clearedSnapshot,
              lastLiveSnapshot,
              lastLiveIdsSnapshot,
            ),
          );
        })
        .catch((err) => {
          if (!fetchGate.current.accept(ticket)) return;
          const attempt = retryAttempt.current;
          retryAttempt.current = attempt + 1;
          if (attempt === 0) flashRef.current(err instanceof Error ? err.message : String(err), true);
          const minMs = Math.min(TRIAGE_RETRY_MAX_MS, TRIAGE_REFETCH_MIN_MS * 2 ** attempt);
          const delay = Math.max(TRIAGE_RETRY_MIN_WAIT_MS, nextFetchDelay(lastStartAt.current, Date.now(), minMs));
          scheduleTriageFetch(delay, true);
        });
    }, delayMs);
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPendingTriage();
    };
  }, []);
  useEffect(() => {
    if (scope === "all") return;
    cancelPendingTriage();
    lastLiveAtTicket.current = 0;
    lastLiveSessionIds.current.clear();
    observedAtTicket.current.clear();
    clearedAtTicket.current.clear();
    setFullTriage(null);
    setComplete(false);
    lastStartAt.current = 0;
  }, [scope]);
  useEffect(() => {
    if (scope !== "all" || !liveTriage) return;
    const ticket = latestStartedTicket.current;
    lastLiveAtTicket.current = Math.max(lastLiveAtTicket.current, ticket);
    lastLiveSessionIds.current = new Set(Object.keys(liveTriage.bySessionId));
    const next = retainLiveSessions(
      fullTriage,
      liveTriage,
      (sid) => {
        observedAtTicket.current.set(sid, ticket);
        clearedAtTicket.current.delete(sid);
      },
      (sid) => {
        clearedAtTicket.current.set(sid, ticket);
      },
    );
    if (next !== fullTriage) setFullTriage(next);
  }, [scope, liveTriage, fullTriage]);
  useEffect(() => {
    if (scope !== "all") return;
    if (timerIsRetry.current) {
      // A live revision change or stream reconnect supersedes a longer failure-backoff timer.
      clearScheduledTriage();
      retryAttempt.current = 0;
    }
    if (timer.current !== null) return; // a scheduled fetch will already read the newest data
    scheduleTriageFetch(nextFetchDelay(lastStartAt.current, Date.now()), false);
  }, [scope, liveTriage?.revision, streamEpoch]);

  const triage = useMemo(() => triageForScope(liveTriage, fullTriage, scope), [liveTriage, fullTriage, scope]);
  return { triage, complete };
}

/** One transcript, read again with each new revision. Null while it is on its way; its history is null when it cannot be read. */
export function useHistory(sessionId: string | null, revision: string | undefined, flash: Flash): { history: TranscriptHistoryResponse | null } | null {
  const [loaded, setLoaded] = useState<{ sessionId: string; history: TranscriptHistoryResponse | null } | null>(null);
  const flashRef = useRef(flash);
  flashRef.current = flash;
  useEffect(() => {
    if (!sessionId) {
      setLoaded(null);
      return;
    }
    let cancelled = false;
    readTranscriptHistory(sessionId, { limit: 60 }).then((history) => {
      if (!cancelled) setLoaded({ sessionId, history });
    }, (err: unknown) => {
      if (cancelled) return;
      // A temporary cache error during a live refresh should not dismiss the open transcript.
      setLoaded((previous) => (previous?.sessionId === sessionId ? previous : { sessionId, history: null }));
      flashRef.current(err instanceof Error ? err.message : String(err), true);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, revision]);
  return loaded?.sessionId === sessionId ? loaded : null;
}

export function useMarkRead(flash: Flash) {
  const [marking, setMarking] = useState(false);
  const mark = async (items: MarkReadItem[]) => {
    if (marking || items.length === 0) return;
    setMarking(true);
    try {
      const { updated } = await markTriageRead({ items });
      flash(`Marked ${updated} session${updated === 1 ? "" : "s"} read`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setMarking(false);
    }
  };
  return { marking, mark };
}
