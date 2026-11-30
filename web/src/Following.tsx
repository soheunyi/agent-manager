import { useMemo, useState, type ReactNode } from "react";
import type { AgentView, FollowedUnavailable, WorkstreamView } from "../../shared/types.ts";
import { buildForest, subtreeAgents, type TreeNode } from "../../shared/tree.ts";
import {
  filterForest, followedThreads, hasReliableStatus, matchingAncestors, matchesQuery,
  previewWorkers, suggestions, workerSummary, workstreamBranches,
} from "../../shared/following.ts";
import { ago, SOURCE_NAME } from "./format.ts";

const OPEN_KEY = "am-following-open";

const STATUS_WORD: Record<string, string> = {
  idle: "Idle",
  working: "Working",
  blocked: "Needs input",
  done: "Done",
  unknown: "Status unknown",
  // Antigravity: "recent" is idle for more than 10 minutes.
  recent: "Idle",
  active: "Active",
};

/** Default preview size. Branches with blocked workers can exceed this limit. */
const WORKER_PREVIEW = 12;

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

/** Expanded threads, kept per browser by thread key. */
function useOpenThreads(): [Set<string>, (key: string) => void] {
  const [open, setOpen] = useState<Set<string>>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]") as unknown;
      return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  });
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        localStorage.setItem(OPEN_KEY, JSON.stringify([...next]));
      } catch {
        // Expansion then lasts for this page only.
      }
      return next;
    });
  return [open, toggle];
}

export interface FollowingProps {
  agents: AgentView[];
  now: number;
  query: string;
  /** Agents followed in the registry but missing from the snapshot. */
  missing: number;
  unavailable: FollowedUnavailable[];
  /** Renders a worker subtree with the normal tree row (panel, editor, Open). */
  renderWorker: (node: TreeNode, expandedKeys: ReadonlySet<string>, rowExtra?: (a: AgentView) => ReactNode) => ReactNode;
  workstreams: WorkstreamView[];
  actions: WorkstreamActions;
  renderOpen: (agent: AgentView) => ReactNode;
  renderTimeline: (agents: AgentView[]) => ReactNode;
  setFollowed: (agent: Pick<AgentView, "id" | "title">, followed: boolean) => void;
}

export interface WorkstreamActions {
  create: (name: string, main: AgentView) => void;
  rename: (id: string, name: string) => void;
  setMain: (id: string, thread: AgentView) => void;
  addThread: (id: string, thread: AgentView) => void;
  removeThread: (id: string, thread: AgentView) => void;
  remove: (id: string) => void;
}

/** Puts a followed thread into a workstream: an existing one, or a new one with a name the user types. */
function WorkstreamPicker({ agent, workstreams, actions }: { agent: AgentView; workstreams: WorkstreamView[]; actions: WorkstreamActions }) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  if (naming) {
    return (
      <form
        className="ws-new"
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) actions.create(name.trim(), agent);
          setNaming(false);
          setName("");
        }}
      >
        <input autoFocus value={name} maxLength={80} placeholder="Workstream name" aria-label="Workstream name" onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="link">Create</button>
        <button type="button" className="link" onClick={() => setNaming(false)}>Cancel</button>
      </form>
    );
  }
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

/**
 * A named workstream: a stable name, several top-level threads as sibling branches, one Main.
 * Open goes to Main. Workers stay under the thread that owns them; changing Main moves nothing.
 */
