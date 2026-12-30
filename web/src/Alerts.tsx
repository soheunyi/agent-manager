import { useState } from "react";
import type { AgentView, ProviderUsage, WorkstreamView } from "../../shared/types.ts";
import type { PlaceIndex } from "../../shared/places.ts";
import { openAgent } from "./api.ts";
import { authLines, type AlertLine } from "./providerAlerts.ts";

type Flash = (text: string, bad?: boolean) => void;

export function alertLines(agents: AgentView[], workstreams: WorkstreamView[], places: PlaceIndex): AlertLine[] {
  const out: AlertLine[] = [];
  for (const a of agents) {
    if (a.status !== "blocked" || !a.herdr) continue;
    const p = places.of(a);
    if (p.kind !== "worker") continue;
    const label = p.label ?? a.title;
    out.push({
      key: `blocked-${a.key}`,
      text: `${p.ws.name}: ${a.herdr.paneId} (${label}) waits for your approval. Answer it in its pane.`,
      agent: a,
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
  usage,
}: {
  agents: AgentView[];
  workstreams: WorkstreamView[];
  places: PlaceIndex;
  flash: Flash;
  usage?: ProviderUsage[];
}) {
  const lines = [...alertLines(agents, workstreams, places), ...authLines(usage)];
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
