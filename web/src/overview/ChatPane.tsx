// A conversation: what was said in the chat, what was sent to it from here, and what changed since the last look.

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AgentView, AttentionTriageSnapshot } from "../../../shared/types.ts";
import { PushButton } from "./controls.tsx";
import { mergeConversation, type Entry } from "./conversation.ts";
import { clock, kindName, type Change, type Changes } from "./model.ts";
import { Prose } from "./Prose.tsx";
import type { MessageLog } from "./useMessages.ts";
import { useTranscript, type Transcript } from "./useTranscript.ts";

const CHANGES_SHOWN = 4;
const LONG_MESSAGE = 900;
const NEAR_END = 48;
/** Conversations already opened at their first new message. Coming back to one in the same visit starts at its end. */
const opened = new Set<string>();

export function ChatPane({ agent, chat, isMain, triage, logs, nameOf, news, since, now, onSelectIdea, onOpen }: {
  agent: AgentView;
  /** What the chat is called above its messages. */
  chat: string;
  isMain: boolean;
  triage: AttentionTriageSnapshot | undefined;
  /** Null while they load. */
  logs: MessageLog[] | null;
  nameOf: (agentId: string) => string;
  /** Findings to sum up where the last look ended. Null in an Idea's own conversation. */
  news: Changes | null;
  since: number | null;
  now: number;
  onSelectIdea: (ideaId: string | null) => void;
  onOpen: () => void;
}) {
  const transcript = useTranscript(agent, triage);
  const { history, state } = transcript;
  const log = logs?.find((l) => l.to === agent.id)?.messages;
  const names = useRef(nameOf);
  names.current = nameOf;
  const entries = useMemo(
    () => mergeConversation(history?.messages ?? [], log ?? [], { chat, nameOf: (id) => names.current(id), hasMore: history?.hasMore ?? false }),
    [history, log, chat],
  );
  const firstNew = since === null ? entries.length : entries.findIndex((e) => e.at > since);
  const markAt = firstNew < 0 ? entries.length : firstNew;
  const hasNews = news !== null && news.rows.length > 0;
  // With nothing new to divide, a line would only point at itself.
  const marked = since !== null && (markAt < entries.length || (hasNews && news.fresh));

  const box = useRef<HTMLDivElement | null>(null);
  const mark = useRef<HTMLDivElement | null>(null);
  const placed = useRef(false);
  const atEnd = useRef(true);
  /** The size the last scroll position was read at. A resize moves the text by itself, which is not the user leaving the end. */
  const size = useRef("");
  /** The height before older messages were put on top, so the ones being read stay in place. */
  const before = useRef<number | null>(null);
  const [away, setAway] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = state !== "loading" && logs !== null;

  const settle = () => {
    const el = box.current;
    if (!el) return;
    const next = `${el.clientWidth}x${el.clientHeight}`;
    if (placed.current && atEnd.current && size.current !== next) el.scrollTop = el.scrollHeight;
    size.current = next;
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
    setAway(!atEnd.current);
    if (atEnd.current && document.visibilityState === "visible") transcript.markSeen();
  };
  const latest = useRef(settle);
  latest.current = settle;
  const toEnd = () => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
    settle();
  };
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !ready) return;
    if (!placed.current) {
      placed.current = true;
      const visit = `${agent.key}:${since}`;
      const first = !opened.has(visit);
      opened.add(visit);
      // A return visit starts where the last one ended. Everything else starts at the newest message.
      el.scrollTop = marked && first && mark.current ? mark.current.offsetTop - 12 : el.scrollHeight;
      size.current = `${el.clientWidth}x${el.clientHeight}`;
    } else if (before.current !== null) {
      el.scrollTop += el.scrollHeight - before.current;
      before.current = null;
    } else if (atEnd.current) el.scrollTop = el.scrollHeight;
    settle();
  }, [entries, ready]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (placed.current) latest.current();
    });
    observer?.observe(el);
    const onVisible = () => latest.current();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const earlier = () => {
    setBusy(true);
    setFailed(false);
    transcript.loadEarlier().then(() => {
      before.current = box.current?.scrollHeight ?? null;
    }, () => setFailed(true)).finally(() => setBusy(false));
  };

  const divider = marked && (
    <div ref={mark} className="ov-since"><span>New since {clock(since!, now).replace(/^Yesterday/, "yesterday")}</span></div>
  );
  const summary = (
    <Fragment key="news">
      {divider}
      {hasNews && (news.fresh || since === null || entries.length === 0) && <News news={news} onSelect={onSelectIdea} />}
    </Fragment>
  );
  return (
    <div className="ov-chat-wrap">
      <div className="ov-chat" ref={box} onScroll={settle} tabIndex={0} role="log" aria-label={`Conversation with ${chat}`}>
        <div className="ov-chat-col">
          {history?.hasMore && (
            <div className="ov-chat-more">
              <button type="button" className="ov-link" disabled={busy} onClick={earlier}>{busy ? "Loading…" : "Show earlier messages"}</button>
              {failed && <p className="ov-quiet" role="alert">They could not be loaded. Try again.</p>}
            </div>
          )}
          {ready && <Unreadable state={state} agent={agent} chat={chat} empty={entries.length === 0} onOpen={onOpen} />}
          {!ready && <p className="ov-quiet">Loading the conversation…</p>}
          {ready && entries.slice(0, markAt).map((e) => <Message key={e.key} entry={e} now={now} folded={isMain} />)}
          {ready && summary}
          {ready && entries.slice(markAt).map((e) => <Message key={e.key} entry={e} now={now} folded={isMain} />)}
        </div>
      </div>
      {away && ready && <button type="button" className="ov-to-end" onClick={toEnd}>Newest message</button>}
    </div>
  );
}

