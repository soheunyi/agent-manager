// Dedicated human-readable Edge Activity drawer for M5b passive peer mailbox & M5c auto-wake breaker.
// Displays message-time endpoint/link snapshots, explicit `noReply` disposition badges,
// held 6-wake breaker status + authenticated human Continue controls, and a dedicated human
// Mark-read cursor completely independent of agent `messages.read_at`.

import { useEffect, useMemo, useState } from "react";
import {
  PEER_WAKE_LIMIT,
  type AgentView,
  type EdgeActivityResponse,
  type PeerEdgeCursorView,
  type PeerExchangeView,
  type WorkstreamPeerEdgesResponse,
  type WorkstreamView,
} from "../../shared/types.ts";
import { continueHeldPeerRow, getPeerEdgeActivity, listWorkstreamPeerEdges, markPeerEdgeRead } from "./api.ts";
import { ago } from "./format.ts";

export interface EdgeActivityProps {
  ws: Pick<WorkstreamView, "id" | "name">;
  hub?: boolean;
  heldId?: string;
  onEdgeChange?: (key:string)=>void;
  initialEdgeKey?: string | null;
  allAgents: AgentView[];
  now: number;
  /** Changes when snapshot peer counts/held state update, triggering a fresh load while open. */
  refreshKey?: string;
  flash: (text: string, bad?: boolean) => void;
  onClose: () => void;
}

const EDGE_STATUS_LABEL: Record<string, string> = {
  canonical: "Parent / child",
  approved: "Collab approved",
  proposed: "Collab proposed",
  revoked: "Collab revoked",
  detached: "Historical",
};

const WAKE_OUTCOME_LABEL: Record<string, string> = {
  queued: "auto-wake queued",
  codex_queued: "Codex wake queued",
  claude_delivered: "Claude wake delivered",
  claude_written: "Claude wake sent",
  pane_submitted: "pane prompted",
  unconfirmed: "wake unconfirmed",
  failed: "wake failed",
  held: "held before wake",
};

function agentName(agentId: string, allAgents: readonly AgentView[]): string {
  const target = /^machine:([^:]+):([a-z-]+):(.+)$/.exec(agentId);
  if (target) return `${target[1]} · ${target[2]} · ${target[3]}`;
  return allAgents.find((a) => a.id === agentId)?.title ?? agentId.slice(0, 8);
}

function isExchangeUnread(
  ex: PeerExchangeView,
  index: number,
  exchanges: readonly PeerExchangeView[],
  cursor: PeerEdgeCursorView | null,
): boolean {
  if (!cursor) return true;
  const cursorIdx = cursor.lastExchangeId
    ? exchanges.findIndex((item) => item.id === cursor.lastExchangeId)
    : -1;
  if (cursorIdx >= 0) {
    return (index > cursorIdx && ex.createdAt >= cursor.lastReadAt) || ex.createdAt > cursor.lastReadAt;
  }
  return ex.createdAt > cursor.lastReadAt;
}

