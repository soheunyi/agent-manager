// One plain message box: it writes to the chat of the selected Idea, or to Main.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { EligibleDestination } from "../../../shared/router.ts";
import type { RouterSendRequest } from "../../../shared/types.ts";
import { sendRouterMessage } from "../api.ts";
import { leftOf } from "../leftOf.ts";
import { Icon } from "../icons.tsx";
import { MAX_TEXT, renewed, withNotes, withoutMention, type Mention } from "../research/mention.ts";
import { useDismiss } from "./controls.tsx";
import { MentionChips, type NoteNow } from "./MentionChips.tsx";
import { kindName } from "./model.ts";

export const targetName = (t: EligibleDestination): string =>
  t.placeKind === "main" ? "Main" : t.ideaName ?? t.agent.title;

/** A new value, or how to get it from the latest one. */
export type Change<T> = T | ((now: T) => T);
const NO_MENTIONS: readonly Mention[] = [];
export interface BoxNote {
  text: string;
  bad: boolean;
}
/** Sending that outlives the box. */
export interface Outgoing {
  busy: boolean;
  note: BoxNote | null;
  onNote: (note: BoxNote | null) => void;
  send: (request: Omit<RouterSendRequest, "draftId">) => Promise<void>;
}

export function MessageBox({ targets, selectedIdeaId, chatId = null, only = null, about = null, draft, onDraft, onSent, focus = null, onFocused, cursor, onCursor, mentions = NO_MENTIONS, onMentions, noteNow, outgoing }: {
  targets: EligibleDestination[];
  /** An Idea, or null when Main or nothing is selected. */
  selectedIdeaId: string | null;
  /** The chat shown above the box, when an Idea has more than one. */
  chatId?: string | null;
  /** The one chat this box writes to, where no other can be chosen. */
  only?: EligibleDestination | null;
  /** The Idea without a chat that a message to Main is about. Main cannot see where it was written, so the message says it. */
  about?: string | null;
  draft: string;
  onDraft: (text: Change<string>) => void;
  onSent: () => void;
  /** The field should take the focus, once: with the cursor at the end, or where the user left it. */
  focus?: "end" | "kept" | null;
  onFocused?: () => void;
  /** Where the user left the cursor in this draft. The field itself forgets it when it shows another one. */
  cursor?: readonly [number, number];
  onCursor?: (at: readonly [number, number]) => void;
  /** Notes that go along with the message. */
  mentions?: readonly Mention[];
  onMentions?: (change: (now: readonly Mention[]) => readonly Mention[]) => void;
  noteNow?: NoteNow;
  /** Set where the box can close while a message is on its way. */
  outgoing?: Outgoing;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [ownBusy, setBusy] = useState(false);
  const [ownNote, setOwnNote] = useState<BoxNote | null>(null);
  const busy = outgoing?.busy ?? ownBusy;
  const note = outgoing ? outgoing.note : ownNote;
  const setNote = outgoing?.onNote ?? setOwnNote;
  // Selecting another Idea moves the message there. The draft stays.
  useEffect(() => {
    setPicked(null);
    setOwnNote(null);
  }, [selectedIdeaId]);
  // A second try with the same text and target keeps its ID, so the server never delivers it twice.
  const attempt = useRef<{ id: string; what: string } | null>(null);
  const field = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);
  useEffect(() => {
    const el = field.current;
    if (!focus || !el) return;
    if (focus === "end" || document.activeElement !== el) {
      el.focus({ preventScroll: focus === "kept" });
      const [from, to] = (focus === "kept" && cursor) || [el.value.length, el.value.length];
      el.setSelectionRange(from, to);
    }
    onFocused?.();
  }, [focus]);

  const inIdea = targets.filter((t) => t.ideaId !== null && t.ideaId === selectedIdeaId);
  const ofIdea = inIdea.find((t) => t.agent.id === chatId) ?? inIdea[0];
  const target = only ?? targets.find((t) => t.agent.id === picked) ?? ofIdea ?? targets.find((t) => t.placeKind === "main") ?? null;
  const aboutIdea = about !== null && !only && !picked && !ofIdea && target?.placeKind === "main" ? about : null;
  const hint = !target
    ? targets.length > 0 ? "This project has no Main chat. Choose who gets the message." : "No chat here can get messages yet."
    : selectedIdeaId && !ofIdea && !picked && !aboutIdea ? `This agent has no connected chat, so the message goes to ${targetName(target)}.` : null;
  const text = draft.trim();
  const sentText = text && withNotes(aboutIdea ? `About the persistent agent "${aboutIdea}":\n\n${text}` : text, mentions);
  const tooLong = sentText.length > MAX_TEXT
    ? `This is ${sentText.length.toLocaleString("en-US")} characters, and a message can have ${MAX_TEXT.toLocaleString("en-US")}. Shorten it${mentions.length > 0 ? " or remove a note" : ""}.` : null;

  const send = async () => {
    if (!target || !text || tooLong || busy) return;
    const request: Omit<RouterSendRequest, "draftId"> = {
      targetAgentId: target.agent.id,
      expectedWorkstreamId: target.workstreamId,
      expectedIdeaId: target.ideaId,
      expectedProvider: target.agent.source,
      expectedKind: target.agent.kind,
      expectedSessionId: target.liveSessionId,
      expectedPaneId: target.livePaneId,
      text: sentText,
      mode: "send",
      confirmed: true,
    };
    if (outgoing) return outgoing.send(request);
    const what = JSON.stringify([target.agent.id, sentText]);
    if (attempt.current?.what !== what) attempt.current = { id: crypto.randomUUID(), what };
    setBusy(true);
    setNote(null);
    try {
      const sent = await sendRouterMessage({ ...request, draftId: attempt.current.id });
      attempt.current = null;
      onDraft((now) => leftOf(now, draft));
      // One that got new words meanwhile was not sent with them.
      onMentions?.((now) => now.filter((m) => !mentions.includes(m)));
      setNote(sent.deliveryState === "uncertain"
        ? { text: sent.deliveryNote, bad: true }
        // The conversation above says how the message fares. Only one sent elsewhere needs a word here.
        : target.agent.id === chatId ? null
        : { text: ["submitted", "picked_up"].includes(sent.deliveryState) ? `Sent to ${targetName(target)}.` : `Sent to ${targetName(target)}, which had not read it yet.`, bad: false });
      onSent();
    } catch (err) {
      setNote({ text: `Not sent. ${err instanceof Error ? err.message : String(err)}`, bad: true });
    } finally {
      setBusy(false);
    }
  };

  const shown = busy ? { text: `Sending to ${target ? targetName(target) : "the chat"}…`, bad: false } : tooLong ? { text: tooLong, bad: true } : note ?? (hint ? { text: hint, bad: false } : null);
  return (
    <div className="ov-composer">
      {open && (
        <TargetList
          targets={targets}
          current={target?.agent.id ?? null}
          onPick={(id) => {
            setPicked(id);
            setOpen(false);
            setNote(null);
            field.current?.focus();
          }}
          onClose={() => setOpen(false)}
        />
      )}
      {shown && <p className={`ov-composer-note ${shown.bad ? "is-bad" : ""}`} role="status">{shown.text}</p>}
      <form
        className="ov-composer-box"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {onMentions && noteNow && (
          <MentionChips mentions={mentions} noteNow={noteNow} onRemove={(m) => {
            onMentions((now) => withoutMention(now, m));
            field.current?.focus();
          }} onRenew={(m) => onMentions((now) => renewed(now, m))} />
        )}
        <textarea
          ref={field}
          rows={1}
          value={draft}
          placeholder={mentions.length === 0 ? "Write a message" : mentions.length === 1 ? "Write a message about this note" : "Write a message about these notes"}
          aria-label="Message"
          onChange={(e) => {
            onDraft(e.target.value);
            setNote(null);
          }}
          onBlur={(e) => onCursor?.([e.currentTarget.selectionStart, e.currentTarget.selectionEnd])}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="ov-composer-row">
          <button
            type="button"
            className="ov-to"
            aria-haspopup="listbox"
            aria-expanded={open}
            disabled={targets.length === 0 || only !== null}
            onClick={() => setOpen(!open)}
          >
            <span className="ov-to-label">To:</span>
            <span className="ov-to-name">{!target ? "Choose" : target === ofIdea && !only ? "This agent" : aboutIdea ? "Main, about this agent" : targetName(target)}</span>
            {!only && <Icon name="swap" />}
          </button>
          <button type="submit" className="ov-send" aria-label="Send" title="Send (⌘Enter)" disabled={!text || tooLong !== null || !target || busy}>
            <Icon name="send" />
          </button>
        </div>
      </form>
    </div>
  );
}

