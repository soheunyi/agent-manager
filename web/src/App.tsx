import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AgentSource, AgentStatus, AgentView, IdeaView, ParentSource, Role, Snapshot, SourceHealth, WorkstreamView } from "../../shared/types.ts";
import { ROLES } from "../../shared/types.ts";
import { mostUrgentDescendant, subtreeAgents, type TreeNode } from "../../shared/tree.ts";
import { takeToken } from "./token.ts";
import { placeIndex, placeRank, type Place } from "../../shared/places.ts";
import {
  addWorkstreamThread,
  createWorkstream,
  deleteWorkstream,
  openAgent,
  patchAgent,
  patchWorkstream,
  removeWorkstreamThread,
  setToken,
} from "./api.ts";
import { AppNote, Conversation } from "./Conversation.tsx";
import { Timeline, WINDOWS } from "./Timeline.tsx";
import { Following } from "./Following.tsx";
import { Alerts } from "./Alerts.tsx";
import { Usage } from "./Usage.tsx";
import { advisorPlaceText, advisorPlaceTitle } from "./advisoryBoardModel.ts";
import { ago } from "./format.ts";
import { dropSuperseded, filterForest, hasReliableStatus, isCurrent, matchingAncestors, matchesQuery, namedGroups } from "../../shared/following.ts";

type Conn = "connecting" | "live" | "lost" | "no-token";

const SOURCE_LABEL: Record<AgentSource | "registry", string> = {
  herdr: "herdr",
  "claude-app": "Claude app",
  "codex-app": "Codex app",
  "agy-app": "Antigravity app",
  "claude-subagent": "Claude subagents",
  registry: "Registry",
};

const STATUS_LABEL: Record<AgentStatus, string> = {
  idle: "idle",
  working: "working",
  blocked: "needs input",
  done: "done",
  unknown: "unknown",
  active: "active <10 min",
  recent: "recent",
  stopped: "stopped",
};

const ROLE_LABEL: Record<Role, string> = {
  "user-interface": "UI",
  orchestrator: "orchestrator",
  executor: "executor",
  reviewer: "reviewer",
  unassigned: "unassigned",
};

const PARENT_SOURCE_LABEL: Record<ParentSource, string> = {
  declared: "set by you",
  "codex-spawn": "Codex subagent",
  "claude-subagent": "Claude subagent",
  "agy-parent": "Antigravity child",
};

/** Statuses that count as live. "recent" app sessions are hidden unless the toggle is on. */

const COLLAPSED_KEY = "am-collapsed";
const VIEW_KEY = "am-view";

type ViewMode = "tree" | "timeline";
type Tab = "following" | "all";
const TAB_KEY = "am-tab";

/** A per-browser preference kept in localStorage; storage can be blocked, so failures are ignored. */
function useStored<T extends string | number>(key: string, initial: T, valid: (v: unknown) => v is T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown);
      return valid(parsed) ? parsed : initial;
    } catch {
      return initial;
    }
  });
  const set = (v: T) => {
    setValue(v);
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      // Keep the choice for this page only.
    }
  };
  return [value, set];
}

function useSnapshot(): { snapshot: Snapshot | null; conn: Conn } {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  useEffect(() => {
    const token = takeToken();
    setToken(token);
    if (!token) {
      setConn("no-token");
      return;
    }
    // EventSource cannot set headers, so the token goes in the query string (local only).
    const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    es.onopen = () => setConn("live");
    es.onmessage = (e: MessageEvent<string>) => {
      setSnapshot(JSON.parse(e.data) as Snapshot);
      setConn("live");
    };
    es.onerror = () => setConn("lost");
    return () => es.close();
  }, []);
  return { snapshot, conn };
}

/** Nodes with more children than this start collapsed (Codex threads can have dozens). */
const AUTO_COLLAPSE_CHILDREN = 8;

/** Per-node collapse choices the user made; nodes without a choice use the default rule. */
type CollapseOverrides = Record<string, boolean>;

function isCollapsed(node: TreeNode, overrides: CollapseOverrides): boolean {
  return overrides[node.agent.key] ?? node.children.length > AUTO_COLLAPSE_CHILDREN;
}

function useCollapsed(): [CollapseOverrides, (node: TreeNode) => void] {
  const [overrides, setOverrides] = useState<CollapseOverrides>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "{}") as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as CollapseOverrides) : {};
    } catch {
      return {};
    }
  });
  const toggle = (node: TreeNode) =>
    setOverrides((prev) => {
      const next = { ...prev, [node.agent.key]: !isCollapsed(node, prev) };
      try {
        localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        // Storage can be blocked; collapse state then lasts for this page only.
      }
      return next;
    });
  return [overrides, toggle];
}

