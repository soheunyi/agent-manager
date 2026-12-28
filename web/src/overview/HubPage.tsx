// The same page for a workstream on the home hub. Its map is read on demand; its agents run elsewhere.

import { useCallback, useEffect, useRef, useState } from "react";
import type { HubMapView, MapEdit } from "../../../shared/hubMap.ts";
import type { Snapshot } from "../../../shared/types.ts";
import { continueHeldPeerRow, loadHubMap, openAgent } from "../api.ts";
import { EdgeActivity } from "../EdgeActivity.tsx";
import { Inspector } from "../HubMap.tsx";
import { confirmReject, IdeaMap, type OverviewCard } from "../IdeaMap.tsx";
import { ChangeList } from "./Changes.tsx";
import { MenuButton, PushButton, ToolGroup } from "./controls.tsx";
import { FrameView, Sheet, SideToggle } from "./Frame.tsx";
import { changesSince, decisions, ideaGlyph, ideaLine, latestFindings, since, strayNeeds } from "./model.ts";
import { Sidebar } from "./Sidebar.tsx";
import { NeedList, PanelButton, SidePanel, type NeedActions } from "./SidePanel.tsx";
import { useLook } from "./useLook.ts";
import type { PageProps } from "./WorkstreamPage.tsx";

const REFRESH_MS = 60_000;

