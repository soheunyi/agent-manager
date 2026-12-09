import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AgentView, AttentionTriageSnapshot, BoardSeatView, FollowedUnavailable, IdeaLinkView, IdeaView, PeerEdgeCountSummary, PeerHeldSummaryView, TodoSummaryView, WorkstreamView } from "../../shared/types.ts";
import { IdeaMap } from "./IdeaMap.tsx";
import { TodoMemo } from "./TodoMemo.tsx";
import { ExperimentLogs } from "./ExperimentLogs.tsx";
import { eligibleThreadCandidates, formatThreadOption } from "./threadCandidates.ts";
import { AdvisoryBoard } from "./AdvisoryBoard.tsx";
import { buildForest } from "../../shared/tree.ts";
import type { TreeNode } from "../../shared/tree.ts";
import {
  boundWorkstreamAgentIds,
  dropSuperseded,
  filterVisibleHelpers,
  findNode,
  hasReliableStatus,
  matchesQuery,
  suggestions,
  workstreamBranches,
  workstreamWorkerStatus,
} from "../../shared/following.ts";
import { placeIndex, workstreamOrder } from "../../shared/places.ts";
import { getMainHandoff } from "./api.ts";
import { ago, SOURCE_NAME } from "./format.ts";
import { partitionSubagents, SHOW_SUBAGENTS_KEY, SUBAGENT_FOLD_KEY, subagentFoldLabel } from "./subagentFold.ts";
import { WORKER_STATUS_WORD, WorkstreamWorkerList } from "./WorkerVisibility.tsx";

const OPEN_KEY = "am-following-open";
const EMPTY_SEATS: BoardSeatView[] = [];
const EMPTY_KEYS: ReadonlySet<string> = new Set();

const STATUS_WORD = WORKER_STATUS_WORD;

/**
 * What we know about a thread's own activity. Claude and Codex desktop sessions report no run state,
 * so they show only when they were last seen; herdr and Antigravity report a real state.
 */
export function activityText(a: AgentView, now: number): string {
  if (!hasReliableStatus(a)) return a.lastActivityAt ? `Last seen ${ago(a.lastActivityAt, now)}` : "Last seen: unknown";
  const word = STATUS_WORD[a.status] ?? a.status;
  return a.lastActivityAt ? `${word} · last seen ${ago(a.lastActivityAt, now)}` : word;
}

/** Project folder names, as secondary context (Antigravity threads can span several). */
function projectName(a: AgentView): string | null {
  const names = a.projects.map((p) => p.split("/").filter(Boolean).pop() ?? p);
  return names.length > 0 ? names.join(", ") : null;
}

/** Persisted string-key set in localStorage (used for expanded workstreams and per-parent subagent folds). */
function useStoredSet(storageKey: string): [Set<string>, (key: string) => void, (key: string) => void] {
  const [open, setOpen] = useState<Set<string>>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(storageKey) ?? "[]") as unknown;
      return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  });
  const persist = (next: Set<string>) => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]));
    } catch {
      // Expansion then lasts for this page only.
    }
  };
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      persist(next);
      return next;
    });
  const ensureOpen = (key: string) =>
    setOpen((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      persist(next);
      return next;
    });
  return [open, toggle, ensureOpen];
}

function useStoredBool(storageKey: string, fallback = false): [boolean, (next: boolean) => void] {
  const [val, setVal] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw === null ? fallback : raw === "true";
    } catch {
      return fallback;
    }
  });
  const set = (next: boolean) => {
    setVal(next);
    try {
      localStorage.setItem(storageKey, String(next));
    } catch {
      // Setting then lasts for this page only.
    }
  };
  return [val, set];
}

