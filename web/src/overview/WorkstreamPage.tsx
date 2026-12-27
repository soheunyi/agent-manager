// The overview of one workstream that lives on this computer.

import { useMemo, useState, type ReactNode } from "react";
import { listEligibleRouterDestinations } from "../../../shared/router.ts";
import type { AgentView, IdeaView, Snapshot, WorkstreamView } from "../../../shared/types.ts";
import { continueHeldPeerRow, createIdea, deleteWorkstream, getMainHandoff, openAgent, patchWorkstream, removeWorkstreamThread, resolveIdea } from "../api.ts";
import { EdgeActivity } from "../EdgeActivity.tsx";
import { ExperimentLogs } from "../ExperimentLogs.tsx";
import { confirmReject, IdeaMap, type OverviewCard } from "../IdeaMap.tsx";
import { Timeline } from "../Timeline.tsx";
import { ChangeList } from "./Changes.tsx";
import { GlyphMark, MenuButton, PushButton, ToolButton, ToolGroup } from "./controls.tsx";
import { FrameView, Sheet, SideToggle, type Frame } from "./Frame.tsx";
import { MessageBox } from "./MessageBox.tsx";
import { activeRows, changesSince, ideaGlyph, ideaLine, kindName, latestFindings, mergeMessages, needsOf, strayNeeds, type World } from "./model.ts";
import { Sidebar, type StreamRow } from "./Sidebar.tsx";
import { MessageList, NeedList, PanelButton, SidePanel, type NeedActions } from "./SidePanel.tsx";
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

