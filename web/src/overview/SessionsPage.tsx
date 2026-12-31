// Every session on this computer and the hosts it can see, under how much of each subscription is left. Chats that wait
// for the user or have an unread reply are found by their state, and what was said is in the details of each.

import { useMemo, useRef, useState, type ReactNode } from "react";
import { listEligibleRouterDestinations } from "../../../shared/router.ts";
import { REACHABILITY_LABEL } from "../remoteHostText.ts";
import type { AgentView, ProviderUsage, Snapshot } from "../../../shared/types.ts";
import { authLines } from "../providerAlerts.ts";
import { openAgent } from "../api.ts";
import { Icon } from "../icons.tsx";
import { RemoteHosts } from "../RemoteHosts.tsx";
import { useHistory, useMarkRead, useTriage } from "../useTriage.ts";
import { GlyphMark, IconButton, PushButton } from "./controls.tsx";
import { FrameView, Sheet, SideToggle, type Frame } from "./Frame.tsx";
import { ChatBox } from "./ChatBox.tsx";
import type { Change } from "./MessageBox.tsx";
import { Messages } from "./Messages.tsx";
import { chatState, kindName, since, type World } from "./model.ts";
import { SectionSide } from "./SectionSide.tsx";
import { SessionSheet } from "./SessionSheet.tsx";
import { glyphOf, inState, matchesRow, readUpTo, recordOf, recordRows, sessionGroups, STATES, usageOf, waits, type SessionGroup, type SessionRow, type SessionState } from "./sessions.ts";
import type { Flash } from "./WorkstreamPage.tsx";

export interface SectionProps {
  frame: Frame;
  rail: ReactNode;
  banner: ReactNode;
  snapshot: Snapshot;
  world: World;
  flash: Flash;
  /** Opens a workstream, at one of its Ideas. */
  onPlace: (wsId: string, ideaId: string | null) => void;
}

/** "records" are the transcripts without a chat. They are read from the server only while this is open. */
type View = "now" | "older" | "helpers" | "records";

