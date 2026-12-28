// The same page for a workstream on the home hub. The hub carries its map, findings and proposals, and no conversation, so what was found stands in that place.

import { useCallback, useEffect, useRef, useState } from "react";
import type { HubMapView, MapEdit } from "../../../shared/hubMap.ts";
import type { Snapshot } from "../../../shared/types.ts";
import { continueHeldPeerRow, loadHubMap, openAgent } from "../api.ts";
import { EdgeActivity } from "../EdgeActivity.tsx";
import { Inspector } from "../HubMap.tsx";
import { confirmReject, IdeaMap, type OverviewCard } from "../IdeaMap.tsx";
import { LogItem } from "./Activity.tsx";
import { decisionRows, logDays, lookRow, type LogRow } from "./activityLog.ts";
import { GlyphMark, IconButton, MenuButton, PushButton, ToolButton, ToolGroup } from "./controls.tsx";
import { Divider } from "./Divider.tsx";
import { Findings } from "./Findings.tsx";
import { FrameView, Sheet, SideToggle } from "./Frame.tsx";
import { decisions, ideaGlyph, ideaLine, since, strayNeeds, type Need } from "./model.ts";
import { Proposal } from "./Proposal.tsx";
import { NameForm, Sidebar, StreamList } from "./Sidebar.tsx";
import { NeedDock, type NeedActions } from "./NeedDock.tsx";
import { useColumns } from "./useColumns.ts";
import { useLook } from "./useLook.ts";
import type { PageProps } from "./WorkstreamPage.tsx";

const REFRESH_MS = 60_000;

