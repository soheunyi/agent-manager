import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentSource, AgentStatus, AgentView, AttentionTriageSnapshot, ParentSource, Snapshot, SourceHealth, WorkstreamView } from "../../shared/types.ts";
import { resolveAgentDot } from "../../shared/statusDot.ts";
import { StatusDot } from "./StatusDot.tsx";
import { mostUrgentDescendant, subtreeAgents, type TreeNode } from "../../shared/tree.ts";
import { requestToken, shareToken, takeToken } from "./token.ts";
import { placeIndex, type Place } from "../../shared/places.ts";
import { SNAPSHOT_DELTA_PARAM, TRIAGE_DELTA_PARAM } from "../../shared/wireFrame.ts";
import {
  addWorkstreamThread,
  createWorkstream,
  deleteWorkstream,
  openAgent,
  patchAgent,
  patchWorkstream,
  removeWorkstreamThread,
  applyWireFrame,
  setToken,
} from "./api.ts";
import { AppNote, Conversation } from "./Conversation.tsx";
import { Timeline, WINDOWS } from "./Timeline.tsx";
import { Following } from "./Following.tsx";
import { visibleSnapshot } from "./visibleSnapshot.ts";
import { Alerts } from "./Alerts.tsx";
import { Usage } from "./Usage.tsx";
import { RemoteHosts } from "./RemoteHosts.tsx";
import { NotificationStatus } from "./NotificationStatus.tsx";
import { InboxMessage } from "./InboxMessage.tsx";
import { ago } from "./format.ts";
import { allSessionsGroups, filterVisibleHelpers, hasReliableStatus } from "../../shared/following.ts";
import { SHOW_SUBAGENTS_KEY } from "./subagentFold.ts";
import { BlockedDispatchAlerts } from "./WorkerVisibility.tsx";
import { useStored } from "./useStored.ts";
import { getRuntimeFixture } from "./fixtureMode.ts";
import { AtlasActivityRail, AtlasLeftRail, type PrimaryTab } from "./AtlasShell.tsx";
import { AllTodosView } from "./TodoMemo.tsx";
import { SearchTriageView } from "./SearchTriage.tsx";
import { HubMail } from "./HubMail.tsx";
import { PhoneAccess } from "./PhoneAccess.tsx";
import { OverviewShell } from "./overview/OverviewShell.tsx";
import type { Section } from "./overview/Sidebar.tsx";
import {
  isNarrowViewport,
  isShellMode,
  nextNarrowSurface,
  RIGHT_RAIL_KEY,
  SHELL_MODE_KEY,
  type NarrowSurface,
  type ShellMode,
} from "./shellLayout.ts";

type Conn = "connecting" | "live" | "lost" | "no-token" | "fixture" | "fixture-error";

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

/** "previous" is the Atlas and Classic shell. It still holds what the overview has not taken over yet. */
type Layout = "overview" | "previous";
const LAYOUT_KEY = "am-layout";
const isLayout = (v: unknown): v is Layout => v === "overview" || v === "previous";