export function SessionsPage({ frame, rail, banner, snapshot, world: live, flash, onPlace, streamEpoch, drafts, onDraft, onTimeline, notices, noticeOpen }: SectionProps & {
  /** Goes up when the live connection starts again. */
  streamEpoch: number;
  drafts: Readonly<Record<string, string>>;
  onDraft: (place: string, text: Change<string>) => void;
  onTimeline: () => void;
  /** The delivery log of notices. */
  notices: ReactNode;
  /** A notice led here, so its log comes first. */
  noticeOpen: boolean;
}) {
  const { now } = live;
  const [view, setView] = useState<View>("now");
  const [state, setState] = useState<SessionState | null>(null);
  const [host, setHost] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const { triage, complete } = useTriage(live.triage, view === "records" ? "all" : "ideas", streamEpoch, flash);
  const world = useMemo(() => ({ ...live, triage }), [live, triage]);
  const every = useMemo(() => sessionGroups(snapshot, world, true), [snapshot, world]);
  const records = useMemo(() => (view === "records" ? recordRows(snapshot, world, every.flatMap((g) => g.rows)) : []), [view, snapshot, world, every]);
  const groups = every.map((g) => ({ ...g, rows: g.rows.filter((r) => r.helper === (view === "helpers")) }));
  const all = groups.flatMap((g) => g.rows);
  const helperCount = every.flatMap((g) => g.rows).filter((r) => r.helper).length;
  // Like the counts beside them, the helpers are shown whatever their age. A search looks at every age too.
  const anyAge = view === "helpers" || query.trim() !== "";
  const listed = (r: SessionRow) => (anyAge || r.older === (view === "older")) && matchesRow(r, query);
  const inAge = view === "records" ? records.filter((r) => matchesRow(r, query)) : all.filter(listed);
  /** What the list shows in a state: a chat that waits for the user must not be missed because it is an old one. */
  const pick = (s: SessionState | null): SessionGroup[] => {
    const from = waits(s) || view !== "records" ? groups : [{ ws: null, host: null, rows: records }];
    return from.map((g) => ({ ...g, rows: g.rows.filter((r) => (waits(s) || view === "records" ? matchesRow(r, query) : listed(r)) && (s === null || inState(r, s))) }));
  };
  const countOf = (s: SessionState) => pick(s).reduce((n, g) => n + g.rows.length, 0);

  /** The session whose sheet is open, by the key of its agent. Null for a transcript without one. */
  const [opened, setOpened] = useState<{ key: string | null } | null>(null);
  /** Its transcript. It stays while the server cannot say which one the chat has, and when the chat is gone. */
  const reading = useRef<string | null>(null);
  const holder = triage?.bySessionId[reading.current ?? ""]?.agentKey;
  const openedAgent = opened === null ? undefined : world.agents.find((a) => a.key === opened.key) ?? (holder ? world.agents.find((a) => a.key === holder) : undefined);
  if (openedAgent && triage) reading.current = recordOf(openedAgent, triage);
  const sessionId = opened && reading.current;
  const loaded = useHistory(sessionId, triage?.revision, flash);
  const history = loaded?.history;
  const { marking, mark } = useMarkRead(flash);
  const openRow = (r: SessionRow) => {
    reading.current = r.record;
    setOpened({ key: r.agent?.key ?? null });
  };
  const close = () => setOpened(null);
  const hosts = [...new Set([...[...inAge, ...all].map((r) => r.host), ...(snapshot.remoteInventory?.machines ?? []).map((m) => m.label)])];
  const machine = snapshot.remoteInventory?.machines.find((m) => m.label === host);
  const shown = pick(state)
    .map((g) => ({ ...g, rows: g.rows.filter((r) => host === null || r.host === host) }))
    .filter((g) => g.rows.length > 0);
  const unread = state === "reply" ? shown.flatMap((g) => g.rows.flatMap((r) => r.unread ?? [])) : [];
  const unmarkable = state === "reply" ? shown.reduce((n, g) => n + g.rows.filter((r) => r.unread === null).length, 0) : 0;
  const count = (old: boolean) => every.flatMap((g) => g.rows).filter((r) => !r.helper && r.older === old).length;
  const readOnly = new Set((snapshot.remoteInventory?.machines ?? []).map((m) => m.label));
  const problems = [
    ...snapshot.health.filter((h) => !h.ok).map((h) => `${h.source} could not be read: ${h.error ?? "unknown error"}`),
    ...[snapshot.remoteInventory?.configError, snapshot.remoteInventory?.machineListError].filter((e): e is string => !!e).map((e) => `Remote hosts: ${e}`),
  ];
  const open = (id: string) => {
    openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  const noRecord = (agent: AgentView): string =>
    !triage ? "What was said here cannot be read right now."
      : triage.byAgentKey[agent.key]?.coverage === "metadata_only" ? "What was said here cannot be read in this app."
      : "No transcript is linked to this chat now. If there is one, look for it under Transcripts only.";
  /** What was said, with what can be done about it. */
  const sheetOf = (agent: AgentView | undefined) => {
    const place = agent && world.places.of(agent), wsId = place && place.kind !== "unlinked" ? place.ws?.id : undefined;
    const chat = agent ? kindName(agent) : kindName({ kind: sessionId!.split(":")[0]! });
    // A pane has its own field, beside its output.
    const target = agent && !agent.herdr ? listEligibleRouterDestinations(world.agents, world.workstreams, world.ideas).find((t) => t.agent.key === agent.key) : undefined;
    const isUnread = agent !== undefined && every.some((g) => g.rows.some((r) => r.key === agent.key && r.unread !== null));
    const said = (
      <section className="ov-reader" aria-label="Transcript">
        <header>
          <p>{agent ? chatState(agent, world) : `${chat}. This transcript is linked to no chat in the list, so it is only to be read.`}</p>
          {history && isUnread && <PushButton disabled={marking} onClick={() => void mark([readUpTo(history.sessionId, history.latestAssistantSeq, history.latestAssistantUid, now)])}>Mark as read</PushButton>}
          {wsId ? <PushButton onClick={() => onPlace(wsId, place!.kind === "main" ? null : agent!.ideaId ?? null)}>{place!.kind === "main" ? "Open Main" : "Open agent"}</PushButton>
            : agent?.id && <PushButton onClick={() => open(agent.id)}>Open chat</PushButton>}
        </header>
        <Messages
          key={sessionId}
          messages={history?.messages ?? null}
          you={agent?.dispatch ? "Prompt" : "You"}
          chat={chat}
          by={agent?.id || null}
          now={now}
          status={!sessionId ? noRecord(agent!) : !loaded ? "Loading…" : !history ? "This chat could not be read." : history.messages.length === 0 ? "Nothing recent has been said here." : null}
        />
        {target && (
          <ChatBox key={target.agent.id} target={target} draft={drafts[`chat:${target.agent.id}`] ?? ""} onDraft={(text) => onDraft(`chat:${target.agent.id}`, text)} flash={flash} />
        )}
      </section>
    );
    return agent?.id
      ? <SessionSheet key={agent.key} agent={agent} world={world} machine={snapshot.localMachine} projects={snapshot.hubMailWorkstreams ? null : world.workstreams} flash={flash} onClose={close}>{said}</SessionSheet>
      : <Sheet key={agent?.key ?? sessionId} title={agent?.title || `${chat} transcript`} onClose={close}>{said}</Sheet>;
  };
  const show = (next: View) => {
    setView(next);
    setState(null);
    setHost(null);
    frame.closeDrawer();
  };
  const plain = state === null && host === null;
  const sheet = opened && (openedAgent || sessionId) ? sheetOf(openedAgent) : null;

  return (
    <FrameView
      frame={frame}
      rail={rail}
      side={
        <SectionSide
          title="All sessions"
          groups={[
            { rows: [
              { key: "now", label: "Now", count: count(false), current: view === "now" && plain, onSelect: () => show("now") },
              { key: "timeline", label: "Timeline", current: false, onSelect: onTimeline },
              { key: "older", label: "Older sessions", count: count(true), current: view === "older" && plain, onSelect: () => show("older") },
              ...(helperCount > 0 || view === "helpers" ? [{ key: "helpers", label: "Subagents", count: helperCount, current: view === "helpers" && plain, onSelect: () => show("helpers") }] : []),
              { key: "records", label: "Transcripts only", count: view === "records" ? records.length : undefined, current: view === "records" && plain, onSelect: () => show("records") },
            ] },
            { title: "State", rows: STATES.map((s) => ({
              key: s.id, label: s.label, count: countOf(s.id), glyph: glyphOf(s.id), current: state === s.id,
              onSelect: () => {
                setState(state === s.id ? null : s.id);
                frame.closeDrawer();
              },
            })).filter((r) => r.count > 0 || r.current) },
            { title: "Runs on", rows: hosts.map((h) => ({
              key: h, label: readOnly.has(h) ? `${h}, read-only` : h, count: inAge.filter((r) => r.host === h).length, current: host === h,
              onSelect: () => {
                setHost(host === h ? null : h);
                frame.closeDrawer();
              },
            })) },
          ]}
          note="Claude and Codex desktop chats do not always report whether they are working, so they show when they were last seen."
        />
      }
    >
      <main className="ov-main">
        {banner}
        {frame.narrow && <header className="ov-bar"><SideToggle frame={frame} /><div className="ov-bar-title"><strong>All sessions</strong></div></header>}
        <div className="ov-sessions">
          {noticeOpen && notices}
          {problems.map((p) => <p key={p} className="ov-problem" role="alert">{p}</p>)}
          <UsageRow usage={snapshot.usage ?? []} now={now} />
          {machine && (
            <p className="ov-quiet">
              {machine.label} is {REACHABILITY_LABEL[machine.reachability]}{machine.lastOkAt !== null && `, last read ${since(now - machine.lastOkAt)}`}.
              {machine.lastError && ` ${machine.lastError}`}
            </p>
          )}
          <label className="ov-filter">
            <Icon name="search" />
            <input value={query} placeholder="Find a session by its title, agent or app" aria-label="Find a session" onChange={(e) => setQuery(e.target.value)} />
            {query && <IconButton icon="close" label="Clear" onClick={() => setQuery("")} />}
          </label>
          {view === "records" && !waits(state) && <p className="ov-quiet">These transcripts are linked to no chat in the list, for example because the chat ended. They are only to be read.</p>}
          {unread.length > 0 && <button type="button" className="ov-link ov-mark-all" disabled={marking} onClick={() => void mark(unread)}>Mark all as read</button>}
          {unmarkable > 0 && <p className="ov-quiet ov-unmarkable">{unmarkable === 1 ? "One of these has no linked transcript. Read it in its own chat, because it" : `${unmarkable} of these have no linked transcript. Read them in their own chats, because they`} cannot be marked here.</p>}
          {shown.length === 0 && <p className="ov-quiet">{view === "records" && !waits(state) && !complete ? "Loading…" : query.trim() ? `No session matches “${query.trim()}”.` : "No session matches this filter."}</p>}
          {shown.map((g, i) => (
            <section key={g.ws?.id ?? g.host ?? "none"}>
              <h2>{g.ws?.name ?? g.host ?? (g.rows[0]!.agent ? "In no project" : "Linked to no chat")}</h2>
              <table className="ov-table">
                <colgroup><col /><col /><col /><col /><col /><col /></colgroup>
                <thead className={i > 0 ? "is-hidden" : ""}>
                  <tr><th>Session</th><th>Agent</th><th>App</th><th>Runs on</th><th>Last active</th><th><span className="ov-unseen">Details</span></th></tr>
                </thead>
                <tbody>
                  {g.rows.map((r) => (
                    <tr key={r.key} data-session={r.record ?? undefined}>
                      <td>
                        <GlyphMark glyph={r.glyph} />
                        {r.agent?.id
                          ? <button type="button" className={r.state === "need" || r.state === "work" ? "is-strong" : ""} title={`Open: ${r.title}`} onClick={() => open(r.agent!.id)}>{r.title}</button>
                          : r.record
                          ? <button type="button" title={`Read: ${r.record}`} onClick={() => openRow(r)}>{r.title}</button>
                          : <span title={r.title}>{r.title}</span>}
                      </td>
                      <td>{g.ws && r.place ? <button type="button" title={r.place} onClick={() => onPlace(g.ws!.id, r.ideaId)}>{r.place}</button> : ""}</td>
                      <td>{r.kind}</td>
                      <td title={r.host}>{r.host}</td>
                      <td>{r.active}</td>
                      <td>{(r.agent?.id || r.record) && <IconButton icon="more" label={`Details of ${r.title}`} onClick={() => openRow(r)} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
          <div className="ov-session-extras">
            {snapshot.remoteInventory && (snapshot.remoteInventory.machines.length > 0 || snapshot.remoteInventory.hub.role === "standby") && (
              <details>
                <summary>Remote hosts</summary>
                <RemoteHosts inventory={snapshot.remoteInventory} workstreams={world.workstreams} now={now} />
              </details>
            )}
            {!noticeOpen && notices}
          </div>
        </div>
      </main>
      {sheet}
    </FrameView>
  );
}

function UsageRow({ usage, now }: { usage: ProviderUsage[]; now: number }) {
  if (usage.length === 0) return null;
  return (
    <section className="ov-usage" aria-label="Subscriptions">
      <div>{usage.map((u) => <Provider key={u.provider} usage={u} now={now} />)}</div>
      <p className="ov-quiet">The bar shows what you have used. The tick shows how much of the window has passed.</p>
    </section>
  );
}

function Provider({ usage, now }: { usage: ProviderUsage; now: number }) {
  const { bars, line } = usageOf(usage, now);
  return (
    <div className={usage.stale ? "is-stale" : ""}>
      <h2>{kindName({ kind: usage.provider })}{usage.plan && <span>{usage.plan.charAt(0).toUpperCase() + usage.plan.slice(1)} plan</span>}</h2>
      {usage.authError ? (
        <div className="ov-usage-auth"><GlyphMark glyph="need" /><p>{authLines([usage])[0]?.text}</p></div>
      ) : (
        <>
          {bars.map((b) => (
            <div key={b.name} className="ov-usage-bar">
              <div><span>{b.name}</span><span><strong>{Math.round(100 - b.used)}% left</strong> {b.resets}</span></div>
              <div role="img" aria-label={`${Math.round(b.used)}% used${b.passed === null ? "" : `, ${Math.round(b.passed)}% of the window passed`}`}>
                <i style={{ width: `${b.used}%` }} />
                {b.passed !== null && <b style={{ left: `${b.passed}%` }} />}
              </div>
            </div>
          ))}
          <p>{line}</p>
        </>
      )}
    </div>
  );
}
