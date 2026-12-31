// One workstream that lives on this computer: the map to move around in, and the conversation of the place you are in.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listEligibleRouterDestinations } from "../../../shared/router.ts";
import type { AgentView, IdeaView, Snapshot, WorkstreamView } from "../../../shared/types.ts";
import { approveIdeaLink, continueHeldPeerRow, connectHubChat, createIdea, deleteWorkstream, disconnectHubChat, getMainHandoff, openAgent, patchIdea, patchWorkstream, removeWorkstreamThread, resolveIdea, revokeIdeaLink } from "../api.ts";
import { EdgeActivity } from "../EdgeActivity.tsx";
import { Icon } from "../icons.tsx";
import { ExperimentLogs } from "../ExperimentLogs.tsx";
import { mayHaveLogs, useLogSources, type LogSources } from "../useLogSources.ts";
import { chatOf, confirmReject, IdeaInspector, IdeaMap, type IdeaMapProps, type OverviewCard } from "../IdeaMap.tsx";
import { linkPlaces } from "../research/linkPlaces.ts";
import { mentionOf, stateOf, withMention, type Mention } from "../research/mention.ts";
import { withNote } from "../research/notes.ts";
import { ProjectSheet } from "../research/ProjectSheet.tsx";
import { Reader, refFor } from "../research/Reader.tsx";
import { MapSwitch, ResearchMap } from "../research/ResearchMap.tsx";
import { useResearch, type Ref } from "../research/store.ts";
import { eligibleThreadCandidates } from "../threadCandidates.ts";
import { Timeline } from "../Timeline.tsx";
import { TodoMemo } from "../TodoMemo.tsx";
import type { LogKind } from "./activityLog.ts";
import { Activity, ActivityFilter, activityPlace, ROWS_SHOWN } from "./Activity.tsx";
import { ChatPane } from "./ChatPane.tsx";
import { homeLabel, homeStep, type Home } from "./home.ts";
import type { HubChatRef } from "../../../shared/hubChats.ts";
import { ConnectChat } from "./ConnectChat.tsx";
import { HubChatPlace } from "./HubChat.tsx";
import { appOf, hubChatShort } from "./hubChat.ts";
import { GlyphMark, IconButton, MenuButton, ToolButton, ToolGroup, type MenuItem } from "./controls.tsx";
import { RESEARCH_SPLIT_MIN } from "./columns.ts";
import { Divider } from "./Divider.tsx";
import { Findings, useFindings } from "./Findings.tsx";
import { FrameView, Sheet, SideToggle, type Frame } from "./Frame.tsx";
import { moveChat, undoConnect, type ChatOption } from "./ideaChat.ts";
import { Jump } from "./Jump.tsx";
import { MessageBox, type Change } from "./MessageBox.tsx";
import { activeRows, agentGlyph, chatState, ideaGlyph, ideaLine, ideaRows, kindName, latestFindings, needsOf, newFindingsLine, strayNeeds, type ActiveRow, type Need, type World } from "./model.ts";
import { Proposal } from "./Proposal.tsx";
import { FileReader } from "./Prose.tsx";
import { ScrollPane, startAtTop } from "./ScrollPane.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { StreamTabs, type StreamTabsProps } from "./StreamTabs.tsx";
import { NeedDock, type NeedActions } from "./NeedDock.tsx";
import { useColumns } from "./useColumns.ts";
import { useLook } from "./useLook.ts";
import { useMessages } from "./useMessages.ts";

export type Flash = (text: string, bad?: boolean) => void;

/** What every workstream page gets from the shell. */
export interface PageProps {
  frame: Frame;
  /** The rail, whose logo does what the page tells it to. */
  rail: (home: Home) => ReactNode;
  world: World;
  /** Problems that belong to no workstream, such as a failed sign-in. */
  notices: string[];
  banner: ReactNode;
  tabs: StreamTabsProps;
  /** The Idea to open first: where the user left this workstream, or where another page led. */
  startAt: string | null;
  /** The Idea that was open last, for the way back from Main. It can be gone. */
  lastIdea: string | null;
  /** The logo led here, so the conversation comes before the map. */
  talkFirst: boolean;
  onTalkFirst: () => void;
  onPlaceChange: (ideaId: string | null) => void;
  flash: Flash;
}

type Tab = "chat" | "findings" | "logs" | "details";
interface Place {
  id: string;
  tab?: Tab;
  /** Opened from Activity, so the way back leads there. */
  fromActivity?: boolean;
}
/** The tab last chosen in each Idea, so that a look elsewhere comes back to it. */
const lastTab = new Map<string, Tab>();
const tabPlace = (ideaId: string, tab: Tab): string => `idea:${ideaId}:${tab}`;
type SheetName = "todos" | "logs" | "newLog" | "timeline" | "details" | "project";

interface ChatUndo {
  ideaId: string;
  text: string;
  run: () => Promise<unknown>;
}

/** The last choice made here that can be taken back. */
interface Done {
  text: string;
  /** Said once it is taken back. */
  back: string;
  run: () => Promise<unknown>;
}