type Tab = "findings" | "details";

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
  const [place, setPlace] = useState<{ id: string; tab: Tab } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const { view, setView, column, tight, setWidth } = useColumns(frame);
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
  const editing = place?.tab === "details";
  useEffect(() => {
    void load();
    return () => {
      turn.current++;
    };
  }, [load]);
  // The details can hold unsaved text, so the map is not replaced under it.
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
  const idea = ideas.find((i) => i.id === place?.id) ?? null;
  const tab = place?.tab ?? "findings";
  const held = world.held.filter((h) => h.workstreamId === stream.id);
  const needs = [...decisions(stream.id, ideas, held), ...strayNeeds(world)];
  const findings = map?.findings ?? [];
  const cards = new Map<string, OverviewCard>(
    ideas.map((i) => [i.id, { glyph: ideaGlyph(i, world), line: ideaLine(i, [], map?.ws.mainId ?? null, now) }]),
  );
  const name = map?.ws.name ?? stream.name;
  /** The hub names a finding's author by an ID that this computer cannot look up. */
  const nameOf = (id: string) => (id === "user" ? "You" : id === map?.ws.mainId ? "Main" : "An agent");
  const record: LogRow[] = [
    ...findings.map((f, n): LogRow => ({
      key: `finding:${n}`, kind: "finding", who: ideas.find((i) => i.id === f.node)?.name ?? "Main", text: `Finding: ${f.text}`, at: f.at,
      ideaId: f.node === stream.id ? null : f.node, state: null,
    })),
    ...decisionRows(needs, nameOf),
    ...lookRow(look.since),
  ];

  const go = (id: string | null, next: Tab = "findings") => {
    setPlace(id === null || (id === stream.id && next === "findings") ? null : { id, tab: next });
    frame.closeDrawer();
    if (view === "map" && !frame.split) setView("list");
  };
  const act: NeedActions = {
    open: (id) => {
      openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
    },
    selectIdea: go,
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

  const rename = async (next: string) => {
    if (!(await save({ op: "rename", node: stream.id, name: next }))) throw new Error("Not renamed.");
  };
  const streamMenu = (start: () => void) => (map ? [
    { label: "Rename", onSelect: start },
    { label: "Edit Main and its findings", onSelect: () => go(stream.id, "details") },
  ] : []);
  const mapPane = view !== "list" && map && (
    <section className={`ov-map-pane is-${view}`} style={view === "split" ? { width: column?.width } : undefined} aria-label="Idea map">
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
        selectedNodeId={idea?.id ?? stream.id}
        onSelectNode={(id) => id !== null && go(id)}
        hubInspector={() => null}
        overview={{
          cards,
          inspectorHost: null,
          expanded: view === "map",
          onExpandedChange: (full) => setView(full ? "map" : "split"),
          onAdd: () => go(stream.id, "details"),
          lead: frame.narrow && <SideToggle frame={frame} />,
          column: {
            title: renaming
              ? <NameForm label="Workstream name" initial={name} action="Rename" onSave={rename} onClose={() => setRenaming(false)} />
              : (
                <div className="ov-map-title">
                  <h1 title={name}>{name}</h1>
                  <MenuButton icon="swap" label="Switch or edit workstream" groups={[
                    view === "map" ? page.streams.map((s) => ({ label: s.name, mark: <GlyphMark glyph={s.glyph} />, onSelect: () => page.onStream(s.id) })) : [],
                    streamMenu(() => setRenaming(true)),
                  ]} />
                </div>
              ),
            tools: view === "split" && <IconButton icon="sessions" label="Show the map as a list" onClick={() => setView("list")} />,
          },
        }}
      />
      {view === "split" && <StreamList notes streams={page.streams} title="Other workstreams" onStream={page.onStream} onCreate={page.onCreate} />}
    </section>
  );
  const list = (
    <Sidebar
      width={frame.narrow ? undefined : column?.width}
      name={name}
      note="On the home hub"
      menu={streamMenu}
      onRename={rename}
      ideas={map && ideas}
      ideaMark={(i) => cards.get(i.id)?.glyph ?? null}
      selectedIdeaId={idea?.id ?? null}
      pages={[
        { label: "Main", current: place === null && (view !== "map" || frame.split), onSelect: () => go(null) },
        ...(frame.narrow ? [{ label: "Idea map", current: view === "map", onSelect: () => {
          setView("map");
          frame.closeDrawer();
        } }] : []),
      ]}
      streams={page.streams}
      onHub
      onSelectIdea={go}
      onAddIdea={map && (async (next) => {
        if (!(await save({ op: "add", node: stream.id, name: next }))) throw new Error("Not added.");
      })}
      onStream={page.onStream}
      onCreate={page.onCreate}
    />
  );
  const inspector = map && place && (
    <div className="ov-chat" tabIndex={0} role="region" aria-label="Details">
      <div className="ov-chat-col is-top"><div className="ov-inspector is-details"><div className="idea-panel"><Inspector key={place.id} map={map} node={place.id} busy={busy} save={save} /></div></div></div>
    </div>
  );
  const tabs = idea && (
    <div className="ov-idea-head">
      <h1>{idea.name}</h1>
      {idea.description && <p>{idea.description}</p>}
      <div>
        <div className="ov-tabs" role="tablist" aria-label="Parts of this Idea">
          {(["findings", "details"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => go(idea.id, t)}>{t === "findings" ? "Findings" : "Details"}</button>
          ))}
        </div>
      </div>
    </div>
  );
  const ofIdea = (n: Need) => (n.kind === "held" ? [n.held.fromIdeaId, n.held.toIdeaId].includes(idea!.id) : n.idea?.id === idea!.id);
  const talk = (view !== "map" || frame.split) && (
    <main className={`ov-talk ${view === "map" && column ? "is-sized" : ""} ${tight ? "is-tight" : ""}`} style={view === "map" ? { width: column?.width } : undefined}>
      {page.banner}
      <header className="ov-bar">
        {frame.narrow && <SideToggle frame={frame} />}
        {place ? (
          <>
            <ToolGroup><ToolButton icon="back" onClick={() => go(null)}>Main</ToolButton></ToolGroup>
            <div className="ov-bar-title"><span>{idea ? ideas.find((i) => i.id === idea.parentId)?.name : name}</span></div>
          </>
        ) : (
          <div className="ov-bar-title is-line">
            <h1>Main</h1>
            <span>{readAt === null ? "On the home hub" : `On the home hub, read ${since(now - readAt)}`}</span>
          </div>
        )}
        {view === "list" && map && <ToolGroup><ToolButton onClick={() => setView(frame.split ? "split" : "map")}>Show map</ToolButton></ToolGroup>}
        <ToolGroup>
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
      {map && idea?.pending === "new" && tab === "findings" ? (
        <Proposal idea={idea} by={idea.proposedBy ? nameOf(idea.proposedBy).replace(/^A/, "a") : null} plan={ideas.find((i) => i.id === idea.id)!.plan} now={now} onEdit={null} />
      ) : map && (
        <>
          {tabs}
          {place && tab === "details" ? inspector : (
            <div className="ov-chat" tabIndex={0} role="region" aria-label={idea ? "Findings" : "What was found"}>
              <div className={`ov-chat-col is-top ${idea ? "" : "ov-activity"}`}>
                {idea
                  ? <Findings rows={findings.filter((f) => f.node === idea.id).sort((a, b) => b.at - a.at)} failed={false} nameOf={nameOf} now={now} />
                  : (
                    <>
                      {findings.length === 0 && <p className="ov-quiet">No findings yet. The first result an agent records will stand here.</p>}
                      {logDays(record, null, now).map((day) => (
                        <section key={day.label}>
                          <h2>{day.label}</h2>
                          <ul>{day.rows.map((row) => <LogItem key={row.key} row={row} onSelectIdea={(id) => go(id)} />)}</ul>
                        </section>
                      ))}
                    </>
                  )}
              </div>
            </div>
          )}
        </>
      )}
      <div className="ov-foot">
        <NeedDock key={idea?.id ?? "main"} needs={idea ? needs.filter(ofIdea) : needs} notices={idea ? [] : page.notices} act={act} inIdea={idea !== null} room={frame.narrow ? 1 : 3} />
        <p className="ov-hub-note">This app cannot read or write to chats on the home hub yet. Talk to them where they run.</p>
      </div>
    </main>
  );

  return (
    <FrameView
      frame={frame}
      rail={page.rail}
      side={frame.narrow ? list : mapPane || list}
    >
      {frame.narrow && mapPane}
      {column && (view !== "map" || map) && <Divider key={view} view={view} column={column} onWidth={setWidth} />}
      {talk}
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