function WorkstreamCard(props: { ws: WorkstreamView; roots: TreeNode[]; expanded: boolean; onToggle: () => void } & FollowingProps) {
  const { ws, roots, expanded, onToggle, agents, now, query, renderWorker, renderOpen, renderTimeline, actions } = props;
  const [showTimeline, setShowTimeline] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(ws.name);
  const { main, branches, missing, summary } = useMemo(() => workstreamBranches(ws, roots, agents), [ws, roots, agents]);
  const inWs = new Set(ws.threadIds);
  const candidates = agents
    .filter((a) => a.id && !inWs.has(a.id) && (!a.parentKey || a.followed || a.role === "user-interface"))
    .sort((x, y) => (y.lastActivityAt ?? 0) - (x.lastActivityAt ?? 0))
    .slice(0, 60);
  const blockedKeys = new Set(branches.flatMap((b) => [...matchingAncestors([b], (x) => x.status === "blocked" || (!!query && matchesQuery(x, query)))]));
  const branchExtra = (a: AgentView) =>
    a.id === ws.mainId ? (
      <span className="main-badge" title="Default Open target of this workstream">Main</span>
    ) : (
      <span className="branch-actions" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="link" onClick={() => actions.setMain(ws.id, a)}>Make Main</button>
        <button type="button" className="link" onClick={() => actions.removeThread(ws.id, a)}>Remove</button>
      </span>
    );
  return (
    <section className={`thread workstream ${expanded ? "expanded" : ""}`}>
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
              "No Main thread in the snapshot"
            )}
            {branches.length > 1 && <span className="proj"> · {branches.length} threads</span>}
          </div>
        </div>
        {summary ? <Chips node={summary} /> : <span className="pills"><span className="pill p-none">No threads</span></span>}
        <span onClick={(e) => e.stopPropagation()}>{main && renderOpen(main)}</span>
      </div>
      {expanded && (
        <div className="workers">
          <div className="workers-head">
            <span>Threads ({branches.length})</span>
            <span className="links">
              <button type="button" className="link" aria-pressed={showTimeline} onClick={() => setShowTimeline((v) => !v)}>
                {showTimeline ? "Hide timeline" : "Timeline"}
              </button>
              <button type="button" className="link" onClick={() => { setName(ws.name); setRenaming(true); }}>
                Rename
              </button>
              <button type="button" className="link" onClick={() => actions.remove(ws.id)}>
                Delete workstream
              </button>
            </span>
          </div>
          {showTimeline && <div className="thread-timeline">{renderTimeline(branches.flatMap(subtreeAgents))}</div>}
          <ul className="tree">{branches.map((b) => renderWorker(b, blockedKeys, branchExtra))}</ul>
          {missing > 0 && <p className="empty small">{missing} thread{missing === 1 ? " is" : "s are"} not in the snapshot now.</p>}
          <div className="ws-add">
            <select
              aria-label="Add a thread to this workstream"
              value=""
              onChange={(e) => {
                const a = candidates.find((c) => c.id === e.target.value);
                if (a) actions.addThread(ws.id, a);
              }}
            >
              <option value="">Add a thread…</option>
              {candidates.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title.slice(0, 60)} · {SOURCE_NAME[c.source]}
                </option>
              ))}
            </select>
            <span className="hint">Drag a worker onto a thread to move it there.</span>
          </div>
        </div>
      )}
    </section>
  );
}

function Chips({ node }: { node: TreeNode }) {
  const s = workerSummary(node);
  const chips: ReactNode[] = [];
  if (s.working > 0) chips.push(<span key="w" className="pill p-working">{s.working} working</span>);
  if (s.needsInput > 0) chips.push(<span key="n" className="pill p-blocked">{s.needsInput} needs input</span>);
  if (s.seenRecently > 0)
    chips.push(
      <span key="s" className="pill p-seen" title="Desktop-app workers with activity in the last 10 minutes; they report no run state">
        {s.seenRecently} seen &lt;10 min
      </span>,
    );
  if (chips.length === 0)
    chips.push(
      <span key="none" className="pill p-none">
        {s.total === 0 ? "No workers" : "No active workers"}
      </span>,
    );
  return <span className="pills" title={`${s.total} worker${s.total === 1 ? "" : "s"} in total`}>{chips}</span>;
}

function ThreadCard(props: { node: TreeNode; expanded: boolean; onToggle: () => void } & FollowingProps) {
  const { node, expanded, onToggle, now, query, renderWorker, renderOpen, renderTimeline, setFollowed } = props;
  const [showTimeline, setShowTimeline] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const matches = (agent: AgentView) => matchesQuery(agent, query);
  const matchingWorkers = query ? filterForest(node.children, matches) : [];
  const showMatches = matchingWorkers.length > 0;
  const open = expanded || showMatches;
  const workers = showMatches ? matchingWorkers : node.children;
  const expandWorkers = matchingAncestors(workers, showMatches ? matches : (agent) => agent.status === "blocked");
  const preview = showMatches ? workers : previewWorkers(workers, expandWorkers, WORKER_PREVIEW);
  const shown = showAll && !showMatches ? previewWorkers(workers, expandWorkers, workers.length) : preview;
  const a = node.agent;
  const project = projectName(a);
  const leadBlocked = a.status === "blocked";
  return (
    <section className={`thread ${open ? "expanded" : ""}`}>
      <div className="thread-head" onClick={showMatches ? undefined : onToggle}>
        <button
          type="button"
          className="chev"
          aria-expanded={open}
          aria-label={showMatches ? "Expanded to show search matches" : open ? "Collapse" : "Expand"}
          disabled={showMatches}
        >
          {open ? "⌄" : "›"}
        </button>
        <div className="thread-title">
          <div className="name" title={a.title}>
            {a.title}
          </div>
          <div className="sub">
            {SOURCE_NAME[a.source]} · <span className={leadBlocked ? "s-blocked" : ""}>{activityText(a, now)}</span>
            {project && <span className="proj" title={a.projects.join("\n")}> · {project}</span>}
            {a.roleNote && a.roleNote !== a.title && <span className="proj"> · {a.roleNote}</span>}
          </div>
        </div>
        <Chips node={node} />
        <span onClick={(e) => e.stopPropagation()}>{renderOpen(a)}</span>
      </div>
      {open && (
        <div className="workers">
          <div className="workers-head">
            <span>Workers ({node.children.flatMap(subtreeAgents).length})</span>
            <span className="links">
              <button type="button" className="link" aria-pressed={showTimeline} onClick={() => setShowTimeline((v) => !v)}>
                {showTimeline ? "Hide timeline" : "Timeline"}
              </button>
              <span onClick={(e) => e.stopPropagation()}>
                <WorkstreamPicker agent={a} workstreams={props.workstreams} actions={props.actions} />
              </span>
              <button type="button" className="link" onClick={() => setFollowed(a, false)}>
                Unfollow
              </button>
            </span>
          </div>
          {showTimeline && <div className="thread-timeline">{renderTimeline(subtreeAgents(node))}</div>}
          {workers.length > 0 ? (
            <>
              <ul className="tree">{shown.map((c) => renderWorker(c, expandWorkers))}</ul>
              {workers.length > preview.length && (
                <button type="button" className="link more" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? "Show fewer" : `Show all ${workers.length} direct workers`}
                </button>
              )}
            </>
          ) : (
            <p className="empty small">No workers report to this thread yet.</p>
          )}
        </div>
      )}
    </section>
  );
}