function shortPath(p: string): { name: string; parent: string } {
  const home = p.match(/^\/Users\/[^/]+/)?.[0];
  const display = home ? "~" + p.slice(home.length) : p;
  const i = display.lastIndexOf("/");
  return i <= 0 ? { name: display, parent: "" } : { name: display.slice(i + 1), parent: display.slice(0, i) };
}

function whereLabel(a: AgentView): string {
  return a.herdr ? a.herdr.paneId : a.stopped?.paneId ?? SOURCE_LABEL[a.source];
}

const OPEN_HINT: Record<AgentSource, string> = {
  herdr: "Focus this pane in herdr",
  "claude-app": "Open this session in the Claude app",
  "codex-app": "Open this thread in the ChatGPT app",
  "agy-app": "Open this chat's project in Antigravity (it has no link to one chat); the page then names the chat to click",
  "claude-subagent": "Open the parent session",
};

type Flash = (text: string, bad?: boolean) => void;

function OpenButton({ agent, flash }: { agent: AgentView; flash: Flash }) {
  const [busy, setBusy] = useState(false);
  if (!agent.id || (agent.source === "claude-subagent" && !agent.parentKey)) return <span className="open-slot" />;
  return (
    <button
      type="button"
      className="open"
      title={
        agent.stopped
          ? agent.stopped.agentSession
            ? "Resume this session in herdr"
            : "Focus its old pane in herdr (no session ID to resume)"
          : OPEN_HINT[agent.source]
      }
      disabled={busy}
      onClick={async (e) => {
        e.stopPropagation();
        setBusy(true);
        try {
          flash(`Opened: ${(await openAgent(agent.id)).opened}`);
        } catch (err) {
          flash(err instanceof Error ? err.message : String(err), true);
        } finally {
          setBusy(false);
        }
      }}
    >
      Open
    </button>
  );
}

/** An agent's place as a chip (4.15). Places replace roles: they come from the idea map and the workstream. */
function placeChip(p: Place): ReactNode {
  switch (p.kind) {
    case "main":
      return <span className="main-badge" title={`Main of the workstream "${p.ws.name}" (the root idea's thread)`}>★ Main</span>;
    case "idea":
      return p.idea ? (
        <span className="idea-badge" title="This thread is the agent for this idea">idea: {p.idea}</span>
      ) : (
        <span className="idea-badge for" title="A thread of this workstream that is not linked to an idea yet">thread, no idea yet</span>
      );
    case "orchestrator":
      return <span className="role r-orchestrator" title="The workstream's orchestrator: it handles all communication">orchestrator</span>;
    case "advisor":
      return (
        <span className="role r-advisor" title={advisorPlaceTitle(p.seatLabel, p.seatName, p.ws.name)}>
          {advisorPlaceText(p.seatLabel, p.seatName)}
        </span>
      );
    case "worker":
      return (
        <span className="idea-badge for" title="The orchestrator put this worker on this idea">
          {p.idea ? `for: ${p.idea}` : "for: the whole workstream"}
          {p.label ? ` · ${p.label}` : ""}
        </span>
      );
    case "subagent":
      return <span className="native" title="A subagent its app started; it goes with its thread">subagent of {p.parent.title.slice(0, 30)}</span>;
    default:
      return null;
  }
}

interface EditorProps {
  agent: AgentView;
  onClose: () => void;
}

/** Note and task only: an agent's place is set by the idea map and the workstream, not here (4.15). */
function Editor({ agent, onClose }: EditorProps) {
  const [note, setNote] = useState(agent.roleNote);
  const [task, setTask] = useState(agent.task?.text ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const taskChanged = task.trim() !== (agent.task?.text ?? "");
      await patchAgent(agent.id, { roleNote: note.trim(), ...(taskChanged ? { task: task.trim() } : {}) });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="editor" onClick={(e) => e.stopPropagation()}>
      <label className="wide">
        Task
        <input value={task} maxLength={300} placeholder="what this agent works on now (agents set it through the skill)" onChange={(e) => setTask(e.target.value)} />
      </label>
      <label className="wide">
        Note
        <input value={note} maxLength={200} placeholder="optional" onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="actions">
        {error && <span className="error">{error}</span>}
        <button type="button" onClick={onClose}>
          Close
        </button>
        <button type="button" className="primary" disabled={saving || !agent.id} onClick={save}>
          {saving ? "Saving" : "Save"}
        </button>
      </div>
    </div>
  );
}