export interface FollowingProps {
  agents: AgentView[];
  now: number;
  query: string;
  /** Workstream threads missing from the snapshot (snapshot field names kept from the Follow feature). */
  missing: number;
  unavailable: FollowedUnavailable[];
  /** Renders a worker subtree with the normal tree row (panel, editor, Open). */
  renderWorker: (node: TreeNode, expandedKeys: ReadonlySet<string>, rowExtra?: (a: AgentView) => ReactNode) => ReactNode;
  workstreams: WorkstreamView[];
  actions: WorkstreamActions;
  renderOpen: (agent: AgentView) => ReactNode;
  renderTimeline: (agents: AgentView[]) => ReactNode;
  /** Idea map (4.14). */
  ideas: IdeaView[];
  /** Canonical undirected collab links (M5a). */
  ideaLinks?: IdeaLinkView[];
  boardSeats?: BoardSeatView[];
  rootFindings: Record<string, { text: string; at: number; by: string }>;
  flash: (text: string, bad?: boolean) => void;
  /** Controlled Show subagents toggle (shared with All sessions when hosted in App). */
  showSubagents?: boolean;
  onShowSubagentsChange?: (next: boolean) => void;
  /** Optional per-workstream dispatch queue backlog counts (omitted when unavailable). */
  dispatchQueued?: Record<string, number>;
  /** Optional controlled map selection and workstream expansion from the Atlas shell. */
  selectedIdeaByWs?: Record<string, string | null>;
  onSelectIdea?: (wsId: string, ideaId: string | null) => void;
  expandWsRequest?: { id: string; seq: number } | null;
  /** Per-workstream M1b sticky-note to-do counts and revisions. */
  todoCounts?: Record<string, TodoSummaryView>;
  triage?: AttentionTriageSnapshot;
  /** Per-workstream M5b/M5c peer mailbox counts (no message bodies). */
  peerEdgeCounts?: Record<string, PeerEdgeCountSummary>;
  /** Currently held M5c auto-wake exchanges awaiting human Continue (no message bodies). */
  peerHeldExchanges?: PeerHeldSummaryView[];
}

export interface WorkstreamActions {
  create: (name: string, main: AgentView | null) => Promise<boolean>;
  rename: (id: string, name: string) => void;
  setMain: (id: string, thread: AgentView) => void;
  addThread: (id: string, thread: AgentView) => void;
  removeThread: (id: string, thread: Pick<AgentView, "id" | "title">) => void;
  remove: (id: string) => void;
}

function CreateWorkstreamForm({ create, main, close }: {
  create: WorkstreamActions["create"]; main: AgentView | null; close: () => void;
}) {
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  return (
    <form className="ws-new" onSubmit={async (event) => {
      event.preventDefault();
      if (!name.trim() || saving) return;
      setSaving(true);
      if (await create(name.trim(), main)) close();
      else setSaving(false);
    }}>
      <input autoFocus aria-label="Workstream name" placeholder="Workstream name" maxLength={80}
        value={name} onChange={event => setName(event.target.value)} disabled={saving} />
      <button className="primary" type="submit" disabled={!name.trim() || saving}>Create</button>
      <button className="link" type="button" disabled={saving} onClick={close}>Cancel</button>
    </form>
  );
}

/** Puts a thread into a workstream: an existing one, or a new one with a name the user types. */
function WorkstreamPicker({ agent, workstreams, actions }: { agent: AgentView; workstreams: WorkstreamView[]; actions: WorkstreamActions }) {
  const [naming, setNaming] = useState(false);
  if (naming) return <CreateWorkstreamForm create={actions.create} main={agent} close={() => setNaming(false)} />;
  return (
    <select
      className="ws-pick"
      aria-label="Add to workstream"
      value=""
      onChange={(e) => {
        const v = e.target.value;
        if (v === "__new") setNaming(true);
        else if (v) actions.addThread(v, agent);
      }}
    >
      <option value="">Add to workstream…</option>
      {workstreams.map((w) => (
        <option key={w.id} value={w.id}>
          {w.name}
        </option>
      ))}
      <option value="__new">New workstream…</option>
    </select>
  );
}