/** Says why messages are missing, instead of showing a conversation with holes in it as if it were whole. */
function Unreadable({ state, agent, chat, empty, onOpen }: { state: Transcript["state"]; agent: AgentView; chat: string; empty: boolean; onOpen: () => void }) {
  if (state === "ready" || state === "loading") return null;
  const app = kindName(agent);
  const why = state === "failed" ? "This conversation could not be read. It is tried again when the chat changes."
    : state === "missing" ? (empty ? `Nothing recent has been said here, or the app is still reading this chat.` : `${chat} has not answered yet.`)
    : app === "Antigravity" ? `Antigravity does not let the app read its chats. You can write to ${chat} here, and you see only what you sent. Its answers are in Antigravity.`
    : `This ${app} chat cannot be read here yet. You can write to it, and its answers are in ${app}.`;
  return (
    <div className="ov-unreadable">
      <p>{why}</p>
      {state === "none" && <PushButton onClick={onOpen}>{agent.herdr ? "Go to pane" : `Open in ${app}`}</PushButton>}
    </div>
  );
}

function News({ news, onSelect }: { news: Changes; onSelect: (ideaId: string | null) => void }) {
  const [all, setAll] = useState(false);
  const rows = all ? news.rows : news.rows.slice(0, CHANGES_SHOWN);
  const row = (c: Change): ReactNode => (
    <li key={c.id}>
      <button type="button" onClick={() => onSelect(c.idea?.id ?? null)}>{c.idea?.name ?? "The workstream"}</button>
      <p>{c.text}</p>
    </li>
  );
  return (
    <section className="ov-news" aria-label="Findings">
      <h2>{news.fresh ? `${news.rows.length} new finding${news.rows.length === 1 ? "" : "s"}` : "Latest findings"}</h2>
      <ul>{rows.map(row)}</ul>
      {news.rows.length > rows.length && <button type="button" className="ov-link" onClick={() => setAll(true)}>Show {news.rows.length - rows.length} more</button>}
    </section>
  );
}

function Message({ entry, now, folded }: { entry: Entry; now: number; folded: boolean }) {
  const [whole, setWhole] = useState(false);
  const time = <time dateTime={new Date(entry.at).toISOString()}>{clock(entry.at, now)}</time>;
  if (entry.from === "agent" && folded) {
    // In Main, the reports of other chats are background: one line until they are opened.
    return (
      <details className="ov-report">
        <summary><strong>{entry.who}</strong> <span>{entry.text}</span>{time}</summary>
        <Prose source={entry.text} />
      </details>
    );
  }
  if (entry.from === "you") {
    const long = entry.text.length > LONG_MESSAGE && !whole;
    return (
      <article className="ov-said is-you" aria-label="You">
        <div>{long ? `${entry.text.slice(0, LONG_MESSAGE).trimEnd()}…` : entry.text}</div>
        {long && <button type="button" className="ov-link" onClick={() => setWhole(true)}>Show all</button>}
        <footer>{entry.state && <span>{entry.state}</span>}{time}</footer>
      </article>
    );
  }
  return (
    <article className="ov-said" aria-label={entry.who}>
      <header><strong>{entry.who}</strong>{time}</header>
      <Prose source={entry.text} />
    </article>
  );
}