const RUNNING_SHOWN = 2;
const noReader = () => null;
/** Stands for the Idea that is being named on the map. */
const NEW_IDEA = "new-idea";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function WorkstreamPage({ ws, snapshot, startAt, drafts, onDraft, mentions, onMentions, renderOpen, ...page }: PageProps & {
  ws: WorkstreamView;
  snapshot: Snapshot;
  /** Unsent text by place: a workstream's Main or an Idea. */
  drafts: Readonly<Record<string, string>>;
  onDraft: (place: string, text: Change<string>) => void;
  /** Notes that go along with the unsent text of a place. */
  mentions: Readonly<Record<string, readonly Mention[]>>;
  onMentions: (place: string, change: (now: readonly Mention[]) => readonly Mention[]) => void;
  renderOpen: (agent: AgentView) => ReactNode;
}) {
  const { world, flash } = page;
  const { store, research } = useResearch(ws.id);
  /** Until the server has answered, what was here last time tells which map comes. */
  const connected = research.state === "ready" || research.state === "unavailable" || (research.state === "loading" && store.kept.known);
  const frame = connected ? { ...page.frame, split: page.frame.width >= RESEARCH_SPLIT_MIN } : page.frame;
  const { now, agents, places } = world;
  const look = useLook(ws.id);
  const { view, setView, column, tight, setWidth } = useColumns(frame, { full: false, talkFirst: page.talkFirst, onTalkFirst: page.onTalkFirst });
  /** Without room for both, the map or the conversation has the page. */
  const alone = view === "map";
  const [place, setPlace] = useState<Place | null>(startAt ? { id: startAt, tab: lastTab.get(startAt) } : null);
  const [activity, setActivity] = useState(false);
  const [filter, setFilter] = useState<LogKind | null>(null);
  const [limit, setLimit] = useState(ROWS_SHOWN);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  /** The last change to an Idea's chat, shown on the Idea where the chat ended up. */
  const [undo, setUndo] = useState<ChatUndo | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  /** The map opened over the conversation from a link in it, so the way back leads there. */
  const [came, setCame] = useState(false);
  /** The message box should take the focus: with the cursor at the end, or where the user left it. */
  const [focus, setFocus] = useState<"end" | "kept" | null>(null);
  const cursors = useRef<Record<string, readonly [number, number]>>({});
  const [exchange, setExchange] = useState<{ edge: string | null } | null>(null);

  const ideas = useMemo(() => world.ideas.filter((i) => i.workstreamId === ws.id), [world.ideas, ws.id]);
  const idea = ideas.find((i) => i.id === place?.id) ?? null;
  const logs = useLogSources(ws.id, idea?.id ?? null);
  const main = chatOf(null, ws, agents);
  const chat = idea ? chatOf(idea.id, ws, agents) : main;
  const members = useMemo(() => places.members(ws.id), [places, ws.id]);

  const needs = [...needsOf(ws, world), ...strayNeeds(world)];
  const rows = activeRows(ws, world);
  const running = rows.filter((r) => r.glyph === "work");
  const cards = new Map<string, OverviewCard>(ideas.map((i) => {
    const glyph = ideaGlyph(i, world);
    // Only where nobody is at work: an Idea that holds others together, or has workers, says enough without it.
    const hub = i.hubChat && hubChatShort(i.hubChat);
    const alone = !hub && !glyph && !i.pending && i.status !== "dropped" && !ideas.some((x) => x.parentId === i.id) && !chatOf(i.id, ws, agents);
    // The state of a chat on the hub goes before the time of a worker here. An Idea with findings has been started, also without a chat.
    // Without a line of its own, a chat that is still found here has stopped or has left this project.
    const old = chatOf(i.id, ws, agents);
    const line = (i.pending === "new" ? null : hub) ?? ideaLine(i, agents, ws.mainId, now, places)
      ?? (old?.stopped ? "Chat stopped" : old || alone || i.latestFinding ? "No chat" : null);
    return [i.id, { glyph, line, short: hub ?? (alone ? "No chat" : null) }];
  }));
  if (main) cards.set(ws.id, { glyph: agentGlyph(main, world), line: null });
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

  /** The place a message is written to, and its draft. */
  const here = idea?.id ?? ws.id;
  const go = (id: string | null, tab?: Tab) => {
    const next = id === ws.id ? null : id;
    if (next !== null && tab) startAtTop(tabPlace(next, tab));
    // Choosing the open Idea again leaves it at its tab. A tab asked for in it keeps the way back.
    if (next === null || next !== idea?.id || tab) setPlace(next === null ? null : { id: next, tab: tab ?? lastTab.get(next), fromActivity: activity || (next === idea?.id && place?.fromActivity) });
    page.onPlaceChange(next);
    setSheet(null);
    setActivity(false);
    frame.closeDrawer();
    // Choosing a place on a map that stands alone means going there.
    if (alone) setView("list");
  };
  const showRecord = (kind: LogKind | null, back = false) => {
    setPlace(null);
    page.onPlaceChange(null);
    if (!back) {
      startAtTop(activityPlace(ws.id, kind));
      setLimit(ROWS_SHOWN);
    }
    setFilter(kind);
    setActivity(true);
    frame.closeDrawer();
    if (alone) setView("list");
  };
  const showActivity = () => showRecord(null);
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
      const { pending, status, name } = idea;
      // An accepted new Idea and a rejected one have no earlier state to go back to.
      if (!accept || pending === null || pending === "new") return attempt(resolveIdea(idea.id, accept, pending ?? undefined), `${accept ? "Accepted" : "Rejected"}: ${name}`);
      try {
        await resolveIdea(idea.id, true, pending);
      } catch (err) {
        flash(errorText(err), true);
        return false;
      }
      setDone({ text: `${pending === "done" ? "Marked as done" : "Dropped"}: ${name}`, back: `Open again: ${name}`, run: () => patchIdea(idea.id, { status }) });
      return true;
    },
    proceed: ({ held }) => attempt(continueHeldPeerRow(held), "They can carry on"),
    review: ({ held }) => setExchange({ edge: held.edgeKey }),
    answerLink: ({ link, names }, accept) =>
      attempt(accept ? approveIdeaLink(link.id, link.revision) : revokeIdeaLink(link.id, link.revision), `${accept ? "Linked" : "Rejected the link between"} ${names[0]} and ${names[1]}`),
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
      `Delete the project "${ws.name}"?\n\nIts Agents map (${ideas.length} persistent agent${ideas.length === 1 ? "" : "s"}, with their findings, reasons and plans) is deleted. ` +
        `Its ${threads} chat${threads === 1 ? " stays and moves" : "s stay and move"} to "Not linked"; nothing that runs is stopped. This cannot be undone.`,
    );
    if (ok) void attempt(deleteWorkstream(ws.id), `Deleted: ${ws.name}`);
  };

  const streamMenu = (rename: () => void): MenuItem[][] => [
    [
      { label: "Rename", onSelect: rename },
      { label: main ? "Change the Main chat" : "Choose the Main chat", onSelect: () => setSheet("details") },
      // Without any log the pages do not mention logs, so the first one is added here.
      ...(mayHaveLogs(logs.sources) ? [] : [{ label: "Add experiment log…", onSelect: () => {
        frame.closeDrawer();
        setSheet("newLog");
      } }]),
    ],
    [{ label: "Delete project…", danger: true, onSelect: remove }],
  ];
  const rename = (name: string) => patchWorkstream(ws.id, { name });
  /** A new Idea goes under the open one. One that is only proposed or already closed cannot take it. */
  const under = idea && !idea.pending && idea.status !== "done" && idea.status !== "dropped" ? idea.id : ws.id;
  const addIdea = async (parent: string, name: string, enter: boolean) => {
    const { id } = await createIdea(parent, name);
    setNaming(null);
    if (enter) go(id);
    else flash(`Added: ${name}`);
  };
  const drawn = naming === null ? ideas : [...ideas, {
    id: NEW_IDEA, workstreamId: ws.id, parentId: naming === ws.id ? null : naming, name: "New agent", description: "", status: "open" as const, pending: null,
    latestFinding: null, rationale: null, pendingReason: null, proposedBy: null, proposedAt: null, hasPlan: false,
  }];
  const mapProps: Omit<IdeaMapProps, "overview"> = {
    ws, ideas, members, now, flash, renderOpen,
    ideaLinks: snapshot.ideaLinks ?? [],
    rootFinding: snapshot.rootFindings?.[ws.id] ?? null,
    allAgents: agents,
    workstreams: world.workstreams,
    triage: world.triage,
  };

  /** The research project keeps both maps in place while something else has the page, so neither loses its view. */
  const covered = view === "list";
  const reading = research.reading.length > 0;
  const onResearch = connected && research.mode === "research";
  const away = covered || !onResearch || reading;
  const openMap = () => setView(frame.split ? "split" : "map");
  const toTalk = () => {
    setCame(false);
    setView(frame.split ? "split" : "list");
  };
  useEffect(() => {
    if (covered) setCame(false);
  }, [covered]);
  const read = (ref: Ref) => {
    if (covered) {
      setCame(true);
      openMap();
    }
    store.read(ref);
  };
  const readLatest = useRef(read);
  readLatest.current = read;
  const agentsNow = useRef(agents);
  agentsNow.current = agents;
  /** A file that a chat names opens beside the conversation when it belongs to the project. */
  const readFile = useCallback((path: string, by: string | null) => {
    const root = research.root;
    // A path without a folder starts where the chat works, and that must be this project.
    if (!root || (!/^[/~]/.test(path) && !agentsNow.current.find((a) => a.id === by)?.projects.includes(root))) return null;
    const ref = refFor(store.get(), "", path);
    return ref && (() => readLatest.current(ref));
  }, [store, research.state, research.root, research.records]);
  const mapLead = frame.narrow && (came
    ? <ToolGroup><IconButton icon="back" label="Back to the conversation" onClick={toTalk} /></ToolGroup>
    : <SideToggle frame={frame} />);

  const map = (connected || !covered) && (
    <section className={`ov-map-pane is-${view} ${connected && covered ? "is-away" : ""}`} inert={connected && covered} style={view === "split" ? { width: column?.width } : undefined} aria-label={connected ? "Map" : "Agents map"}>
      {connected && (
        <div className="rs-layer" inert={!onResearch || reading}>
          <ResearchMap key={research.root ?? ""} store={store} research={research} places={linkPlaces(ws.id, ideas)}
            lead={mapLead} expanded={alone} onExpanded={toTalk} hidden={away} flash={flash}
            onProject={() => setSheet("project")}
            onCarry={(note) => {
              onDraft(here, withNote(drafts[here] ?? "", note));
              if (activity) go(here);
              if (alone) toTalk();
              setFocus("end");
            }}
            onMention={(note) => {
              if (!research.root) return;
              const added = mentionOf(note, research.root);
              onMentions(here, (now) => withMention(now, added));
              if (activity) go(here);
              if (alone) toTalk();
              setFocus("kept");
            }} />
        </div>
      )}
      <div className="rs-layer" inert={connected && (onResearch || reading)}>
      <IdeaMap
        {...mapProps}
        ideas={drawn}
        // Activity stands for the whole workstream, so no card is open and every card leads somewhere.
        selectedNodeId={activity ? null : idea?.id ?? ws.id}
        onSelectNode={(id) => go(id)}
        overview={{
          cards,
          expanded: alone,
          // Escape reaches this map even while something else covers it.
          onExpandedChange: (full) => (full || onResearch || (connected && (reading || covered)) ? undefined : toTalk()),
          onAdd: () => setNaming(under),
          naming: naming === null ? null : {
            id: NEW_IDEA,
            onSave: (name, done) => addIdea(naming, name, done === "enter").catch((err: unknown) => flash(errorText(err), true)),
            onCancel: () => setNaming(null),
          },
          lead: mapLead,
          column: {
            // The tabs name the workstream, except on a phone.
            title: connected ? <div className="ov-map-title"><MapSwitch mode={research.mode} onMode={(mode) => store.setMode(mode)} /></div>
              : (
                <>
                  {frame.narrow && <div className="ov-map-title"><h1 title={ws.name}>{ws.name}</h1></div>}
                  {research.state === "off" && <div className="rs-connect"><ToolGroup><ToolButton onClick={() => setSheet("project")}>Connect project folder</ToolButton></ToolGroup></div>}
                </>
              ),
            tools: alone
              ? <IconButton icon="chat" label="Show the conversation" onClick={toTalk} />
              : view === "split" && <IconButton icon="sessions" label="Show the map as a list" onClick={() => setView("list")} />,
            fixed: true,
          },
        }}
      />
      </div>
      {connected && reading && (
        <Reader ws={ws.id} store={store} research={research} now={now} placeName={(id) => (id === ws.id ? "Main" : ideas.find((i) => i.id === id)?.name ?? null)}
          leaveLabel={came && !frame.split ? (idea ? "Conversation" : "Main") : "Map"}
          onLeave={() => {
            store.set({ reading: [] });
            if (came && !frame.split) toTalk();
          }} />
      )}
    </section>
  );
  const list = (
    <Sidebar
      width={column?.width}
      phone={frame.narrow ? { tabs: page.tabs, menu: streamMenu, onRename: rename } : null}
      ideas={ideas}
      ideaMark={(i: IdeaView) => cards.get(i.id)?.glyph ?? null}
      selectedIdeaId={idea?.id ?? null}
      pages={[
        { label: "Main", mark: main && agentGlyph(main, world), current: idea === null && !activity && !alone, onSelect: () => go(null) },
        ...(frame.narrow ? [{ label: connected ? "Map" : "Agents map", current: view === "map", onSelect: () => {
          setView("map");
          frame.closeDrawer();
        } }] : []),
        { label: "Activity", current: activity && !alone, onSelect: showActivity },
      ]}
      onSelectIdea={(id) => go(id)}
      ideaNote={(i) => cards.get(i.id)?.short ?? null}
      onAddIdea={(name) => addIdea(under, name, true)}
      addLabel={under === ws.id ? "Agent name" : `Agent under “${idea!.name}”`}
    />
  );

  /** A proposed Idea has no chat yet, so its reasons stand where the conversation will be. */
  const proposed = idea?.pending === "new" && !chat && !place?.tab;
  const conversation = chat && (
    <ChatPane
      key={chat.key}
      agent={chat}
      chat={idea ? kindName(chat) : "Main"}
      isMain={idea === null}
      hidden={alone}
      working={agentGlyph(chat, world) === "work"}
      triage={world.triage}
      // The messages of the chat that was open before would put this one at the wrong place.
      logs={log.of === chat.id ? log.logs ?? [] : null}
      logsFailed={log.of === chat.id && log.failed}
      nameOf={nameOf}
      news={idea ? null : newFindingsLine(found, look.since)}
      since={look.since}
      now={now}
      onFindings={() => showRecord("finding")}
      onOpen={() => open(chat.id)}
    />
  );
  const ofIdea = (n: Need) => (n.kind === "held" ? [n.held.fromIdeaId, n.held.toIdeaId].includes(here) : n.kind === "link" ? [n.link.ideaAId, n.link.ideaBId].includes(here) : n.idea?.id === here);
  const foot = (
    <div className="ov-foot">
      <NeedDock key={here} needs={idea ? needs.filter(ofIdea) : needs} notices={idea ? [] : page.notices} act={act} inIdea={idea !== null} room={frame.narrow ? 1 : 3} />
      {done && (
        <div className="ov-undo" role="status">
          <span>{done.text}</span>
          <button type="button" className="ov-link" onClick={() => {
            setDone(null);
            void attempt(done.run(), done.back);
          }}>Undo</button>
          <IconButton icon="close" label="Hide this" onClick={() => setDone(null)} />
        </div>
      )}
      <Running rows={idea ? running.filter((r) => r.idea?.id === idea.id) : running} onIdea={idea ? null : go} onAll={showActivity} />
      <MessageBox
        targets={targets}
        selectedIdeaId={idea?.id ?? null}
        chatId={chat?.id}
        about={idea && !chat ? idea.name : null}
        draft={drafts[here] ?? ""}
        onDraft={(text) => onDraft(here, text)}
        onSent={log.reload}
        focus={focus}
        onFocused={() => setFocus(null)}
        cursor={cursors.current[here]}
        onCursor={(at) => {
          cursors.current[here] = at;
        }}
        mentions={mentions[here]}
        onMentions={(change) => onMentions(here, change)}
        noteNow={(m) => ({ state: research.state === "ready" ? stateOf(m, research.root, research.map.notes) : null, note: research.map.notes.find((n) => n.id === m.id) })}
      />
    </div>
  );
  const openLabel = chat && (chat.herdr ? "Go to pane" : `Open in ${kindName(chat)}`);
  /** Beside the state of the chat, in Main and in an Idea alike. */
  const openLink = chat && (
    <button type="button" className="ov-link" aria-label={openLabel!} onClick={() => open(chat.id)}>{frame.narrow && !idea ? "Open" : openLabel}</button>
  );
  const showMap = view === "list" && (
    <ToolGroup><ToolButton onClick={openMap}>Show map</ToolButton></ToolGroup>
  );
  /** Another chat takes over as Main. The project, its maps and its records are not part of any chat. */
  const takeOver = async (next: AgentView) => {
    const before = main;
    try {
      await patchWorkstream(ws.id, { mainAgentId: next.id });
    } catch (err) {
      return flash(errorText(err), true);
    }
    setDone(before && { text: `Main is now “${next.title}”.${connected ? " The maps, records and sources stayed." : ""}`, back: `Main is “${before.title}” again`, run: () => patchWorkstream(ws.id, { mainAgentId: before.id }) });
  };
  const runsOn = (a: AgentView) => [kindName(a), a.app?.model].filter(Boolean).join(", ");
  const mainMenu = connected && main && (
    <MenuButton icon="swap" label="Who answers as Main" text={frame.narrow || tight ? kindName(main) : chatState(main, world)} mark={<GlyphMark glyph={agentGlyph(main, world)} />} groups={[
      [
        { key: main.id, label: main.title || "Untitled chat", note: runsOn(main), lead: <Icon name="check" />, onSelect: () => {} },
        ...eligibleThreadCandidates(null, ws.mainId, ws, agents, world.workstreams)
          .filter((a) => ws.threadIds.includes(a.id) && !a.ideaId)
          .map((a) => ({ key: a.id, label: a.title || "Untitled chat", note: runsOn(a), lead: null, onSelect: () => void takeOver(a) })),
      ],
      [{ label: "Another chat…", onSelect: () => setSheet("details") }, { label: "Copy Main handoff", onSelect: () => void copyHandoff() }],
    ]} />
  );
  const openTodos = snapshot.todoCounts?.[ws.id]?.open ?? 0;
  const menu = (
    <MenuButton icon="more" label="More" groups={[
      [
        ...(chat ? [{ label: openLabel!, onSelect: () => open(chat.id) }] : []),
        ...(idea ? [] : [{ label: main ? "Change the Main chat" : "Choose the Main chat", onSelect: () => setSheet("details") }]),
        ...(frame.narrow || idea ? [{ label: "Activity", onSelect: showActivity }] : []),
      ],
      [
        { label: "To-dos", note: openTodos ? `${openTodos} open` : undefined, onSelect: () => setSheet("todos") },
        ...(mayHaveLogs(logs.sources) ? [{ label: "Experiment logs", onSelect: () => setSheet("logs") }] : []),
        { label: "Timeline", onSelect: () => setSheet("timeline") },
        { label: "Messages between agents", onSelect: () => setExchange({ edge: null }) },
        { label: "Copy Main handoff", onSelect: () => void copyHandoff() },
      ],
      research.state === "absent" || research.state === "loading" ? [] : [{ label: connected ? "Project folder…" : "Connect project folder…", onSelect: () => setSheet("project") }],
    ]} />
  );
  // Behind the map it keeps its width, so its lines and the reading place stay the same.
  const talkBox = useRef<HTMLElement | null>(null);
  const talkWidth = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!alone) talkWidth.current = talkBox.current?.offsetWidth;
  });
  const talk = (!alone || connected) && (
    <main ref={talkBox} inert={alone} className={`ov-talk ${alone ? "is-away" : ""} ${tight ? "is-tight" : ""}`}
      style={alone ? { width: frame.narrow ? undefined : talkWidth.current } : undefined}>
      {page.banner}
      <header className="ov-bar">
        {frame.narrow && <SideToggle frame={frame} />}
        {idea || activity ? (
          <>
            <ToolGroup>{place?.fromActivity
              ? <ToolButton icon="back" onClick={() => showRecord(filter, true)}>Activity</ToolButton>
              : <ToolButton icon="back" onClick={() => go(null)}>Main</ToolButton>}</ToolGroup>
            {idea
              ? <div className="ov-bar-title"><span>{ideas.find((i) => i.id === idea.parentId)?.name}</span></div>
              : <div className="ov-bar-title is-line"><h1>Activity</h1></div>}
          </>
        ) : (
          <div className="ov-bar-title is-line">
            <h1>Main</h1>
            {mainMenu || (
              <>
                {main && <GlyphMark glyph={agentGlyph(main, world)} />}
                <span>{main ? chatState(main, world) : "No chat yet"}</span>
              </>
            )}
            {openLink}
          </div>
        )}
        {!(activity && frame.narrow) && showMap}
        {activity && <ActivityFilter value={filter} onChange={showRecord} />}
        {!activity && <ToolGroup>
          {!frame.narrow && !idea && <ToolButton onClick={showActivity}>Activity</ToolButton>}
          {menu}
        </ToolGroup>}
      </header>
      <FileReader.Provider value={connected ? readFile : noReader}>
      {activity ? (
        <Activity ws={ws} ideas={ideas} rootFinding={snapshot.rootFindings?.[ws.id] ?? null} needs={needs} rows={rows} filter={filter} limit={limit} onLimit={setLimit} lookedAt={look.since}
          lost={(snapshot.followedUnavailable ?? []).filter((a) => ws.threadIds.includes(a.id))} targets={targets}
          nameOf={nameOf} now={now} onOpen={open} onSelectIdea={go}
          onRemove={(a) => void attempt(removeWorkstreamThread(ws.id, a.id), `Removed: ${a.title || "Untitled chat"}`)} />
      ) : idea && proposed ? (
        <Proposal key={idea.id} idea={idea} by={idea.proposedBy ? nameOf(idea.proposedBy) : null} now={now} onEdit={() => go(idea.id, "details")} />
      ) : idea ? (
        <IdeaPlace key={idea.id} idea={idea} ws={ws} ideas={ideas} world={world} onMoved={(id) => go(id)} undo={undo?.ideaId === idea.id ? undo : null} onUndo={setUndo} chat={chat} state={chat ? chatState(chat, world) : null} mark={chat ? <GlyphMark glyph={agentGlyph(chat, world)} /> : null} openLink={openLink} request={place} logs={logs.sources}
          nameOf={nameOf} now={now} flash={flash} conversation={conversation} details={<IdeaInspector {...mapProps} nodeId={idea.id} links={{ onNode: (id) => go(id), onEdge: (edge) => setExchange({ edge }) }} />} />
      ) : conversation ?? (
        <div className="ov-chat-wrap">
          <div className="ov-chat">
            <div className="ov-chat-col ov-nochat">
              <h2>Choose the Main chat</h2>
              <p>Main is the chat you talk to about this whole project. Start one in Claude, Codex or Antigravity, then choose it here.</p>
              <div className="ov-inspector is-main-only"><IdeaInspector {...mapProps} nodeId={ws.id} /></div>
            </div>
          </div>
        </div>
      )}
      </FileReader.Provider>
      {!activity && foot}
    </main>
  );

  const home = homeStep(idea === null && !activity && !alone, page.lastIdea, ideas);
  const goHome = () => {
    if (home.to !== "write") return go(home.to === "agent" ? home.id : null);
    frame.closeDrawer();
    setFocus("kept");
  };
  return (
    <FrameView
      frame={frame}
      rail={page.rail({ label: home.to === "write" && !main ? "Write a message" : homeLabel(home), onGo: goHome })}
      tabs={<StreamTabs key={ws.id} {...page.tabs} menu={streamMenu} onRename={rename} />}
      side={frame.narrow || covered ? list : null}
    >
      {map}
      {column && (
        <Divider key={view} view={view} column={column} onWidth={setWidth} />
      )}
      {talk}
      {sheet === "details" && (
        <Sheet title="Main and findings of this project" onClose={() => setSheet(null)}>
          <div className="ov-inspector"><IdeaInspector {...mapProps} nodeId={ws.id} /></div>
        </Sheet>
      )}
      {sheet === "project" && (
        <Sheet title="Project folder" onClose={() => setSheet(null)}>
          <ProjectSheet ws={ws.id} store={store} research={research} onDone={(text) => {
            setSheet(null);
            flash(text);
          }} />
        </Sheet>
      )}
      {sheet === "todos" && (
        <Sheet title={idea ? `To-dos of ${idea.name}` : `To-dos of ${ws.name}`} onClose={() => setSheet(null)}>
          <TodoMemo ws={ws} ideas={ideas} focusOwnerId={idea?.id ?? null} externalRevision={snapshot.todoCounts?.[ws.id]?.revision ?? null} flash={flash} />
        </Sheet>
      )}
      {(sheet === "logs" || sheet === "newLog") && (
        <Sheet title="Experiment logs" onClose={() => setSheet(null)}>
          <ExperimentLogs ws={ws} ideas={ideas} flash={flash} startAdding={sheet === "newLog"} />
        </Sheet>
      )}
      {sheet === "timeline" && (
        <Sheet title="Timeline, last 24 hours" onClose={() => setSheet(null)}>
          <Timeline agents={members} hours={24} workstreams={world.workstreams} ideas={ideas} />
        </Sheet>
      )}
      {exchange && (
        <Sheet title="Messages between agents" onClose={() => setExchange(null)}>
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
function IdeaPlace({ idea, ws, ideas, world, onMoved, undo, onUndo, chat, state, mark, openLink, request, logs, nameOf, now, flash, conversation, details }: {
  idea: IdeaView;
  ws: WorkstreamView;
  ideas: IdeaView[];
  world: World;
  /** Follows the chat to the Idea it was moved to. */
  onMoved: (ideaId: string) => void;
  undo: ChatUndo | null;
  onUndo: (undo: ChatUndo | null) => void;
  chat: AgentView | null;
  state: string | null;
  mark: ReactNode;
  openLink: ReactNode;
  /** How the user came here. A way in can ask for a tab, and asking again opens it again. */
  request: Place | null;
  /** The logs registered in the project. */
  logs: LogSources;
  nameOf: (id: string) => string;
  now: number;
  flash: Flash;
  conversation: ReactNode;
  details: ReactNode;
}) {
  const hasLogs = mayHaveLogs(logs, idea.id);
  const landing = (): { tab: Tab; from: Place | null } => ({ tab: request?.tab === "logs" && !hasLogs ? "chat" : request?.tab ?? "chat", from: request });
  /** Decided once on the way in. After that only the user changes it: logs that come or go later do not. */
  const [shown, setShown] = useState(landing);
  const visit = shown.from === request ? shown : landing();
  if (visit !== shown) setShown(visit);
  const tab = visit.tab;
  const pick = (next: Tab) => {
    // What is only proposed always opens at its reasons.
    if (idea.pending !== "new") lastTab.set(idea.id, next);
    setShown({ tab: next, from: request });
  };
  const found = useFindings(idea);
  const [choosing, setChoosing] = useState(false);
  const [moving, setMoving] = useState(false);
  const run = (work: Promise<unknown>) => work.then(() => true, (err: unknown) => {
    flash(errorText(err), true);
    return false;
  });
  const here = { wsId: ws.id, ideaId: idea.id };
  const hub = chat ? null : idea.hubChat ?? null;
  const joinHub = (ref: HubChatRef, replaces: { agentId: string | null; linkId: string | null }, ideaId = idea.id) =>
    connectHubChat(ideaId, { machine: ref.machine, enrollment: ref.enrollment, provider: ref.provider, session: ref.session, replaces });
  /** A worker, or Main itself, stays where it is. */
  const own = chat !== null && chat.id !== ws.mainId && ws.threadIds.includes(chat.id);
  const connect = async ({ agent, seat }: ChatOption) => {
    if (!(await run(moveChat(agent.id, seat, here)))) return;
    setChoosing(false);
    onUndo({ ideaId: idea.id, text: `“${agent.title}” is connected.`, run: async () => {
      await undoConnect(agent.id, seat, here, hub && (() => joinHub(hub, { agentId: agent.id, linkId: null })));
      if (chat) await moveChat(chat.id, null, here);
    } });
  };
  const connectHub = async (ref: HubChatRef, title: string): Promise<boolean> => {
    let linkId = "";
    if (!(await run(joinHub(ref, { agentId: chat?.id ?? null, linkId: idea.hubChat?.linkId ?? null }).then((link) => (linkId = link.linkId))))) return false;
    setChoosing(false);
    onUndo({ ideaId: idea.id, text: `“${title}” is connected.`, run: async () => {
      // Each way back replaces the new chat in one step, so a refusal leaves it connected.
      if (chat) await moveChat(chat.id, null, here);
      else if (hub) await joinHub(hub, { agentId: null, linkId });
      else await disconnectHubChat(idea.id, linkId);
    } });
    return true;
  };
  const disconnectHub = async () => {
    if (!hub || !(await run(disconnectHubChat(idea.id, hub.linkId)))) return;
    onUndo({ ideaId: idea.id, text: `“${hub.title}” is disconnected. The agent keeps its role and findings, and nothing changed in the chat itself.`, run: () => joinHub(hub, { agentId: null, linkId: null }) });
  };
  const disconnect = async () => {
    if (!chat || !(await run(moveChat(chat.id, here, null)))) return;
    onUndo({ ideaId: idea.id, text: `“${chat.title}” is disconnected. The agent keeps its role and findings. You find the chat in All sessions.`, run: () => moveChat(chat.id, null, here) });
  };
  const move = async (to: IdeaView) => {
    if (!chat) return;
    const there = { wsId: ws.id, ideaId: to.id };
    const replaced = chatOf(to.id, ws, world.agents);
    const remote = replaced ? null : to.hubChat ?? null;
    if (!(await run(moveChat(chat.id, here, there)))) return;
    onUndo({ ideaId: to.id, text: `“${chat.title}” is now the connected chat of this agent.`, run: async () => {
      if (remote) await joinHub(remote, { agentId: chat.id, linkId: null }, to.id);
      await moveChat(chat.id, remote ? null : there, here);
      if (replaced) await moveChat(replaced.id, null, there);
      onMoved(idea.id);
    } });
    onMoved(to.id);
  };
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "chat", label: "Conversation" },
    { id: "findings", label: "Findings", count: found.rows?.length },
    ...(hasLogs || tab === "logs" ? [{ id: "logs" as const, label: "Logs" }] : []),
    { id: "details", label: "Details" },
  ];
  return (
    <>
      <div className="ov-idea-head">
        <h1>{idea.name}</h1>
        {idea.description ? <p>{idea.description}</p> : !idea.pending && <Describe onSave={(text) => run(patchIdea(idea.id, { description: text }))} />}
        <div>
          <div className="ov-tabs" role="tablist" aria-label="Parts of this agent">
            {tabs.map(({ id, label, count }) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => pick(id)}>
                {label}{count ? <span>{count}</span> : null}
              </button>
            ))}
          </div>
          {hub && <span className="ov-idea-chat ov-quiet">{appOf(hub.provider)} on {hubChatShort(hub)}</span>}
          {state && (
            <span className="ov-idea-chat ov-quiet">
              {own ? (
                <MenuButton icon="swap" label="Change the connected chat of this agent" text={state} mark={mark} groups={[[
                  { label: "Use another chat…", onSelect: () => {
                    pick("chat");
                    setChoosing(true);
                  } },
                  { label: "Move it to another agent…", onSelect: () => setMoving(true) },
                  { label: "Disconnect", onSelect: () => void disconnect() },
                ]]} />
              ) : <>{mark}{state}</>}
              {openLink}
            </span>
          )}
        </div>
        {undo && (
          <div className="ov-undo" role="status">
            <span>{undo.text}</span>
            <button type="button" className="ov-link" onClick={() => {
              onUndo(null);
              void run(undo.run());
            }}>Undo</button>
            <IconButton icon="close" label="Hide this" onClick={() => onUndo(null)} />
          </div>
        )}
      </div>
      {tab === "chat" && hub && !choosing ? (
        <div className="ov-chat" tabIndex={0} role="tabpanel" aria-label="Conversation">
          <HubChatPlace link={hub} hasMain={ws.mainId !== null} onChoose={() => setChoosing(true)} onDisconnect={disconnectHub} />
        </div>
      ) : tab === "chat" && (choosing || !conversation ? (
        <div className="ov-chat" tabIndex={0} role="tabpanel" aria-label="Conversation">
          <ConnectChat idea={idea} ideas={ideas} ws={ws} world={world} current={chat} findings={(found.rows ?? []).map((f) => f.text)}
            onConnect={connect} onConnectHub={connectHub} onCancel={conversation || hub ? () => setChoosing(false) : null} />
        </div>
      ) : conversation)}
      {moving && chat && (
        <Jump label="Move the chat to another agent" placeholder={`Move “${chat.title}” to…`} onClose={() => setMoving(false)} groups={[{
          title: "Agents in this project",
          rows: ideaRows(ideas).filter(({ idea: to }) => to.id !== idea.id && to.pending !== "new").map(({ idea: to }) => ({
            key: to.id, label: to.name, mark: null, note: to.hubChat || chatOf(to.id, ws, world.agents) ? "Replaces its chat" : "No chat", onPick: () => void move(to),
          })),
        }]} />
      )}
      {tab !== "chat" && (
        <ScrollPane key={tab} place={tabPlace(idea.id, tab)} role="tabpanel" aria-label={tabs.find((t) => t.id === tab)!.label}>
          <div className="ov-chat-col">
            {tab === "findings" && <Findings {...found} nameOf={nameOf} now={now} />}
            {tab === "logs" && <div className="ov-logs"><ExperimentLogs ws={ws} ideas={ideas} flash={flash} onlyIdeaId={idea.id} /></div>}
            {tab === "details" && <div className="ov-inspector is-details">{details}</div>}
          </div>
        </ScrollPane>
      )}
    </>
  );
}

/** A new Idea starts with a name only. This asks for the rest where it will stand. */
function Describe({ onSave }: { onSave: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (text === null) return <button type="button" className="ov-describe" onClick={() => setText("")}>Add a sentence on what it should find out</button>;
  const save = () => {
    if (!text.trim()) return setText(null);
    setBusy(true);
    void onSave(text.trim()).then((ok) => {
      setBusy(false);
      if (ok) setText(null);
    });
  };
  return (
    <textarea autoFocus className="ov-describe" rows={2} maxLength={4000} aria-label="What it should find out" placeholder="What it should find out" value={text} disabled={busy}
      onChange={(e) => setText(e.target.value)} onBlur={save}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === "Escape") setText(null);
      }} />
  );
}
