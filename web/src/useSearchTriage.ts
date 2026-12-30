// The state of Search & Triage: full-message search, history on demand and what waits to be read. Marking as read submits displayed
// (sessionId, displayedHighWaterSeq) pairs so newer replies arriving mid-click are never erased.

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentView,
  AttentionTriageSnapshot,
  IdeaView,
  TranscriptHistoryResponse,
  TranscriptSearchHit,
  WorkstreamView,
} from "../../shared/types.ts";
import {
  ideaChatAgentKeys,
  mergeFetchedTriage,
  retainLiveSessions,
  scopeTriageSessions,
  triageForScope,
  type TriageScope,
} from "../../shared/triage.ts";
import { resolveSessionDot, type DotStatus, type ResolvedDot } from "../../shared/statusDot.ts";
import { markTriageRead, readTranscriptHistory, readTriage, searchTranscripts } from "./api.ts";
import { openTranscriptMatch, type MatchSelection } from "./transcriptMatch.ts";
import { createLatestOnly, nextFetchDelay, TRIAGE_REFETCH_MIN_MS } from "./latestOnly.ts";

interface Selection {
  sessionId: string;
  match?: MatchSelection;
}

const TRIAGE_RETRY_MAX_MS = 30_000;
const TRIAGE_RETRY_MIN_WAIT_MS = 1_000;

export interface SearchTriageProps {
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  triage?: AttentionTriageSnapshot;
  streamEpoch?: number;
  now: number;
  flash: (msg: string, bad?: boolean) => void;
}

