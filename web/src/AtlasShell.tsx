// Thread Atlas-inspired 3-column React shell components (left workstream/idea rail + right activity rail).
// Authoritative hierarchy comes solely from Agent Manager's workstreams and canonical idea parent links.
// Right rail: live Activity feed (approvals, needs-input, running agents with an Open button) and the M2b router.

import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import type {
  AgentView,
  AttentionTriageSnapshot,
  IdeaView,
  RouterCandidateView,
  RouterFindResponse,
  RouterMode,
  RouterSendResponse,
  TodoSummaryView,
  WorkstreamView,
} from "../../shared/types.ts";
import type { PlaceIndex } from "../../shared/places.ts";
import {
  countTotalRailBlocked,
  countWorkstreamRailBlocked,
  resolveAgentDot,
  resolveIdeaRowDot,
  resolveWorkstreamRowDot,
} from "../../shared/statusDot.ts";
import { StatusDot } from "./StatusDot.tsx";
import { Icon } from "./icons.tsx";
import { findRouterTargets, sendRouterMessage } from "./api.ts";
import { ago, activityMetadata } from "./format.ts";
import type { ShellMode } from "./shellLayout.ts";

export type PrimaryTab = "following" | "all" | "todos" | "search" | "phone";
export type AllMode = "tree" | "timeline";

export interface AtlasRailProps {
  connLabel: string;
  connClass: string;
  fixtureActive: boolean;
  fixtureName: string | null;
  tab: PrimaryTab;
  allMode: AllMode;
  shellMode: ShellMode;
  mounted?: Pick<WorkstreamView, "id" | "name">[];
  onSelectHub?: (id:string) => void;
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  places: PlaceIndex;
  todoCounts?: Record<string, TodoSummaryView>;
  triage?: AttentionTriageSnapshot;
  now?: number;
  activeWorkstreamId: string | null;
  selectedIdeaByWs: Record<string, string | null>;
  expandedRailWs: Record<string, boolean>;
  onToggleRailWs: (wsId: string, nextOpen: boolean) => void;
  onSelectTab: (tab: PrimaryTab, mode?: AllMode) => void;
  onToggleShellMode: () => void;
  onSelectWorkstream: (wsId: string) => void;
  onSelectIdea: (wsId: string, ideaId: string) => void;
  onCloseDrawer?: () => void;
}

interface CanonicalIdeaNode {
  idea: IdeaView;
  children: CanonicalIdeaNode[];
}

