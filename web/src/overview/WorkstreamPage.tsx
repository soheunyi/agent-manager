// One workstream that lives on this computer: the map to move around in, and the conversation of the place you are in.

import { useMemo, useState, type ReactNode } from "react";
import { listEligibleRouterDestinations } from "../../../shared/router.ts";
import type { AgentView, IdeaView, Snapshot, WorkstreamView } from "../../../shared/types.ts";
import { continueHeldPeerRow, createIdea, deleteWorkstream, getMainHandoff, openAgent, patchWorkstream, removeWorkstreamThread, resolveIdea } from "../api.ts";
import { EdgeActivity } from "../EdgeActivity.tsx";
import { ExperimentLogs } from "../ExperimentLogs.tsx";
import { chatOf, confirmReject, IdeaInspector, IdeaMap, type IdeaMapProps, type OverviewCard } from "../IdeaMap.tsx";
import { Timeline } from "../Timeline.tsx";
import { useStored } from "../useStored.ts";
import { Activity } from "./Activity.tsx";
import { ChatPane } from "./ChatPane.tsx";
import { columnOf, RAIL_WIDTH, TALK_ROOMY_MIN, type View } from "./columns.ts";
import { GlyphMark, IconButton, MenuButton, ToolButton, ToolGroup, type MenuItem } from "./controls.tsx";
import { Divider } from "./Divider.tsx";
import { Findings, useFindings } from "./Findings.tsx";
import { FrameView, Sheet, SideToggle, type Frame } from "./Frame.tsx";
import { MessageBox } from "./MessageBox.tsx";
import { activeRows, agentGlyph, chatState, ideaGlyph, ideaLine, kindName, latestFindings, needsOf, newFindingsLine, strayNeeds, type ActiveRow, type Need, type World } from "./model.ts";
import { NameForm, Sidebar, StreamList, type StreamRow } from "./Sidebar.tsx";
import { NeedDock, type NeedActions } from "./SidePanel.tsx";
import { useLook } from "./useLook.ts";
import { useMessages } from "./useMessages.ts";

export type Flash = (text: string, bad?: boolean) => void;

/** What every workstream page gets from the shell. */
export interface PageProps {
  frame: Frame;
  rail: ReactNode;
  world: World;
  /** Problems that belong to no workstream, such as a failed sign-in. */
  notices: string[];
  banner: ReactNode;
  streams: StreamRow[];
  onStream: (id: string) => void;
  onCreate: ((name: string) => Promise<unknown>) | null;
  onPrevious: () => void;
  flash: Flash;
}

const isView = (v: unknown): v is View => v === "split" || v === "list" || v === "map";
/** 0 stands for the first width. */
const isWidth = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

type Tab = "chat" | "findings" | "logs" | "details";
interface Place {
  id: string;
  tab?: Tab;
}
type SheetName = "activity" | "logs" | "timeline" | "details";

