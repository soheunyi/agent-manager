import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { AgentSource, AgentStatus, AgentView, ParentSource, Role, Snapshot, SourceHealth } from "../../shared/types.ts";
import { ROLES } from "../../shared/types.ts";
import { mostUrgentDescendant, subtreeAgents, workstreamGroups, type TreeNode } from "../../shared/tree.ts";
import { takeToken } from "./token.ts";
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
import { ago } from "./format.ts";
import { filterForest, hasReliableStatus, matchingAncestors, matchesQuery } from "../../shared/following.ts";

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
const LIVE: ReadonlySet<AgentStatus> = new Set(["working", "blocked", "done", "idle", "active", "unknown"]);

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
  return a.herdr ? a.herdr.paneId : SOURCE_LABEL[a.source];
}

const OPEN_HINT: Record<AgentSource, string> = {
  herdr: "Focus this pane in herdr",
  "claude-app": "Open this session in the Claude app",
  "codex-app": "Open this thread in the ChatGPT app",
  "agy-app": "Open the Antigravity app (it has no link to one conversation)",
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
      title={OPEN_HINT[agent.source]}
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

interface EditorProps {
  agent: AgentView;
  candidates: AgentView[];
  onClose: () => void;
}

function Editor({ agent, candidates, onClose }: EditorProps) {
  const currentDeclared = agent.parentSource === "declared" ? agent.parentKey : null;
  const [role, setRole] = useState<Role>(agent.role);
  const [note, setNote] = useState(agent.roleNote);
  const [parentKey, setParentKey] = useState<string>(currentDeclared ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const byKey = useMemo(() => new Map(candidates.map((c) => [c.key, c])), [candidates]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const parentId = parentKey ? (byKey.get(parentKey)?.id ?? null) : null;
      await patchAgent(agent.id, { role, roleNote: note.trim(), parentId });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const native = agent.parentSource && agent.parentSource !== "declared" ? agent.parentSource : null;
  return (
    <div className="editor" onClick={(e) => e.stopPropagation()}>
      <label>
        Role
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <label>
        Note
        <input value={note} maxLength={200} placeholder="optional" onChange={(e) => setNote(e.target.value)} />
      </label>
      <label className="wide">
        Reports to
        <select value={parentKey} onChange={(e) => setParentKey(e.target.value)}>
          <option value="">{native ? `(app link: ${PARENT_SOURCE_LABEL[native]})` : "(nobody, top level)"}</option>
          {candidates.map((c) => (
            <option key={c.key} value={c.key}>
              {c.title.slice(0, 60)} · {c.kind} · {whereLabel(c)}
            </option>
          ))}
        </select>
      </label>
      <div className="actions">
        {error && <span className="error">{error}</span>}
        <button type="button" onClick={onClose}>
          Close
        </button>
        <button type="button" className="primary" disabled={saving || !agent.id} onClick={save}>
          {saving ? "Saving" : "Save role"}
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
  setFollowed: (agent: AgentView, followed: boolean) => void;
  /** Makes `parent` the current parent of `worker` (drag and drop). */
  reassign: (worker: AgentView, parent: AgentView) => void;
  /** Extra controls for a top-level row (for example Main / Make Main in a workstream). */
  rowExtra?: (agent: AgentView) => ReactNode;
}

/** The row being dragged. Kept here because dataTransfer cannot be read during dragover. */
let dragged: { key: string; below: ReadonlySet<string> } | null = null;

function TreeRow(props: RowProps) {
  const { node, depth, project, now, collapsed, toggle, expandedKeys, editing, setEditing, allAgents, flash, setFollowed, reassign, rowExtra } =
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
  const isEditing = editing === a.key;

  // An agent cannot report to itself or to anything below it.
  const candidates = useMemo(() => {
    if (!isEditing) return [];
    const below = new Set(subtreeAgents(node).map((x) => x.key));
    return allAgents.filter((x) => !below.has(x.key) && x.id);
  }, [isEditing, node, allAgents]);

  return (
    <li className="node">
      <div
        className={`agent ${isEditing ? "editing" : ""} ${dropOk ? "drop-target" : ""}`}
        style={{ paddingLeft: 14 + depth * 22 }}
        onClick={() => setEditing(isEditing ? null : a.key)}
        // Drag a row onto another row to make that row its current parent. The server checks cycles too.
        draggable={!!a.id}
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
          {depth === 0 && rowExtra?.(a)}
          {folded && (
            <span className={`kids ${urgent ? `s-${urgent}` : ""}`}>
              +{subtreeAgents(node).length - 1}
              {urgent && urgent !== "recent" ? ` · ${STATUS_LABEL[urgent]}` : ""}
            </span>
          )}
          <span className={`role r-${a.role}`} title={a.roleNote || undefined}>
            {ROLE_LABEL[a.role]}
          </span>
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
          {a.id && (
            <button
              type="button"
              className={`follow ${a.followed ? "on" : ""}`}
              title={a.followed ? "Unfollow this thread" : "Follow this thread in the Following tab"}
              onClick={(e) => {
                e.stopPropagation();
                setFollowed(a, !a.followed);
              }}
            >
              {a.followed ? "Following" : "Follow"}
            </button>
          )}
          <OpenButton agent={a} flash={flash} />
        </span>
      </div>
      {isEditing && (
        <div className="panel" onClick={(e) => e.stopPropagation()}>
          {a.source === "herdr" && a.id ? <Conversation agent={a} /> : <AppNote agent={a} />}
          <Editor agent={a} candidates={candidates} onClose={() => setEditing(null)} />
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
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);
  const flash: Flash = (text, bad = false) => setToast({ text, bad });
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const agents = snapshot?.agents ?? [];
  const q = query.trim();
  const isMatch = (a: AgentView) => matchesQuery(a, q);
  // A root shows when it or anything below it is live, so a live subagent keeps its old parent visible.
  // A search covers every session, older ones included.
  const trees = useMemo(
    () =>
      workstreamGroups(agents, (root) => q !== "" || showRecent || subtreeAgents(root).some((a) => LIVE.has(a.status)))
        .map((t) => (q ? { ...t, roots: filterForest(t.roots, isMatch) } : t))
        .filter((t) => t.roots.length > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agents, showRecent, q],
  );
  const timelineAgents = useMemo(
    () => (q ? trees.flatMap((t) => t.roots.flatMap(subtreeAgents)) : agents),
    [q, trees, agents],
  );
  const searchExpandedKeys = useMemo(
    () => q ? matchingAncestors(trees.flatMap((t) => t.roots), (a) => matchesQuery(a, q)) : undefined,
    [q, trees],
  );
  const setFollowed = (agent: Pick<AgentView, "id" | "title">, followed: boolean) => {
    patchAgent(agent.id, { followed })
      .then(() => flash(followed ? `Following “${agent.title}”` : `Unfollowed “${agent.title}”`))
      .catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  // Explicit reassignment by drag and drop. The server checks cycles and records the change as made by "user".
  const reassign = (worker: AgentView, parent: AgentView) => {
    patchAgent(worker.id, { parentId: parent.id })
      .then(() => flash(`“${worker.title}” now reports to “${parent.title}”`))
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
    removeThread: (id: string, a: AgentView) => wsAction(removeWorkstreamThread(id, a.id), `Removed “${a.title}” from the workstream`),
    remove: (id: string) => wsAction(deleteWorkstream(id), "Workstream deleted; its threads stay followed"),
  };
  const rowProps = { now, collapsed, toggle, editing, setEditing, allAgents: agents, flash, setFollowed, reassign };
  const shownCount = useMemo(
    () => new Set(trees.flatMap((t) => t.roots.flatMap(subtreeAgents)).map((a) => a.key)).size,
    [trees],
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

      {conn === "no-token" && (
        <p className="notice">Open the link that the server printed at startup. It contains the access token.</p>
      )}

      {snapshot && (
        <nav className="tabs">
          <div className="tablist" role="tablist">
            <button type="button" role="tab" aria-selected={tab === "following"} onClick={() => setTab("following")}>
              Following
            </button>
            <button type="button" role="tab" aria-selected={tab === "all"} onClick={() => setTab("all")}>
              All sessions
            </button>
          </div>
          <input
            className="search"
            type="search"
            placeholder={tab === "following" ? "Search threads" : "Search all sessions"}
            aria-label="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </nav>
      )}

      {snapshot && tab === "following" && (
        <main>
          <Following
            agents={agents}
            now={now}
            query={q}
            missing={snapshot.followedMissing ?? 0}
            unavailable={snapshot.followedUnavailable ?? []}
            setFollowed={setFollowed}
            renderOpen={(a) => <OpenButton agent={a} flash={flash} />}
            renderTimeline={(list) => <Timeline agents={list} hours={hours} />}
            workstreams={snapshot.workstreams ?? []}
            actions={workstreamActions}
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
              <button type="button" aria-pressed={mode === "tree"} onClick={() => setMode("tree")} title="Now: who reports to whom">
                Tree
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
        {mode === "timeline" && snapshot && <Timeline agents={timelineAgents} hours={hours} />}
        {mode === "tree" && trees.map((g) => {
          const count = new Set(g.roots.flatMap(subtreeAgents).map((a) => a.key)).size;
          return (
            <section key={g.lead?.key ?? "not-linked"} className={`project ${g.lead ? "" : "rest"}`}>
              <h2
                title={
                  g.lead
                    ? "Workstream: a user-interface agent and everything that reports to it"
                    : "Agents that report to no user-interface agent. Set “Reports to” on a row to move it."
                }
              >
                {g.lead ? g.name : "Not linked"}
                <span className="count">{count}</span>
              </h2>
              <ul className="tree">
                {g.roots.map((root) => (
                  <TreeRow
                    key={root.agent.key}
                    node={root}
                    depth={0}
                    project=""
                    expandedKeys={searchExpandedKeys}
                    {...rowProps}
                  />
                ))}
              </ul>
            </section>
          );
        })}
        {mode === "tree" && snapshot && trees.length === 0 && (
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
