// Search over every chat that can be read, and the chats that wait for the user or have finished.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listEligibleRouterDestinations } from "../../../shared/router.ts";
import { parseTyped, typedText } from "../../../shared/typedMessage.ts";
import type { AgentView, SessionAttentionView, TranscriptMessageView, TranscriptSearchHit } from "../../../shared/types.ts";
import { openAgent } from "../api.ts";
import { Icon } from "../icons.tsx";
import { useSearchTriage } from "../useSearchTriage.ts";
import { TypedContext } from "./ChatPane.tsx";
import { GlyphMark, IconButton, PushButton, ToolButton, ToolGroup } from "./controls.tsx";
import { FindChat } from "./FindChat.tsx";
import { FrameView, Sheet, SideToggle } from "./Frame.tsx";
import { MessageBox, type Change } from "./MessageBox.tsx";
import { chatState, clock, kindName, since, type Glyph } from "./model.ts";
import { Prose } from "./Prose.tsx";
import { SectionSide } from "./SectionSide.tsx";
import type { SectionProps } from "./SessionsPage.tsx";

type List = "results" | "need" | "done" | "all";
const GLYPH: Record<string, Glyph | null> = { blocked: "need", working: "work", done: "reply", idle: "seen", unknown: "unsure" };
const PROVIDER: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };

/** The words that were searched for, marked in the text around them. */
export function marked(text: string, query: string): ReactNode[] {
  const words = query.trim().split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (words.length === 0) return [text];
  // The whole phrase first, so that it is marked as one.
  return text.split(new RegExp(`(${[words.join("\\s+"), ...words].join("|")})`, "gi")).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

export function SearchPage({ frame, rail, banner, snapshot, world, flash, onPlace, streamEpoch, drafts, onDraft }: SectionProps & {
  streamEpoch: number;
  drafts: Readonly<Record<string, string>>;
  onDraft: (place: string, text: Change<string>) => void;
}) {
  const { agents, workstreams, ideas, places, now } = world;
  const search = useSearchTriage({ workstreams, ideas, agents, triage: snapshot.triage, streamEpoch, now, flash });
  const { query, setQuery, wsFilter, setWsFilter, scope, setScope, request, hits, selection, setSelection, current, history, dotBySessionId, attentionSessions } = search;
  const [list, setList] = useState<List>("all");
  const [finding, setFinding] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => input.current?.focus(), []);

  const wsOf = (a: AgentView | undefined): string | null => {
    const place = a && places.of(a);
    return place && place.kind !== "unlinked" ? place.ws?.id ?? null : null;
  };
  const agentOf = (s: SessionAttentionView) => (s.agentKey ? search.agentByKey.get(s.agentKey) : undefined);
  const inWs = (s: SessionAttentionView) => wsFilter === "all" || wsOf(agentOf(s)) === wsFilter;
  const status = (s: SessionAttentionView) => dotBySessionId.get(s.sessionId)?.status;
  const inList = (s: SessionAttentionView, l: List) => l === "need" ? status(s) === "blocked" : l === "done" ? status(s) === "done" : true;
  const count = (l: List) => attentionSessions.filter((s) => inList(s, l) && inWs(s)).length;
  const sessions = attentionSessions.filter((s) => inList(s, list) && inWs(s));

  const run = (text: string) => {
    search.startSearch(text, scope, wsFilter);
    setList(text.trim() ? "results" : "all");
  };
  const show = (next: List) => {
    setList(next);
    setSelection(null);
    frame.closeDrawer();
  };
  const chooseWs = (id: string) => {
    setWsFilter(id);
    if (request) search.startSearch(request.query, scope, id);
    // On a phone the open chat hides the list that was just chosen.
    else if (frame.narrow) setSelection(null);
    frame.closeDrawer();
  };

  const sessionId = selection?.sessionId ?? null;
  const session = attentionSessions.find((s) => s.sessionId === sessionId);
  const agent = (selection?.match?.hit.agentKey ? search.agentByKey.get(selection.match.hit.agentKey) : undefined) ?? (session && agentOf(session));
  const target = useMemo(
    () => (agent ? listEligibleRouterDestinations(agents, workstreams, ideas).find((t) => t.agent.key === agent.key) ?? null : null),
    [agent, agents, workstreams, ideas],
  );
  const whereOf = (a: AgentView | undefined, provider: string): string => {
    const place = a && places.of(a);
    const name = !place || place.kind === "unlinked" ? null : place.kind === "main" ? place.ws.name : ("idea" in place && place.idea) || place.ws?.name;
    return [name, a ? kindName(a) : PROVIDER[provider] ?? provider].filter(Boolean).join(", ");
  };
  const titleOf = (a: AgentView | undefined, fallback: string) => (a && places.of(a).kind === "main" ? "Main" : a?.dispatch?.task ?? a?.title ?? fallback);
  const open = (id: string) => {
    openAgent(id).then((r) => flash(`Opened: ${r.opened}`), (err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };

  const triage = search.triage;
  const partial = search.metadataOnlyAgents.length;
  const note = [
    triage?.indexing ? "Reading transcripts now." : triage?.lastIndexedAt ? `Read ${since(now - triage.lastIndexedAt)}.` : null,
    partial > 0 ? `${partial} ${partial === 1 ? "chat" : "chats"} cannot be read here, such as those in Antigravity.` : null,
  ].filter(Boolean).join(" ");
  const alone = frame.narrow && selection !== null;
  const showing = request ? list : list === "results" ? "all" : list;

  return (
    <FrameView
      frame={frame}
      rail={rail}
      side={
        <SectionSide
          title="Search & Triage"
          note={note}
          groups={[
            { rows: [
              ...(request ? [{ key: "results", label: "Search results", count: hits?.length, current: showing === "results", onSelect: () => show("results") }] : []),
              { key: "need", label: "Needs input", count: count("need"), glyph: count("need") > 0 ? "need" as const : undefined, current: showing === "need", onSelect: () => show("need") },
              { key: "done", label: "Finished, unread", count: count("done"), current: showing === "done", onSelect: () => show("done") },
              { key: "all", label: scope === "ideas" ? "Main and agents" : "All transcripts", count: count("all"), current: showing === "all", onSelect: () => show("all") },
            ] },
            { title: "Write", rows: workstreams.length === 0 ? [] : [{ key: "find", label: "Find a chat for a message", current: finding, onSelect: () => {
              setFinding(true);
              frame.closeDrawer();
            } }] },
            { title: "Projects", rows: [{ id: "all", name: "All projects" }, ...workstreams].map((w) => ({
              key: w.id, label: w.name, current: wsFilter === w.id, onSelect: () => chooseWs(w.id),
              count: w.id === "all" || wsFilter !== "all" ? undefined
                : showing === "results" ? hits?.filter((h) => h.workstreamId === w.id).length
                : attentionSessions.filter((s) => inList(s, showing) && wsOf(agentOf(s)) === w.id).length,
            })) },
          ]}
        />
      }
    >
      <main className="ov-search">
        {banner}
        <form className="ov-search-bar" role="search" onSubmit={(e) => {
          e.preventDefault();
          run(query);
        }}>
          {frame.narrow && <SideToggle frame={frame} />}
          <label>
            <Icon name="search" />
            <input ref={input} value={query} placeholder={frame.narrow ? "Search" : "Search what was said"} aria-label="Search transcripts" onChange={(e) => {
              setQuery(e.target.value);
              if (request) run("");
            }} />
            {query && <IconButton icon="close" label="Clear" onClick={() => {
              setQuery("");
              run("");
              input.current?.focus();
            }} />}
          </label>
          <PushButton type="submit" primary disabled={!query.trim() || (request !== null && hits === null)}>Search</PushButton>
          <button type="button" className="ov-toggle" aria-pressed={scope === "ideas"} title="Show only project chats: Main, persistent agents and chats not connected to one yet" onClick={() => {
            const next = scope === "ideas" ? "all" : "ideas";
            setScope(next);
            if (request) search.startSearch(request.query, next, wsFilter);
          }}>
            {scope === "ideas" && <Icon name="check" />}
            {frame.narrow ? "Main + agents" : "Main and agents only"}
          </button>
        </form>
        <div className="ov-search-body">
          {!alone && (
            <section className="ov-hits" aria-label="Results">
              {showing === "results" ? (
                <>
                  <p className="ov-quiet" role="status">{hits === null ? "Searching…" : hits.length === 0 ? `Nothing matches “${request!.query}”.` : `${hits.length} ${hits.length === 1 ? "match" : "matches"}`}</p>
                  <ul>
                    {hits?.map((hit) => {
                      const a = hit.agentKey ? search.agentByKey.get(hit.agentKey) : undefined;
                      return (
                        <li key={`${hit.sessionId}:${hit.seq}`}>
                          <button type="button" aria-current={selection?.match?.hit === hit || undefined} onClick={() => setSelection({ sessionId: hit.sessionId, match: { ...request!, hit } })}>
                            <span className="ov-hit-title"><span>{titleOf(a, hit.agentTitle ?? "Untitled chat")}</span><time>{clock(hit.at, now)}</time></span>
                            <small>{whereOf(a, hit.provider)}</small>
                            <span className="ov-hit-text">{marked(snippetOf(hit, request!.query), request!.query)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : (
                <>
                  <div className="ov-hits-head">
                    <p className="ov-quiet">{sessions.length === 0 ? (showing === "need" ? "No chat waits for you." : showing === "done" ? "Everything is read." : "No chat has been read yet.") : `${sessions.length} ${sessions.length === 1 ? "chat" : "chats"}`}</p>
                    {showing === "done" && wsFilter === "all" && search.greenMarkItems.length > 0 && (
                      <button type="button" className="ov-link" disabled={search.marking} onClick={() => void search.handleMarkAllRead()}>Mark all as read</button>
                    )}
                  </div>
                  <ul>
                    {sessions.map((s) => {
                      const a = agentOf(s);
                      return (
                        <li key={s.sessionId}>
                          <button type="button" aria-current={sessionId === s.sessionId || undefined} onClick={() => setSelection({ sessionId: s.sessionId })}>
                            <span className="ov-hit-title">
                              <GlyphMark glyph={GLYPH[status(s) ?? ""] ?? null} />
                              <span>{titleOf(a, "A chat that is no longer listed")}</span>
                              {s.freshnessAt !== null && <time>{clock(s.freshnessAt, now)}</time>}
                            </span>
                            <small>{whereOf(a, s.sessionId.split(":")[0]!)}</small>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>
          )}
          {(!frame.narrow || alone) && (
            <section className="ov-reader" aria-label="Transcript">
              {!selection ? <p className="ov-quiet ov-reader-empty">Choose a chat to read it here.</p> : (
                <>
                  <header>
                    {alone && <ToolGroup><ToolButton icon="back" onClick={() => setSelection(null)}>Back</ToolButton></ToolGroup>}
                    <div>
                      <h2>{titleOf(agent, selection.match?.hit.agentTitle ?? "A chat that is no longer listed")}</h2>
                      <p>{agent ? `${whereOf(agent, "").replace(/, [^,]*$/, "")}. ${chatState(agent, world)}` : "Only its transcript is left."}</p>
                    </div>
                    {selection.match && history && <PushButton onClick={() => setSelection({ sessionId: selection.sessionId })}>Latest messages</PushButton>}
                    {!selection.match && history && dotBySessionId.get(history.sessionId)?.status === "done" && (
                      <PushButton disabled={search.marking} onClick={() => void search.handleMarkSessionRead(history.sessionId, history.latestAssistantSeq, history.latestAssistantUid)}>Mark as read</PushButton>
                    )}
                    {agent && wsOf(agent)
                      ? <PushButton onClick={() => onPlace(wsOf(agent)!, places.of(agent).kind === "main" ? null : agent.ideaId ?? null)}>{places.of(agent).kind === "main" ? "Open Main" : "Open agent"}</PushButton>
                      : agent?.id && <PushButton onClick={() => open(agent.id)}>Open chat</PushButton>}
                  </header>
                  <Messages
                    key={`${selection.sessionId}:${selection.match?.hit.seq ?? ""}`}
                    messages={history?.messages ?? null}
                    matchSeq={current?.seq ?? null}
                    you={agent?.dispatch ? "Prompt" : "You"}
                    chat={agent ? kindName(agent) : PROVIDER[selection.sessionId.split(":")[0]!] ?? "Agent"}
                    by={agent?.id ?? null}
                    now={now}
                    status={!current ? "Loading…" : !history ? (selection.match ? "This match is gone. Search again." : "This chat could not be read.") : history.messages.length === 0 ? "Nothing recent has been said here." : null}
                  />
                  {target && (
                    <MessageBox key={target.agent.id} targets={[target]} only={target} selectedIdeaId={target.ideaId}
                      draft={drafts[`chat:${target.agent.id}`] ?? ""} onDraft={(text) => onDraft(`chat:${target.agent.id}`, text)} onSent={() => {}} />
                  )}
                </>
              )}
            </section>
          )}
        </div>
      </main>
      {finding && (
        <Sheet title="Find a chat for a message" onClose={() => setFinding(false)}>
          <FindChat workstreams={workstreams} draft={drafts.find ?? ""} onDraft={(text) => onDraft("find", text)} flash={flash} />
        </Sheet>
      )}
    </FrameView>
  );
}

function Messages({ messages, matchSeq, you, chat, by, now, status }: {
  messages: readonly TranscriptMessageView[] | null;
  matchSeq: number | null;
  /** Who writes to the chat. A worker gets its messages from another agent. */
  you: string;
  chat: string;
  /** The chat's agent, by ID. */
  by: string | null;
  now: number;
  status: string | null;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const match = useRef<HTMLLIElement | null>(null);
  const placed = useRef(false);
  useEffect(() => {
    const el = box.current;
    if (!el || !messages || placed.current) return;
    placed.current = true;
    if (match.current) match.current.scrollIntoView({ block: "center" });
    else el.scrollTop = el.scrollHeight;
  }, [messages]);
  return (
    <div className="ov-reader-body" ref={box} tabIndex={0} role="region" aria-label="Messages">
      {status && <p className="ov-quiet">{status}</p>}
      <ol>
        {messages?.map((m) => (
          <li key={m.seq} ref={m.seq === matchSeq ? match : undefined} aria-current={m.seq === matchSeq || undefined}>
            <div><strong>{m.role === "user" ? you : chat}</strong><time>{clock(m.at, now)}</time></div>
            <Said message={m} by={by} />
          </li>
        ))}
      </ol>
    </div>
  );
}

/** The server cuts the snippet from the whole message. When that is not all the user's own words, it is cut again from those. */
export function snippetOf(hit: Pick<TranscriptSearchHit, "role" | "body" | "snippet">, query: string): string {
  if (hit.role !== "user" || !parseTyped(hit.body)) return hit.snippet;
  const text = typedText(hit.body).replace(/\s+/g, " ").trim();
  const low = text.toLowerCase();
  const at = Math.max(0, query.toLowerCase().split(/\s+/).filter(Boolean).map((w) => low.indexOf(w)).find((i) => i >= 0) ?? 0);
  const from = at > 60 ? text.indexOf(" ", at - 60) + 1 : 0;
  return `${from > 0 ? "..." : ""}${text.slice(from, from + 160)}${text.length > from + 160 ? "..." : ""}`;
}

function Said({ message, by }: { message: TranscriptMessageView; by: string | null }) {
  const typed = message.role === "user" ? parseTyped(message.body) : null;
  if (!typed) return <Prose source={message.body} by={by} />;
  return <><div className="ov-typed"><TypedContext typed={typed} by={by} whole /></div>{typed.request && <Prose source={typed.request} by={by} />}</>;
}