export function HubPage({ stream, snapshot, ...page }: PageProps & {
  stream: { id: string; name: string };
  snapshot: Snapshot;
}) {
  const { frame, world, flash } = page;
  const { now } = world;
  const look = useLook(stream.id);
  const [map, setMap] = useState<HubMapView | null>(null);
  const [readAt, setReadAt] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [inspectorHost, setInspectorHost] = useState<HTMLElement | null>(null);
  const [heldId, setHeldId] = useState<string | null>(null);
  const [messages, setMessages] = useState(false);

  // Only the newest answer counts, and an edit counts as one: a slow read must not undo it on screen.
  const turn = useRef(0);
  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const next = await loadHubMap(stream.id);
      if (turn.current !== mine) return;
      setMap(next);
      setReadAt(Date.now());
      setError(null);
    } catch (err) {
      if (turn.current === mine) setError(err instanceof Error ? err.message : String(err));
    }
  }, [stream.id]);
  const editing = picked !== null;
  useEffect(() => {
    void load();
    return () => {
      turn.current++;
    };
  }, [load]);
  // An open inspector can hold unsaved text, so the map is not replaced under it.
  useEffect(() => {
    if (editing) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load, editing]);

  const save = async (edit: MapEdit): Promise<boolean> => {
    if (!map || busy) return false;
    setBusy(true);
    const mine = ++turn.current;
    try {
      const next = await loadHubMap(stream.id, { revision: map.revision, edit });
      if (turn.current === mine) {
        setMap(next);
        setReadAt(Date.now());
      }
      flash("Saved to the hub");
      return true;
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const ideas = map?.ideas ?? [];
  const selected = picked === stream.id || ideas.some((i) => i.id === picked) ? picked : null;
  const selectedIdeaId = selected === stream.id ? null : selected;
  const held = world.held.filter((h) => h.workstreamId === stream.id);
  const needs = [...decisions(stream.id, ideas, held), ...strayNeeds(world)];
  const count = needs.length + page.notices.length;
  const root = (map?.findings ?? []).filter((f) => f.node === stream.id).sort((a, b) => b.at - a.at)[0] ?? null;
  const changes = changesSince(latestFindings(ideas, root), look.since, now);
  const cards = new Map<string, OverviewCard>(
    ideas.map((i) => [i.id, { glyph: ideaGlyph(i, world), line: ideaLine(i, [], map?.ws.mainId ?? null, now) }]),
  );
  const name = map?.ws.name ?? stream.name;

  const select = (id: string | null) => {
    setPicked(id);
    if (id !== null) {
      frame.setPanelOpen(true);
      frame.closeDrawer();
    }
  };
  const closePanel = () => {
    setPicked(null);
    frame.setPanelOpen(false);
  };
  const act: NeedActions = {
    open: (id) => {
      openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
    },
    selectIdea: select,
    resolve: async ({ idea }, accept) => (accept || confirmReject(idea) ? save({ op: "resolve", node: idea.id, accept }) : false),
    proceed: ({ held: row }) =>
      continueHeldPeerRow(row).then(() => {
        flash("They can carry on");
        return true;
      }, (err: unknown) => {
        flash(err instanceof Error ? err.message : String(err), true);
        return false;
      }),
    review: ({ held: row }) => setHeldId(row.id),
  };
  const reviewed = held.find((h) => h.id === heldId);

  return (
    <FrameView
      frame={frame}
      rail={page.rail}
      onClosePanel={closePanel}
      side={
        <Sidebar
          name={name}
          note={readAt === null ? "On the home hub" : `On the home hub, read ${since(now - readAt)}`}
          menu={(rename) => (map ? [{ label: "Rename", onSelect: rename }] : [])}
          onRename={async (next) => {
            if (!(await save({ op: "rename", node: stream.id, name: next }))) throw new Error("Not renamed.");
          }}
          ideas={map && ideas}
          ideaMark={(idea) => cards.get(idea.id)?.glyph ?? null}
          selectedIdeaId={selectedIdeaId}
          pages={[false, true].map((map) => ({
            label: map ? "Idea map" : "Overview",
            current: selectedIdeaId === null && mapOpen === map,
            onSelect: () => {
              setPicked(null);
              setMapOpen(map);
              frame.closeDrawer();
            },
          }))}
          streams={page.streams}
          onHub
          onSelectIdea={select}
          onAddIdea={map && (async (idea) => {
            if (!(await save({ op: "add", node: stream.id, name: idea }))) throw new Error("Not added.");
          })}
          onStream={page.onStream}
          onCreate={page.onCreate}
        />
      }
      panel={
        <SidePanel
          open={frame.panelOpen}
          narrow={frame.narrow}
          count={count}
          selected={selected !== null}
          onOpen={() => frame.setPanelOpen(true)}
          onClose={closePanel}
          onBack={() => setPicked(null)}
          inspectorRef={setInspectorHost}
          composer={null}
        >
          <NeedList needs={needs} notices={page.notices} now={now} act={act} />
        </SidePanel>
      }
    >
      <main className={`ov-main ${mapOpen ? "is-map" : ""}`}>
        {page.banner}
        <header className="ov-bar">
          <SideToggle frame={frame} />
          <div className="ov-bar-title">
            {frame.narrow && <strong>{name}</strong>}
            <span>{map ? changes.heading : ""}</span>
          </div>
          <ToolGroup>
            {frame.narrow && <PanelButton count={count} onOpen={() => frame.setPanelOpen(true)} />}
            <MenuButton icon="more" label="More" groups={[
              [
                { label: "Messages between Ideas", onSelect: () => setMessages(true) },
                { label: "Read the hub again", onSelect: () => void load() },
              ],
              [{ label: "Previous layout", onSelect: page.onPrevious }],
            ]} />
          </ToolGroup>
        </header>
        {error && (
          <div className="ov-error" role="alert">
            <p>{map ? "This can be out of date. " : ""}The hub did not answer: {error}</p>
            <PushButton onClick={() => void load()}>Try again</PushButton>
          </div>
        )}
        {!map && !error && <p className="ov-quiet ov-loading">Reading the hub…</p>}
        {map && (
          <>
            <section className="ov-band-changes" aria-label={changes.heading || "Findings"}>
              <ChangeList changes={changes} rootName={name} now={now} onSelect={(id) => select(id ?? stream.id)} />
            </section>
            <section className="ov-band-map" aria-label="Idea map">
              <IdeaMap
                ws={map.ws}
                now={now}
                ideas={ideas}
                ideaLinks={map.links}
                allAgents={[]}
                members={[]}
                rootFinding={null}
                renderOpen={() => null}
                flash={flash}
                selectedNodeId={selected}
                onSelectNode={select}
                hubInspector={(node) => <Inspector key={node} map={map} node={node} busy={busy} save={save} />}
                overview={{ cards, inspectorHost, expanded: mapOpen, onExpandedChange: setMapOpen, lead: <SideToggle frame={frame} /> }}
              />
            </section>
          </>
        )}
      </main>
      {(reviewed || messages) && (
        <Sheet title="Messages between Ideas" onClose={() => {
          setHeldId(null);
          setMessages(false);
        }}>
          <EdgeActivity
            key={reviewed?.id ?? "all"}
            ws={stream}
            hub
            heldId={reviewed?.id}
            initialEdgeKey={reviewed?.edgeKey ?? null}
            allAgents={[]}
            now={now}
            refreshKey={JSON.stringify([snapshot.peerEdgeCounts?.[stream.id], held.map((h) => [h.id, h.pausedRevision])])}
            flash={flash}
            onClose={() => {
              setHeldId(null);
              setMessages(false);
            }}
          />
        </Sheet>
      )}
    </FrameView>
  );
}