export function Following(props: FollowingProps) {
  const { agents, now, query, missing, unavailable, setFollowed, renderOpen } = props;
  const [open, toggle] = useOpenThreads();
  const forest = useMemo(() => buildForest(agents), [agents]);
  // Threads that belong to a named workstream show in its card, not as separate cards.
  const members = useMemo(() => new Set(props.workstreams.flatMap((w) => w.threadIds)), [props.workstreams]);
  const threads = useMemo(
    () =>
      followedThreads(forest, agents).filter(
        (n) => !members.has(n.agent.id) && subtreeAgents(n).some((a) => matchesQuery(a, query)),
      ),
    [forest, agents, query, members],
  );
  const shownWorkstreams = useMemo(
    () =>
      props.workstreams.filter((w) => {
        if (!query || w.name.toLowerCase().includes(query.toLowerCase())) return true;
        return workstreamBranches(w, forest, agents).branches.some((b) => subtreeAgents(b).some((a) => matchesQuery(a, query)));
      }),
    [props.workstreams, forest, agents, query],
  );
  const suggested = useMemo(() => suggestions(agents).filter((a) => matchesQuery(a, query)), [agents, query]);
  const followedCount = agents.filter((a) => a.followed).length + missing + props.workstreams.length;
  const unavailableRows = unavailable
    .map((a) => ({ ...a, title: a.title || (a.source ? `${SOURCE_NAME[a.source]} session` : "Untitled session") }))
    .filter((a) => a.title.toLowerCase().includes(query.toLowerCase()));

  return (
    <>
      {shownWorkstreams.map((w) => (
        <WorkstreamCard
          key={`ws:${w.id}`}
          {...props}
          ws={w}
          roots={forest}
          expanded={open.has(`ws:${w.id}`)}
          onToggle={() => toggle(`ws:${w.id}`)}
        />
      ))}
      {threads.map((n) => (
        <ThreadCard key={n.agent.key} {...props} node={n} expanded={open.has(n.agent.key)} onToggle={() => toggle(n.agent.key)} />
      ))}
      {followedCount === 0 && (
        <p className="notice">
          You follow no threads yet. Follow a main thread below, or from any row in All sessions.
        </p>
      )}
      {followedCount > 0 && threads.length === 0 && unavailableRows.length === 0 && query && (
        <p className="empty">No followed thread matches “{query}”.</p>
      )}
      {unavailableRows.length > 0 && (
        <section className="suggest">
          <h3>Unavailable followed threads</h3>
          <ul>
            {unavailableRows.map((a) => (
              <li key={a.id}>
                <span className="name" title={a.title}>{a.title}</span>
                <span className="sub">{a.reason}</span>
                <button type="button" className="follow" onClick={() => setFollowed(a, false)}>
                  Unfollow
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {missing > 0 && unavailable.length === 0 && (
        <p className="empty small">
          {missing} followed thread{missing === 1 ? " is" : "s are"} unavailable.
        </p>
      )}
      {suggested.length > 0 && (
        <section className="suggest">
          <h3>Suggested: agents with the user-interface role</h3>
          <ul>
            {suggested.map((a) => (
              <li key={a.key}>
                <span className="name" title={a.title}>
                  {a.title}
                </span>
                <span className="sub">
                  {SOURCE_NAME[a.source]} · {activityText(a, now)}
                  {projectName(a) && ` · ${projectName(a)}`}
                </span>
                {renderOpen(a)}
                <button type="button" className="follow" onClick={() => setFollowed(a, true)}>
                  Follow
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
