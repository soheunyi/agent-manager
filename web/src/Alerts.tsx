// Approval alerts: only the user answers approvals, so a blocked worker or orchestrator in herdr, and a
// stopped orchestrator, show at the top of the page at once.

import { useState } from "react";
import type { AgentView, WorkstreamView } from "../../shared/types.ts";
import type { PlaceIndex } from "../../shared/places.ts";
import { openAgent } from "./api.ts";

type Flash = (text: string, bad?: boolean) => void;

interface AlertLine {
  key: string;
  text: string;
  agent: AgentView | null;
}

export function alertLines(agents: AgentView[], workstreams: WorkstreamView[], places: PlaceIndex): AlertLine[] {
  const out: AlertLine[] = [];
  for (const a of agents) {
    if (a.status !== "blocked" || !a.herdr) continue;
    const p = places.of(a);
    if (p.kind !== "worker" && p.kind !== "orchestrator") continue;
    const label = p.kind === "worker" ? (p.label ?? a.title) : "orchestrator";
    out.push({
      key: `blocked-${a.key}`,
      text: `${p.ws.name}: ${a.herdr.paneId} (${label}) waits for your approval. Answer it in its pane.`,
      agent: a,
    });
  }
  const byId = new Map(agents.filter((a) => a.id).map((a) => [a.id, a]));
  for (const ws of workstreams) {
    const orch = ws.orchestratorId ? byId.get(ws.orchestratorId) : undefined;
    if (!orch || !(orch.stopped || orch.status === "stopped")) continue;
    out.push({
      key: `stopped-${ws.id}`,
      text: `${ws.name}: the orchestrator stopped. The server tries to resume it once; if that fails, start it again on the workstream card.`,
      agent: null,
    });
  }
  return out;
}

function GoButton({ agent, flash }: { agent: AgentView; flash: Flash }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="open"
      disabled={busy}
      onClick={async () => {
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
      Go to pane
    </button>
  );
}

export function Alerts({
  agents,
  workstreams,
  places,
  flash,
}: {
  agents: AgentView[];
  workstreams: WorkstreamView[];
  places: PlaceIndex;
  flash: Flash;
}) {
  const lines = alertLines(agents, workstreams, places);
  if (lines.length === 0) return null;
  return (
    <div className="alerts" role="alert">
      {lines.map((l) => (
        <div key={l.key} className="alert-line">
          <span>{l.text}</span>
          {l.agent && <GoButton agent={l.agent} flash={flash} />}
        </div>
      ))}
    </div>
  );
}