/** Messages of more chats than this would mean a request each, every refresh. */
const MAX_LOGS = 12;
const ROWS_SHOWN = 8;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function WorkstreamPage({ ws, snapshot, draft, onDraft, renderOpen, ...page }: PageProps & {
  ws: WorkstreamView;
  snapshot: Snapshot;
  draft: string;
  onDraft: (text: string) => void;
  renderOpen: (agent: AgentView) => ReactNode;
}) {
  const { frame, world, flash } = page;
  const { now, agents, places } = world;
  const look = useLook(ws.id);
  const [picked, setPicked] = useState<string | null>(null);
  const [mapOpen, setMapOpen] = useState(false);
  const [inspectorHost, setInspectorHost] = useState<HTMLElement | null>(null);
  const [sheet, setSheet] = useState<"logs" | "timeline" | null>(null);
  const [exchange, setExchange] = useState<{ edge: string | null } | null>(null);
  const [allRows, setAllRows] = useState(false);

  const ideas = useMemo(() => world.ideas.filter((i) => i.workstreamId === ws.id), [world.ideas, ws.id]);
  const selected = picked === ws.id || ideas.some((i) => i.id === picked) ? picked : null;
  const selectedIdeaId = selected === ws.id ? null : selected;
  const main = agents.find((a) => a.id === ws.mainId) ?? null;
  const members = useMemo(() => places.members(ws.id), [places, ws.id]);

  const needs = [...needsOf(ws, world), ...strayNeeds(world)];
  const count = needs.length + page.notices.length;
  const findings = latestFindings(ideas, snapshot.rootFindings?.[ws.id] ?? null);
  const changes = changesSince(findings, look.since, now);
  const rows = activeRows(ws, world);
  const cards = new Map<string, OverviewCard>(
    ideas.map((i) => [i.id, { glyph: ideaGlyph(i, world), line: ideaLine(i, agents, ws.mainId) }]),
  );
  const lost = (snapshot.followedUnavailable ?? []).filter((a) => ws.threadIds.includes(a.id));

  const targets = useMemo(
    () => listEligibleRouterDestinations(agents, world.workstreams, world.ideas, ws.id),
    [agents, world.workstreams, world.ideas, ws.id],
  );
  const log = useMessages(targets.slice(0, MAX_LOGS).map((t) => t.agent.id));
  const nameOf = (id: string): string => {
    if (id === ws.mainId) return "Main";
    const agent = agents.find((a) => a.id === id);
    const idea = agent && ["idea", "worker"].includes(places.of(agent).kind) ? ideas.find((i) => i.id === agent.ideaId) : undefined;
    return idea?.name ?? agent?.title ?? "An agent that left";
  };
  const notes = mergeMessages((log.logs ?? []).map((l) => ({ to: nameOf(l.to), messages: l.messages })), nameOf);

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
    selectIdea: select,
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

  return (
    <FrameView
      frame={frame}
      rail={page.rail}
      onClosePanel={closePanel}
      side={
        <Sidebar
          name={ws.name}
          note={null}
          menu={(rename) => [
            { label: "Rename", onSelect: rename },
            { label: main ? "Change the Main chat" : "Choose the Main chat", onSelect: () => select(ws.id) },
            { label: "Delete workstream", danger: true, onSelect: remove },
          ]}
          onRename={(name) => patchWorkstream(ws.id, { name })}
          ideas={ideas}
          ideaMark={(idea: IdeaView) => cards.get(idea.id)?.glyph ?? null}
          selectedIdeaId={selectedIdeaId}
          mapOpen={mapOpen}
          streams={page.streams}
          onHub={false}
          onNav={(to) => {
            setPicked(null);
            setMapOpen(to === "map");
            frame.closeDrawer();
          }}
          onSelectIdea={select}
          onAddIdea={(name) => createIdea(ws.id, name)}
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
          composer={<MessageBox targets={targets} selectedIdeaId={selectedIdeaId} draft={draft} onDraft={onDraft} onSent={log.reload} />}
        >
          <NeedList needs={needs} notices={page.notices} now={now} act={act} />
          <MessageList notes={notes} failed={log.failed} now={now} />
        </SidePanel>
      }
    >
      <main className={`ov-main ${mapOpen ? "is-map" : ""}`}>
        {page.banner}
        <header className="ov-bar">
          <SideToggle frame={frame} />
          <div className="ov-bar-title">
            {frame.narrow && <strong>{ws.name}</strong>}
            <span>{changes.heading}</span>
          </div>
          <ToolGroup>
            {frame.narrow ? <PanelButton count={count} onOpen={() => frame.setPanelOpen(true)} /> : main
              ? <ToolButton onClick={() => open(main.id)}>Open Main chat</ToolButton>
              : <ToolButton onClick={() => select(ws.id)}>Choose Main chat</ToolButton>}
            <MenuButton icon="more" label="More" groups={[
              frame.narrow ? [main
                ? { label: "Open Main chat", onSelect: () => open(main.id) }
                : { label: "Choose Main chat", onSelect: () => select(ws.id) }] : [],
              [
                { label: "Experiment logs", onSelect: () => setSheet("logs") },
                { label: "Timeline", onSelect: () => setSheet("timeline") },
                { label: "Messages between Ideas", onSelect: () => setExchange({ edge: null }) },
                { label: "Copy Main handoff", onSelect: () => void copyHandoff() },
              ],
              [{ label: "Previous layout", onSelect: page.onPrevious }],
            ]} />
          </ToolGroup>
        </header>
        <section className="ov-band-changes" aria-label={changes.heading || "Findings"}>
          <ChangeList changes={changes} rootName={ws.name} now={now} onSelect={(id) => select(id ?? ws.id)} />
        </section>
        <section className="ov-band-map" aria-label="Idea map">
          <IdeaMap
            ws={ws}
            ideas={ideas}
            ideaLinks={snapshot.ideaLinks ?? []}
            rootFinding={snapshot.rootFindings?.[ws.id] ?? null}
            members={members}
            allAgents={agents}
            workstreams={world.workstreams}
            triage={world.triage}
            now={now}
            flash={flash}
            renderOpen={renderOpen}
            selectedNodeId={selected}
            onSelectNode={select}
            overview={{ cards, inspectorHost, expanded: mapOpen, onExpandedChange: setMapOpen, lead: <SideToggle frame={frame} /> }}
          />
        </section>
        <section className="ov-band-agents">
          <h2>Active agents</h2>
          {rows.length === 0 && <p className="ov-quiet">No agent is working here now.</p>}
          <ul>
            {rows.slice(0, allRows ? undefined : ROWS_SHOWN).map(({ agent, idea, glyph, task, state }) => (
              <li key={agent.key} className="ov-agent">
                <GlyphMark glyph={glyph} />
                <button type="button" className="ov-agent-task" title={`Open: ${task}`} disabled={!agent.id} onClick={() => open(agent.id)}>{task}</button>
                {idea
                  ? <button type="button" className="ov-agent-idea" title={idea.name} onClick={() => select(idea.id)}>{idea.name}</button>
                  : <span className="ov-agent-idea">{agent.id === ws.mainId ? "Main" : ""}</span>}
                <span className="ov-agent-kind">{kindName(agent)}</span>
                <span className="ov-agent-state">{state}</span>
              </li>
            ))}
          </ul>
          {rows.length > ROWS_SHOWN && !allRows && <button type="button" className="ov-link" onClick={() => setAllRows(true)}>Show all {rows.length}</button>}
          {lost.length > 0 && (
            <div className="ov-lost">
              <h2>Chats not found now</h2>
              <ul>
                {lost.map((a) => (
                  <li key={a.id}>
                    <div>
                      <span>{a.title || "Untitled chat"}</span>
                      <small>{a.reason}</small>
                    </div>
                    <PushButton onClick={() => void attempt(removeWorkstreamThread(ws.id, a.id), `Removed: ${a.title || "Untitled chat"}`)}>Remove</PushButton>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </main>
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
