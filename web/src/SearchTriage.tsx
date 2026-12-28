// M2a Full-message Search, On-demand History & Three-State Attention Triage panel.
// Renders all transcript text as plain text (never HTML). Bulk Mark-as-read submits displayed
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
import { StatusDot } from "./StatusDot.tsx";
import { markTriageRead, readTranscriptHistory, readTriage, searchTranscripts } from "./api.ts";
import { openTranscriptMatch, type MatchSelection } from "./transcriptMatch.ts";
import { ago } from "./format.ts";
import { createLatestOnly, nextFetchDelay, TRIAGE_REFETCH_MIN_MS } from "./latestOnly.ts";

interface Selection {
  sessionId: string;
  match?: MatchSelection;
}

const TRIAGE_RETRY_MAX_MS = 30_000;
const TRIAGE_RETRY_MIN_WAIT_MS = 1_000;

export interface SearchTriageViewProps {
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  triage?: AttentionTriageSnapshot;
  streamEpoch?: number;
  now: number;
  flash: (msg: string, bad?: boolean) => void;
}

/** What the search page shows and does, shared by both layouts. */
export function useSearchTriage({ workstreams, agents, triage: liveTriage, streamEpoch = 0, now, flash }: SearchTriageViewProps) {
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

export function SearchTriageView(props: SearchTriageViewProps) {
  const { workstreams, now } = props;
  const {
    query, setQuery, wsFilter, setWsFilter, scope, setScope, request, hits, selection, setSelection, current, history,
    marking, triage, agentByKey, dotBySessionId, attentionSessions, greenSessions, greenMarkItems, metadataOnlyAgents,
    startSearch, handleMarkAllRead, handleMarkSessionRead,
  } = useSearchTriage(props);
  const activeSessionId = selection?.sessionId;
  const matchRef = useRef<HTMLLIElement>(null);
  const agentTitleByKey = useMemo(() => new Map(props.agents.map((a) => [a.key, a.title])), [props.agents]);
  useEffect(() => {
    if (current?.seq != null) matchRef.current?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const blockedCount = attentionSessions.filter((s) => dotBySessionId.get(s.sessionId)?.status === "blocked").length;

  return (
    <section className="search-triage-view" aria-label="Transcript search and attention triage">
      <div className="triage-toolbar">
        <div className="triage-summary">
          {blockedCount > 0 && <span className="atlas-badge badge-warn">⚠ {blockedCount} needs input</span>}
          <span className="atlas-badge badge-info">{greenSessions.length} finished</span>
          {triage?.indexing && <span className="atlas-badge badge-info">indexing…</span>}
          {triage?.lastIndexedAt && (
            <span className="triage-freshness">Indexed {ago(triage.lastIndexedAt, now)}</span>
          )}
        </div>
        <button
          type="button"
          className="triage-mark-btn"
          disabled={marking || greenMarkItems.length === 0}
          onClick={() => void handleMarkAllRead()}
        >
          Mark all read ({greenMarkItems.length})
        </button>
      </div>

      <form className="search-bar" onSubmit={(e) => {
        e.preventDefault();
        startSearch(query, scope, wsFilter);
      }}>
        <input
          type="search"
          className="search-input"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (request) startSearch("", scope, wsFilter);
          }}
          placeholder="Search transcripts (EN / 한국어)…"
          aria-label="Search transcripts"
        />
        <select
          className="search-ws-select"
          value={wsFilter}
          onChange={(e) => {
            setWsFilter(e.target.value);
            if (request) startSearch(request.query, scope, e.target.value);
          }}
          aria-label="Filter by project"
        >
          <option value="all">All projects</option>
          {workstreams.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
        <label className="search-scope-toggle">
          <input
            type="checkbox"
            checked={scope === "all"}
            onChange={(e) => {
              const next = e.target.checked ? "all" : "ideas";
              setScope(next);
              if (request) startSearch(request.query, next, wsFilter);
            }}
          />
          All sessions
        </label>
        <button type="submit" className="search-submit-btn" disabled={!!request && !hits}>
          {request && !hits ? "Searching…" : "Search"}
        </button>
      </form>

      <div className="search-triage-grid">
        <div className="search-results-col">
          {request && !hits ? (
            <p className="triage-empty" role="status">Searching…</p>
          ) : request && hits ? (
            <>
              <h2 className="triage-section-heading">
                Search results for “{request.query}” ({hits.length})
              </h2>
              {hits.length === 0 ? (
                <p className="triage-empty">No matching messages found.</p>
              ) : (
                <ul className="search-hit-list">
                  {hits.map((hit) => (
                    <li key={`${hit.sessionId}:${hit.seq}`} className="search-hit-item">
                      <button
                        type="button"
                        className={`search-hit-btn ${selection?.match?.hit === hit ? "active" : ""}`}
                        aria-current={selection?.match?.hit === hit || undefined}
                        onClick={() => setSelection({ sessionId: hit.sessionId, match: { ...request, hit } })}
                      >
                        <div className="search-hit-meta">
                          <strong>{hit.agentTitle ?? hit.sessionId}</strong>
                          <span className="atlas-badge badge-info">{hit.provider}</span>
                          <span>{hit.role}</span>
                          <span>{ago(hit.at, now)}</span>
                        </div>
                        <p className="search-hit-snippet">{hit.snippet}</p>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <>
              <h2 className="triage-section-heading">
                {scope === "ideas" ? "Main and persistent agents" : "Indexed sessions"} ({attentionSessions.length})
              </h2>
              {attentionSessions.length === 0 ? (
                <p className="triage-empty">
                  {scope === "ideas"
                    ? "No indexed chats of Main or persistent agents yet. Turn on All sessions to see every transcript."
                    : "No indexed Codex or Claude transcripts yet."}
                </p>
              ) : (
                <ul className="triage-session-list">
                  {attentionSessions.map((s) => {
                    const dot = dotBySessionId.get(s.sessionId) ?? resolveSessionDot(s, agentByKey, triage, workstreams, now);
                    return (
                      <li key={s.sessionId} className={`triage-session-item state-${dot.status}`}>
                        <button
                          type="button"
                          className={`triage-session-btn ${activeSessionId === s.sessionId ? "active" : ""}`}
                          onClick={() => setSelection({ sessionId: s.sessionId })}
                        >
                          <span className="triage-session-title">
                            <StatusDot dot={dot} />
                            {(s.agentKey && agentTitleByKey.get(s.agentKey)) || s.sessionId}
                          </span>
                          <span className="triage-session-badges">
                            {dot.status === "done" && (
                              <span
                                role="button"
                                tabIndex={0}
                                className="triage-mark-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleMarkSessionRead(
                                    s.sessionId,
                                    s.latestAssistantSeq,
                                    s.latestAssistantUid,
                                  );
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleMarkSessionRead(
                                      s.sessionId,
                                      s.latestAssistantSeq,
                                      s.latestAssistantUid,
                                    );
                                  }
                                }}
                              >
                                Mark read
                              </span>
                            )}
                            <span className="atlas-badge badge-info">{s.coverage}</span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {metadataOnlyAgents.length > 0 && (
                <div className="triage-coverage-note">
                  <strong>Metadata-only ({metadataOnlyAgents.length}):</strong>{" "}
                  {metadataOnlyAgents
                    .map((a) => `${a.title}${a.lastActivityAt ? ` (${ago(a.lastActivityAt, now)})` : ""}`)
                    .join(", ")}
                </div>
              )}
            </>
          )}
        </div>

        <div className="history-col">
          <div className="history-head">
            <h2 className="triage-section-heading">
              {activeSessionId ? `Transcript · ${activeSessionId}` : "Select a session or search hit"}
            </h2>
            {selection?.match && history && (
              <button type="button" className="triage-mark-btn"
                onClick={() => setSelection({ sessionId: selection.sessionId })}>
                Latest messages
              </button>
            )}
            {!selection?.match && history && dotBySessionId.get(history.sessionId)?.status === "done" && (
              <button
                type="button"
                className="triage-mark-btn"
                disabled={marking}
                onClick={() =>
                  void handleMarkSessionRead(
                    history.sessionId,
                    history.latestAssistantSeq,
                    history.latestAssistantUid,
                  )
                }
              >
                Mark read
              </button>
            )}
          </div>
          {selection && !current ? (
            <p className="triage-empty">Loading transcript history…</p>
          ) : current && !history ? (
            <p className="triage-empty" role="status">
              {selection?.match ? "This match is unavailable. Search again to refresh the results." : "Transcript unavailable."}
            </p>
          ) : !history ? (
            <p className="triage-empty">Transcript bodies load on demand and stay out of live SSE snapshots.</p>
          ) : history.messages.length === 0 ? (
            <p className="triage-empty">No indexed messages for this session ({history.coverage}).</p>
          ) : (
            <ol className="history-list">
              {history.messages.map((m) => {
                const isMatch = m.seq === current?.seq;
                const isUnread = m.role === "assistant" && m.seq > history.humanSeenSeq;
                return (
                  <li key={m.seq} ref={isMatch ? matchRef : undefined} aria-current={isMatch || undefined}
                      className={`history-msg role-${m.role} ${isUnread ? "is-unread" : ""}`}>
                    <div className="history-msg-meta">
                      {isMatch && <span className="atlas-badge badge-info">Match</span>}
                      <strong>{m.role}</strong>
                      <span>#{m.seq}</span>
                      <span>{ago(m.at, now)}</span>
                      {isUnread && <span className="atlas-badge badge-urgent">● unread</span>}
                    </div>
                    <p className="history-msg-body">{m.body}</p>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </div>
    </section>
  );
}
