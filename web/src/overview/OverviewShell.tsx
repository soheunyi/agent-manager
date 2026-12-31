// The app's frame: the rail, then a workstream page or one of the global sections.

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { PlaceIndex } from "../../../shared/places.ts";
import type { AgentView, IdeaView, Snapshot } from "../../../shared/types.ts";
import { authLines } from "../providerAlerts.ts";
import { createWorkstream, loadHubMap } from "../api.ts";
import { headroomClass } from "../usageLevel.ts";
import { useStored } from "../useStored.ts";
import { RAIL_WIDTH } from "./columns.ts";
import { FrameView, SideToggle, useFrame } from "./Frame.tsx";
import { HubPage } from "./HubPage.tsx";
import type { Home } from "./home.ts";
import { Jump, isJumpKey, type JumpGroup } from "./Jump.tsx";
import { LAST_LOOK_KEY, readLooks, recordLook } from "./lastLook.ts";
import type { Mention } from "../research/mention.ts";
import type { Change } from "./MessageBox.tsx";
import { ideaGlyph, ideaRows, localNeeds, strayNeeds, type World } from "./model.ts";
import { NeedDock, openOnly } from "./NeedDock.tsx";
import { SearchPage } from "./SearchPage.tsx";
import { SessionsPage } from "./SessionsPage.tsx";
import { NameForm, Rail, type Section } from "./Sidebar.tsx";
import { hubRow, inOrder, readOrder, streamRow } from "./streams.ts";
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

