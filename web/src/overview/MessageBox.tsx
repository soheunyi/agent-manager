// One plain message box: it writes to the chat of the selected Idea, or to Main.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { EligibleDestination } from "../../../shared/router.ts";
import { sendRouterMessage } from "../api.ts";
import { Icon } from "../icons.tsx";
import { useDismiss } from "./controls.tsx";
import { kindName } from "./model.ts";

export const targetName = (t: EligibleDestination): string =>
  t.placeKind === "main" ? "Main" : t.ideaName ?? t.agent.title;

export function MessageBox({ targets, selectedIdeaId, chatId = null, only = null, about = null, draft, onDraft, onSent, focus = false, onFocused }: {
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
  onDraft: (text: string) => void;
  onSent: () => void;
  /** The field should take the focus, once, with the cursor at the end. */
  focus?: boolean;
  onFocused?: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  // Selecting another Idea moves the message there. The draft stays.
  useEffect(() => {
    setPicked(null);
    setNote(null);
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
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    onFocused?.();
  }, [focus]);

  const inIdea = targets.filter((t) => t.ideaId !== null && t.ideaId === selectedIdeaId);
  const ofIdea = inIdea.find((t) => t.agent.id === chatId) ?? inIdea[0];
  const target = only ?? targets.find((t) => t.agent.id === picked) ?? ofIdea ?? targets.find((t) => t.placeKind === "main") ?? null;
  const aboutIdea = about !== null && !only && !picked && !ofIdea && target?.placeKind === "main" ? about : null;
  const hint = !target
    ? targets.length > 0 ? "This workstream has no Main chat. Choose who gets the message." : "No chat here can get messages yet."
    : selectedIdeaId && !ofIdea && !picked && !aboutIdea ? `This Idea has no chat, so the message goes to ${targetName(target)}.` : null;
  const text = draft.trim();
  const sentText = aboutIdea && text ? `About the Idea "${aboutIdea}":\n\n${text}` : text;

  const send = async () => {
    if (!target || !text || busy) return;
    const what = JSON.stringify([target.agent.id, sentText]);
    if (attempt.current?.what !== what) attempt.current = { id: crypto.randomUUID(), what };
    setBusy(true);
    setNote(null);
    try {
      const sent = await sendRouterMessage({
        draftId: attempt.current.id,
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
      });
      attempt.current = null;
      onDraft("");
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

  const shown = busy ? { text: `Sending to ${target ? targetName(target) : "the chat"}…`, bad: false } : note ?? (hint ? { text: hint, bad: false } : null);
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
        <textarea
          ref={field}
          rows={1}
          value={draft}
          placeholder="Write a message"
          aria-label="Message"
          onChange={(e) => {
            onDraft(e.target.value);
            setNote(null);
          }}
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
            <span className="ov-to-name">{!target ? "Choose" : target === ofIdea && !only ? "This Idea" : aboutIdea ? "Main, about this Idea" : targetName(target)}</span>
            {!only && <Icon name="swap" />}
          </button>
          <button type="submit" className="ov-send" aria-label="Send" title="Send (⌘Enter)" disabled={!text || !target || busy}>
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
