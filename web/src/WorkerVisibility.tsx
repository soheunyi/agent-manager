import { useState } from "react";
import type { AgentView, IdeaView } from "../../shared/types.ts";
import { extraBlockedDispatchAlerts, hasReliableStatus } from "../../shared/following.ts";
import type { PlaceIndex } from "../../shared/places.ts";
import { openAgent } from "./api.ts";
import { ago } from "./format.ts";

export const WORKER_STATUS_WORD: Record<string, string> = {
  idle: "Idle",
  working: "Working",
  blocked: "Needs input",
  done: "Done",
  unknown: "Status unknown",
  recent: "Idle",
  stopped: "Stopped",
  active: "Active",
};

/** Read-only list of a workstream's workers, opened by clicking its compact worker status line. */
export function WorkstreamWorkerList({
  workers,
  ideas,
  now,
}: {
  workers: readonly AgentView[];
  ideas: readonly IdeaView[];
  now: number;
}) {
  const ideaNames = new Map(ideas.map((i) => [i.id, i.name]));
  return (
    <div className="worker-list" role="region" aria-label="Workers (read-only)" onClick={(e) => e.stopPropagation()}>
      <div className="worker-list-head">
        <span>Workers ({workers.length})</span>
        <span className="worker-readonly-note">Read-only</span>
      </div>
      {workers.length === 0 ? (
        <p className="worker-list-empty">No workers in this workstream.</p>
      ) : (
        <ul className="worker-list-items">
          {workers.map((w) => {
            const idea = w.ideaId ? (ideaNames.get(w.ideaId) ?? null) : null;
            const pane = w.herdr?.paneId ?? w.stopped?.paneId ?? null;
            const taskText = w.dispatch?.task ?? w.task?.text ?? null;
            const statusText =
              !hasReliableStatus(w) && (w.status === "active" || w.status === "recent")
                ? "last seen"
                : (WORKER_STATUS_WORD[w.status] ?? w.status);
            return (
              <li key={w.key} className={`worker-list-row ${w.stopped ? "stopped" : ""}`}>
                <span className={`dot s-${w.status}`} aria-hidden="true" />
                <span className="worker-list-main">
                  <span className="worker-list-title" title={w.title}>
                    {w.ideaLabel && <span className="worker-label">{w.ideaLabel}</span>}
                    {w.title}
                  </span>
                  {(idea || taskText) && (
                    <span className="worker-list-sub">
                      {idea ? `for: ${idea}` : "for: whole workstream"}
                      {taskText ? ` · ${taskText}` : ""}
                    </span>
                  )}
                </span>
                <span className="worker-list-meta">
                  <span className="kind">{w.kind}</span>
                  {pane && <span className="where">{pane}</span>}
                  <span className={`status s-${w.status}`}>{statusText}</span>
                  <span className="ago">{ago(w.lastActivityAt ?? w.dispatch?.at ?? null, now)}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type Flash = (text: string, bad?: boolean) => void;

function FocusPaneButton({
  agent,
  flash,
  focusPane = (id) => openAgent(id),
}: {
  agent: AgentView;
  flash: Flash;
  focusPane?: (id: string) => Promise<{ opened: string }>;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="open"
      disabled={busy || !agent.id}
      onClick={async () => {
        if (!agent.id) return;
        setBusy(true);
        try {
          flash(`Opened: ${(await focusPane(agent.id)).opened}`);
        } catch (err) {
          flash(err instanceof Error ? err.message : String(err), true);
        } finally {
          setBusy(false);
        }
      }}
    >
      Go to pane
    </button>
  );
}

/**
 * Page banner for blocked server-dispatched workers that `Alerts` would skip because they are not
 * placed as a workstream `worker` or `orchestrator` (for example, unlinked workers).
 */
export function BlockedDispatchAlerts({
  agents,
  places,
  flash,
  focusPane,
}: {
  agents: readonly AgentView[];
  places: PlaceIndex;
  flash: Flash;
  focusPane?: (id: string) => Promise<{ opened: string }>;
}) {
  const extra = extraBlockedDispatchAlerts(agents, places);
  if (extra.length === 0) return null;
  return (
    <div className="alerts" role="alert">
      {extra.map((a) => {
        const label = a.ideaLabel ?? a.title;
        return (
          <div key={`blocked-dispatch-${a.key}`} className="alert-line">
            <span>{`${a.herdr!.paneId} (${label}) waits for your approval. Answer it in its pane.`}</span>
            <FocusPaneButton agent={a} flash={flash} focusPane={focusPane} />
          </div>
        );
      })}
    </div>
  );
}