export function useSnapshot(): {
  snapshot: Snapshot | null;
  conn: Conn;
  streamEpoch: number;
  fixtureError: string | null;
  fixtureName: string | null;
} {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [fixtureError, setFixtureError] = useState<string | null>(null);
  const [fixtureName, setFixtureName] = useState<string | null>(null);
  useEffect(() => {
    const fixture = getRuntimeFixture();
    if (fixture.active) {
      setToken(null);
      if (!fixture.store) {
        setFixtureError(fixture.error ?? "Fixture mode failed closed.");
        setConn("fixture-error");
        return;
      }
      setFixtureError(null);
      setFixtureName(fixture.store.datasetName);
      setConn("fixture");
      return fixture.store.subscribe((next) => {
        setSnapshot(next);
        setConn("fixture");
      });
    }
    let alive = true;
    let es: EventSource | null = null;
    let stopSharing = () => {};
    // The last snapshot of this page: a frame that leaves out an unchanged triage reuses its triage.
    let last: Snapshot | null = null;
    // Track stream outages and manual reconnects so views caching off-stream data (All sessions) revalidate on recovery.
    let disconnected = false;
    const markConnected = () => {
      if (disconnected) {
        disconnected = false;
        setStreamEpoch((n) => n + 1);
      }
    };
    const connect = (token: string) => {
      // EventSource cannot set headers, so the token and delta opt-in go in the query string (local only).
      const source = new EventSource(
        `/api/events?token=${encodeURIComponent(token)}&${TRIAGE_DELTA_PARAM}=1&${SNAPSHOT_DELTA_PARAM}=1`,
      );
      es = source;
      source.onopen = () => {
        if (!alive || es !== source) return;
        markConnected();
        setConn("live");
      };
      source.onmessage = (e: MessageEvent<string>) => {
        if (!alive || es !== source) return;
        const next = applyWireFrame(e.data, last);
        if (!next) {
          // The frame names a triage revision this page does not hold. A new connection starts complete.
          disconnected = true;
          es = null;
          source.close();
          if (alive) connect(token);
          return;
        }
        markConnected();
        last = next;
        setSnapshot(next);
        setConn("live");
      };
      source.onerror = () => {
        if (!alive || es !== source) return;
        disconnected = true;
        setConn("lost");
      };
    };
    const start = (token: string) => {
      setToken(token);
      stopSharing = shareToken(token);
      connect(token);
    };
    const token = takeToken();
    if (token) start(token);
    else {
      // A new tab (for example one opened from a notice link) can borrow the token from an open tab.
      void requestToken().then((borrowed) => {
        if (!alive) return;
        if (borrowed) start(borrowed);
        else {
          setToken(null);
          setConn("no-token");
        }
      });
    }
    return () => {
      alive = false;
      const current = es;
      es = null;
      current?.close();
      stopSharing();
    };
  }, []);
  return { snapshot, conn, streamEpoch, fixtureError, fixtureName };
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
    case "coordinator":
      return null;
    case "worker":
      return (
        <span className="idea-badge for" title="Worker assigned to this idea">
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
  triage?: AttentionTriageSnapshot;
  workstreams?: WorkstreamView[];
  flash: Flash;
  /** The agent's place (4.15): Main, idea thread, worker, subagent or not linked. */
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
        <StatusDot dot={resolveAgentDot(a, props.triage, props.workstreams ?? [], now)} />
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
  const { snapshot: raw, conn, streamEpoch, fixtureError, fixtureName } = useSnapshot();
  const snapshot = useMemo(() => visibleSnapshot(raw), [raw]);
  const [shellMode, setShellMode] = useStored<ShellMode>(SHELL_MODE_KEY, "atlas", isShellMode);
  const [layout, setLayout] = useStored<Layout>(LAYOUT_KEY, "overview", isLayout);
  const [rightRailOpen, setRightRailOpen] = useStored<boolean>(RIGHT_RAIL_KEY, true, (v): v is boolean => typeof v === "boolean");
  const [viewportWidth, setViewportWidth] = useState<number>(() => (typeof window !== "undefined" ? window.innerWidth : 1280));
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const narrow = isNarrowViewport(viewportWidth);
  const [narrowSurface, setNarrowSurface] = useState<NarrowSurface>("none");
  const [selectedIdeaByWs, setSelectedIdeaByWs] = useState<Record<string, string | null>>({});
  const [expandedRailWs, setExpandedRailWs] = useState<Record<string, boolean>>({});
  const [hubSelection, setHubSelection] = useState<{id:string}>();
  const [activeWorkstreamId, setActiveWorkstreamId] = useState<string | null>(null);
  const [expandWsRequest, setExpandWsRequest] = useState<{ id: string; seq: number } | null>(null);
  const [routerDraft, setRouterDraft] = useState("");
  const [showRecent, setShowRecent] = useState(false);
  const [showSubagents, setShowSubagents] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SHOW_SUBAGENTS_KEY) === "true";
    } catch {
      return false;
    }
  });
  const updateShowSubagents = (next: boolean) => {
    setShowSubagents(next);
    try {
      localStorage.setItem(SHOW_SUBAGENTS_KEY, String(next));
    } catch {
      // Keep the choice for this page only.
    }
  };
  const [tab, setTab] = useStored<Tab>(TAB_KEY, "following", (v): v is Tab => v === "following" || v === "all");
  const [atlasSection, setAtlasSection] = useState<"main" | "todos" | "search" | "phone">("main");
  const showPhoneAccess = atlasSection === "phone";
  const [focusEvent, setFocusEvent] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("focusEvent")?.trim() ?? "";
    return /^[A-Za-z0-9_-]{3,64}$/.test(raw) ? raw : null;
  });
  // ?message=N comes from the link in an "Inbox message #N is waiting" notice.
  const [openMessage, setOpenMessage] = useState<number | null>(() => {
    if (typeof window === "undefined") return null;
    const raw = new URLSearchParams(window.location.search).get("message")?.trim() ?? "";
    return /^\d{1,12}$/.test(raw) ? Number(raw) : null;
  });
  const closeMessage = useCallback(() => {
    setOpenMessage(null);
    const u = new URL(window.location.href);
    if (u.searchParams.has("message")) {
      u.searchParams.delete("message");
      window.history.replaceState(null, "", u.pathname + u.search + u.hash);
    }
  }, []);
  // Wait for the token: React runs the dialog's fetch effect before useSnapshot's effect sets it.
  const tokenReady = conn === "live" || conn === "lost" || conn === "fixture";
  const messageDialog = openMessage !== null && tokenReady && <InboxMessage id={openMessage} onClose={closeMessage} />;
  const dismissFocusEvent = () => {
    setFocusEvent(null);
    if (typeof window === "undefined") return;
    const u = new URL(window.location.href);
    if (u.searchParams.has("focusEvent")) {
      u.searchParams.delete("focusEvent");
      window.history.replaceState(null, "", u.pathname + u.search + u.hash);
    }
  };
  const [query, setQuery] = useState("");
  const [mode, setMode] = useStored<ViewMode>(VIEW_KEY, "tree", (v): v is ViewMode => v === "tree" || v === "timeline");
  const [hours, setHours] = useStored<number>(`${VIEW_KEY}-hours`, 24, (v): v is number =>
    (WINDOWS as readonly unknown[]).includes(v),
  );
  // The overview has no delivery log, so the link in a notice (?focusEvent=) opens All sessions, which does.
  useEffect(() => {
    if (!focusEvent || layout !== "overview") return;
    setTab("all");
    setMode("tree");
  }, []);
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
  const q = query.trim();
  // All sessions (4.15): a flat list per workstream, each agent labelled by its place, then "Not linked".
  // No agent tree: the only tree is the idea tree.
  const ideasForGroups = useMemo(() => snapshot?.ideas ?? [], [snapshot]);
  const { groups, hiddenCount } = useMemo(
    () =>
      allSessionsGroups({
        agents,
        workstreams,
        ideas: ideasForGroups,
        query: q,
        showRecent,
        showHelpers: showSubagents,
        now,
      }),
    [agents, workstreams, ideasForGroups, q, showRecent, showSubagents, now],
  );
  const timelineAgents = useMemo(
    () => (q ? groups.flatMap((g) => g.agents) : filterVisibleHelpers(agents, showSubagents)),
    [q, groups, agents, showSubagents],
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
    create: async (name: string, main: AgentView | null) => {
      try {
        await createWorkstream(name, main?.id ?? null);
        setQuery("");
        flash(`Workstream “${name}” created`);
        return true;
      } catch (err) {
        flash(err instanceof Error ? err.message : String(err), true);
        return false;
      }
    },
    rename: (id: string, name: string) => wsAction(patchWorkstream(id, { name }), `Renamed to “${name}”`),
    setMain: (id: string, a: AgentView) => wsAction(patchWorkstream(id, { mainAgentId: a.id }), `Main is now “${a.title}”`),
    addThread: (id: string, a: AgentView) => wsAction(addWorkstreamThread(id, a.id), `Added “${a.title}”`),
    removeThread: (id: string, a: Pick<AgentView, "id" | "title">) => wsAction(removeWorkstreamThread(id, a.id), `Removed “${a.title}” from the workstream`),
    remove: (id: string) => wsAction(deleteWorkstream(id), "Workstream deleted; its threads are in Not linked now"),
  };
  const ideas = useMemo(() => snapshot?.ideas ?? [], [snapshot]);
  const places = useMemo(() => placeIndex(agents, workstreams, ideas), [agents, workstreams, ideas]);
  const rowProps = { now, collapsed, toggle, editing, setEditing, allAgents: agents, triage: snapshot?.triage, workstreams, flash, reassign, place: places.of };

  useEffect(() => {
    if (!activeWorkstreamId && workstreams.length > 0) {
      const firstId = workstreams[0]!.id;
      setActiveWorkstreamId(firstId);
      if (conn === "fixture") {
        setExpandWsRequest((prev) => ({ id: firstId, seq: (prev?.seq ?? 0) + 1 }));
      }
    }
  }, [activeWorkstreamId, workstreams, conn]);

  useEffect(() => {
    if (narrowSurface === "none") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (narrowSurface === "nav" || narrowSurface === "activity")) {
        setNarrowSurface("none");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrowSurface]);

  // Clearing the selection also drops a page scroll still in flight for the old idea.
  const clearSelectedIdeas = () => {
    cancelIdeaScroll();
    setSelectedIdeaByWs({});
  };

  const toggleNarrowDrawer = (target: "nav" | "activity") => {
    const next = nextNarrowSurface(narrowSurface, target);
    if (next !== "none") clearSelectedIdeas();
    setNarrowSurface(next);
  };

  const handleSelectTab = (nextTab: PrimaryTab, nextMode?: ViewMode) => {
    cancelIdeaScroll();
    if (nextTab === "todos" || nextTab === "search" || nextTab === "phone") {
      setAtlasSection(nextTab);
      if (narrow) setNarrowSurface("none");
      return;
    }
    setAtlasSection("main");
    setTab(nextTab);
    if (nextMode) setMode(nextMode);
    if (narrow) setNarrowSurface("none");
  };

  const handleToggleRailWs = (wsId: string, nextOpen: boolean) => {
    setExpandedRailWs((prev) => ({ ...prev, [wsId]: nextOpen }));
  };

  const handleSelectHub = (id: string) => {
    handleSelectTab("following");
    setHubSelection({id});
    requestAnimationFrame(() => document.querySelector(".hub-mail")?.scrollIntoView({ block: "start" }));
  };

  const handleSelectWorkstream = (wsId: string) => {
    cancelIdeaScroll();
    setAtlasSection("main");
    setTab("following");
    setActiveWorkstreamId(wsId);
    setExpandedRailWs((prev) => ({ ...prev, [wsId]: true }));
    setExpandWsRequest((prev) => ({ id: wsId, seq: (prev?.seq ?? 0) + 1 }));
    if (narrow) setNarrowSurface("none");
    requestAnimationFrame(() => {
      document.getElementById(`ws-card-${wsId}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  // Rail clicks and "Open on map" select an idea that may sit in a card far down the page.
  // Wait three frames: a collapsed card renders its map after the expand request lands, the map pans
  // to the selected node one frame after that, and a hidden done idea appears only after "Show done" flips.
  // The map animates to the node (200 ms) and re-settles at 320 ms, so correct once more after that.
  const IDEA_MAP_SETTLE_MS = 360;
  // The frames and the settle timer of the scroll in flight. A newer selection, a tab change or leaving
  // the page cancels them, so a late pass never scrolls to an idea the user has moved away from.
  const pendingIdeaScroll = useRef<{ frame: number | null; timer: ReturnType<typeof setTimeout> | null }>({ frame: null, timer: null });
  const cancelIdeaScroll = () => {
    const pending = pendingIdeaScroll.current;
    if (pending.frame !== null) cancelAnimationFrame(pending.frame);
    if (pending.timer !== null) clearTimeout(pending.timer);
    pendingIdeaScroll.current = { frame: null, timer: null };
  };
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") cancelIdeaScroll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const scrollToIdeaNode = (wsId: string, ideaId: string) => {
    cancelIdeaScroll();
    const pending = pendingIdeaScroll.current;
    const afterFrames = (n: number, fn: () => void) => {
      if (n === 0) {
        pending.frame = null;
        fn();
        return;
      }
      pending.frame = requestAnimationFrame(() => afterFrames(n - 1, fn));
    };
    afterFrames(3, () => {
      scrollPageToIdeaNode(wsId, ideaId, 0);
      pending.timer = setTimeout(() => {
        pending.timer = null;
        scrollPageToIdeaNode(wsId, ideaId, 24);
      }, IDEA_MAP_SETTLE_MS);
    });
  };
  // minDelta: skip corrections smaller than this, so the settle pass does not nudge the page for nothing.
  const scrollPageToIdeaNode = (wsId: string, ideaId: string, minDelta: number) => {
    const card = document.getElementById(`ws-card-${wsId}`);
    const map = card?.querySelector<HTMLElement>(".ideas") ?? card;
    if (!map) return;
    // The sticky approval banner covers the top of the page; treat only the area below it as visible.
    const banner = document.querySelector<HTMLElement>(".alerts");
    const visibleTop = (banner?.offsetHeight ?? 0) + 12;
    const visibleHeight = window.innerHeight - visibleTop;
    const mapRect = map.getBoundingClientRect();
    const node = map.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(ideaId)}"]`);
    // Whole map fits: show all of it. Tall map: center the selected node instead.
    let delta = mapRect.top - visibleTop;
    if (node && mapRect.height > visibleHeight) {
      const nodeRect = node.getBoundingClientRect();
      delta = nodeRect.top + nodeRect.height / 2 - (visibleTop + visibleHeight / 2);
    }
    if (Math.abs(delta) < minDelta) return;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: reducedMotion ? "auto" : "smooth" });
  };

  // reveal: the click came from outside the map (rail, activity feed), so bring the map into view.
  // A click on the map itself must not move the page.
  const handleSelectIdea = (wsId: string, ideaId: string | null, reveal = false) => {
    cancelIdeaScroll();
    setActiveWorkstreamId(wsId);
    setSelectedIdeaByWs((prev) => ({ ...prev, [wsId]: ideaId }));
    if (ideaId !== null) {
      setAtlasSection("main");
      setTab("following");
      setExpandWsRequest((prev) => ({ id: wsId, seq: (prev?.seq ?? 0) + 1 }));
      if (narrow) setNarrowSurface("inspector");
      // Narrow screens too: picking from the drawer closes it (the surface becomes the inspector), and
      // the inspector opens inside its card, which can be far down the page.
      if (reveal) scrollToIdeaNode(wsId, ideaId);
    } else if (narrow) {
      setNarrowSurface("none");
    }
  };

  const connLabel =
    conn === "live"
      ? "live"
      : conn === "fixture"
        ? "preview"
        : conn === "fixture-error"
          ? "preview error"
          : conn === "lost"
            ? "reconnecting"
            : conn === "no-token"
              ? "no token"
              : "connecting";
  const connClass = `c-${conn}`;
  const fixtureActive = conn === "fixture";
  // The Atlas shell is live in normal builds too (all Atlas milestones are merged). Keep Classic only
  // while there is no token, so the "open the startup link" notice stays the whole page.
  const effectiveShellMode: ShellMode = conn === "no-token" ? "classic" : shellMode;
  const toggleShellMode = () => {
    setShellMode(shellMode === "atlas" ? "classic" : "atlas");
    setNarrowSurface("none");
  };

  if (conn === "fixture-error") {
    return (
      <div className="page shell-classic">
        <header>
          <h1>Agent Manager</h1>
          <span className={`conn ${connClass}`}>{connLabel}</span>
        </header>
        <div className="fixture-fail-closed" role="alert">
          <h2>Fixture Preview Failed Closed</h2>
          <p>{fixtureError ?? "Missing or invalid fixture configuration."}</p>
          <p className="sub">
            Live server fallback, tokens, personal home directories, provider CLIs, and writes are disabled in fixture mode.
          </p>
        </div>
      </div>
    );
  }

  const overview = layout === "overview" && conn !== "no-token";
  const centerContent = (
    <>
      {!overview && snapshot?.hubMailWorkstreams && <HubMail selection={hubSelection} snapshot={snapshot} now={now} flash={flash} />}
      {snapshot && <Usage usage={snapshot.usage} now={now} />}

      {snapshot && <Alerts agents={agents} workstreams={workstreams} places={places} flash={flash} usage={snapshot.usage} />}
      {snapshot && <BlockedDispatchAlerts agents={agents} places={places} flash={flash} />}
      {snapshot && <RemoteHosts inventory={snapshot.remoteInventory} workstreams={workstreams} now={now} />}
      {snapshot && <NotificationStatus now={now} focusEvent={focusEvent} onDismissFocusEvent={dismissFocusEvent} />}

      {conn === "no-token" && (
        <p className="notice">
          Open the link that the server printed at startup. It contains the access token.
          {openMessage !== null && ` Then open the link to inbox message #${openMessage} again, while that tab stays open.`}
        </p>
      )}

      {snapshot && (
        <nav className="tabs">
          {!overview && <div className="tablist" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={!showPhoneAccess && tab === "following"}
              onClick={() => {
                setAtlasSection("main");
                setTab("following");
              }}
            >
              Workstreams
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!showPhoneAccess && tab === "all"}
              onClick={() => {
                setAtlasSection("main");
                setTab("all");
              }}
            >
              All sessions
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={showPhoneAccess}
              onClick={() => {
                setAtlasSection("phone");
              }}
            >
              Phone access
            </button>
          </div>}
          {!showPhoneAccess && (
            <input
              className="search"
              type="search"
              placeholder={tab === "following" ? "Search workstreams" : "Search all sessions"}
              aria-label="Search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
        </nav>
      )}

      {snapshot && showPhoneAccess && (
        <main>
          <PhoneAccess snapshot={snapshot} now={now} flash={flash} />
        </main>
      )}

      {snapshot && !showPhoneAccess && tab === "following" && !snapshot.hubMailWorkstreams && (
        <main>
          <Following
            agents={agents}
            now={now}
            query={q}
            missing={snapshot.followedMissing ?? 0}
            unavailable={snapshot.followedUnavailable ?? []}
            renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
            renderTimeline={(list) => <Timeline agents={list} hours={hours} workstreams={workstreams} ideas={ideas} />}
            workstreams={workstreams}
            actions={workstreamActions}
            ideas={snapshot.ideas ?? []}
            ideaLinks={snapshot.ideaLinks ?? []}
            rootFindings={snapshot.rootFindings ?? {}}
            flash={flash}
            showSubagents={showSubagents}
            onShowSubagentsChange={updateShowSubagents}
            dispatchQueued={(snapshot as Snapshot & { dispatchQueue?: Record<string, number> }).dispatchQueue}
            selectedIdeaByWs={selectedIdeaByWs}
            onSelectIdea={handleSelectIdea}
            expandWsRequest={expandWsRequest}
            todoCounts={snapshot.todoCounts}
            triage={snapshot.triage}
            peerEdgeCounts={snapshot.peerEdgeCounts}
            peerHeldExchanges={snapshot.peerHeldExchanges}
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

      {snapshot && !showPhoneAccess && tab === "all" && (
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
            <label className="toggle">
              <input type="checkbox" checked={showSubagents} onChange={(e) => updateShowSubagents(e.target.checked)} />
              Show subagents
            </label>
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

      {!showPhoneAccess && tab === "all" && (
      <main>
        {mode === "timeline" && snapshot && (
          <Timeline agents={timelineAgents} hours={hours} workstreams={workstreams} ideas={ideas} />
        )}
        {mode === "tree" && groups.map((g) => {
          const ws = g.ws;
          return (
            <section key={ws?.id ?? "not-linked"} className={`project ${ws ? "" : "rest"}`}>
              <h2
                title={
                  ws
                    ? "Workstream: Main, Idea chats, workers and subagents."
                    : "Agents in no workstream. Link a thread to an idea on the map."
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
    </>
  );

  if (overview) {
    const section: Section = atlasSection === "phone" || atlasSection === "search" ? atlasSection
      : tab === "all" ? (mode === "timeline" ? "timeline" : "sessions")
      : "workstreams";
    return (
      <>
        <OverviewShell
          snapshot={snapshot}
          places={places}
          now={now}
          lost={conn === "lost"}
          section={section}
          onSection={(next) => {
            if (next === "sessions") handleSelectTab("all", "tree");
            else if (next === "timeline") handleSelectTab("all", "timeline");
            else handleSelectTab(next === "workstreams" ? "following" : next);
          }}
          onPrevious={() => setLayout("previous")}
          flash={flash}
          renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
        >
          <h1>{section === "phone" ? "Phone access" : section === "search" ? "Search & Triage" : section === "timeline" ? "Timeline" : "All sessions"}</h1>
          {section === "phone" && snapshot ? <PhoneAccess snapshot={snapshot} now={now} flash={flash} />
            : section === "search" && snapshot ? (
              <SearchTriageView workstreams={workstreams} ideas={ideas} agents={agents} triage={snapshot.triage}
                streamEpoch={streamEpoch} now={now} flash={flash} />
            ) : centerContent}
        </OverviewShell>
        {messageDialog}
        {toast && <div className={`toast ${toast.bad ? "bad" : ""}`} role="status">{toast.text}</div>}
      </>
    );
  }

  const newLayoutButton = (
    <button type="button" className="atlas-icon-btn" onClick={() => setLayout("overview")} title="Go to the new workstream overview">
      New layout
    </button>
  );

  if (effectiveShellMode === "classic") {
    return (
      <div className="page shell-classic" data-shell-mode="classic">
        <header className="classic-header">
          <div className="header-left">
            <h1>Agent Manager</h1>
            <span className={`conn ${connClass}`}>{connLabel}</span>
            {fixtureActive && <span className="atlas-badge badge-muted">Sample data · {fixtureName}</span>}
          </div>
          {conn !== "no-token" && (
            <button
              type="button"
              className="shell-toggle-btn"
              onClick={toggleShellMode}
              title="Switch to the Thread Atlas 3-column workspace shell"
            >
              Atlas 3-column
            </button>
          )}
          {conn !== "no-token" && newLayoutButton}
        </header>
        {centerContent}
        {messageDialog}
        {toast && (
          <div className={`toast ${toast.bad ? "bad" : ""}`} role="status">
            {toast.text}
          </div>
        )}
      </div>
    );
  }

  const showDesktopSide = !narrow && rightRailOpen;
  return (
    <div
      className={`page shell-atlas ${showDesktopSide ? "with-side" : "no-side"} ${narrow ? "is-narrow" : ""}`}
      data-shell-mode="atlas"
      data-narrow-surface={narrowSurface}
    >
      {!narrow && (
        <AtlasLeftRail
          connLabel={connLabel}
          connClass={connClass}
          fixtureActive={conn === "fixture"}
          fixtureName={fixtureName}
          mounted={snapshot?.hubMailWorkstreams}
          onSelectHub={handleSelectHub}
          tab={atlasSection === "main" ? tab : atlasSection}
          allMode={mode}
          shellMode={shellMode}
          workstreams={workstreams}
          ideas={ideas}
          agents={agents}
          places={places}
          todoCounts={snapshot?.todoCounts}
          triage={snapshot?.triage}
          now={now}
          activeWorkstreamId={activeWorkstreamId}
          selectedIdeaByWs={selectedIdeaByWs}
          expandedRailWs={expandedRailWs}
          onToggleRailWs={handleToggleRailWs}
          onSelectTab={handleSelectTab}
          onToggleShellMode={toggleShellMode}
          onSelectWorkstream={handleSelectWorkstream}
          onSelectIdea={(wsId, ideaId) => handleSelectIdea(wsId, ideaId, true)}
        />
      )}

      <div className="atlas-center">
        <header className="atlas-topbar">
          <div className="atlas-topbar-left">
            {narrow && (
              <button
                type="button"
                className="atlas-icon-btn"
                aria-expanded={narrowSurface === "nav"}
                aria-label="Open navigation"
                onClick={() => toggleNarrowDrawer("nav")}
              >
                ☰ Menu
              </button>
            )}
            <h1 className="atlas-page-title">
              {atlasSection === "phone"
                ? "Phone access"
                : atlasSection === "todos"
                  ? "To-dos"
                  : atlasSection === "search"
                    ? "Search & Triage"
                  : tab === "following"
                    ? "Workstreams"
                    : mode === "timeline"
                      ? "Timeline"
                      : "All sessions"}
            </h1>
            {narrow && <span className={`conn ${connClass}`}>{connLabel}</span>}
          </div>
          <div className="atlas-topbar-actions">
            <button
              type="button"
              className="shell-toggle-btn"
              onClick={toggleShellMode}
              title="Switch to Agent Manager's classic full-width view"
            >
              Classic view
            </button>
            {newLayoutButton}
            {narrow ? (
              <button
                type="button"
                className="atlas-icon-btn"
                aria-expanded={narrowSurface === "activity"}
                aria-label="Open activity panel"
                onClick={() => toggleNarrowDrawer("activity")}
              >
                Activity
              </button>
            ) : (
              <button
                type="button"
                className="atlas-icon-btn"
                aria-pressed={rightRailOpen}
                onClick={() => setRightRailOpen(!rightRailOpen)}
              >
                {rightRailOpen ? "Hide activity" : "Show activity"}
              </button>
            )}
          </div>
        </header>

        <div className="atlas-center-body">
          {atlasSection === "phone" && snapshot ? (
            <PhoneAccess snapshot={snapshot} now={now} flash={flash} />
          ) : atlasSection === "todos" && snapshot ? (
            <AllTodosView workstreams={workstreams} ideas={ideas} todoCounts={snapshot.todoCounts} flash={flash} />
          ) : atlasSection === "search" && snapshot ? (
            <SearchTriageView
              workstreams={workstreams}
              ideas={ideas}
              agents={agents}
              triage={snapshot.triage}
              streamEpoch={streamEpoch}
              now={now}
              flash={flash}
            />
          ) : (
            centerContent
          )}
        </div>
      </div>

      {showDesktopSide && (
        <AtlasActivityRail
          localMachine={snapshot?.localMachine ?? snapshot?.remoteInventory?.hub.observer}
          workstreams={workstreams}
          ideas={ideas}
          agents={agents}
          places={places}
          triage={snapshot?.triage}
          now={now}
          draft={routerDraft}
          onDraftChange={setRouterDraft}
          onInspectIdea={(wsId, ideaId) => handleSelectIdea(wsId, ideaId, true)}
          onFocusSessions={() => handleSelectTab("all", "tree")}
          flash={flash}
          renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
        />
      )}

      {narrow && (narrowSurface === "nav" || narrowSurface === "activity") && (
        <div
          className="atlas-drawer-backdrop"
          role="presentation"
          onClick={() => setNarrowSurface("none")}
        >
          <div
            className={`atlas-drawer drawer-${narrowSurface}`}
            role="dialog"
            aria-modal="true"
            aria-label={narrowSurface === "nav" ? "Workspace navigation" : "Activity panel"}
            onClick={(e) => e.stopPropagation()}
          >
            {narrowSurface === "nav" ? (
              <AtlasLeftRail
                connLabel={connLabel}
                connClass={connClass}
                fixtureActive={conn === "fixture"}
                fixtureName={fixtureName}
                mounted={snapshot?.hubMailWorkstreams}
                onSelectHub={handleSelectHub}
                tab={atlasSection === "main" ? tab : atlasSection}
                allMode={mode}
                shellMode={shellMode}
                workstreams={workstreams}
                ideas={ideas}
                agents={agents}
                places={places}
                todoCounts={snapshot?.todoCounts}
                triage={snapshot?.triage}
                now={now}
                activeWorkstreamId={activeWorkstreamId}
                selectedIdeaByWs={selectedIdeaByWs}
                expandedRailWs={expandedRailWs}
                onToggleRailWs={handleToggleRailWs}
                onSelectTab={handleSelectTab}
                onToggleShellMode={toggleShellMode}
                onSelectWorkstream={handleSelectWorkstream}
                onSelectIdea={(wsId, ideaId) => handleSelectIdea(wsId, ideaId, true)}
                onCloseDrawer={() => setNarrowSurface("none")}
              />
            ) : (
              <AtlasActivityRail
                localMachine={snapshot?.localMachine ?? snapshot?.remoteInventory?.hub.observer}
                workstreams={workstreams}
                ideas={ideas}
                agents={agents}
                places={places}
                triage={snapshot?.triage}
                now={now}
                draft={routerDraft}
                onDraftChange={setRouterDraft}
                onInspectIdea={(wsId, ideaId) => handleSelectIdea(wsId, ideaId, true)}
                onFocusSessions={() => handleSelectTab("all", "tree")}
                flash={flash}
                renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
                onClose={() => setNarrowSurface("none")}
              />
            )}
          </div>
        </div>
      )}

      {messageDialog}
      {toast && (
        <div className={`toast ${toast.bad ? "bad" : ""}`} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}
