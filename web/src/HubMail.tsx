import { loadHubMap } from "./api.ts";
import { useEffect, useState } from "react";
import type { Snapshot } from "../../shared/types.ts";
import { HubMap } from "./HubMap.tsx";
import { EdgeActivity } from "./EdgeActivity.tsx";

// The hub owns the graph. Don't present its agents as local workstream members.
export function HubMail({
  snapshot,
  selection,
  now,
  flash,
}: {
  snapshot: Snapshot;
  selection?: { id: string };
  now: number;
  flash: (text: string, bad?: boolean) => void;
}) {
  const [map, setMap] = useState(false);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [focus, setFocus] = useState("");
  const [edge, setEdge] = useState("");
  const [added, setAdded] = useState<{ id: string; name: string }>();
  const catalog = snapshot.hubMailWorkstreams ?? [];
  const streams =
    added && selected === added.id && !catalog.some((w) => w.id === added.id) ? [...catalog, added] : catalog;
  const [creating, setCreating] = useState<string>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (selection) {
      setMap(true);
      setSelected(selection.id);
      setFocus("");
      setEdge("");
    }
  }, [selection]);
  const create =
    snapshot.hubCatalogRevision &&
    (creating ? (
      <form
        className="hub-mail-head ws-new"
        onSubmit={async (e) => {
          e.preventDefault();
          const name = String(new FormData(e.currentTarget).get("name"));
          if (saving) return;
          setSaving(true);
          try {
            const result = await loadHubMap("new", {
              revision: creating,
              edit: { op: "create", name },
            });
            setAdded(result.ws);
            setSelected(result.ws.id);
            setMap(true);
            setCreating(undefined);
            setFocus("");
            setEdge("");
          } catch (err) {
            flash(err instanceof Error ? err.message : String(err), true);
          } finally {
            setSaving(false);
          }
        }}
      >
        <input
          name="name"
          maxLength={80}
          autoFocus
          required
          disabled={saving}
          placeholder="Workstream name"
          aria-label="Workstream name"
        />
        {creating !== snapshot.hubCatalogRevision && !saving && (
          <span role="alert">The list changed. Check for an existing workstream before trying again.</span>
        )}
        <button disabled={saving || creating !== snapshot.hubCatalogRevision} className="primary">
          Create on hub
        </button>
        <button type="button" disabled={saving} className="link" onClick={() => setCreating(undefined)}>
          Cancel
        </button>
      </form>
    ) : (
      <button type="button" className="shell-toggle-btn" onClick={() => setCreating(snapshot.hubCatalogRevision)}>
        New hub workstream
      </button>
    ));
  if (!streams.length)
    return (
      <section className="hub-mail">
        <div className="hub-mail-head">
          <strong>Hub workstreams</strong>
          {create}
        </div>
      </section>
    );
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
        <button
          type="button"
          className="shell-toggle-btn"
          aria-expanded={map}
          onClick={() => {
            setSelected(ws.id);
            setMap(!map);
          }}
        >
          {map ? "Close map" : "View idea map"}
        </button>
        {create}
      </div>
      {(open || map) && (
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
            {open && pending.length > 0 && (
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
          {map && <HubMap key={ws.id} ws={ws.id} now={now} flash={flash} />}
          {open && (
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
          )}
        </>
      )}
    </section>
  );
}
