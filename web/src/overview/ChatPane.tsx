// A conversation: what was said in the chat, what was sent to it from here, and what changed since the last look.

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { parseTyped, type TypedMessage } from "../../../shared/typedMessage.ts";
import type { AgentView, AttentionTriageSnapshot } from "../../../shared/types.ts";
import { PushButton } from "./controls.tsx";
import { findPlace, mergeConversation, sentState, type Entry, type ReadingPlace } from "./conversation.ts";
import { WithMath } from "./Formula.tsx";
import { clock, kindName } from "./model.ts";
import { FileLink, PlainProse, Prose } from "./Prose.tsx";
import { watchScroll, type ScrollWatch } from "./scrolling.ts";
import type { MessageLog } from "./useMessages.ts";
import { useTranscript, type Transcript } from "./useTranscript.ts";

const LONG_MESSAGE = 900;
/** A selected passage only has to be recognised. */
const LONG_QUOTE = 280;
const NEAR_END = 48;
/** Conversations already opened at their first new message in this visit. */
const opened = new Set<string>();
/** The message at the top of each conversation that was left before its end, and how far it was scrolled past. */
const left = new Map<string, ReadingPlace>();

const messagesIn = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-entry]")];

export function ChatPane({ agent, chat, isMain, working, triage, logs, logsFailed, nameOf, news, since, now, onFindings, onOpen }: {
  agent: AgentView;
  /** What the chat is called above its messages. */
  chat: string;
  isMain: boolean;
  working: boolean;
  triage: AttentionTriageSnapshot | undefined;
  /** Null while they load. */
  logs: MessageLog[] | null;
  logsFailed: boolean;
  nameOf: (agentId: string) => string;
  /** Findings to sum up where the last look ended. Null in an Idea's own conversation. */
  news: string | null;
  since: number | null;
  now: number;
  onFindings: () => void;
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
  // With nothing new to divide, a line would only point at itself.
  const marked = since !== null && (markAt < entries.length || news !== null);

  const box = useRef<HTMLDivElement | null>(null);
  const mark = useRef<HTMLDivElement | null>(null);
  const placed = useRef(false);
  /** Placed among the messages that did load, for as long as others are missing. */
  const partly = useRef(false);
  /** The user scrolled or went to the newest message before that, so nothing moves the text away from them. */
  const byHand = useRef(false);
  const watch = useRef<ScrollWatch | null>(null);
  const atEnd = useRef(true);
  /** The size the last scroll position was read at. A resize moves the text by itself, which is not the user leaving the end. */
  const size = useRef("");
  /** The height before older messages were put on top, so the ones being read stay in place. */
  const before = useRef<number | null>(null);
  const [away, setAway] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = state !== "loading" && logs !== null;
  /** A part that could not be loaded can hold the message that was being read, so its place is kept until all is here. */
  const whole = ready && state !== "failed" && !logsFailed;
  const visit = `${agent.key}:${since}`;

  const settle = () => {
    const el = box.current;
    if (!el) return;
    const next = `${el.clientWidth}x${el.clientHeight}`;
    // Where the user went is their place, also among the messages that did load.
    const theirs = placed.current || byHand.current;
    if (theirs && atEnd.current && size.current !== next) {
      el.scrollTop = el.scrollHeight;
      watch.current?.note();
    }
    size.current = next;
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
    setAway(!atEnd.current);
    if (theirs) {
      const messages = messagesIn(el);
      const top = atEnd.current ? -1 : messages.findIndex((m) => m.offsetTop + m.offsetHeight > el.scrollTop);
      const entry = entries[top];
      if (entry) left.set(visit, { entry: entry.key, at: entry.at, past: el.scrollTop - messages[top]!.offsetTop });
      else left.delete(visit);
    }
    if (atEnd.current && document.visibilityState === "visible") transcript.markSeen();
  };
  const latest = useRef(settle);
  latest.current = settle;
  const takeOver = () => {
    if (placed.current) return;
    byHand.current = true;
    opened.add(visit);
  };
  const onScroll = () => {
    if (watch.current?.moved()) takeOver();
    settle();
  };
  const toEnd = () => {
    const el = box.current;
    if (!el) return;
    takeOver();
    el.scrollTop = el.scrollHeight;
    watch.current?.note();
    settle();
  };
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !ready) return;
    const place = !placed.current && (!partly.current || (whole && !byHand.current));
    const first = !opened.has(visit);
    partly.current = !whole;
    if (whole) {
      placed.current = true;
      opened.add(visit);
    }
    if (place) {
      // A return visit starts where the last one ended, and a look at another place comes back to the message being read.
      // Everything else starts at the newest message.
      const kept = left.get(visit);
      const found = kept && findPlace(entries, kept);
      const message = found && messagesIn(el)[found.index];
      el.scrollTop = message ? message.offsetTop + found.past
        : marked && first && mark.current ? mark.current.offsetTop - 12 : el.scrollHeight;
      size.current = `${el.clientWidth}x${el.clientHeight}`;
    } else if (before.current !== null) {
      el.scrollTop += el.scrollHeight - before.current;
      before.current = null;
    } else if (atEnd.current) el.scrollTop = el.scrollHeight;
    watch.current?.note();
    settle();
  }, [entries, ready, whole]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      if (placed.current || byHand.current) latest.current();
    });
    observer?.observe(el);
    const scrolls = watchScroll(el, el.firstElementChild);
    watch.current = scrolls;
    const onVisible = () => latest.current();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      observer?.disconnect();
      scrolls.stop();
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

  const app = kindName(agent);
  // Without a transcript a reply cannot be seen, so its absence says nothing.
  const said = state === "ready" || state === "missing";
  const onOpenChat = { label: agent.herdr ? "Go to pane" : `Open in ${app}`, run: onOpen };
  const message = (e: Entry) => (
    <Message key={e.key} entry={e} by={e.by ?? agent.id} now={now} folded={isMain} onOpen={onOpenChat}
      sent={e.from === "you" && (said || e.waits !== "reply") ? sentState(e, app, working, now) : null} />
  );
  const divider = marked && (
    <div ref={mark} className="ov-since"><span>New since {clock(since!, now).replace(/^Yesterday/, "yesterday")}</span></div>
  );
  const summary = (
    <Fragment key="news">
      {divider}
      {news && <p className="ov-news"><button type="button" className="ov-link" onClick={onFindings}>{news}</button></p>}
    </Fragment>
  );
  return (
    <div className="ov-chat-wrap">
      <div className="ov-chat" ref={box} onScroll={onScroll} tabIndex={0} role="log" aria-label={`Conversation with ${chat}`}>
        <div className="ov-chat-col">
          {history?.hasMore && (
            <div className="ov-chat-more">
              <button type="button" className="ov-link" disabled={busy} onClick={earlier}>{busy ? "Loading…" : "Show earlier messages"}</button>
              {failed && <p className="ov-quiet" role="alert">They could not be loaded. Try again.</p>}
            </div>
          )}
          {ready && <Unreadable state={state} agent={agent} chat={chat} empty={entries.length === 0} onOpen={onOpen} />}
          {ready && logsFailed && <p className="ov-quiet">What you sent from here could not be loaded. Trying again soon.</p>}
          {!ready && <p className="ov-quiet">Loading the conversation…</p>}
          {ready && entries.slice(0, markAt).map(message)}
          {ready && summary}
          {ready && entries.slice(markAt).map(message)}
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

const cut = (text: string, at: number): string => (text.length > at ? `${text.slice(0, at).trimEnd()}…` : text);

/** What a message of the user came with: the passages they commented on, and the files they attached. */
export function TypedContext({ typed, by, whole }: { typed: TypedMessage; by: string | null; whole: boolean }) {
  return (
    <>
      {typed.quotes.map((q, i) => (
        <div key={i} className="ov-remark">
          <blockquote><WithMath text={whole ? q.text : cut(q.text, LONG_QUOTE)} /></blockquote>
          {q.comment && <p><WithMath text={q.comment} /></p>}
        </div>
      ))}
      {typed.files.length > 0 && (
        <p className="ov-attached">{typed.files.map((f, i) => <span key={i}><FileLink path={f.path} line={null} by={by}>{f.name}</FileLink></span>)}</p>
      )}
      {typed.editor && <p className="ov-quiet">Sent with what was open in your editor</p>}
    </>
  );
}

function Message({ entry, by, now, folded, sent, onOpen }: {
  entry: Entry;
  /** The chat that wrote it. */
  by: string;
  now: number;
  folded: boolean;
  /** Where a message of the user has got to. Null for the messages of others. */
  sent: ReturnType<typeof sentState>;
  /** Opens the chat in its own app. */
  onOpen: { label: string; run: () => void };
}) {
  const [whole, setWhole] = useState(false);
  const time = <time dateTime={new Date(entry.at).toISOString()}>{clock(entry.at, now)}</time>;
  if (entry.from === "agent" && folded) {
    // In Main, the reports of other chats are background: one line until they are opened.
    return (
      <details className="ov-report" data-entry={entry.key}>
        <summary><strong>{entry.who}</strong> <span><PlainProse source={entry.text} /></span>{time}</summary>
        <Prose source={entry.text} by={by} />
      </details>
    );
  }
  if (entry.from === "you") {
    const typed = parseTyped(entry.text);
    const text = typed ? typed.request : entry.text;
    const long = !whole && (text.length > LONG_MESSAGE || Boolean(typed?.quotes.some((q) => q.text.length > LONG_QUOTE)));
    return (
      <article className="ov-said is-you" aria-label="You" data-entry={entry.key}>
        <div>
          {typed && <TypedContext typed={typed} by={by} whole={whole} />}
          {text && <p><WithMath text={whole ? text : cut(text, LONG_MESSAGE)} /></p>}
        </div>
        {long && <button type="button" className="ov-link" onClick={() => setWhole(true)}>Show all</button>}
        <footer>
          {sent && <span role="status">{sent.text}</span>}
          {sent?.open && <button type="button" className="ov-link" onClick={onOpen.run}>{onOpen.label}</button>}
          {time}
        </footer>
      </article>
    );
  }
  return (
    <article className="ov-said" aria-label={entry.who} data-entry={entry.key}>
      <header><strong>{entry.who}</strong>{time}{entry.state && <small>{entry.state}</small>}</header>
      <Prose source={entry.text} by={by} />
    </article>
  );
}