/** Renders a parent's visible children plus one collapsed "▸ N subagents" fold for non-working native subagents. */
function SubagentBranchChildren({
  node,
  renderWorker,
  expandedParents,
  showAllSubagents,
  onToggleParent,
}: {
  node: TreeNode;
  renderWorker: FollowingProps["renderWorker"];
  expandedParents: ReadonlySet<string>;
  showAllSubagents: boolean;
  onToggleParent: (parentKey: string) => void;
}) {
  const { visible, folded } = partitionSubagents(node);
  if (visible.length === 0 && folded.length === 0) return null;
  const expanded = showAllSubagents || expandedParents.has(node.agent.key);
  return (
    <li className="node subagent-branch">
      {visible.length > 0 && (
        <SubagentTree
          nodes={visible}
          renderWorker={renderWorker}
          expandedParents={expandedParents}
          showAllSubagents={showAllSubagents}
          onToggleParent={onToggleParent}
        />
      )}
      {folded.length > 0 && (
        <div className="subagent-fold-wrap">
          <button
            type="button"
            className="subagent-fold"
            aria-expanded={expanded}
            disabled={showAllSubagents}
            title={showAllSubagents ? "Expanded by Show subagents" : expanded ? "Collapse subagents" : "Expand subagents"}
            onClick={() => onToggleParent(node.agent.key)}
          >
            {subagentFoldLabel(folded.length, expanded)}
          </button>
          {expanded && (
            <SubagentTree
              nodes={folded}
              renderWorker={renderWorker}
              expandedParents={expandedParents}
              showAllSubagents={showAllSubagents}
              onToggleParent={onToggleParent}
            />
          )}
        </div>
      )}
    </li>
  );
}

function SubagentTree({
  nodes,
  renderWorker,
  expandedParents,
  showAllSubagents,
  onToggleParent,
}: {
  nodes: TreeNode[];
  renderWorker: FollowingProps["renderWorker"];
  expandedParents: ReadonlySet<string>;
  showAllSubagents: boolean;
  onToggleParent: (parentKey: string) => void;
}) {
  return (
    <ul className="tree">
      {nodes.map((node) => (
        <span key={node.agent.key} className="subagent-node-group">
          {renderWorker({ agent: node.agent, children: [] }, EMPTY_KEYS)}
          <SubagentBranchChildren
            node={node}
            renderWorker={renderWorker}
            expandedParents={expandedParents}
            showAllSubagents={showAllSubagents}
            onToggleParent={onToggleParent}
          />
        </span>
      ))}
    </ul>
  );
}

/**
 * A named workstream: a stable name, several top-level threads as sibling branches, one Main.
 * Open goes to Main. Workers stay under the thread that owns them; changing Main moves nothing.
 */