function TargetList({ targets, current, onPick, onClose }: {
  targets: EligibleDestination[];
  current: string | null;
  onPick: (agentId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const id = useId();
  const ref = useDismiss(true, onClose, ".ov-to");
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return targets
      .filter((t) => `${targetName(t)} ${t.agent.title}`.toLowerCase().includes(q))
      .sort((a, b) => Number(b.placeKind === "main") - Number(a.placeKind === "main"));
  }, [targets, query]);
  const active = Math.min(at, shown.length - 1);
  useEffect(() => {
    document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, id]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length > 0) setAt((active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = shown[active];
      if (target) onPick(target.agent.id);
    }
  };
  return (
    <div className="ov-targets" ref={ref}>
      <label className="ov-targets-search">
        <Icon name="search" />
        <input
          autoFocus
          role="combobox"
          aria-label="Send to"
          aria-expanded="true"
          aria-controls={id}
          aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
          placeholder="Search chats"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
        />
      </label>
      <ul role="listbox" id={id} aria-label="Chats">
        {shown.map((t, i) => (
          <li
            key={t.agent.key}
            id={`${id}-${i}`}
            role="option"
            aria-selected={t.agent.id === current}
            className={i === active ? "is-active" : ""}
            onPointerMove={() => setAt(i)}
            onClick={() => onPick(t.agent.id)}
          >
            <span>
              <span className="ov-target-name">{targetName(t)}</span>
              <span className="ov-target-sub">{kindName(t.agent)}{t.placeKind === "thread" ? "" : `, ${t.agent.title}`}</span>
            </span>
            {t.agent.id === current && <Icon name="check" />}
          </li>
        ))}
      </ul>
      {shown.length === 0 && <p className="ov-targets-empty">No chat matches “{query}”.</p>}
    </div>
  );
}