interface RowProps {
  node: TreeNode;
  depth: number;
  /** Folder of the parent row, or "" for a top-level row. A row labels only folders that differ from it. */
  project: string;
  now: number;
  collapsed: CollapseOverrides;
  toggle: (node: TreeNode) => void;
  expandedKeys?: ReadonlySet<string>;
  editing: string | null;
  setEditing: (key: string | null) => void;
  allAgents: AgentView[];
  flash: Flash;
  /** The agent's place (4.15): Main, idea thread, orchestrator, worker, subagent or not linked. */
  place: (a: AgentView) => Place;
  /** Makes `parent` the current parent of `worker` (drag and drop). */
  reassign: (worker: AgentView, parent: AgentView) => void;
  /** Extra controls for a top-level row (for example Main / Make Main in a workstream). */
  rowExtra?: (agent: AgentView) => ReactNode;
}

/** The row being dragged. Kept here because dataTransfer cannot be read during dragover. */
let dragged: { key: string; below: ReadonlySet<string> } | null = null;

/** Key the open editor panel by stable registry ID when present so rekeying keeps the panel open. */
function editKey(a: Pick<AgentView, "id" | "key">): string {
  return a.id || a.key;
}

function TreeRow(props: RowProps) {
  const { node, depth, project, now, collapsed, toggle, expandedKeys, editing, setEditing, allAgents, flash, reassign, rowExtra } =
    props;
  const [dropOk, setDropOk] = useState(false);
  const a = node.agent;
  const hasChildren = node.children.length > 0;
  const forceExpanded = expandedKeys?.has(a.key) ?? false;
  const folded = hasChildren && !forceExpanded && isCollapsed(node, collapsed);
  const urgent = folded ? mostUrgentDescendant(node) : null;
  // Folder label: a root shows all its folders, a child only a folder that differs from its parent's.
  const inParentFolder = project !== "" && a.projects.includes(project);
  const folders = inParentFolder ? [] : depth === 0 ? a.projects : a.projects.slice(0, 1);
  const childFolder = inParentFolder ? project : (a.projects[0] ?? project);
  const panelKey = editKey(a);
  const isEditing = editing === panelKey;

  // An agent cannot report to itself or to anything below it.
  const candidates = useMemo(() => {
    if (!isEditing) return [];
    const below = new Set(subtreeAgents(node).map((x) => x.key));
    return allAgents.filter((x) => !below.has(x.key) && x.id);
  }, [isEditing, node, allAgents]);

  return (
    <li className="node">
      <div
        className={`agent ${isEditing ? "editing" : ""} ${dropOk ? "drop-target" : ""} ${a.stopped ? "stopped" : ""}`}
        style={{ paddingLeft: 14 + depth * 22 }}
        onClick={() => setEditing(isEditing ? null : panelKey)}
        // Drag a row onto another row to make that row its current parent. The server checks cycles too.
        // No drag: there is no agent tree to rearrange (4.15).
        draggable={false}
        onDragStart={(e) => {
          e.stopPropagation();
          dragged = { key: a.key, below: new Set(subtreeAgents(node).map((x) => x.key)) };
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", a.key);
        }}
        onDragEnd={() => {
          dragged = null;
        }}
        onDragOver={(e) => {
          if (!dragged || !a.id || dragged.below.has(a.key)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (!dropOk) setDropOk(true);
        }}
        onDragLeave={() => setDropOk(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDropOk(false);
          const from = dragged ? allAgents.find((x) => x.key === dragged!.key) : undefined;
          dragged = null;
          if (from && from.key !== a.key && from.parentKey !== a.key) reassign(from, a);
        }}
      >
        {depth > 0 && <span className="elbow" style={{ left: 14 + (depth - 1) * 22 + 4 }} aria-hidden="true" />}
        <button
          type="button"
          className={`twisty ${hasChildren ? "" : "none"}`}
          aria-label={forceExpanded ? "Expanded to show relevant workers" : folded ? "Expand" : "Collapse"}
          aria-expanded={hasChildren ? !folded : undefined}
          disabled={forceExpanded}
          onClick={(e) => {
            e.stopPropagation();
            if (hasChildren) toggle(node);
          }}
        >
          {hasChildren ? (folded ? "▸" : "▾") : ""}
        </button>
        <span className={`dot s-${a.status}`} aria-hidden="true" />
        <span className="title-cell">
          <span className="title" title={a.title}>
            {a.title}
            {folders.map((f) => (
              <span key={f} className="xproject" title={f}>
                {shortPath(f).name}
              </span>
            ))}
          </span>
          {a.task && (
            <span className="task" title={`Task, set ${ago(a.task.at, now)}${a.task.by === "user" ? " by you" : ""}: ${a.task.text}`}>
              {a.task.text}
            </span>
          )}
        </span>
        <span className="meta">
          {a.queued ? (
            <span className="pill p-queued" title="Messages waiting for this thread to read its inbox.">
              {a.queued} waiting
            </span>
          ) : null}
          {depth === 0 && rowExtra?.(a)}
          {folded && (
            <span className={`kids ${urgent ? `s-${urgent}` : ""}`}>
              +{subtreeAgents(node).length - 1}
              {urgent && urgent !== "recent" ? ` · ${STATUS_LABEL[urgent]}` : ""}
            </span>
          )}
          {/* The agent's place replaces the old role chip (4.15). */}
          {placeChip(props.place(a))}
          {a.nativeRole && <span className="native">{a.nativeRole}</span>}
          <span className="kind">{a.kind}</span>
          <span className="where">{whereLabel(a)}</span>
          {/* Claude and Codex desktop sessions report no run state: show when they were last seen, not "working". */}
          {!hasReliableStatus(a) && (a.status === "active" || a.status === "recent") ? (
            <span className="status s-seen">last seen</span>
          ) : (
            <span className={`status s-${a.status}`}>{STATUS_LABEL[a.status]}</span>
          )}
          <span className="ago">{ago(a.lastActivityAt, now)}</span>
          <OpenButton agent={a} flash={flash} />
        </span>
      </div>
      {isEditing && (
        <div className="panel" onClick={(e) => e.stopPropagation()}>
          {a.herdr && a.id ? <Conversation agent={a} /> : <AppNote agent={a} />}
          <Editor agent={a} onClose={() => setEditing(null)} />
        </div>
      )}
      {hasChildren && !folded && (
        <ul>
          {node.children.map((child) => (
            <TreeRow key={child.agent.key} {...props} node={child} depth={depth + 1} project={childFolder} />
          ))}
        </ul>
      )}
    </li>
  );
}

function HealthChips({ health }: { health: SourceHealth[] }) {
  return (
    <div className="health">
      {health.map((h) => (
        <span key={h.source} className={`chip ${h.ok ? "" : "bad"}`} title={h.error ?? ""}>
          {SOURCE_LABEL[h.source]} {h.ok ? (h.source === "registry" ? "ok" : h.count) : "error"}
        </span>
      ))}
    </div>
  );
}

export function App() {
  const { snapshot, conn } = useSnapshot();
  const [showRecent, setShowRecent] = useState(false);
  const [tab, setTab] = useStored<Tab>(TAB_KEY, "following", (v): v is Tab => v === "following" || v === "all");
  const [query, setQuery] = useState("");
  const [mode, setMode] = useStored<ViewMode>(VIEW_KEY, "tree", (v): v is ViewMode => v === "tree" || v === "timeline");
  const [hours, setHours] = useStored<number>(`${VIEW_KEY}-hours`, 24, (v): v is number =>
    (WINDOWS as readonly unknown[]).includes(v),
  );
  const [editing, setEditing] = useState<string | null>(null);
  const [collapsed, toggle] = useCollapsed();
  const [toast, setToast] = useState<{ text: string; bad: boolean } | null>(null);
  useEffect(() => {
    if (!toast) return;
    // Long messages (for example the Antigravity chat to click) stay longer.
    const t = setTimeout(() => setToast(null), toast.text.length > 80 ? 10_000 : 5000);
    return () => clearTimeout(t);
  }, [toast]);
  const flash: Flash = (text, bad = false) => setToast({ text, bad });
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const agents = snapshot?.agents ?? [];
  const workstreams = useMemo(() => snapshot?.workstreams ?? [], [snapshot]);
  const boardSeats = useMemo(() => snapshot?.boardSeats ?? [], [snapshot]);
  const q = query.trim();
  const isMatch = (a: AgentView) => matchesQuery(a, q);
  // A root shows when it or anything below it is live, so a live subagent keeps its old parent visible.
  // A search covers every session, older ones included.
  // Default view: workstream threads always; in "Not linked" only current trees (isCurrent); stopped
  // agents that a newer agent replaced are hidden. "Show older sessions" and search show everything.
  // Workstream threads (for example a stopped Main) are never hidden as superseded.
  const threadIds = useMemo(() => new Set(workstreams.flatMap((w) => w.threadIds)), [workstreams]);
  const visibleAgents = useMemo(() => (q || showRecent ? agents : dropSuperseded(agents, threadIds)), [agents, q, showRecent, threadIds]);
  const workstreamAgents = useMemo(() => dropSuperseded(agents, threadIds), [agents, threadIds]);
  // All sessions (4.15): a flat list per workstream, each agent labelled by its place, then "Not linked".
  // No agent tree: the only tree is the idea tree.
  const ideasForGroups = useMemo(() => snapshot?.ideas ?? [], [snapshot]);
  const groups = useMemo(() => {
    const idx = placeIndex(visibleAgents, workstreams, ideasForGroups, boardSeats);
    const ideaOrder = new Map(ideasForGroups.map((i, n) => [i.id, n]));
    const recent = (x: AgentView, y: AgentView) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0);
    const out: { ws: WorkstreamView | null; agents: AgentView[] }[] = workstreams
      .map((ws) => ({
        ws,
        agents: idx
          .members(ws.id)
          .filter(isMatch)
          .sort((x, y) => placeRank(idx.of(x), ideaOrder, x) - placeRank(idx.of(y), ideaOrder, y) || recent(x, y)),
      }))
      .filter((g) => g.agents.length > 0);
    const rest = visibleAgents
      .filter((a) => idx.of(a).kind === "unlinked" && isMatch(a) && (q !== "" || showRecent || isCurrent(a, now)))
      .sort(recent);
    if (rest.length > 0) out.push({ ws: null, agents: rest });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleAgents, workstreams, ideasForGroups, boardSeats, showRecent, q, now]);
  const timelineAgents = useMemo(
    () => (q ? groups.flatMap((g) => g.agents) : agents),
    [q, groups, agents],
  );
  // Explicit reassignment by drag and drop. The server checks cycles and records the change as made by "user".
  const reassign = (worker: AgentView, parent: AgentView) => {
    patchAgent(worker.id, { parentId: parent.id })
      .then(() => flash(`“${worker.title}” now reports to “${parent.title}”`))
      .catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  // Drop on "Not linked": clears the declared parent. A parent link reported by the app itself stays.
  const detach = (worker: AgentView) => {
    patchAgent(worker.id, { parentId: null })
      .then(() =>
        flash(
          worker.parentSource === "declared" || worker.parentSource === null
            ? `“${worker.title}” reports to no one now`
            : `Cleared the set parent of “${worker.title}”; its app still reports a parent`,
        ),
      )
      .catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  // Workstream changes; each reports failures in the toast.
  const wsAction = (p: Promise<unknown>, ok: string) =>
    p.then(() => flash(ok)).catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  const workstreamActions = {
    create: (name: string, main: AgentView) => wsAction(createWorkstream(name, main.id), `Workstream “${name}” created`),
    rename: (id: string, name: string) => wsAction(patchWorkstream(id, { name }), `Renamed to “${name}”`),
    setMain: (id: string, a: AgentView) => wsAction(patchWorkstream(id, { mainAgentId: a.id }), `Main is now “${a.title}”`),
    addThread: (id: string, a: AgentView) => wsAction(addWorkstreamThread(id, a.id), `Added “${a.title}”`),
    removeThread: (id: string, a: Pick<AgentView, "id" | "title">) => wsAction(removeWorkstreamThread(id, a.id), `Removed “${a.title}” from the workstream`),
    remove: (id: string) => wsAction(deleteWorkstream(id), "Workstream deleted; its threads are in Not linked now"),
  };
  const ideas = useMemo(() => snapshot?.ideas ?? [], [snapshot]);
  const places = useMemo(() => placeIndex(agents, workstreams, ideas, boardSeats), [agents, workstreams, ideas, boardSeats]);
  const rowProps = { now, collapsed, toggle, editing, setEditing, allAgents: agents, flash, reassign, place: places.of };
  const shownCount = useMemo(
    () => new Set(groups.flatMap((g) => g.agents).map((a) => a.key)).size,
    [groups],
  );
  const hiddenCount = agents.length - shownCount;

  return (
    <div className="page">
      <header>
        <h1>Agent Manager</h1>
        <span className={`conn c-${conn}`}>
          {conn === "live" ? "live" : conn === "lost" ? "reconnecting" : conn === "no-token" ? "no token" : "connecting"}
        </span>
      </header>

      {snapshot && <Usage usage={snapshot.usage} now={now} />}

      {snapshot && <Alerts agents={agents} workstreams={workstreams} places={places} flash={flash} usage={snapshot.usage} />}

      {conn === "no-token" && (
        <p className="notice">Open the link that the server printed at startup. It contains the access token.</p>
      )}

      {snapshot && (
        <nav className="tabs">
          <div className="tablist" role="tablist">
            <button type="button" role="tab" aria-selected={tab === "following"} onClick={() => setTab("following")}>
              Workstreams
            </button>
            <button type="button" role="tab" aria-selected={tab === "all"} onClick={() => setTab("all")}>
              All sessions
            </button>
          </div>
          <input
            className="search"
            type="search"
            placeholder={tab === "following" ? "Search workstreams" : "Search all sessions"}
            aria-label="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </nav>
      )}

      {snapshot && tab === "following" && (
        <main>
          <Following
            agents={workstreamAgents}
            now={now}
            query={q}
            missing={snapshot.followedMissing ?? 0}
            unavailable={snapshot.followedUnavailable ?? []}
            renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
            renderTimeline={(list) => <Timeline agents={list} hours={hours} workstreams={workstreams} ideas={ideas} boardSeats={boardSeats} />}
            workstreams={workstreams}
            actions={workstreamActions}
            ideas={snapshot.ideas ?? []}
            boardSeats={boardSeats}
            rootFindings={snapshot.rootFindings ?? {}}
            flash={flash}
            renderWorker={(node, expandedKeys, rowExtra) => (
              <TreeRow
                key={node.agent.key}
                node={node}
                depth={0}
                project={node.agent.projects[0] ?? ""}
                expandedKeys={expandedKeys}
                rowExtra={rowExtra}
                {...rowProps}
              />
            )}
          />
        </main>
      )}

      {snapshot && tab === "all" && (
        <div className="bar">
          <HealthChips health={snapshot.health} />
          <div className="controls">
            <div className="segmented" role="group" aria-label="View">
              <button type="button" aria-pressed={mode === "tree"} onClick={() => setMode("tree")} title="Now: every agent, by workstream and place">
                List
              </button>
              <button
                type="button"
                aria-pressed={mode === "timeline"}
                onClick={() => setMode("timeline")}
                title="Lately: when each agent was busy"
              >
                Timeline
              </button>
            </div>
            {mode === "tree" ? (
              <label className="toggle">
                <input type="checkbox" checked={showRecent} onChange={(e) => setShowRecent(e.target.checked)} />
                Show older sessions{hiddenCount > 0 && !showRecent ? ` (${hiddenCount})` : ""}
              </label>
            ) : (
              <label className="toggle">
                Last
                <select value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                  {WINDOWS.map((h) => (
                    <option key={h} value={h}>
                      {h < 24 ? `${h} h` : h === 24 ? "24 h" : "7 days"}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
      )}

      {tab === "all" && (
      <main>
        {mode === "timeline" && snapshot && (
          <Timeline agents={timelineAgents} hours={hours} workstreams={workstreams} ideas={ideas} boardSeats={boardSeats} />
        )}
        {mode === "tree" && groups.map((g) => {
          const ws = g.ws;
          return (
            <section key={ws?.id ?? "not-linked"} className={`project ${ws ? "" : "rest"}`}>
              <h2
                title={
                  ws
                    ? "Workstream: Main, the idea threads, the orchestrator, advisors, its workers and their subagents."
                    : "Agents in no workstream. Link a thread to an idea on the map, or let an orchestrator assign a worker."
                }
              >
                {ws ? ws.name : "Not linked"}
                <span className="count">{g.agents.length}</span>
              </h2>
              <ul className="tree flat">
                {g.agents.map((a) => (
                  <TreeRow key={a.key} node={{ agent: a, children: [] }} depth={0} project="" {...rowProps} />
                ))}
              </ul>
            </section>
          );
        })}
        {mode === "tree" && snapshot && groups.length === 0 && (
          <p className="empty">{q ? `No session matches “${q}”.` : "No live agents."}</p>
        )}
      </main>
      )}
      {toast && (
        <div className={`toast ${toast.bad ? "bad" : ""}`} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}
