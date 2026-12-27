// The app's frame: the rail, then a workstream page or one of the global sections.

import { useMemo, useState, type ReactNode } from "react";
import type { PlaceIndex } from "../../../shared/places.ts";
import type { AgentView, Snapshot } from "../../../shared/types.ts";
import { authLines } from "../Alerts.tsx";
import { createWorkstream, loadHubMap } from "../api.ts";
import { headroomClass } from "../Usage.tsx";
import { useStored } from "../useStored.ts";
import { FrameView, SideToggle, useFrame } from "./Frame.tsx";
import { HubPage } from "./HubPage.tsx";
import { activeRows, lastActive, needsOf, since, type World } from "./model.ts";
import { SearchPage } from "./SearchPage.tsx";
import { SessionsPage } from "./SessionsPage.tsx";
import { NameForm, Rail, type Section, type StreamRow } from "./Sidebar.tsx";
import { TimelinePage } from "./TimelinePage.tsx";
import { WorkstreamPage, type Flash } from "./WorkstreamPage.tsx";

const NONE: never[] = [];
const isString = (v: unknown): v is string => typeof v === "string";

/** A provider that is signed out or almost used up. Its details are on All sessions. */
function providerAlert(snapshot: Snapshot | null): string | null {
  const usage = snapshot?.usage ?? [];
  if (usage.some((u) => u.authError)) return "A provider needs you to sign in.";
  if (usage.some((u) => headroomClass(u) === "low")) return "A provider is almost used up.";
  return null;
}

export function OverviewShell({ snapshot, places, now, lost, section, onSection, onPrevious, flash, renderOpen, streamEpoch = 0, notices = null, children }: {
  /** Null until the first snapshot arrives. */
  snapshot: Snapshot | null;
  places: PlaceIndex;
  now: number;
  /** The server stopped answering, so the page can be out of date. */
  lost: boolean;
  section: Section;
  onSection: (section: Section) => void;
  onPrevious: () => void;
  flash: Flash;
  renderOpen: (agent: AgentView) => ReactNode;
  /** Goes up when the live connection starts again. */
  streamEpoch?: number;
  /** The delivery log, when a notice led to All sessions. */
  notices?: ReactNode;
  /** Phone access, the one section that keeps its earlier page. */
  children: ReactNode;
}) {
  const frame = useFrame();
  const [currentId, setCurrentId] = useStored("am-workstream", "", isString);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  /** Where to open a workstream when another page led there. A new number opens it again. */
  const [entry, setEntry] = useState<{ ideaId: string | null; turn: number }>({ ideaId: null, turn: 0 });
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);

  const world: World = useMemo(() => ({
    agents: snapshot?.agents ?? NONE,
    workstreams: snapshot?.workstreams ?? NONE,
    ideas: snapshot?.ideas ?? NONE,
    places,
    triage: snapshot?.triage,
    held: snapshot?.peerHeldExchanges ?? NONE,
    now,
  }), [snapshot, places, now]);

  // With a mounted hub, the hub holds the only active registry: local workstreams stay out of the way.
  const hub = snapshot?.hubMailWorkstreams;
  const catalog = hub ?? world.workstreams;
  const streams = hub && created && !catalog.some((w) => w.id === created.id) ? [...catalog, created] : catalog;
  const rowOf = useMemo(() => (id: string, name: string): StreamRow => {
    const ws = hub ? undefined : world.workstreams.find((w) => w.id === id);
    if (!ws) {
      const held = snapshot?.peerEdgeCounts?.[id]?.held ?? 0;
      return { id, name, count: held, glyph: held > 0 ? "need" : null, note: held > 0 ? `${held} paused` : "" };
    }
    const needs = needsOf(ws, world).length;
    if (needs > 0) return { id, name, count: needs, glyph: "need", note: needs === 1 ? "1 needs you" : `${needs} need you` };
    const working = activeRows(ws, world).filter((r) => r.glyph === "work").length;
    const active = lastActive(ws, world);
    return { id, name, count: working, glyph: working > 0 ? "work" : null, note: working > 0 ? `${working} working` : active ? `Active ${since(world.now - active)}` : "" };
  }, [hub, world, snapshot]);

  const go = (id: string) => {
    setCurrentId(id);
    setEntry((prev) => ({ ideaId: null, turn: prev.turn }));
    frame.closeDrawer();
  };
  const revision = snapshot?.hubCatalogRevision;
  const create = hub
    ? revision
      ? async (name: string) => {
        const { ws } = await loadHubMap("new", { revision, edit: { op: "create", name } });
        setCreated(ws);
        go(ws.id);
      }
      : null
    : async (name: string) => go((await createWorkstream(name, null)).id);

  const rail = (
    <Rail
      section={section}
      alert={providerAlert(snapshot)}
      waiting={streams.reduce((n, w) => n + (hub ? snapshot?.peerEdgeCounts?.[w.id]?.held ?? 0 : rowOf(w.id, w.name).glyph === "need" ? rowOf(w.id, w.name).count : 0), 0)}
      onSection={(s) => {
        onSection(s);
        frame.closeDrawer();
      }}
    />
  );
  const banner = lost ? <p className="ov-banner" role="status">Reconnecting. What you see can be out of date.</p> : null;
  const plain = (content: ReactNode) => (
    <FrameView frame={frame} rail={rail} side={null}>
      <main className="ov-main is-plain">
        {banner}
        {frame.narrow && <header className="ov-bar"><SideToggle frame={frame} /></header>}
        {content}
      </main>
    </FrameView>
  );

  if (!snapshot) return plain(<p className="ov-quiet ov-loading">{lost ? "Waiting for the server." : "Connecting…"}</p>);
  const onDraft = (place: string, text: string) => setDrafts((prev) => ({ ...prev, [place]: text }));
  const common = {
    frame, rail, banner, snapshot, world, flash,
    onPlace: (wsId: string, ideaId: string | null) => {
      setCurrentId(wsId);
      setEntry((prev) => ({ ideaId, turn: prev.turn + 1 }));
      onSection("workstreams");
    },
  };
  if (section === "search") return <SearchPage {...common} streamEpoch={streamEpoch} drafts={drafts} onDraft={onDraft} />;
  if (section === "sessions") return <SessionsPage {...common} notices={notices} onTimeline={() => onSection("timeline")} />;
  if (section === "timeline") return <TimelinePage {...common} />;
  if (section !== "workstreams") return plain(<div className="ov-section">{children}</div>);
  const current = streams.find((w) => w.id === currentId) ?? streams[0];
  if (!current) {
    return plain(
      <div className="ov-first">
        <h1>Start a workstream</h1>
        <p>A workstream holds one research question: its Ideas, the agents on them and what they find.</p>
        {create && <NameForm label="Workstream name" action="Create" onSave={create} onClose={() => {}} />}
      </div>,
    );
  }
  const page = {
    frame, rail, world, banner, flash, onPrevious,
    notices: authLines(snapshot.usage).map((l) => l.text),
    streams: streams.filter((w) => w.id !== current.id).map((w) => rowOf(w.id, w.name)),
    onStream: go,
    onCreate: create,
  };
  const ws = hub ? undefined : world.workstreams.find((w) => w.id === current.id);
  return ws ? (
    <WorkstreamPage
      key={`${ws.id}:${entry.turn}`}
      startAt={entry.ideaId}
      {...page}
      ws={ws}
      snapshot={snapshot}
      drafts={drafts}
      onDraft={onDraft}
      renderOpen={renderOpen}
    />
  ) : (
    <HubPage key={current.id} {...page} stream={current} snapshot={snapshot} />
  );
}