export function WorkstreamCard(
  props: {
    ws: WorkstreamView;
    roots: TreeNode[];
    expanded: boolean;
    onToggle: () => void;
    expandedParents: ReadonlySet<string>;
    showAllSubagents: boolean;
    onToggleParent: (parentKey: string) => void;
  } & FollowingProps,
) {
  const { ws, roots, expanded, onToggle, agents, now, renderOpen, renderTimeline, actions } = props;
  const [showTimeline, setShowTimeline] = useState(false);
  const [showBoard, setShowBoard] = useState(false);
  const [showWorkers, setShowWorkers] = useState(false);
  const [showTodos, setShowTodos] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [copyingHandoff, setCopyingHandoff] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const todoSummary = props.todoCounts?.[ws.id];
  const [name, setName] = useState(ws.name);
  const { main, missing } = useMemo(() => workstreamBranches(ws, roots, agents), [ws, roots, agents]);
  // Membership by place (4.15): Main, idea threads, coordinator, advisors, assigned workers and their subagents.
  const boardSeats = props.boardSeats ?? EMPTY_SEATS;
  const places = useMemo(
    () => placeIndex(agents, props.workstreams, props.ideas, boardSeats),
    [agents, props.workstreams, props.ideas, boardSeats],
  );
  const members = useMemo(() => places.members(ws.id), [places, ws.id]);
  const visibleMembers = useMemo(
    () => filterVisibleHelpers(members, props.showAllSubagents),
    [members, props.showAllSubagents],
  );
  const mainCandidates = useMemo(() => {
    if (ws.mainId) return [];
    const linked = new Set(props.workstreams.flatMap(w => w.threadIds));
    return eligibleThreadCandidates(null, null, ws, agents.filter(a => !linked.has(a.id)), boardSeats, props.workstreams);
  }, [ws, agents, boardSeats, props.workstreams]);
  const hasAdvisors = boardSeats.some((s) => s.workstreamId === ws.id && s.active);
  const memberForest = useMemo(() => buildForest(visibleMembers, {
    compare: workstreamOrder(places),
    // Native subagents retain their folds. Named workstream rows sort independently of legacy parent links.
    parentKey: a => places.of(a).kind === "subagent" ? a.parentKey : null,
  }), [visibleMembers, places]);
  const threads = visibleMembers.filter((a) => a.id && ws.threadIds.includes(a.id));
  const hidden = visibleMembers.filter((a) => !(a.id && ws.threadIds.includes(a.id)));
  const dispatchQueueCount =
    props.dispatchQueued?.[ws.id] ?? (ws as WorkstreamView & { dispatchQueued?: number }).dispatchQueued ?? null;
  const workerStatus = useMemo(
    () => workstreamWorkerStatus(ws.id, agents, places, dispatchQueueCount),
    [ws.id, agents, places, dispatchQueueCount],
  );
  const pendingIdeas = props.ideas.filter((i) => i.workstreamId === ws.id && i.pending).length;
  const behind = hidden.filter((a) => !a.stopped).length;
  const waiting = members.reduce((n, a) => n + (a.queued ?? 0), 0);
  const orch = ws.coordinatorId ? (agents.find((a) => a.id === ws.coordinatorId) ?? null) : null;
  const coordWarn = !orch
    ? null
    : orch.stopped || orch.status === "stopped"
      ? { label: "stopped", title: "The workstream's coordinator stopped. Expand to resume or replace it." }
      : orch.status === "blocked"
        ? { label: "needs input", title: "The workstream's coordinator needs input. Expand to open it." }
        : null;
  return (
    <section
      id={`ws-card-${ws.id}`}
      className={`thread workstream ${expanded ? "expanded" : ""} ${pendingIdeas > 0 || workerStatus.blocked > 0 ? "has-attention" : ""}`}
    >
      <div className="thread-head" onClick={onToggle}>
        <button type="button" className="chev" aria-expanded={expanded} aria-label={expanded ? "Collapse" : "Expand"}>
          {expanded ? "⌄" : "›"}
        </button>
        <div className="thread-title">
          {renaming ? (
            <form
              className="ws-new"
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => {
                e.preventDefault();
                if (name.trim() && name.trim() !== ws.name) actions.rename(ws.id, name.trim());
                setRenaming(false);
              }}
            >
              <input autoFocus value={name} maxLength={80} aria-label="Workstream name" onChange={(e) => setName(e.target.value)} />
              <button type="submit" className="link">Save</button>
            </form>
          ) : (
            <div className="name" title={`Workstream: ${ws.name}`}>
              <span className="ws-label">Workstream</span> {ws.name}
            </div>
          )}
          <div className="sub">
            {main ? (
              <>
                Main: {main.title} · {SOURCE_NAME[main.source]} ·{" "}
                <span className={main.status === "blocked" ? "s-blocked" : ""}>{activityText(main, now)}</span>
                {main.task && <span className="proj"> · Task: {main.task.text}</span>}
              </>
            ) : (
              ws.mainId ? "Main thread currently unavailable" : (
                <select className="ws-pick attach-main" value="" aria-label={`Attach Main chat to ${ws.name}`}
                  onClick={event => event.stopPropagation()}
                  onChange={event => {
                    const thread = mainCandidates.find(a => a.id === event.target.value);
                    if (thread) actions.addThread(ws.id, thread);
                  }}>
                  <option value="">Attach Main chat…</option>
                  {mainCandidates.map(a => <option key={a.id} value={a.id}>{formatThreadOption(a)}</option>)}
                  {!mainCandidates.length && <option disabled>Open a new chat to attach it here</option>}
                </select>
              )
            )}
            {threads.length > 1 && <span className="proj"> · {threads.length} threads</span>}
            {pendingIdeas > 0 && (
              <span className="s-blocked" title="Idea-map changes from the coordinator that wait for your approval">
                {" "}· {pendingIdeas} idea{pendingIdeas === 1 ? "" : "s"} to approve
              </span>
            )}
            {coordWarn && (
              <span className="s-blocked" title={coordWarn.title}>
                {" "}· Coordinator {coordWarn.label}
              </span>
            )}
            {waiting > 0 && (
              <span className="proj" title="Messages queued for this workstream's desktop-app threads. Each thread gets them with the next prompt you send there.">
                {" "}· {waiting} message{waiting === 1 ? "" : "s"} waiting
              </span>
            )}
          </div>
        </div>
        <button
          type="button"
          className={`worker-status-line ${showWorkers ? "open" : ""} ${workerStatus.blocked > 0 ? "has-blocked" : workerStatus.working > 0 ? "has-working" : ""}`}
          aria-expanded={showWorkers}
          aria-label={`Workers for ${ws.name}: ${workerStatus.text}`}
          title="Click to show or hide the read-only worker list"
          onClick={(e) => {
            e.stopPropagation();
            setShowWorkers((v) => !v);
          }}
        >
          {workerStatus.text}
        </button>

        <button
          type="button"
          className={`todo-trigger ${showTodos ? "open" : ""}`}
          aria-expanded={showTodos}
          aria-label={`To-dos for ${ws.name}${todoSummary ? ` (${todoSummary.open} open)` : ""}`}
          title="Open sticky-note to-do memo for this workstream"
          onClick={(e) => {
            e.stopPropagation();
            setShowTodos((v) => !v);
          }}
        >
          ☑ {todoSummary ? todoSummary.open : 0}
        </button>

        <span onClick={(e) => e.stopPropagation()}>{main && renderOpen(main)}</span>
      </div>
      {showTodos && (
        <div className="ws-todo-wrap">
          <TodoMemo
            ws={ws}
            ideas={props.ideas.filter((i) => i.workstreamId === ws.id)}
            externalRevision={todoSummary?.revision ?? null}
            flash={props.flash}
            onClose={() => setShowTodos(false)}
          />
        </div>
      )}
      {showWorkers && (
        <WorkstreamWorkerList workers={workerStatus.workers} ideas={props.ideas} now={now} />
      )}
      {expanded && (
        <div className="workers">
          <div className="workers-head card-tools">
            <span />
            <span className="links">
              <button
                type="button"
                className="link"
                disabled={copyingHandoff}
                title="Copy a concise markdown handoff (active ideas, findings, to-dos, live workers, and recent Main turns) to paste into a fresh Main chat"
                onClick={() => {
                  setCopyingHandoff(true);
                  void getMainHandoff(ws.id)
                    .then(async (res) => {
                      if (navigator.clipboard?.writeText) {
                        await navigator.clipboard.writeText(res.handoff);
                        props.flash(`Copied Main handoff for "${ws.name}" (${res.turnCount} recent turn${res.turnCount === 1 ? "" : "s"}). Paste it into a fresh chat and set it as Main.`);
                      } else {
                        window.prompt(`Main handoff for "${ws.name}" (copy to clipboard):`, res.handoff);
                      }
                    })
                    .catch((err: unknown) => props.flash(err instanceof Error ? err.message : String(err), true))
                    .finally(() => setCopyingHandoff(false));
                }}
              >
                {copyingHandoff ? "Copying…" : "Copy Main handoff"}
              </button>
              <button type="button" className="link" aria-pressed={showBoard} onClick={() => setShowBoard((v) => !v)}>
                {showBoard ? "Hide board" : "Advisory board"}
              </button>
              <button type="button" className="link" aria-pressed={showLogs} onClick={() => setShowLogs((v) => !v)}>
                {showLogs ? "Hide logs" : "Experiment logs"}
              </button>
              <button type="button" className="link" aria-pressed={showTimeline} onClick={() => setShowTimeline((v) => !v)}>
                {showTimeline ? "Hide timeline" : "Timeline"}
              </button>
              <button type="button" className="link" onClick={() => { setName(ws.name); setRenaming(true); }}>
                Rename
              </button>
              <button
                type="button"
                className="link delete-workstream"
                onClick={() => {
                  // Deleting a workstream cannot be undone: ask first, naming what goes with it.
                  const ideas = props.ideas.filter((i) => i.workstreamId === ws.id).length;
                  const ok = window.confirm(
                    `Delete the workstream "${ws.name}"?\n\n` +
                      `Its idea map (${ideas} idea${ideas === 1 ? "" : "s"}, with their findings, reasons and plans) is deleted. ` +
                      `Its ${ws.threadIds.length} thread${ws.threadIds.length === 1 ? "" : "s"} stay${ws.threadIds.length === 1 ? "s" : ""} and move${ws.threadIds.length === 1 ? "s" : ""} to "Not linked"; no agent is stopped. This cannot be undone.`,
                  );
                  if (ok) actions.remove(ws.id);
                }}
              >
                Delete workstream
              </button>
            </span>
          </div>
          {showBoard && <AdvisoryBoard ws={ws} agents={agents} now={now} flash={props.flash} renderOpen={renderOpen} />}
          {showLogs && (
            <ExperimentLogs
              ws={ws}
              ideas={props.ideas.filter((i) => i.workstreamId === ws.id)}
              flash={props.flash}
            />
          )}
          {showTimeline && <div className="thread-timeline">{renderTimeline(visibleMembers)}</div>}
          <IdeaMap
            ws={ws}
            ideas={props.ideas.filter((i) => i.workstreamId === ws.id)}
            ideaLinks={(props.ideaLinks ?? []).filter((l) => l.workstreamId === ws.id)}
            rootFinding={props.rootFindings[ws.id] ?? null}
            members={members}
            allAgents={agents}
            boardSeats={boardSeats}
            workstreams={props.workstreams}
            triage={props.triage}
            now={now}
            flash={props.flash}
            renderOpen={renderOpen}
            selectedNodeId={props.selectedIdeaByWs ? (props.selectedIdeaByWs[ws.id] ?? null) : undefined}
            onSelectNode={props.onSelectIdea ? (id) => props.onSelectIdea!(ws.id, id) : undefined}
            todoRevision={todoSummary?.revision ?? null}
            peerEdgeCount={props.peerEdgeCounts?.[ws.id] ?? null}
            peerHeldExchanges={(props.peerHeldExchanges ?? []).filter((h) => h.workstreamId === ws.id)}
          />
          {/* No thread list: the map shows every thread you talk to (Main on the root, one thread per idea)
              with its Open button. The coordinator and its workers work behind the scenes (All sessions). */}
          {memberForest.length > 0 && (
            <div className="ws-agents">
              <SubagentTree
                nodes={memberForest}
                renderWorker={props.renderWorker}
                expandedParents={props.expandedParents}
                showAllSubagents={props.showAllSubagents}
                onToggleParent={props.onToggleParent}
              />
            </div>
          )}
          {behind > 0 && (
            <p className="empty small">
              {behind} agent{behind === 1 ? "" : "s"} working behind the scenes ({hasAdvisors ? "coordinator, advisors and workers" : "coordinator and workers"}); see All sessions.
            </p>
          )}
          {missing > 0 && <p className="empty small">{missing} thread{missing === 1 ? " is" : "s are"} not in the snapshot now.</p>}
        </div>
      )}
    </section>
  );
}

