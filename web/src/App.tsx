import { useEffect, useMemo, useState } from "react";
import type { AgentSource, AgentStatus, AgentView, Snapshot } from "../../shared/types.ts";
import { groupByProject } from "../../shared/grouping.ts";
import { takeToken } from "./token.ts";

type Conn = "connecting" | "live" | "lost" | "no-token";

const SOURCE_LABEL: Record<AgentSource, string> = {
  herdr: "herdr",
  "claude-app": "Claude app",
  "codex-app": "Codex app",
  "agy-app": "Antigravity app",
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

const LIVE: ReadonlySet<AgentStatus> = new Set(["working", "blocked", "done", "idle", "active", "unknown"]);

function useSnapshot(): { snapshot: Snapshot | null; conn: Conn } {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [conn, setConn] = useState<Conn>("connecting");
  useEffect(() => {
    const token = takeToken();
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

function shortPath(p: string): { name: string; parent: string } {
  const home = p.match(/^\/Users\/[^/]+/)?.[0];
  const display = home ? "~" + p.slice(home.length) : p;
  const i = display.lastIndexOf("/");
  return i <= 0 ? { name: display, parent: "" } : { name: display.slice(i + 1), parent: display.slice(0, i) };
}

function ago(ms: number | null, now: number): string {
  if (ms === null) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const SOURCE_ORDER: Record<AgentSource, number> = { herdr: 0, "claude-app": 1, "codex-app": 2, "agy-app": 3 };

function AgentRow({ agent, now }: { agent: AgentView; now: number }) {
  const where = agent.herdr ? agent.herdr.paneId : SOURCE_LABEL[agent.source];
  return (
    <li className="agent">
      <span className={`dot s-${agent.status}`} aria-hidden="true" />
      <span className="title" title={agent.title}>
        {agent.title}
      </span>
      <span className="meta">
        <span className={`kind k-${agent.kind}`}>{agent.kind}</span>
        <span className="where">{where}</span>
        <span className={`status s-${agent.status}`}>{STATUS_LABEL[agent.status]}</span>
        {agent.lastActivityAt !== null && <span className="ago">{ago(agent.lastActivityAt, now)}</span>}
      </span>
    </li>
  );
}

export function App() {
  const { snapshot, conn } = useSnapshot();
  const [showRecent, setShowRecent] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const visible = useMemo(
    () => (snapshot?.agents ?? []).filter((a) => showRecent || LIVE.has(a.status)),
    [snapshot, showRecent],
  );
  const groups = useMemo(() => groupByProject(visible), [visible]);
  const hiddenCount = (snapshot?.agents.length ?? 0) - visible.length;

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
        <div className="bar">
          <div className="health">
            {snapshot.health.map((h) => (
              <span key={h.source} className={`chip ${h.ok ? "" : "bad"}`} title={h.error ?? ""}>
                {SOURCE_LABEL[h.source]} {h.ok ? h.count : "error"}
              </span>
            ))}
          </div>
          <label className="toggle">
            <input type="checkbox" checked={showRecent} onChange={(e) => setShowRecent(e.target.checked)} />
            Show older app sessions{hiddenCount > 0 && !showRecent ? ` (${hiddenCount})` : ""}
          </label>
        </div>
      )}

      <main>
        {groups.map((g) => {
          const { name, parent } = shortPath(g.project);
          const agents = [...g.agents].sort(
            (a, b) =>
              SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source] || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0),
          );
          return (
            <section key={g.project} className="project">
              <h2 title={g.project}>
                {name}
                {parent && <span className="parent">{parent}</span>}
                <span className="count">{agents.length}</span>
              </h2>
              <ul>
                {agents.map((a) => (
                  <AgentRow key={a.key} agent={a} now={now} />
                ))}
              </ul>
            </section>
          );
        })}
        {snapshot && groups.length === 0 && <p className="empty">No live agents.</p>}
      </main>
    </div>
  );
}