function buildCanonicalIdeaTree(ideas: IdeaView[]): CanonicalIdeaNode[] {
  const byId = new Map<string, CanonicalIdeaNode>();
  for (const idea of ideas) byId.set(idea.id, { idea, children: [] });
  const roots: CanonicalIdeaNode[] = [];
  for (const idea of ideas) {
    const node = byId.get(idea.id)!;
    if (idea.parentId && byId.has(idea.parentId) && idea.parentId !== idea.id) {
      byId.get(idea.parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

/** Ideas start under their workstream's name; each level then steps in by the same amount. */
const IDEA_INSET = 34;
const IDEA_STEP = 14;

function RailIdeaBranch({
  node,
  ws,
  workstreams,
  agents,
  triage,
  now,
  depth,
  selectedIdeaId,
  onSelectIdea,
}: {
  node: CanonicalIdeaNode;
  ws: WorkstreamView;
  workstreams: WorkstreamView[];
  agents: AgentView[];
  triage?: AttentionTriageSnapshot;
  now: number;
  depth: number;
  selectedIdeaId: string | null;
  onSelectIdea: (wsId: string, ideaId: string) => void;
}) {
  const { idea, children } = node;
  const selected = selectedIdeaId === idea.id;
  const isDone = idea.status === "done" || idea.status === "dropped";
  const dot = resolveIdeaRowDot(idea, ws, agents, triage, workstreams, now);
  return (
    <li className="atlas-rail-idea-item">
      <button
        type="button"
        className={`atlas-rail-idea-btn ${selected ? "selected" : ""} ${idea.pending ? "has-pending" : ""} ${isDone ? "is-done" : ""} ${dot?.status === "blocked" ? "triage-unread" : ""}`}
        style={{ paddingLeft: IDEA_INSET + Math.min(depth, 3) * IDEA_STEP }}
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelectIdea(ws.id, idea.id)}
        title={`${idea.name} (${idea.pending ? `pending ${idea.pending}` : idea.status})`}
      >
        {dot && <StatusDot dot={dot} />}
        <span className="atlas-rail-idea-name">{idea.name}</span>
        {idea.pending && (
          <span className="atlas-badge badge-urgent" aria-label={`Pending ${idea.pending}`}>
            ? {idea.pending}
          </span>
        )}
      </button>
      {children.length > 0 && (
        <ul className="atlas-rail-idea-list" style={{ "--guide": `${IDEA_INSET + Math.min(depth, 3) * IDEA_STEP + 3}px` } as CSSProperties}>
          {children.map((child) => (
            <RailIdeaBranch
              key={child.idea.id}
              node={child}
              ws={ws}
              workstreams={workstreams}
              agents={agents}
              triage={triage}
              now={now}
              depth={depth + 1}
              selectedIdeaId={selectedIdeaId}
              onSelectIdea={onSelectIdea}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function AtlasLeftRail(props: AtlasRailProps) {
  const {
    connLabel,
    connClass,
    fixtureActive,
    fixtureName,
    tab,
    allMode,
    workstreams,
    ideas,
    agents,
    places,
    todoCounts,
    triage,
    now = Date.now(),
    activeWorkstreamId,
    selectedIdeaByWs,
    expandedRailWs,
    onToggleRailWs,
    onSelectTab,
    onToggleShellMode,
    onSelectWorkstream,
    onSelectIdea,
    onCloseDrawer,
  } = props;

  const pendingTotal = useMemo(() => ideas.filter((i) => Boolean(i.pending)).length, [ideas]);
  const blockedTotal = useMemo(() => countTotalRailBlocked(workstreams, agents), [workstreams, agents]);
  const workingTotal = useMemo(
    () => agents.filter((a) => !a.stopped && resolveAgentDot(a, triage, workstreams, now).status === "working").length,
    [agents, triage, workstreams, now],
  );
  const openTodosTotal = useMemo(
    () => Object.values(todoCounts ?? {}).reduce((n, s) => n + s.open, 0),
    [todoCounts],
  );

  return (
    <aside className="atlas-rail" aria-label="Workspace navigation">
      <div className="atlas-brand-row">
        <div className="atlas-brand">
          <span className="atlas-mark" aria-hidden="true">AM</span>
          <div className="atlas-brand-text">
            <span className="atlas-brand-title">Agent Manager</span>
            <span className={`conn ${connClass}`}>{connLabel}</span>
          </div>
        </div>
        {onCloseDrawer && (
          <button type="button" className="atlas-icon-btn" onClick={onCloseDrawer} aria-label="Close navigation">
            Close
          </button>
        )}
      </div>

      <nav className="atlas-nav" aria-label="Primary views">
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "following" ? "active" : ""}`}
          aria-current={tab === "following" ? "page" : undefined}
          onClick={() => onSelectTab("following")}
        >
          <Icon name="workstreams" />
          <span className="atlas-nav-label">Workstreams</span>
          <span className="atlas-nav-count">{props.mounted?.length ?? workstreams.length}</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "todos" ? "active" : ""}`}
          aria-current={tab === "todos" ? "page" : undefined}
          onClick={() => onSelectTab("todos")}
        >
          <Icon name="todos" />
          <span className="atlas-nav-label">To-dos</span>
          <span className="atlas-badge badge-todo">{openTodosTotal}</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "search" ? "active" : ""}`}
          aria-current={tab === "search" ? "page" : undefined}
          onClick={() => onSelectTab("search")}
        >
          <Icon name="search" />
          <span className="atlas-nav-label">Search &amp; Triage</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "all" && allMode === "tree" ? "active" : ""}`}
          aria-current={tab === "all" && allMode === "tree" ? "page" : undefined}
          onClick={() => onSelectTab("all", "tree")}
        >
          <Icon name="sessions" />
          <span className="atlas-nav-label">All sessions</span>
          <span className="atlas-nav-count">{agents.filter((a) => !a.stopped).length}</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "all" && allMode === "timeline" ? "active" : ""}`}
          aria-current={tab === "all" && allMode === "timeline" ? "page" : undefined}
          onClick={() => onSelectTab("all", "timeline")}
        >
          <Icon name="timeline" />
          <span className="atlas-nav-label">Timeline</span>
          {workingTotal > 0 && <span className="atlas-badge badge-info">{workingTotal} active</span>}
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "phone" ? "active" : ""}`}
          aria-current={tab === "phone" ? "page" : undefined}
          onClick={() => onSelectTab("phone")}
        >
          <Icon name="phone" />
          <span className="atlas-nav-label">Phone access</span>
          <span className="atlas-badge badge-muted">read-only</span>
        </button>
      </nav>

      {(pendingTotal > 0 || blockedTotal > 0) && (
        <div className="atlas-attention-strip" role="status" aria-label="Attention summary">
          {pendingTotal > 0 && (
            <span className="atlas-badge badge-urgent">! {pendingTotal} approval{pendingTotal === 1 ? "" : "s"}</span>
          )}
          {blockedTotal > 0 && (
            <span className="atlas-badge badge-warn">⚠ {blockedTotal} needs input</span>
          )}
        </div>
      )}

      <div className="atlas-rail-section">
        <div className="atlas-rail-heading">Workstreams &amp; Ideas</div>
        {props.mounted ? (
          <ul className="atlas-rail-ws-list">
            {props.mounted.map(w => <li key={w.id}>
              <button type="button" className="atlas-rail-idea-btn" onClick={() => props.onSelectHub?.(w.id)}>
                <span className="atlas-rail-idea-name">{w.name}</span>
              </button>
            </li>)}
          </ul>
        ) : workstreams.length === 0 ? (
          <p className="atlas-rail-empty">No workstreams yet.</p>
        ) : (
          <ul className="atlas-rail-ws-list">
            {workstreams.map((ws) => {
              const wsIdeas = ideas.filter((i) => i.workstreamId === ws.id);
              const wsPending = wsIdeas.filter((i) => Boolean(i.pending)).length;
              const wsMemberKeys = new Set(places.members(ws.id).map((a) => a.key));
              const wsBlocked = countWorkstreamRailBlocked(ws, agents);
              const isOpen =
                expandedRailWs[ws.id] ??
                (activeWorkstreamId === ws.id || wsPending > 0 || Boolean(selectedIdeaByWs[ws.id]));
              const tree = buildCanonicalIdeaTree(wsIdeas);
              const wsDot = resolveWorkstreamRowDot(ws, agents, triage, workstreams, now, wsMemberKeys);
              const urgentBorder = wsPending > 0 || wsBlocked > 0 || wsDot?.status === "blocked";
              return (
                <li key={ws.id} className={`atlas-rail-ws-item ${urgentBorder ? "urgent" : ""}`}>
                  <div className="atlas-rail-ws-row">
                    <button
                      type="button"
                      className="atlas-rail-twisty"
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? "Collapse" : "Expand"} ${ws.name} ideas`}
                      onClick={() => onToggleRailWs(ws.id, !isOpen)}
                    >
                      <Icon name="chevron" />
                    </button>
                    <button
                      type="button"
                      className={`atlas-rail-ws-btn ${activeWorkstreamId === ws.id && tab === "following" ? "active" : ""}`}
                      onClick={() => onSelectWorkstream(ws.id)}
                      title={ws.name}
                    >
                      {wsDot && <StatusDot dot={wsDot} />}
                      <span className="atlas-rail-ws-name">{ws.name}</span>
                      <span className="atlas-rail-ws-meta">
                        {wsPending > 0 && <span className="atlas-badge badge-urgent">! {wsPending}</span>}
                        {wsBlocked > 0 && <span className="atlas-badge badge-warn">⚠ {wsBlocked}</span>}
                        <span className="atlas-nav-count">{wsIdeas.length}</span>
                      </span>
                    </button>
                  </div>
                  {isOpen && tree.length > 0 && (
                    <ul className="atlas-rail-idea-list">
                      {tree.map((node) => (
                        <RailIdeaBranch
                          key={node.idea.id}
                          node={node}
                          ws={ws}
                          workstreams={workstreams}
                          agents={agents}
                          triage={triage}
                          now={now}
                          depth={0}
                          selectedIdeaId={selectedIdeaByWs[ws.id] ?? null}
                          onSelectIdea={onSelectIdea}
                        />
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="atlas-rail-foot">
        <button
          type="button"
          className="atlas-fallback-btn"
          onClick={onToggleShellMode}
          title="Switch back to Agent Manager's classic full-width layout"
        >
          Switch to Classic full-width
        </button>
        {fixtureActive && (
          <div className="atlas-fixture-pill" role="status">
            Fixture preview · {fixtureName ?? "isolated"}
          </div>
        )}
      </div>
    </aside>
  );
}

export interface AtlasActivityRailProps {
  localMachine?: string;
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  places: PlaceIndex;
  triage?: AttentionTriageSnapshot;
  now: number;
  draft: string;
  onDraftChange: (next: string) => void;
  onInspectIdea: (wsId: string, ideaId: string) => void;
  onFocusSessions: () => void;
  flash?: (msg: string, bad?: boolean) => void;
  onClose?: () => void;
  /** Renders the button that opens an agent's chat (herdr pane or desktop app). */
  renderOpen?: (agent: AgentView) => ReactNode;
}

type ActivityFilter = "all" | "pending" | "blocked" | "active";

function newDraftId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `draft-${crypto.randomUUID()}`;
  }
  return `draft-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function AtlasActivityRail({
  localMachine,
  workstreams,
  ideas,
  agents,
  places,
  triage,
  now,
  draft,
  onDraftChange,
  onInspectIdea,
  onFocusSessions,
  flash,
  onClose,
  renderOpen,
}: AtlasActivityRailProps) {
  const [wsFilter, setWsFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<ActivityFilter>("all");
  const [routerMode, setRouterMode] = useState<RouterMode>("find");
  const [findResult, setFindResult] = useState<RouterFindResponse | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [draftId, setDraftId] = useState<string>(() => newDraftId());
  const [routingBusy, setRoutingBusy] = useState(false);
  const [lastDelivery, setLastDelivery] = useState<RouterSendResponse | null>(null);
  const [routerError, setRouterError] = useState<string | null>(null);

  useEffect(() => {
    setConfirmed(false);
    setRouterError(null);
  }, [selectedAgentId, routerMode]);

  const selectedCandidate: RouterCandidateView | null = useMemo(() => {
    if (!findResult || findResult.candidates.length === 0) return null;
    return findResult.candidates.find((c) => c.agentId === selectedAgentId) ?? findResult.candidates[0] ?? null;
  }, [findResult, selectedAgentId]);

  const handleFind = async () => {
    const q = draft.trim();
    if (!q || routingBusy) return;
    setRoutingBusy(true);
    setRouterError(null);
    try {
      const res = await findRouterTargets({
        query: q,
        workstreamId: wsFilter === "all" ? undefined : wsFilter,
        limit: 6,
      });
      setFindResult(res);
      setSelectedAgentId(res.candidates[0]?.agentId ?? null);
      setConfirmed(false);
      if (routerMode === "auto" && res.autoEligible && res.candidates[0]) {
        await executeSend(res.candidates[0], "auto", true, q);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setRouterError(msg);
      flash?.(msg, true);
    } finally {
      setRoutingBusy(false);
    }
  };

  const executeSend = async (
    target: RouterCandidateView,
    mode: "send" | "auto",
    alreadyBusy = false,
    originalQuery?: string,
  ) => {
    const text = draft.trim();
    if (!text) return;
    if (!alreadyBusy) setRoutingBusy(true);
    setRouterError(null);
    try {
      const res = await sendRouterMessage({
        draftId,
        targetAgentId: target.agentId,
        expectedWorkstreamId: target.workstreamId,
        expectedIdeaId: target.ideaId,
        expectedProvider: target.provider,
        expectedKind: target.kind,
        expectedSessionId: target.liveSessionId,
        expectedPaneId: target.livePaneId,
        text,
        mode,
        confirmed: mode === "send" ? (!target.requiresConfirmation || confirmed) : confirmed,
        query: originalQuery ?? text,
      });
      setLastDelivery(res);
      onDraftChange("");
      setDraftId(newDraftId());
      setConfirmed(false);
      flash?.(`Router: ${res.deliveryState} -> ${res.targetTitle}`);
    } catch (err) {
      // Preserve draft verbatim on any validation or delivery failure!
      const msg = err instanceof Error ? err.message : String(err);
      setRouterError(msg);
      flash?.(msg, true);
    } finally {
      if (!alreadyBusy) setRoutingBusy(false);
    }
  };

  const wsNameById = useMemo(() => new Map(workstreams.map((w) => [w.id, w.name])), [workstreams]);

  const items = useMemo(() => {
    interface FeedItem {
      id: string;
      kind: "pending" | "blocked" | "active";
      badge: string;
      wsId: string | null;
      wsName: string;
      title: string;
      body: string;
      at: number | null;
      ideaId?: string;
      agent?: AgentView;
      proposer?: AgentView;
    }
    const out: FeedItem[] = [];

    for (const idea of ideas) {
      if (!idea.pending) continue;
      if (wsFilter !== "all" && idea.workstreamId !== wsFilter) continue;
      out.push({
        id: `pending:${idea.id}`,
        kind: "pending",
        proposer: idea.proposedBy ? agents.find(a => a.id === idea.proposedBy) : undefined,
        badge: `Pending: ${idea.pending}`,
        wsId: idea.workstreamId,
        wsName: wsNameById.get(idea.workstreamId) ?? "Workstream",
        title: idea.name,
        body: idea.pending === "new" ? (idea.rationale ?? idea.description) : (idea.pendingReason ?? idea.description),
        at: idea.proposedAt ?? null,
        ideaId: idea.id,
      });
    }

    for (const a of agents) {
      if (a.stopped) continue;
      const place = places.of(a);
      const wsId = "ws" in place && place.ws ? place.ws.id : null;
      if (wsFilter !== "all" && wsId !== wsFilter) continue;
      // Only agents drawn on the map get a map link: Main is the root node (its id is the workstream id),
      // an idea thread is its idea. Coordinators and workers are not on the map, so their cards
      // fall back to All sessions.
      const mapNodeId =
        place.kind === "main" && wsId ? wsId : place.kind === "idea" ? (a.ideaId ?? undefined) : undefined;
      const dot = resolveAgentDot(a, triage, workstreams, now);
      if (dot.status === "blocked") {
        out.push({
          id: `blocked:${a.key}`,
          kind: "blocked",
          badge: "⚠ Needs input",
          wsId,
          wsName: wsId ? (wsNameById.get(wsId) ?? "Workstream") : "Not linked",
          title: a.title,
          body: a.task?.text || "Waiting for approval",
          at: a.lastActivityAt,
          ideaId: mapNodeId,
          agent: a,
        });
      } else if (dot.status === "working" || (a.queued ?? 0) > 0) {
        out.push({
          id: `active:${a.key}`,
          kind: "active",
          badge: a.queued ? `${a.queued} queued` : "Working",
          wsId,
          wsName: wsId ? (wsNameById.get(wsId) ?? "Workstream") : "Not linked",
          title: a.title,
          body: a.task?.text ?? "",
          at: a.lastActivityAt,
          ideaId: mapNodeId,
          agent: a,
        });
      }
    }

    const filtered = kindFilter === "all" ? out : out.filter((item) => item.kind === kindFilter);
    const rank = { pending: 0, blocked: 1, active: 2 };
    return filtered.sort((a, b) => rank[a.kind] - rank[b.kind] || (b.at ?? 0) - (a.at ?? 0));
  }, [ideas, agents, places, triage, workstreams, now, wsFilter, kindFilter, wsNameById]);

  return (
    <aside className="atlas-side" aria-label="Activity and router panel">
      <div className="atlas-side-head">
        <div>
          <h2>Activity &amp; Router</h2>
          <span className="atlas-side-sub">Find · Send · Gated Auto</span>
        </div>
        {onClose && (
          <button type="button" className="atlas-icon-btn" onClick={onClose} aria-label="Close activity panel">
            Close
          </button>
        )}
      </div>

      <div className="atlas-side-filters">
        <label>
          Workstream
          <select aria-label="Filter activity by workstream" value={wsFilter} onChange={(e) => setWsFilter(e.target.value)}>
            <option value="all">All workstreams</option>
            {workstreams.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Show
          <select
            aria-label="Filter activity by kind"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as ActivityFilter)}
          >
            <option value="all">All updates</option>
            <option value="pending">Pending approvals</option>
            <option value="blocked">Needs input</option>
            <option value="active">Running (working, active, queued)</option>
          </select>
        </label>
      </div>

      <div className="atlas-side-feed">
        {items.length === 0 ? (
          <p className="atlas-rail-empty">No matching updates right now.</p>
        ) : (
          items.map((item) => (
            <article key={item.id} className={`atlas-feed-card kind-${item.kind}`}>
              <div className="atlas-feed-meta">
                {item.agent && <StatusDot dot={resolveAgentDot(item.agent, triage, workstreams, now)} />}
                <span className={`atlas-badge ${item.kind === "pending" ? "badge-urgent" : item.kind === "blocked" ? "badge-warn" : "badge-info"}`}>
                  {item.badge}
                </span>
                <span className="atlas-feed-time">{item.at ? ago(item.at, now) : ""}</span>
              </div>
              <div className="atlas-feed-ws">{item.wsName}</div>
              <div className="atlas-feed-title">{item.title}</div>
              {item.agent && (
                <div className="atlas-feed-origin">{activityMetadata(item.agent, localMachine)}</div>
              )}
              {item.proposer && (
                <div className="atlas-feed-origin">Proposed by {activityMetadata(item.proposer, localMachine)}</div>
              )}
              {item.body && <p className="atlas-feed-body">{item.body}</p>}
              <div className="atlas-feed-actions">
                {item.agent && renderOpen?.(item.agent)}
                {item.wsId && item.ideaId ? (
                  <button
                    type="button"
                    className="link"
                    onClick={() => onInspectIdea(item.wsId!, item.ideaId!)}
                  >
                    {item.kind === "pending" ? "Review approval →" : "Open on map →"}
                  </button>
                ) : (
                  <button type="button" className="link" onClick={onFocusSessions}>
                    View in All sessions →
                  </button>
                )}
              </div>
            </article>
          ))
        )}
      </div>

      <div className="atlas-composer">
        <div className="router-mode-bar" role="group" aria-label="Router mode">
          <label htmlFor="atlas-router-draft" className="atlas-composer-label">
            Router
          </label>
          <div className="router-mode-pills">
            {(["find", "send", "auto"] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`router-mode-btn ${routerMode === m ? "active" : ""}`}
                aria-pressed={routerMode === m}
                onClick={() => setRouterMode(m)}
              >
                {m === "find" ? "Find" : m === "send" ? "Send" : "Auto"}
              </button>
            ))}
          </div>
        </div>
        <textarea
          id="atlas-router-draft"
          aria-label="Router draft"
          rows={3}
          placeholder="Ask or route a message (EN / 한국어; draft preserved across refreshes and errors)…"
          value={draft}
          onChange={(e) => {
            onDraftChange(e.target.value);
            setRouterError(null);
          }}
        />
        {routerError && (
          <div className="router-error" role="alert">
            {routerError}
          </div>
        )}
        {findResult && (
          <div className="router-candidates" aria-label="Matched destinations">
            {findResult.ambiguityReason && (
              <div className="router-ambiguity-note">{findResult.ambiguityReason}</div>
            )}
            {findResult.candidates.length > 0 && (
              <ul className="router-cand-list">
                {findResult.candidates.map((c) => {
                  const chosen = selectedCandidate?.agentId === c.agentId;
                  return (
                    <li key={c.agentId}>
                      <button
                        type="button"
                        className={`router-cand-btn ${chosen ? "selected" : ""}`}
                        onClick={() => setSelectedAgentId(c.agentId)}
                      >
                        <div className="router-cand-top">
                          <strong>{c.title}</strong>
                          <span className="atlas-badge badge-info">{c.provider}</span>
                          <span className="atlas-badge badge-muted">{c.score}</span>
                        </div>
                        <div className="router-cand-meta">
                          <span>{c.workstreamName}</span>
                          {c.ideaName && <span>· {c.ideaName}</span>}
                          <span>· {c.targetRef}</span>
                          <span>· {c.matchSource}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {selectedCandidate && (routerMode === "send" || (routerMode === "auto" && !findResult.autoEligible)) && (
              <div className="router-confirm-box">
                <div className="router-target-summary">
                  Target: <strong>{selectedCandidate.workstreamName}</strong>
                  {selectedCandidate.ideaName ? ` / ${selectedCandidate.ideaName}` : " / Main"} ·{" "}
                  {selectedCandidate.provider} ({selectedCandidate.kind}) · {selectedCandidate.targetRef}
                </div>
                {selectedCandidate.requiresConfirmation && (
                  <label className="router-confirm-check">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(e) => setConfirmed(e.target.checked)}
                    />
                    Confirm inferred/older destination before sending
                  </label>
                )}
              </div>
            )}
          </div>
        )}
        {lastDelivery && (
          <div className="router-delivery-status" role="status">
            <span className={`atlas-badge ${lastDelivery.deliveryState === "uncertain" ? "badge-warn" : "badge-info"}`}>
              {lastDelivery.deliveryState}
            </span>
            <span>
              {lastDelivery.targetTitle}: {lastDelivery.deliveryNote}
            </span>
          </div>
        )}
        <div className="atlas-composer-foot">
          <button
            type="button"
            className="atlas-icon-btn"
            disabled={routingBusy || !draft.trim()}
            onClick={() => void handleFind()}
          >
            {routingBusy ? "Working…" : routerMode === "auto" ? "Find & Auto-send" : "Find targets"}
          </button>
          <button
            type="button"
            className="atlas-send-btn"
            disabled={
              routingBusy ||
              !draft.trim() ||
              !selectedCandidate ||
              routerMode === "find" ||
              (selectedCandidate.requiresConfirmation && !confirmed)
            }
            onClick={() => selectedCandidate && void executeSend(selectedCandidate, "send")}
          >
            Send
          </button>
        </div>
      </div>
    </aside>
  );
}