const RUNNING_SHOWN = 2;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function WorkstreamPage({ ws, snapshot, drafts, onDraft, renderOpen, ...page }: PageProps & {
  ws: WorkstreamView;
  snapshot: Snapshot;
  /** Unsent text by place: a workstream's Main or an Idea. */
  drafts: Readonly<Record<string, string>>;
  onDraft: (place: string, text: string) => void;
  renderOpen: (agent: AgentView) => ReactNode;
}) {
  const { frame, world, flash } = page;
  const { now, agents, places } = world;
  const look = useLook(ws.id);
  const [stored, setView] = useStored<View>("am-overview-view", "split", isView);
  const view: View = stored === "split" && !frame.split ? "list" : stored;
  const widths = {
    split: useStored<number>("am-overview-map-width", 0, isWidth),
    list: useStored<number>("am-overview-list-width", 0, isWidth),
    map: useStored<number>("am-overview-talk-width", 0, isWidth),
  };
  const [wish, setWish] = widths[view];
  // On a narrow page one column takes it all, and there is nothing to size.
  const column = frame.narrow || (view === "map" && !frame.split) ? null : columnOf(view, frame.width, wish || null);
  const talkWidth = !column ? frame.width : view === "map" ? column.width : frame.width - RAIL_WIDTH - column.width;
  const tight = !frame.narrow && talkWidth < TALK_ROOMY_MIN;
  const [place, setPlace] = useState<Place | null>(null);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [exchange, setExchange] = useState<{ edge: string | null } | null>(null);
  const [renaming, setRenaming] = useState(false);

  const ideas = useMemo(() => world.ideas.filter((i) => i.workstreamId === ws.id), [world.ideas, ws.id]);
  const idea = ideas.find((i) => i.id === place?.id) ?? null;
  const main = chatOf(null, ws, agents);
  const chat = idea ? chatOf(idea.id, ws, agents) : main;
  const members = useMemo(() => places.members(ws.id), [places, ws.id]);

  const needs = [...needsOf(ws, world), ...strayNeeds(world)];
  const rows = activeRows(ws, world);
  const running = rows.filter((r) => r.glyph === "work");
  const cards = new Map<string, OverviewCard>(
    ideas.map((i) => [i.id, { glyph: ideaGlyph(i, world), line: ideaLine(i, agents, ws.mainId, now) }]),
  );
  const found = latestFindings(ideas, snapshot.rootFindings?.[ws.id] ?? null);
  const targets = useMemo(
    () => listEligibleRouterDestinations(agents, world.workstreams, world.ideas, ws.id),
    [agents, world.workstreams, world.ideas, ws.id],
  );
  const log = useMessages(chat?.id ? [chat.id] : [], `${chat?.queued ?? 0}`);
  const nameOf = (id: string): string => {
    if (id === "user") return "You";
    if (id === ws.mainId) return "Main";
    const agent = agents.find((a) => a.id === id);
    const own = agent && ["idea", "worker"].includes(places.of(agent).kind) ? ideas.find((i) => i.id === agent.ideaId) : undefined;
    return own?.name ?? agent?.title ?? "An agent that left";
  };

  const go = (id: string | null, tab?: Tab) => {
    setPlace(id === null || id === ws.id ? null : { id, tab });
    setSheet(null);
    frame.closeDrawer();
    // Without room for both, choosing a place on the map means going there.
    if (view === "map" && !frame.split) setView("list");
  };
  const open = (id: string) => {
    openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(errorText(err), true));
  };
  const attempt = (work: Promise<unknown>, ok: string) =>
    work.then(() => {
      flash(ok);
      return true;
    }, (err: unknown) => {
      flash(errorText(err), true);
      return false;
    });
  const act: NeedActions = {
    open,
    selectIdea: (id) => go(id, "details"),
    resolve: async ({ idea }, accept) => {
      if (!accept && !confirmReject(idea)) return false;
      return attempt(resolveIdea(idea.id, accept, idea.pending ?? undefined), `${accept ? "Accepted" : "Rejected"}: ${idea.name}`);
    },
    proceed: ({ held }) => attempt(continueHeldPeerRow(held), "They can carry on"),
    review: ({ held }) => setExchange({ edge: held.edgeKey }),
  };
  const copyHandoff = async () => {
    try {
      const { handoff } = await getMainHandoff(ws.id);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(handoff);
        flash("Copied. Paste it into a new chat, then choose that chat as Main.");
      } else window.prompt("Copy the Main handoff:", handoff);
    } catch (err) {
      flash(errorText(err), true);
    }
  };
  const remove = () => {
    const threads = ws.threadIds.length;
    const ok = window.confirm(
      `Delete the workstream "${ws.name}"?\n\nIts idea map (${ideas.length} idea${ideas.length === 1 ? "" : "s"}, with their findings, reasons and plans) is deleted. ` +
        `Its ${threads} chat${threads === 1 ? " stays and moves" : "s stay and move"} to "Not linked"; no agent is stopped. This cannot be undone.`,
    );
    if (ok) void attempt(deleteWorkstream(ws.id), `Deleted: ${ws.name}`);
  };

  const streamMenu = (rename: () => void): MenuItem[] => [
    { label: "Rename", onSelect: rename },
    { label: main ? "Change the Main chat" : "Choose the Main chat", onSelect: () => setSheet("details") },
    { label: "Delete workstream", danger: true, onSelect: remove },
  ];
  const rename = (name: string) => patchWorkstream(ws.id, { name });
  const mapProps: Omit<IdeaMapProps, "overview"> = {
    ws, ideas, members, now, flash, renderOpen,
    ideaLinks: snapshot.ideaLinks ?? [],
    rootFinding: snapshot.rootFindings?.[ws.id] ?? null,
    allAgents: agents,
    workstreams: world.workstreams,
    triage: world.triage,
  };

  const map = view !== "list" && (
    <section className={`ov-map-pane is-${view}`} style={view === "split" ? { width: column?.width } : undefined} aria-label="Idea map">
      <IdeaMap
        {...mapProps}
        selectedNodeId={idea?.id ?? ws.id}
        // A click beside the cards, or on the open one, leaves you where you are.
        onSelectNode={(id) => id !== null && go(id)}
        overview={{
          cards,
          inspectorHost: null,
          expanded: view === "map",
          onExpandedChange: (full) => setView(full ? "map" : "split"),
          lead: frame.narrow && <SideToggle frame={frame} />,
          column: {
            title: renaming
              ? <NameForm label="Workstream name" initial={ws.name} action="Rename" onSave={rename} onClose={() => setRenaming(false)} />
              : (
                <div className="ov-map-title">
                  <h1 title={ws.name}>{ws.name}</h1>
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
      width={column?.width}
      name={ws.name}
      note={null}
      menu={streamMenu}
      onRename={rename}
      ideas={ideas}
      ideaMark={(i: IdeaView) => cards.get(i.id)?.glyph ?? null}
      selectedIdeaId={idea?.id ?? null}
      pages={[
        { label: "Main", current: idea === null && (view !== "map" || frame.split), onSelect: () => go(null) },
        ...(frame.narrow ? [{ label: "Idea map", current: view === "map", onSelect: () => {
          setView("map");
          frame.closeDrawer();
        } }] : []),
        { label: "Activity", current: false, onSelect: () => {
          setSheet("activity");
          frame.closeDrawer();
        } },
      ]}
      streams={page.streams}
      onHub={false}
      onSelectIdea={(id) => go(id)}
      onAddIdea={(name) => createIdea(ws.id, name)}
      onStream={page.onStream}
      onCreate={page.onCreate}
    />
  );

  const here = idea?.id ?? ws.id;
  const conversation = chat && (
    <ChatPane
      key={chat.key}
      agent={chat}
      chat={idea ? kindName(chat) : "Main"}
      isMain={idea === null}
      working={agentGlyph(chat, world) === "work"}
      triage={world.triage}
      logs={log.logs}
      nameOf={nameOf}
      news={idea ? null : newFindingsLine(found, look.since)}
      since={look.since}
      now={now}
      onFindings={() => setSheet("activity")}
      onOpen={() => open(chat.id)}
    />
  );
  const ofIdea = (n: Need) => (n.kind === "held" ? [n.held.fromIdeaId, n.held.toIdeaId].includes(here) : n.idea?.id === here);
  const foot = (
    <div className="ov-foot">
      <NeedDock key={here} needs={idea ? needs.filter(ofIdea) : needs} notices={idea ? [] : page.notices} now={now} act={act} inIdea={idea !== null} room={frame.narrow ? 1 : 3} />
      <Running rows={idea ? running.filter((r) => r.idea?.id === idea.id) : running} onIdea={idea ? null : go} onAll={() => setSheet("activity")} />
      <MessageBox
        targets={targets}
        selectedIdeaId={idea?.id ?? null}
        chatId={chat?.id}
        draft={drafts[here] ?? ""}
        onDraft={(text) => onDraft(here, text)}
        onSent={log.reload}
      />
    </div>
  );
  const openLabel = chat && (chat.herdr ? "Go to pane" : `Open in ${kindName(chat)}`);
  /** Beside the state of the chat, in Main and in an Idea alike. */
  const openLink = chat && (
    <button type="button" className="ov-link" aria-label={openLabel!} onClick={() => open(chat.id)}>{frame.narrow && !idea ? "Open" : openLabel}</button>
  );
  const showMap = view === "list" && (
    <ToolGroup><ToolButton onClick={() => setView(frame.split ? "split" : "map")}>Show map</ToolButton></ToolGroup>
  );
  const menu = (
    <MenuButton icon="more" label="More" groups={[
      [
        ...(chat ? [{ label: openLabel!, onSelect: () => open(chat.id) }] : []),
        ...(idea ? [] : [{ label: main ? "Change the Main chat" : "Choose the Main chat", onSelect: () => setSheet("details") }]),
        ...(frame.narrow || idea ? [{ label: "Activity", onSelect: () => setSheet("activity") }] : []),
      ],
      [
        { label: "Experiment logs", onSelect: () => setSheet("logs") },
        { label: "Timeline", onSelect: () => setSheet("timeline") },
        { label: "Messages between Ideas", onSelect: () => setExchange({ edge: null }) },
        { label: "Copy Main handoff", onSelect: () => void copyHandoff() },
      ],
      [{ label: "Previous layout", onSelect: page.onPrevious }],
    ]} />
  );
  const talk = (view !== "map" || frame.split) && (
    <main className={`ov-talk ${view === "map" && column ? "is-sized" : ""} ${tight ? "is-tight" : ""}`} style={view === "map" ? { width: column?.width } : undefined}>
      {page.banner}
      <header className="ov-bar">
        {frame.narrow && <SideToggle frame={frame} />}
        {idea ? (
          <>
            <ToolGroup><ToolButton icon="back" onClick={() => go(null)}>Main</ToolButton></ToolGroup>
            <div className="ov-bar-title"><span>{ideas.find((i) => i.id === idea.parentId)?.name}</span></div>
          </>
        ) : (
          <div className="ov-bar-title is-line">
            <h1>Main</h1>
            <span>{main ? chatState(main, world) : "No chat yet"}</span>
            {openLink}
          </div>
        )}
        {showMap}
        <ToolGroup>
          {!frame.narrow && !idea && <ToolButton onClick={() => setSheet("activity")}>Activity</ToolButton>}
          {menu}
        </ToolGroup>
      </header>
      {idea ? (
        <IdeaPlace key={idea.id} idea={idea} ws={ws} ideas={ideas} chat={chat} state={chat ? chatState(chat, world) : null} openLink={openLink} request={place}
          nameOf={nameOf} now={now} flash={flash} conversation={conversation} details={<IdeaInspector {...mapProps} nodeId={idea.id} />} />
      ) : conversation ?? (
        <div className="ov-chat-wrap">
          <div className="ov-chat">
            <div className="ov-chat-col ov-nochat">
              <h2>Choose the Main chat</h2>
              <p>Main is the chat you talk to about this whole workstream. Start one in Claude, Codex or Antigravity, then choose it here.</p>
              <div className="ov-inspector is-main-only"><IdeaInspector {...mapProps} nodeId={ws.id} /></div>
            </div>
          </div>
        </div>
      )}
      {foot}
    </main>
  );

  return (
    <FrameView
      // The map is a column here, never something to fold away; on a phone the list lives in the drawer.
      frame={frame.narrow ? frame : { ...frame, sideOpen: true }}
      rail={page.rail}
      side={frame.narrow ? list : map || list}
      panel={null}
      onClosePanel={() => {}}
    >
      {frame.narrow && map}
      {column && (
        <Divider
          key={view}
          label={view === "map" ? "Width of the conversation" : view === "split" ? "Width of the map" : "Width of the list"}
          column={column}
          side={view === "map" ? "right" : "left"}
          onWidth={(width) => setWish(width ?? 0)}
        />
      )}
      {talk}
      {sheet === "activity" && (
        <Sheet title="Activity" onClose={() => setSheet(null)}>
          <Activity ws={ws} rows={rows} findings={found} lost={(snapshot.followedUnavailable ?? []).filter((a) => ws.threadIds.includes(a.id))} targets={targets}
            nameOf={nameOf} now={now} onOpen={open} onSelectIdea={go} onFindings={(id) => (id ? go(id, "findings") : setSheet("details"))}
            onRemove={(a) => void attempt(removeWorkstreamThread(ws.id, a.id), `Removed: ${a.title || "Untitled chat"}`)} />
        </Sheet>
      )}
      {sheet === "details" && (
        <Sheet title="Main and findings of this workstream" onClose={() => setSheet(null)}>
          <div className="ov-inspector"><IdeaInspector {...mapProps} nodeId={ws.id} /></div>
        </Sheet>
      )}
      {sheet === "logs" && <Sheet title="Experiment logs" onClose={() => setSheet(null)}><ExperimentLogs ws={ws} ideas={ideas} flash={flash} /></Sheet>}
      {sheet === "timeline" && (
        <Sheet title="Timeline, last 24 hours" onClose={() => setSheet(null)}>
          <Timeline agents={members} hours={24} workstreams={world.workstreams} ideas={ideas} />
        </Sheet>
      )}
      {exchange && (
        <Sheet title="Messages between Ideas" onClose={() => setExchange(null)}>
          <EdgeActivity
            ws={ws}
            initialEdgeKey={exchange.edge}
            allAgents={agents}
            now={now}
            refreshKey={JSON.stringify([snapshot.peerEdgeCounts?.[ws.id], needs.filter((n) => n.kind === "held").map((n) => n.id)])}
            flash={flash}
            onClose={() => setExchange(null)}
          />
        </Sheet>
      )}
    </FrameView>
  );
}

/** Work under way, in one line, so that it never holds up the conversation. */
function Running({ rows, onIdea, onAll }: { rows: ActiveRow[]; onIdea: ((ideaId: string) => void) | null; onAll: () => void }) {
  if (rows.length === 0) return null;
  const more = rows.length - RUNNING_SHOWN;
  return (
    <div className="ov-running" role="group" aria-label="Working now">
      {rows.slice(0, RUNNING_SHOWN).map(({ agent, idea, task, state }) => (
        <button key={agent.key} type="button" title={idea ? `${task}, for ${idea.name}` : task} onClick={() => (idea && onIdea ? onIdea(idea.id) : onAll())}>
          <GlyphMark glyph="work" />
          <span>{task}</span>
          <small>{state}</small>
        </button>
      ))}
      {more > 0 && <button type="button" className="is-more" onClick={onAll}>{more} more</button>}
    </div>
  );
}

/** Inside an Idea: its conversation, with its findings, logs and settings beside it. */
function IdeaPlace({ idea, ws, ideas, chat, state, openLink, request, nameOf, now, flash, conversation, details }: {
  idea: IdeaView;
  ws: WorkstreamView;
  ideas: IdeaView[];
  chat: AgentView | null;
  state: string | null;
  openLink: ReactNode;
  /** How the user came here. A way in can ask for a tab, and asking again opens it again. */
  request: Place | null;
  nameOf: (id: string) => string;
  now: number;
  flash: Flash;
  conversation: ReactNode;
  details: ReactNode;
}) {
  const [picked, setPicked] = useState<{ tab: Tab; from: Place | null } | null>(null);
  const tab: Tab = picked && picked.from === request ? picked.tab : request?.tab ?? (chat ? "chat" : "details");
  const found = useFindings(idea);
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "chat", label: "Conversation" },
    { id: "findings", label: "Findings", count: found.rows?.length },
    { id: "logs", label: "Logs" },
    { id: "details", label: "Details" },
  ];
  return (
    <>
      <div className="ov-idea-head">
        <h1>{idea.name}</h1>
        {idea.description && <p>{idea.description}</p>}
        <div>
          <div className="ov-tabs" role="tablist" aria-label="Parts of this Idea">
            {tabs.map(({ id, label, count }) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setPicked({ tab: id, from: request })}>
                {label}{count ? <span>{count}</span> : null}
              </button>
            ))}
          </div>
          {state && <span className="ov-idea-chat ov-quiet">{state}{openLink}</span>}
        </div>
      </div>
      {tab === "chat" && (conversation ?? (
        <div className="ov-chat-wrap"><div className="ov-chat"><div className="ov-chat-col">
          <p className="ov-quiet">No chat is linked to this Idea yet. You can link one under Details. Until then, a message goes to Main.</p>
        </div></div></div>
      ))}
      {tab !== "chat" && (
        <div className="ov-chat" tabIndex={0} role="tabpanel" aria-label={tabs.find((t) => t.id === tab)!.label}>
          <div className="ov-chat-col">
            {tab === "findings" && <Findings {...found} nameOf={nameOf} now={now} />}
            {tab === "logs" && <div className="ov-logs"><ExperimentLogs ws={ws} ideas={ideas} flash={flash} onlyIdeaId={idea.id} /></div>}
            {tab === "details" && <div className="ov-inspector is-details">{details}</div>}
          </div>
        </div>
      )}
    </>
  );
}