export function EdgeActivity(props: EdgeActivityProps) {
  const { ws, initialEdgeKey, allAgents, now, refreshKey, flash, onClose } = props;
  const [summary, setSummary] = useState<WorkstreamPeerEdgesResponse | null>(null);
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(initialEdgeKey ?? null);
  const [activity, setActivity] = useState<EdgeActivityResponse | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingEdge, setLoadingEdge] = useState(false);
  const [marking, setMarking] = useState(false);
  const [continuingId, setContinuingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialEdgeKey) setSelectedEdgeKey(initialEdgeKey);
  }, [initialEdgeKey]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoadingList(true);
    setError(null);
    listWorkstreamPeerEdges(ws.id)
      .then((res) => {
        if (cancelled) return;
        setSummary(res);
        setSelectedEdgeKey((prev) => {
          if (prev) return prev;
          return res.edges[0]?.edgeKey ?? null;
        });
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingList(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ws.id, refreshKey]);

  useEffect(() => {
    if (!selectedEdgeKey) {
      setActivity(null);
      return;
    }
    let cancelled = false;
    setLoadingEdge(true);
    setError(null);
    getPeerEdgeActivity(selectedEdgeKey, ws.id, undefined, props.heldId)
      .then((res) => {
        if (!cancelled) setActivity(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setActivity(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingEdge(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedEdgeKey, ws.id, refreshKey, props.heldId]);

  const single = props.hub && summary?.edges.length === 1;
  const displayed = useMemo(() => {
    const rows = activity?.exchanges ?? [];
    if (!props.hub) return rows;
    const rank = (row: PeerExchangeView) => row.id === props.heldId ? 0 : row.status === "held" ? 1 : 2;
    return [...rows].sort((a,b)=>rank(a)-rank(b));
  },[activity,props.heldId,props.hub]);

  const latestExchange = useMemo(
    () => (activity && activity.exchanges.length > 0 ? activity.exchanges[activity.exchanges.length - 1]! : null),
    [activity],
  );

  const reloadOpenViews = async () => {
    const [refreshedList, refreshedActivity] = await Promise.all([
      listWorkstreamPeerEdges(ws.id).catch(() => null),
      selectedEdgeKey ? getPeerEdgeActivity(selectedEdgeKey, ws.id, undefined, props.heldId).catch(() => null) : Promise.resolve(null),
    ]);
    if (refreshedList) setSummary(refreshedList);
    if (refreshedActivity) setActivity(refreshedActivity);
  };

  const handleMarkRead = async () => {
    if (!selectedEdgeKey || marking) return;
    setMarking(true);
    try {
      const res = await markPeerEdgeRead(
        selectedEdgeKey,
        latestExchange ? { upToExchangeId: latestExchange.id } : {},
      );
      setActivity((prev) => (prev ? { ...prev, cursor: res.cursor, unreadCount: res.unreadCount } : prev));
      const refreshed = await listWorkstreamPeerEdges(ws.id).catch(() => null);
      if (refreshed) setSummary(refreshed);
      flash("Marked edge activity read");
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setMarking(false);
    }
  };

  const handleContinueHeld = async (ex: PeerExchangeView, destinationName: string) => {
    if (continuingId) return;
    if (props.hub && !window.confirm(`Send message ${ex.id.slice(0,8)} once to ${destinationName} and request a wake?\n${ex.toAgentId}`)) return;
    setContinuingId(ex.id);
    try {
      await continueHeldPeerRow(ex);
      await reloadOpenViews();
      flash(props.hub ? `Queued one message for "${destinationName}"` : `Continued held exchange to "${destinationName}"`);
    } catch (err) {
      await reloadOpenViews();
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setContinuingId(null);
    }
  };

  const currentNameFor = (ideaId: string): string | null => {
    if (!activity) return null;
    if (ideaId === activity.endpoints.aId) return activity.endpoints.aCurrentName;
    if (ideaId === activity.endpoints.bId) return activity.endpoints.bCurrentName;
    return null;
  };

  return (
    <section
      className="edge-activity-drawer"
      role="region"
      aria-label={`Edge activity for ${ws.name}`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="edge-activity-head">
        <div className="edge-activity-title-wrap">
          <strong className="edge-activity-title">{props.hub ? "Message history" : "Edge Activity"}</strong>
          <span className="edge-activity-digest">
            {props.hub ? (summary ? `${summary.totalExchanges} messages` : "") : summary ? summary.digest : "Passive peer updates (0 wakes)"}
          </span>
        </div>
        <button type="button" className="idea-close" onClick={onClose}>
          Close
        </button>
      </div>

      {error && (
        <p className="edge-activity-error" role="alert">
          {error}
        </p>
      )}

      {loadingList && !summary ? (
        <p className="empty small">Loading peer edges…</p>
      ) : (
        <div className={single ? "edge-activity-body single-edge" : "edge-activity-body"}>
          {!single && <div className="edge-activity-list" role="list" aria-label="Peer edges">
            {summary && summary.edges.length > 0 ? (
              summary.edges.map((edge) => {
                const active = selectedEdgeKey === edge.edgeKey;
                const hasHeld = (edge.heldCount ?? 0) > 0;
                return (
                  <button
                    key={edge.edgeKey}
                    type="button"
                    role="listitem"
                    className={`edge-activity-tab ${active ? "active" : ""} ${hasHeld ? "has-held" : edge.unreadCount > 0 ? "has-unread" : ""}`}
                    aria-pressed={active}
                    onClick={() => {
                      if (edge.edgeKey === selectedEdgeKey) return;
                      if (props.onEdgeChange) return props.onEdgeChange(edge.edgeKey);
                      setActivity(null);
                      setSelectedEdgeKey(edge.edgeKey);
                    }}
                  >
                    <span className="edge-activity-tab-names">
                      {edge.ideaAName} ↔ {edge.ideaBName}
                    </span>
                    <span className="edge-activity-tab-meta">
                      <span className={`edge-status-chip st-${edge.currentLinkStatus}`}>
                        {EDGE_STATUS_LABEL[edge.currentLinkStatus] ?? edge.currentLinkStatus}
                      </span>
                      {hasHeld && (
                        <span className="edge-held-pill">Paused · {edge.heldCount} held</span>
                      )}
                      {edge.unreadCount > 0 ? (
                        <span className="edge-unread-pill">{edge.unreadCount} unread</span>
                      ) : (
                        <span className="edge-count-muted">{edge.totalCount} total</span>
                      )}
                    </span>
                  </button>
                );
              })
            ) : !selectedEdgeKey ? (
              <p className="empty small">
                No passive peer exchanges yet. Linked idea threads can share passive updates without waking the coordinator.
              </p>
            ) : null}
          </div>}

          {selectedEdgeKey && (
            <div className="edge-activity-detail">
              {loadingEdge && !activity ? (
                <p className="empty small">Loading edge history…</p>
              ) : activity && activity.edgeKey === selectedEdgeKey ? (
                <>
                  <div className="edge-activity-detail-head">
                    <div className="edge-activity-endpoints">
                      <strong>
                        {activity.endpoints.aCurrentName ?? activity.endpoints.aId.slice(0, 8)} ↔{" "}
                        {activity.endpoints.bCurrentName ?? activity.endpoints.bId.slice(0, 8)}
                      </strong>
                      {activity.currentLinkStatus && (
                        <span className={`edge-status-chip st-${activity.currentLinkStatus}`}>
                          {EDGE_STATUS_LABEL[activity.currentLinkStatus] ?? activity.currentLinkStatus}
                          {activity.currentLinkRevision !== null ? ` · rev ${activity.currentLinkRevision}` : ""}
                        </span>
                      )}
                    </div>
                    <div className="edge-activity-cursor-bar">
                      <span className="edge-cursor-meta">
                        {activity.unreadCount > 0
                          ? `${activity.unreadCount} unread`
                          : activity.totalCount > 0
                            ? "All read"
                            : "No messages"}
                        {activity.cursor ? ` · read ${ago(activity.cursor.updatedAt, now)}` : ""}
                      </span>
                      <button
                        type="button"
                        className="edge-mark-read-btn"
                        disabled={marking || activity.unreadCount === 0}
                        title="Advances only your human Edge Activity cursor; never marks an agent's inbox message read"
                        onClick={() => void handleMarkRead()}
                      >
                        {marking ? "Marking…" : "Mark read"}
                      </button>
                    </div>
                  </div>
                  <p className="edge-cursor-note">
                    {props.hub ? "Mark read only updates your view. Held messages still need approval."
                      : "Human read cursor is separate from agent inbox pickup. Marking read here never consumes a thread's queued message."}
                  </p>
                  {activity.exchanges.length === 0 ? (
                    <p className="empty small">No peer messages recorded on this edge yet.</p>
                  ) : (
                    <ul className="edge-exchange-list">
                      {displayed.map((ex, idx) => {
                        const unread = isExchangeUnread(ex, props.hub ? activity.exchanges.indexOf(ex) : idx, activity.exchanges, activity.cursor);
                        const imported = props.hub && !ex.toAgentId.startsWith("machine:");
                        const liveFrom = currentNameFor(ex.fromIdeaId);
                        const liveTo = currentNameFor(ex.toIdeaId);
                        const fromRenamed = liveFrom && liveFrom !== ex.fromIdeaName;
                        const toRenamed = liveTo && liveTo !== ex.toIdeaName;
                        const isHeld = ex.status === "held";
                        const isReleased = ex.status === "released";
                        const wakeLimit = ex.wakeLimit ?? PEER_WAKE_LIMIT;
                        const targetLabel = `${liveTo ?? ex.toIdeaName} (${agentName(ex.toAgentId, allAgents)})`;
                        const busy = continuingId === ex.id;
                        return (
                          <li
                            key={ex.id}
                            className={`edge-exchange-item ${isHeld ? "is-held" : unread ? "is-unread" : ""}`}
                          >
                            {props.hub && isHeld && <>
                              <div className="edge-exchange-route"><strong>{ex.fromIdeaName}</strong> → <strong>{ex.toIdeaName}</strong></div>
                              <div className="edge-exchange-text">{ex.text}</div>
                            </>}
                            {isHeld && ex.exchangeId && ex.pausedRevision !== null && ex.pausedRevision !== undefined && (
                              <div className="edge-held-banner" role="status">
                                <div className="edge-held-info">
                                  <span className="edge-held-pill">
                                    {props.hub ? `Held after ${wakeLimit} wakes · ${ex.id.slice(0,8)}` : `Paused · ${wakeLimit}-wake limit reached`}
                                  </span>
                                  <span className="edge-held-dest">
                                    {props.hub ? <strong>{targetLabel}</strong> : <>Destination: <strong>{targetLabel}</strong> · rev {ex.pausedRevision}</>}
                                  </span>
                                  <span className="edge-held-note">
                                    {imported ? "Held before migration. Verify the original recipient before sending again."
                                      : props.hub ? "Send this message once and request a wake on the receiving Mac."
                                      : "Held before activation (hidden from recipient inbox until you continue)."}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="edge-continue-btn primary"
                                  disabled={Boolean(continuingId) || imported || loadingEdge}
                                  onClick={() => void handleContinueHeld(ex, liveTo ?? ex.toIdeaName)}
                                >
                                  {busy ? "Continuing…" : props.hub ? "Send once" : "Continue"}
                                </button>
                              </div>
                            )}
                            {(!props.hub || !isHeld) && <div className="edge-exchange-meta">
                              <span className="edge-exchange-route">
                                <strong>{ex.fromIdeaName}</strong>
                                {fromRenamed ? <span className="edge-renamed"> (now: {liveFrom})</span> : null}
                                {" → "}
                                <strong>{ex.toIdeaName}</strong>
                                {toRenamed ? <span className="edge-renamed"> (now: {liveTo})</span> : null}
                              </span>
                              <span className="edge-exchange-badges">
                                {isHeld && <span className="edge-held-pill">Held</span>}
                                {isReleased && <span className="edge-released-pill">{props.hub ? "Released" : "Continued by you"}</span>}
                                {unread && !isHeld && <span className="edge-unread-pill">Unread</span>}
                                {ex.noReply && (
                                  <span className="edge-noreply-badge" title="Terminal FYI: recipient is not invited to reply">
                                    No reply requested
                                  </span>
                                )}
                                <span className="edge-version-chip">
                                  {ex.relationship === "collab"
                                    ? `collab rev ${ex.linkRevision ?? "?"}`
                                    : ex.relationship}
                                </span>
                                <span className="edge-mode-chip">
                                  {ex.wake
                                    ? WAKE_OUTCOME_LABEL[ex.wakeOutcome ?? "queued"] ?? "auto-wake"
                                    : `${ex.deliveryMode === "inbox_queued" ? "inbox queued" : "pane mailbox"} · passive`}
                                </span>
                              </span>
                            </div>}
                            {(!props.hub || !isHeld) && <div className="edge-exchange-text">{ex.text}</div>}
                            {ex.wakeError && (
                              <div className="edge-wake-error">Wake notice note: {ex.wakeError}</div>
                            )}
                            <div className="edge-exchange-foot">
                              <span>
                                {props.hub && isHeld ? (ex.noReply ? "No reply requested" : "Reply allowed") :
                                  <>{agentName(ex.fromAgentId, allAgents)} → {agentName(ex.toAgentId, allAgents)}</>}
                                {ex.exchangeId ? ` · chain ${ex.exchangeId.slice(0, 8)}` : ""}
                              </span>
                              <span>{ago(ex.createdAt, now)}</span>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              ) : null}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
