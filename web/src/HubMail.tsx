import { useState } from "react";
import type { Snapshot } from "../../shared/types.ts";
import { EdgeActivity } from "./EdgeActivity.tsx";

// The hub owns the graph. Don't present its agents as local workstream members.
export function HubMail({
  snapshot,
  now,
  flash,
}: {
  snapshot: Snapshot;
  now: number;
  flash: (text: string, bad?: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [focus, setFocus] = useState("");
  const [edge, setEdge] = useState("");
  const streams = snapshot.hubMailWorkstreams ?? [];
  if (!streams.length) return null;
  const holds = snapshot.peerHeldExchanges ?? [];
  const counts = snapshot.peerEdgeCounts ?? {};
  const ws =
    streams.find((w) => w.id === selected) ??
    streams.find((w) => counts[w.id]?.held) ??
    streams.find((w) => counts[w.id]?.unread) ??
    streams[0]!;
  const pending = holds.filter((h) => h.workstreamId === ws.id);
  const held = pending.find((h) => h.id === focus) ?? pending.find((h) => !edge || h.edgeKey === edge);
  const unread = streams.reduce((n, w) => n + (counts[w.id]?.unread ?? 0), 0);
  const refreshKey = JSON.stringify([counts[ws.id], pending.map((h) => [h.id, h.pausedRevision])]);
  function show() {
    setSelected(ws.id);
    setFocus("");
    setEdge("");
    setOpen(true);
  }
  return (
    <section className="hub-mail" aria-label="Hub messages">
      <div className="hub-mail-head">
        <strong>Hub messages</strong>
        <span>{unread} unread</span>
        {holds.length > 0 && <span className="edge-held-pill">{holds.length} held</span>}
        {!open && (
          <button type="button" className="shell-toggle-btn" onClick={show}>
            {holds.length ? "Review messages" : "View messages"}
          </button>
        )}
      </div>
      {open && (
        <>
          <div className="hub-mail-filters">
            <label>
              Workstream
              <select
                value={ws.id}
                onChange={(e) => {
                  setSelected(e.target.value);
                  setFocus("");
                  setEdge("");
                }}
              >
                {streams.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                    {counts[w.id]?.held ? " · " + counts[w.id]!.held + " held" : ""}
                  </option>
                ))}
              </select>
            </label>
            {pending.length > 0 && (
              <label>
                Held message
                <select
                  value={held?.id ?? ""}
                  onChange={(e) => {
                    setFocus(e.target.value);
                    setEdge("");
                  }}
                >
                  {!held && (
                    <option value="" disabled>
                      Choose a held message
                    </option>
                  )}
                  {pending.map((h, i) => (
                    <option key={h.id} value={h.id}>
                      {i + 1}. {h.fromIdeaName} → {h.toIdeaName} · {h.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <EdgeActivity
            key={ws.id + "-" + (held?.id ?? edge)}
            ws={ws}
            initialEdgeKey={held?.edgeKey ?? (edge || null)}
            onEdgeChange={(key) => {
              setEdge(key);
              setFocus("");
            }}
            hub
            heldId={held?.id}
            allAgents={[]}
            now={now}
            flash={flash}
            refreshKey={refreshKey}
            onClose={() => setOpen(false)}
          />
        </>
      )}
    </section>
  );
}