/**
 * First tab: the user's named workstreams. Adding a thread to a workstream is how the user follows it
 * (this replaced per-thread Follow). User-interface threads in no workstream are suggested below.
 */
export function Following(props: FollowingProps) {
  const { now, query, missing, unavailable, renderOpen, workstreams, actions } = props;
  const agents = useMemo(() => dropSuperseded(props.agents, boundWorkstreamAgentIds(workstreams)), [props.agents, workstreams]);
  const [creating, setCreating] = useState(false);
  const [open, toggle, ensureOpen] = useStoredSet(OPEN_KEY);
  useEffect(() => {
    if (!props.expandWsRequest) return;
    ensureOpen(`ws:${props.expandWsRequest.id}`);
  }, [props.expandWsRequest?.id, props.expandWsRequest?.seq]);
  const [expandedParents, toggleParentSubagents] = useStoredSet(SUBAGENT_FOLD_KEY);
  const [storedShowSubagents, setStoredShowSubagents] = useStoredBool(SHOW_SUBAGENTS_KEY);
  const showSubagents = props.showSubagents ?? storedShowSubagents;
  const setShowSubagents = props.onShowSubagentsChange ?? setStoredShowSubagents;
  const visibleAgents = useMemo(() => filterVisibleHelpers(agents, showSubagents), [agents, showSubagents]);
  const forest = useMemo(() => buildForest(visibleAgents), [visibleAgents]);
  const members = useMemo(() => new Set(workstreams.flatMap((w) => w.threadIds)), [workstreams]);
  const boardSeats = props.boardSeats ?? EMPTY_SEATS;
  const shownWorkstreams = useMemo(
    () =>
      workstreams.filter((w) => {
        if (!query || w.name.toLowerCase().includes(query.toLowerCase())) return true;
        const wsMembers = placeIndex(agents, props.workstreams, props.ideas, boardSeats).members(w.id);
        return filterVisibleHelpers(wsMembers, showSubagents).some((a) => matchesQuery(a, query));
      }),
    [workstreams, props.ideas, boardSeats, agents, query, showSubagents],
  );
  const suggested = useMemo(
    () => suggestions(visibleAgents).filter((a) => !members.has(a.id) && matchesQuery(a, query)),
    [visibleAgents, members, query],
  );
  const wsOf = (id: string) => workstreams.find((w) => w.threadIds.includes(id)) ?? null;
  const unavailableRows = unavailable
    .map((a) => ({ ...a, title: a.title || (a.source ? `${SOURCE_NAME[a.source]} session` : "Untitled session"), ws: wsOf(a.id) }))
    .filter((a) => a.title.toLowerCase().includes(query.toLowerCase()));

  return (
    <>
      <div className="ws-toolbar">
        {creating ? (
          <CreateWorkstreamForm create={actions.create} main={null} close={() => setCreating(false)} />
        ) : (
          <button className="primary" type="button" onClick={() => setCreating(true)}>New workstream</button>
        )}
        <label className="toggle">
          <input
            type="checkbox"
            checked={showSubagents}
            onChange={(e) => setShowSubagents(e.target.checked)}
          />
          Show subagents
        </label>
      </div>
      {shownWorkstreams.map((w) => (
        <WorkstreamCard
          key={`ws:${w.id}`}
          {...props}
          agents={agents}
          ws={w}
          roots={forest}
          expanded={open.has(`ws:${w.id}`)}
          onToggle={() => toggle(`ws:${w.id}`)}
          expandedParents={expandedParents}
          showAllSubagents={showSubagents}
          onToggleParent={toggleParentSubagents}
        />
      ))}
      {workstreams.length === 0 && (
        <p className="notice">
          No workstreams yet. Create one above, then attach a chat as Main.
        </p>
      )}
      {workstreams.length > 0 && shownWorkstreams.length === 0 && query && (
        <p className="empty">No workstream matches “{query}”.</p>
      )}
      {unavailableRows.length > 0 && (
        <section className="suggest">
          <h3>Workstream threads not found now</h3>
          <ul>
            {unavailableRows.map((a) => (
              <li key={a.id}>
                <span className="name" title={a.title}>{a.title}</span>
                <span className="sub">
                  {a.ws ? `${a.ws.name} · ` : ""}
                  {a.reason}
                </span>
                {a.ws && (
                  <button type="button" className="follow" onClick={() => actions.removeThread(a.ws!.id, a)}>
                    Remove from workstream
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {missing > 0 && unavailable.length === 0 && (
        <p className="empty small">
          {missing} workstream thread{missing === 1 ? " is" : "s are"} not found now.
        </p>
      )}
      {suggested.length > 0 && (
        <section className="suggest">
          <h3>Threads in no workstream (user-interface role)</h3>
          <ul>
            {suggested.map((a) => {
              const node = findNode(forest, a.key);
              return (
                <li key={a.key} className={node && node.children.length > 0 ? "suggest-with-subagents" : undefined}>
                  <span className="name" title={a.title}>
                    {a.title}
                  </span>
                  <span className="sub">
                    {SOURCE_NAME[a.source]} · {activityText(a, now)}
                    {projectName(a) && ` · ${projectName(a)}`}
                  </span>
                  {renderOpen(a)}
                  <WorkstreamPicker agent={a} workstreams={workstreams} actions={actions} />
                  {node && node.children.length > 0 && (
                    <ul className="tree suggest-subagents">
                      <SubagentBranchChildren
                        node={node}
                        renderWorker={props.renderWorker}
                        expandedParents={expandedParents}
                        showAllSubagents={showSubagents}
                        onToggleParent={toggleParentSubagents}
                      />
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}
