// Thread Atlas-inspired 3-column React shell components (left workstream/idea rail + right activity rail).
// Authoritative hierarchy comes solely from Agent Manager's workstreams and canonical idea parent links.
// M1a scope: read-only activity & draft scratchpad (no M1b To-dos/undo, no M2 transcript sends).

import { useMemo, useState } from "react";
import type {
  AgentView,
  AttentionTriageSnapshot,
  IdeaView,
  TodoSummaryView,
  WorkstreamView,
} from "../../shared/types.ts";
import type { PlaceIndex } from "../../shared/places.ts";
import { computeCanonicalAttentionRollups, type RollupAttention } from "../../shared/triage.ts";
import { ago, SOURCE_NAME } from "./format.ts";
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
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  places: PlaceIndex;
  todoCounts?: Record<string, TodoSummaryView>;
  triage?: AttentionTriageSnapshot;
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

function RailIdeaBranch({
  node,
  wsId,
  depth,
  selectedIdeaId,
  ideaRollups,
  onSelectIdea,
}: {
  node: CanonicalIdeaNode;
  wsId: string;
  depth: number;
  selectedIdeaId: string | null;
  ideaRollups: Map<string, RollupAttention>;
  onSelectIdea: (wsId: string, ideaId: string) => void;
}) {
  const { idea, children } = node;
  const selected = selectedIdeaId === idea.id;
  const isDone = idea.status === "done" || idea.status === "dropped";
  const att = ideaRollups.get(idea.id);
  const attClass = att?.state === "unread" ? "triage-unread" : att?.state === "new" ? "triage-new" : "";
  return (
    <li className="atlas-rail-idea-item">
      <button
        type="button"
        className={`atlas-rail-idea-btn ${selected ? "selected" : ""} ${idea.pending ? "has-pending" : ""} ${isDone ? "is-done" : ""} ${attClass}`}
        style={{ paddingLeft: 10 + Math.min(depth, 3) * 12 }}
        aria-current={selected ? "true" : undefined}
        onClick={() => onSelectIdea(wsId, idea.id)}
        title={`${idea.name} (${idea.pending ? `pending ${idea.pending}` : idea.status})`}
      >
        <span className="atlas-rail-idea-name">{idea.name}</span>
        {att && att.unreadCount > 0 && (
          <span className="atlas-badge badge-urgent" aria-label={`${att.unreadCount} unread replies`}>
            ● {att.unreadCount}
          </span>
        )}
        {att && att.unreadCount === 0 && att.newCount > 0 && (
          <span className="atlas-badge badge-new" aria-label={`${att.newCount} new threads`}>
            ★ new
          </span>
        )}
        {idea.pending && (
          <span className="atlas-badge badge-urgent" aria-label={`Pending ${idea.pending}`}>
            ? {idea.pending}
          </span>
        )}
        {!idea.pending && idea.status === "active" && (
          <span className="atlas-badge badge-info">active</span>
        )}
      </button>
      {children.length > 0 && (
        <ul className="atlas-rail-idea-list">
          {children.map((child) => (
            <RailIdeaBranch
              key={child.idea.id}
              node={child}
              wsId={wsId}
              depth={depth + 1}
              selectedIdeaId={selectedIdeaId}
              ideaRollups={ideaRollups}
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
  const blockedTotal = useMemo(() => agents.filter((a) => a.status === "blocked" && !a.stopped).length, [agents]);
  const workingTotal = useMemo(() => agents.filter((a) => a.status === "working" && !a.stopped).length, [agents]);
  const openTodosTotal = useMemo(
    () => Object.values(todoCounts ?? {}).reduce((n, s) => n + s.open, 0),
    [todoCounts],
  );
  const rollups = useMemo(
    () => computeCanonicalAttentionRollups(workstreams, ideas, agents, triage),
    [workstreams, ideas, agents, triage],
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
          <span>Workstreams</span>
          <span className="atlas-nav-count">{workstreams.length}</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "todos" ? "active" : ""}`}
          aria-current={tab === "todos" ? "page" : undefined}
          onClick={() => onSelectTab("todos")}
        >
          <span>To-dos</span>
          <span className="atlas-badge badge-todo">{openTodosTotal}</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "search" ? "active" : ""}`}
          aria-current={tab === "search" ? "page" : undefined}
          onClick={() => onSelectTab("search")}
        >
          <span>Search &amp; Triage</span>
          {(triage?.totalUnread ?? 0) > 0 ? (
            <span className="atlas-badge badge-urgent">● {triage!.totalUnread}</span>
          ) : (triage?.totalNew ?? 0) > 0 ? (
            <span className="atlas-badge badge-new">★ {triage!.totalNew}</span>
          ) : null}
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "all" && allMode === "tree" ? "active" : ""}`}
          aria-current={tab === "all" && allMode === "tree" ? "page" : undefined}
          onClick={() => onSelectTab("all", "tree")}
        >
          <span>All sessions</span>
          <span className="atlas-nav-count">{agents.filter((a) => !a.stopped).length}</span>
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "all" && allMode === "timeline" ? "active" : ""}`}
          aria-current={tab === "all" && allMode === "timeline" ? "page" : undefined}
          onClick={() => onSelectTab("all", "timeline")}
        >
          <span>Timeline</span>
          {workingTotal > 0 && <span className="atlas-badge badge-info">{workingTotal} active</span>}
        </button>
        <button
          type="button"
          className={`atlas-nav-btn ${tab === "phone" ? "active" : ""}`}
          aria-current={tab === "phone" ? "page" : undefined}
          onClick={() => onSelectTab("phone")}
        >
          <span>Phone access</span>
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
        {workstreams.length === 0 ? (
          <p className="atlas-rail-empty">No workstreams yet.</p>
        ) : (
          <ul className="atlas-rail-ws-list">
            {workstreams.map((ws) => {
              const wsIdeas = ideas.filter((i) => i.workstreamId === ws.id);
              const wsPending = wsIdeas.filter((i) => Boolean(i.pending)).length;
              const wsMembers = places.members(ws.id);
              const wsBlocked = wsMembers.filter((a) => a.status === "blocked" && !a.stopped).length;
              const isOpen =
                expandedRailWs[ws.id] ??
                (activeWorkstreamId === ws.id || wsPending > 0 || Boolean(selectedIdeaByWs[ws.id]));
              const tree = buildCanonicalIdeaTree(wsIdeas);
              const wsAtt = rollups.byWorkstreamId.get(ws.id);
              const urgentBorder = wsPending > 0 || wsBlocked > 0 || wsAtt?.state === "unread";
              const newBorder = !urgentBorder && wsAtt?.state === "new";
              return (
                <li key={ws.id} className={`atlas-rail-ws-item ${urgentBorder ? "urgent" : ""} ${newBorder ? "triage-new" : ""}`}>
                  <div className="atlas-rail-ws-row">
                    <button
                      type="button"
                      className="atlas-rail-twisty"
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? "Collapse" : "Expand"} ${ws.name} ideas`}
                      onClick={() => onToggleRailWs(ws.id, !isOpen)}
                    >
                      {isOpen ? "▾" : "▸"}
                    </button>
                    <button
                      type="button"
                      className={`atlas-rail-ws-btn ${activeWorkstreamId === ws.id && tab === "following" ? "active" : ""}`}
                      onClick={() => onSelectWorkstream(ws.id)}
                      title={ws.name}
                    >
                      <span className="atlas-rail-ws-name">{ws.name}</span>
                      <span className="atlas-rail-ws-meta">
                        {wsAtt && wsAtt.unreadCount > 0 && (
                          <span className="atlas-badge badge-urgent">● {wsAtt.unreadCount}</span>
                        )}
                        {wsAtt && wsAtt.unreadCount === 0 && wsAtt.newCount > 0 && (
                          <span className="atlas-badge badge-new">★ new</span>
                        )}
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
                          wsId={ws.id}
                          depth={0}
                          selectedIdeaId={selectedIdeaByWs[ws.id] ?? null}
                          ideaRollups={rollups.byIdeaId}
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
  workstreams: WorkstreamView[];
  ideas: IdeaView[];
  agents: AgentView[];
  places: PlaceIndex;
  now: number;
  draft: string;
  onDraftChange: (next: string) => void;
  onInspectIdea: (wsId: string, ideaId: string) => void;
  onFocusSessions: () => void;
  onClose?: () => void;
}

type ActivityFilter = "all" | "pending" | "blocked" | "active";

export function AtlasActivityRail({
  workstreams,
  ideas,
  agents,
  places,
  now,
  draft,
  onDraftChange,
  onInspectIdea,
  onFocusSessions,
  onClose,
}: AtlasActivityRailProps) {
  const [wsFilter, setWsFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<ActivityFilter>("all");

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
    }
    const out: FeedItem[] = [];

    for (const idea of ideas) {
      if (!idea.pending) continue;
      if (wsFilter !== "all" && idea.workstreamId !== wsFilter) continue;
      out.push({
        id: `pending:${idea.id}`,
        kind: "pending",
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
      if (a.status === "blocked") {
        out.push({
          id: `blocked:${a.key}`,
          kind: "blocked",
          badge: "⚠ Needs input",
          wsId,
          wsName: wsId ? (wsNameById.get(wsId) ?? "Workstream") : "Not linked",
          title: a.title,
          body: a.task?.text ?? `${SOURCE_NAME[a.source]} · waiting for approval`,
          at: a.lastActivityAt,
          ideaId: a.ideaId,
        });
      } else if (a.status === "working" || (a.queued ?? 0) > 0) {
        out.push({
          id: `active:${a.key}`,
          kind: "active",
          badge: a.queued ? `${a.queued} queued` : "Working",
          wsId,
          wsName: wsId ? (wsNameById.get(wsId) ?? "Workstream") : "Not linked",
          title: a.title,
          body: a.task?.text ?? `${SOURCE_NAME[a.source]} · ${a.kind}`,
          at: a.lastActivityAt,
          ideaId: a.ideaId,
        });
      }
    }

    const filtered = kindFilter === "all" ? out : out.filter((item) => item.kind === kindFilter);
    const rank = { pending: 0, blocked: 1, active: 2 };
    return filtered.sort((a, b) => rank[a.kind] - rank[b.kind] || (b.at ?? 0) - (a.at ?? 0));
  }, [ideas, agents, places, wsFilter, kindFilter, wsNameById]);

  return (
    <aside className="atlas-side" aria-label="Activity and router preview">
      <div className="atlas-side-head">
        <div>
          <h2>Activity</h2>
          <span className="atlas-side-sub">M1a shell · read-only preview</span>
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
            <option value="active">Working &amp; queued</option>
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
                <span className={`atlas-badge ${item.kind === "pending" ? "badge-urgent" : item.kind === "blocked" ? "badge-warn" : "badge-info"}`}>
                  {item.badge}
                </span>
                <span className="atlas-feed-time">{item.at ? ago(item.at, now) : ""}</span>
              </div>
              <div className="atlas-feed-ws">{item.wsName}</div>
              <div className="atlas-feed-title">{item.title}</div>
              {item.body && <p className="atlas-feed-body">{item.body}</p>}
              <div className="atlas-feed-actions">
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
        <label htmlFor="atlas-router-draft" className="atlas-composer-label">
          Router draft scratchpad <span className="atlas-badge badge-muted">M2b send</span>
        </label>
        <textarea
          id="atlas-router-draft"
          aria-label="Router draft"
          rows={3}
          placeholder="Notes or follow-up draft (preserved across live refreshes; direct routing unlocks in M2b)…"
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
        />
        <div className="atlas-composer-foot">
          <span className="atlas-composer-hint">Read-only in M1a — zero messages sent.</span>
          <button type="button" className="atlas-send-btn" disabled title="Direct routing unlocks in M2b">
            Send (M2b)
          </button>
        </div>
      </div>
    </aside>
  );
}