export function OverviewShell({ snapshot, places, now, lost, section, onSection, flash, renderOpen, streamEpoch = 0, notices = null, noticeOpen = false, children }: {
  /** Null until the first snapshot arrives. */
  snapshot: Snapshot | null;
  places: PlaceIndex;
  now: number;
  /** The server stopped answering, so the page can be out of date. */
  lost: boolean;
  section: Section;
  onSection: (section: Section) => void;
  flash: Flash;
  renderOpen: (agent: AgentView) => ReactNode;
  /** Goes up when the live connection starts again. */
  streamEpoch?: number;
  /** The delivery log of notices, for All sessions. */
  notices?: ReactNode;
  /** A notice led to All sessions, so the log stands first there. */
  noticeOpen?: boolean;
  /** Settings, the one section that keeps its earlier page. */
  children: ReactNode;
}) {
  const frame = useFrame();
  const [currentId, setCurrentId] = useStored("am-workstream", "", isString);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [mentions, setMentions] = useState<Record<string, readonly Mention[]>>({});
  /** Goes up when another page or the jump list leads to a place, so that the page opens again there. */
  const [turn, setTurn] = useState(0);
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);

  const world: World = useMemo(() => ({
    agents: snapshot?.agents ?? NONE,
    workstreams: snapshot?.workstreams ?? NONE,
    ideas: snapshot?.ideas ?? NONE,
    places,
    triage: snapshot?.triage,
    held: snapshot?.peerHeldExchanges ?? NONE,
    links: snapshot?.ideaLinks ?? NONE,
    now,
  }), [snapshot, places, now]);

  // With a mounted hub, the hub holds the only active registry: local workstreams stay out of the way.
  const hub = snapshot?.hubMailWorkstreams;
  const catalog = hub ?? world.workstreams;
  const streams = hub && created && !catalog.some((w) => w.id === created.id) ? [...catalog, created] : catalog;
  const [order, setOrder] = useStored("am-workstream-order", "[]", isString);
  const ordered = inOrder(streams, readOrder(order));
  const current = ordered.find((w) => w.id === currentId) ?? ordered[0];
  /** The Idea left open in each workstream, so its tab leads back there. A page load starts at Main. */
  const [leftAt, setLeftAt] = useState<Record<string, string | null>>({});
  /** The Idea that was open last in each workstream, also after a look at Main, so the logo leads back to it. */
  const [lastIdea, setLastIdea] = useState<Record<string, string>>({});
  /** The logo leads to the conversation, also where the map was left in front of it. */
  const [talkFirst, setTalkFirst] = useState(false);
  /** The hub sends the Ideas of a workstream only when it is opened. */
  const [hubIdeas, setHubIdeas] = useState<Record<string, readonly IdeaView[]>>({});
  const onHubIdeas = useCallback((id: string, ideas: readonly IdeaView[]) => setHubIdeas((prev) => ({ ...prev, [id]: ideas })), []);
  const [jump, setJump] = useState(false);
  const ready = snapshot !== null;
  useEffect(() => {
    if (!ready) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isJumpKey(e) || e.isComposing) return;
      e.preventDefault();
      // At once, so that what is typed next already goes into the list.
      flushSync(() => setJump((open) => !open));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ready]);
  const rows = useMemo(() => {
    let looks: ReturnType<typeof readLooks> = {};
    try {
      looks = readLooks(localStorage.getItem(LAST_LOOK_KEY));
    } catch {
      // Without storage nothing is marked as new.
    }
    return ordered.map(({ id, name }) => {
      const ws = hub ? undefined : world.workstreams.find((w) => w.id === id);
      return ws
        ? streamRow(ws, world, snapshot?.rootFindings?.[id] ?? null, id === current?.id && section === "workstreams" ? null : looks[id]?.seen ?? null)
        : hubRow(id, name, snapshot?.peerEdgeCounts?.[id]?.held ?? 0);
    });
  }, [snapshot, world, order, current?.id, created, section]);

  /** What waits for the user in no project of the list. */
  const elsewhere = hub ? localNeeds(world) : strayNeeds(world);

  const go = (id: string) => {
    // What came in until this moment has been seen.
    if (current && section === "workstreams") recordLook(current.id, Date.now());
    setCurrentId(id);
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

  const toSection = (next: Section) => {
    onSection(next);
    frame.closeDrawer();
  };
  const railWith = (home: Home) => (
    <Rail
      section={section}
      home={home}
      alert={providerAlert(snapshot)}
      waiting={rows.reduce((n, r) => n + r.needs, elsewhere.length)}
      onSection={toSection}
    />
  );
  const placeAt = (wsId: string, ideaId: string | null) => {
    setLeftAt((prev) => ({ ...prev, [wsId]: ideaId }));
    if (ideaId !== null) setLastIdea((prev) => ({ ...prev, [wsId]: ideaId }));
  };
  const onPlace = (wsId: string, ideaId: string | null) => {
    if (wsId !== current?.id) go(wsId);
    placeAt(wsId, ideaId);
    setTurn(turn + 1);
    onSection("workstreams");
    frame.closeDrawer();
  };
  /** For every page but that of a workstream, which knows what it shows. */
  const rail = railWith(current ? {
    label: `Go to Main of ${current.name}`,
    onGo: () => {
      setTalkFirst(true);
      onPlace(current.id, null);
    },
  } : {
    label: "Go to Projects",
    onGo: () => {
      onSection("workstreams");
      frame.closeDrawer();
    },
  });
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
  const onDraft = (place: string, text: Change<string>) => setDrafts((prev) => ({ ...prev, [place]: typeof text === "string" ? text : text(prev[place] ?? "") }));
  const onMentions = (place: string, change: (now: readonly Mention[]) => readonly Mention[]) => setMentions((prev) => ({ ...prev, [place]: change(prev[place] ?? []) }));
  const signIns = authLines(snapshot.usage).map((l) => l.text);
  const common = { frame, rail, banner, snapshot, world, flash, onPlace };
  const page = () => {
    if (section === "search") return <SearchPage {...common} streamEpoch={streamEpoch} drafts={drafts} onDraft={onDraft} />;
    if (section === "sessions") return <SessionsPage {...common} notices={notices} noticeOpen={noticeOpen} onTimeline={() => toSection("timeline")} />;
    if (section === "timeline") return <TimelinePage {...common} onBack={() => toSection("sessions")} />;
    if (section !== "workstreams") return plain(<div className="ov-section">{children}</div>);
    if (!current) {
      return plain(
        <div className="ov-first">
          <h1>Start a project</h1>
          <p>A project holds one research question: its persistent agents, the workers that help them and what they find.</p>
          {create && <NameForm label="Project name" action="Create" onSave={create} onClose={() => {}} />}
          <NeedDock needs={elsewhere} notices={signIns} act={openOnly(flash)} inIdea={false} room={3} />
        </div>,
      );
    }
    const props = {
      frame, rail: railWith, world, banner, flash, talkFirst,
      onTalkFirst: () => setTalkFirst(false),
      notices: signIns,
      tabs: {
        rows,
        currentId: current.id,
        width: frame.width - RAIL_WIDTH,
        onStream: go,
        onCreate: create,
        onOrder: (ids: string[]) => setOrder(JSON.stringify(ids)),
        onJump: () => setJump(true),
      },
      startAt: leftAt[current.id] ?? null,
      lastIdea: lastIdea[current.id] ?? null,
      onPlaceChange: (ideaId: string | null) => placeAt(current.id, ideaId),
    };
    const ws = hub ? undefined : world.workstreams.find((w) => w.id === current.id);
    return ws ? (
      <WorkstreamPage
        key={`${ws.id}:${turn}`}
        {...props}
        ws={ws}
        snapshot={snapshot}
        drafts={drafts}
        onDraft={onDraft}
        mentions={mentions}
        onMentions={onMentions}
        renderOpen={renderOpen}
      />
    ) : (
      <HubPage key={`${current.id}:${turn}`} {...props} stream={current} snapshot={snapshot} onIdeas={onHubIdeas} />
    );
  };

  const ideasOf = (id: string) => (hub ? hubIdeas[id] ?? NONE : world.ideas.filter((i) => i.workstreamId === id));
  const jumpGroups = (): JumpGroup[] => {
    const own = [...rows].sort((a, b) => Number(b.id === current?.id) - Number(a.id === current?.id));
    return [
      { title: "Projects", rows: rows.map((r) => ({ key: r.id, label: r.name, mark: r.mark, note: r.note, onPick: () => {
        if (r.id !== current?.id) go(r.id);
        onSection("workstreams");
      } })) },
      ...own.map((r) => ({ title: `Agents in ${r.name}`, rows: ideaRows(ideasOf(r.id)).map(({ idea }) => {
        const mark = ideaGlyph(idea, world);
        const note = idea.pending === "new" ? "Proposed, needs you" : mark === "need" ? "Needs you" : mark === "work" ? "Working" : mark === "reply" ? "New reply" : idea.status === "done" ? "Done" : idea.status === "dropped" ? "Dropped" : "";
        return { key: idea.id, label: idea.name, mark, note, onPick: () => onPlace(r.id, idea.id) };
      }) })),
    ];
  };
  return (
    <>
      {page()}
      {jump && <Jump label="Jump to a project or agent" placeholder="Project or agent" groups={jumpGroups()} idle={jumpGroups().slice(0, 1)} onClose={() => setJump(false)} />}
    </>
  );
}
