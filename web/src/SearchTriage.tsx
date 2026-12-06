// M2a Full-message Search, On-demand History & Three-State Attention Triage panel.
// Renders all transcript text as plain text (never HTML). Bulk Mark-as-read submits displayed
// (sessionId, displayedHighWaterSeq) pairs so newer replies arriving mid-click are never erased.

import { useEffect, useMemo, useState } from "react";
import type {
  AgentView,
  AttentionTriageSnapshot,
  IdeaView,
  TranscriptHistoryResponse,
  TranscriptSearchHit,
  WorkstreamView,
} from "../../shared/types.ts";
import { ideaChatAgentKeys, scopeTriageSessions, type TriageScope } from "../../shared/triage.ts";
import { markTriageRead, readTranscriptHistory, searchTranscripts } from "./api.ts";
import { ago } from "./format.ts";

export interface SearchTriageViewProps {
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  triage?: AttentionTriageSnapshot;
  now: number;
  flash: (msg: string, bad?: boolean) => void;
}

export function SearchTriageView({ workstreams, agents, triage, now, flash }: SearchTriageViewProps) {
  const [query, setQuery] = useState("");
  const [wsFilter, setWsFilter] = useState("all");
  // Idea chats (Main and idea threads) by default; the switch widens list, totals and search to every session.
  const [scope, setScope] = useState<TriageScope>("ideas");
  const [hits, setHits] = useState<TranscriptSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchedQuery, setSearchedQuery] = useState<string | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [history, setHistory] = useState<TranscriptHistoryResponse | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [marking, setMarking] = useState(false);

  const scoped = useMemo(
    () => scopeTriageSessions(triage, agents, workstreams, scope),
    [triage, agents, workstreams, scope],
  );

  const attentionSessions = useMemo(() => {
    return [...scoped.sessions].sort((a, b) => {
      const rank = (s: string) => (s === "unread" ? 0 : s === "new" ? 1 : 2);
      return rank(a.state) - rank(b.state) || (b.freshnessAt ?? 0) - (a.freshnessAt ?? 0);
    });
  }, [scoped]);

  const metadataOnlyAgents = useMemo(() => {
    if (!triage) return [];
    const ideaKeys = scope === "ideas" ? ideaChatAgentKeys(agents, workstreams) : null;
    return agents.filter(
      (a) => triage.byAgentKey[a.key]?.coverage === "metadata_only" && (!ideaKeys || ideaKeys.has(a.key)),
    );
  }, [agents, workstreams, triage, scope]);

  const agentTitleByKey = useMemo(() => new Map(agents.map((a) => [a.key, a.title])), [agents]);

  const runSearch = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSearchedQuery(null);
      return;
    }
    setSearching(true);
    try {
      const res = await searchTranscripts(trimmed, {
        workstreamId: wsFilter === "all" ? undefined : wsFilter,
        limit: 40,
        scope,
      });
      setHits(res.hits);
      setSearchedQuery(res.query);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSearching(false);
    }
  };

  // Re-run a shown search when the scope switch changes, so results match the list.
  useEffect(() => {
    if (searchedQuery !== null) void runSearch();
  }, [scope]);

  useEffect(() => {
    if (!activeSessionId) {
      setHistory(null);
      return;
    }
    let cancelled = false;
    setLoadingHistory(true);
    readTranscriptHistory(activeSessionId, { limit: 60 })
      .then((res) => {
        if (!cancelled) setHistory(res);
      })
      .catch((err) => {
        if (!cancelled) flash(err instanceof Error ? err.message : String(err), true);
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, triage?.revision, flash]);

  const handleMarkAllRead = async () => {
    if (marking || scoped.markReadItems.length === 0) return;
    setMarking(true);
    try {
      const res = await markTriageRead({ items: scoped.markReadItems });
      flash(`Marked ${res.updated} session${res.updated === 1 ? "" : "s"} read`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setMarking(false);
    }
  };

  const handleMarkSessionRead = async (sessionId: string, highWaterSeq: number, highWaterUid?: string | null) => {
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

  return (
    <section className="search-triage-view" aria-label="Transcript search and attention triage">
      <div className="triage-toolbar">
        <div className="triage-summary">
          <span className="atlas-badge badge-urgent">● {scope === "all" ? (triage?.totalUnread ?? 0) : scoped.unreadCount} unread</span>
          <span className="atlas-badge badge-new">★ {scope === "all" ? (triage?.totalNew ?? 0) : scoped.newCount} new</span>
          {triage?.indexing && <span className="atlas-badge badge-info">indexing…</span>}
          {triage?.lastIndexedAt && (
            <span className="triage-freshness">Indexed {ago(triage.lastIndexedAt, now)}</span>
          )}
        </div>
        <button
          type="button"
          className="triage-mark-btn"
          disabled={marking || scoped.markReadItems.length === 0}
          onClick={() => void handleMarkAllRead()}
        >
          Mark all read ({scoped.markReadItems.length})
        </button>
      </div>

      <form className="search-bar" onSubmit={(e) => void runSearch(e)}>
        <input
          type="search"
          className="search-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search transcripts (EN / 한국어)…"
          aria-label="Search transcripts"
        />
        <select
          className="search-ws-select"
          value={wsFilter}
          onChange={(e) => setWsFilter(e.target.value)}
          aria-label="Filter by workstream"
        >
          <option value="all">All workstreams</option>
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
            onChange={(e) => setScope(e.target.checked ? "all" : "ideas")}
          />
          All sessions
        </label>
        <button type="submit" className="search-submit-btn" disabled={searching}>
          {searching ? "Searching…" : "Search"}
        </button>
      </form>

      <div className="search-triage-grid">
        <div className="search-results-col">
          {searchedQuery !== null ? (
            <>
              <h2 className="triage-section-heading">
                Search results for “{searchedQuery}” ({hits.length})
              </h2>
              {hits.length === 0 ? (
                <p className="triage-empty">No matching messages found.</p>
              ) : (
                <ul className="search-hit-list">
                  {hits.map((hit) => (
                    <li key={`${hit.sessionId}:${hit.seq}`} className="search-hit-item">
                      <button
                        type="button"
                        className={`search-hit-btn ${activeSessionId === hit.sessionId ? "active" : ""}`}
                        onClick={() => setActiveSessionId(hit.sessionId)}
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
                {scope === "ideas" ? "Idea chats" : "Indexed sessions"} ({attentionSessions.length})
              </h2>
              {attentionSessions.length === 0 ? (
                <p className="triage-empty">
                  {scope === "ideas"
                    ? "No indexed idea chats yet. Turn on All sessions to see every transcript."
                    : "No indexed Codex or Claude transcripts yet."}
                </p>
              ) : (
                <ul className="triage-session-list">
                  {attentionSessions.map((s) => (
                    <li key={s.sessionId} className={`triage-session-item state-${s.state}`}>
                      <button
                        type="button"
                        className={`triage-session-btn ${activeSessionId === s.sessionId ? "active" : ""}`}
                        onClick={() => setActiveSessionId(s.sessionId)}
                      >
                        <span className="triage-session-title">
                          {(s.agentKey && agentTitleByKey.get(s.agentKey)) || s.sessionId}
                        </span>
                        <span className="triage-session-badges">
                          {s.unreadCount > 0 && (
                            <span className="atlas-badge badge-urgent">● {s.unreadCount} unread</span>
                          )}
                          {s.unreadCount === 0 && s.hasNew && (
                            <span className="atlas-badge badge-new">★ new</span>
                          )}
                          <span className="atlas-badge badge-info">{s.coverage}</span>
                        </span>
                      </button>
                    </li>
                  ))}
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
            {history && history.latestAssistantSeq > history.humanSeenSeq && (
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
                Mark read (seq ≤ {history.latestAssistantSeq})
              </button>
            )}
          </div>
          {loadingHistory ? (
            <p className="triage-empty">Loading transcript history…</p>
          ) : !history ? (
            <p className="triage-empty">Transcript bodies load on demand and stay out of live SSE snapshots.</p>
          ) : history.messages.length === 0 ? (
            <p className="triage-empty">No indexed messages for this session ({history.coverage}).</p>
          ) : (
            <ol className="history-list">
              {history.messages.map((m) => {
                const isUnread = m.role === "assistant" && m.seq > history.humanSeenSeq;
                return (
                  <li key={m.seq} className={`history-msg role-${m.role} ${isUnread ? "is-unread" : ""}`}>
                    <div className="history-msg-meta">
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