/** What the search page shows and does. */
export function useSearchTriage({ workstreams, agents, triage: liveTriage, streamEpoch = 0, now, flash }: SearchTriageProps) {
  const [query, setQuery] = useState("");
  const [wsFilter, setWsFilter] = useState("all");
  // Idea chats (Main and idea threads) by default; the switch widens list, totals and search to every session.
  const [scope, setScope] = useState<TriageScope>("ideas");
  const [request, setRequest] = useState<Omit<MatchSelection, "hit"> | null>(null);
  const [hits, setHits] = useState<TranscriptSearchHit[] | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [loaded, setLoaded] = useState<{
    selection: Selection;
    history: TranscriptHistoryResponse | null;
    seq?: number;
  } | null>(null);
  const current = loaded?.selection === selection ? loaded : null;
  const history = current?.history;
  const [marking, setMarking] = useState(false);
  // The live snapshot carries only the sessions that need attention. "All sessions" fetches the full list.
  const [fullTriage, setFullTriage] = useState<AttentionTriageSnapshot | null>(null);

  // Fetch only while "All sessions" is open. A revision change schedules one refetch, at most one start
  // per TRIAGE_REFETCH_MIN_MS. Overlapping responses: only the newest-started is applied. Rows already
  // fetched stay listed (triageForScope) while a refetch is pending. Transient failures retry with
  // capped backoff while "All sessions" remains selected so omitted rows recover without a revision bump.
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

  const scoped = useMemo(
    () => scopeTriageSessions(triage, agents, workstreams, scope),
    [triage, agents, workstreams, scope],
  );

  const agentByKey = useMemo(() => new Map(agents.map((a) => [a.key, a])), [agents]);

  const dotBySessionId = useMemo(() => {
    const out = new Map<string, ResolvedDot>();
    for (const s of scoped.sessions) {
      out.set(s.sessionId, resolveSessionDot(s, agentByKey, triage, workstreams, now));
    }
    return out;
  }, [scoped.sessions, agentByKey, triage, workstreams, now]);

  const attentionSessions = useMemo(() => {
    const rank = (s: DotStatus) =>
      s === "blocked" ? 0 : s === "done" ? 1 : s === "working" ? 2 : s === "idle" ? 3 : 4;
    return [...scoped.sessions].sort((a, b) => {
      const da = dotBySessionId.get(a.sessionId)?.status ?? "idle";
      const db = dotBySessionId.get(b.sessionId)?.status ?? "idle";
      return rank(da) - rank(db) || (b.freshnessAt ?? 0) - (a.freshnessAt ?? 0);
    });
  }, [scoped.sessions, dotBySessionId]);

  const greenSessions = useMemo(
    () => attentionSessions.filter((s) => dotBySessionId.get(s.sessionId)?.status === "done"),
    [attentionSessions, dotBySessionId],
  );

  const greenMarkItems = useMemo(
    () =>
      greenSessions.map((s) => ({
        sessionId: s.sessionId,
        displayedHighWaterSeq: s.latestAssistantSeq,
        ...(s.latestAssistantUid ? { displayedHighWaterUid: s.latestAssistantUid } : {}),
        markSeenNew: true,
        ...(!s.latestAssistantUid && !s.latestAssistantSeq ? { seenAt: now } : {}),
      })),
    [greenSessions, now],
  );

  const metadataOnlyAgents = useMemo(() => {
    if (!triage) return [];
    const ideaKeys = scope === "ideas" ? ideaChatAgentKeys(agents, workstreams) : null;
    return agents.filter(
      (a) => triage.byAgentKey[a.key]?.coverage === "metadata_only" && (!ideaKeys || ideaKeys.has(a.key)),
    );
  }, [agents, workstreams, triage, scope]);

  function startSearch(text: string, nextScope: TriageScope, ws: string) {
    setSelection(null);
    setLoaded(null);
    setHits(null);
    setRequest(text.trim() ? {
      query: text.trim(), scope: nextScope, workstreamId: ws === "all" ? undefined : ws,
    } : null);
  }

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const { query, scope, workstreamId } = request;
    searchTranscripts(query, { scope, workstreamId, limit: 40 })
      .then((res) => {
        if (!cancelled) setHits(res.hits);
      })
      .catch((err) => {
        if (cancelled) return;
        setRequest(null);
        flashRef.current(err instanceof Error ? err.message : String(err), true);
      });
    return () => { cancelled = true; };
  }, [request]);

  // Keep an exact hit anchored while unrelated live replies refresh the session list.
  const historyRevision = selection?.match ? undefined : triage?.revision;
  useEffect(() => {
    if (!selection) return;
    let cancelled = false;
    const load = selection.match
      ? openTranscriptMatch(selection.match, () => cancelled)
      : readTranscriptHistory(selection.sessionId, { limit: 60 }).then(history => ({ history }));
    load.then((result) => {
      if (!cancelled) setLoaded({ selection, ...(result ?? { history: null }) });
    }).catch((err) => {
      if (cancelled) return;
      // A temporary cache error during a live refresh should not dismiss the open transcript.
      setLoaded(previous => previous?.selection === selection ? previous : { selection, history: null });
      flashRef.current(err instanceof Error ? err.message : String(err), true);
    });
    return () => { cancelled = true; };
  }, [selection, historyRevision]);

  const handleMarkAllRead = async () => {
    const items = greenMarkItems.length > 0 ? greenMarkItems : scoped.markReadItems;
    if (marking || items.length === 0) return;
    setMarking(true);
    try {
      const res = await markTriageRead({ items });
      flash(`Marked ${res.updated} session${res.updated === 1 ? "" : "s"} read`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setMarking(false);
    }
  };

  const handleMarkSessionRead = async (
    sessionId: string,
    highWaterSeq: number,
    highWaterUid?: string | null,
  ) => {
    if (marking) return;
    setMarking(true);
    try {
      await markTriageRead({
        items: [
          {
            sessionId,
            displayedHighWaterSeq: highWaterSeq,
            ...(highWaterUid ? { displayedHighWaterUid: highWaterUid } : {}),
            markSeenNew: true,
            ...(!highWaterUid && !highWaterSeq ? { seenAt: now } : {}),
          },
        ],
      });
      flash("Marked session read");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setMarking(false);
    }
  };

  return {
    query, setQuery, wsFilter, setWsFilter, scope, setScope, request, hits, selection, setSelection, current, history,
    marking, triage, agentByKey, dotBySessionId, attentionSessions, greenSessions, greenMarkItems, metadataOnlyAgents,
    startSearch, handleMarkAllRead, handleMarkSessionRead,
  };
}
