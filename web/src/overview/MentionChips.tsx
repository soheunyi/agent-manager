// The notes that go along with a message, above its text. Each opens to show the words that are sent.

import { useEffect, useState } from "react";
import type { AtlasNote } from "../../../shared/projectAtlas.ts";
import { Icon } from "../icons.tsx";
import { hintsOf, mentionOf, type Mention, type MentionState } from "../research/mention.ts";
import { IconButton, PushButton, useDismiss } from "./controls.tsx";

/** What became of a mentioned note, and the note as it is now. */
export type NoteNow = (mention: Mention) => { state: MentionState; note?: AtlasNote };

const SAYS: Partial<Record<NonNullable<MentionState>, string>> = { changed: "Changed", gone: "Deleted" };

export function MentionChips({ mentions, noteNow, onRemove, onRenew }: {
  mentions: readonly Mention[];
  noteNow: NoteNow;
  onRemove: (mention: Mention) => void;
  onRenew: (fresh: Mention) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const ref = useDismiss(open !== null, () => setOpen(null), ".ov-refs");
  const hints = hintsOf(mentions);
  const keyOf = (m: Mention) => `${m.root}\n${m.id}`;
  const at = mentions.findIndex((m) => keyOf(m) === open);
  // Its message was sent, or another place has the box now.
  useEffect(() => {
    if (open !== null && at < 0) setOpen(null);
  }, [open, at]);
  if (mentions.length === 0) return null;
  const shown = mentions[at];
  const now = shown && noteNow(shown);
  const named = (m: Mention, i: number) => (hints[i] ? `${m.title}, ${hints[i]}` : m.title);
  return (
    <>
      <ul className="ov-refs" aria-label="Notes that go along with this message">
        {mentions.map((m, i) => {
          const says = SAYS[noteNow(m).state ?? "same"];
          return (
            <li key={keyOf(m)} className="ov-ref">
              <button type="button" className="ov-ref-name" aria-expanded={i === at} aria-label={`Show the note: ${named(m, i)}${says ? `. ${says} on the map` : ""}`} title={m.title}
                onClick={() => setOpen(i === at ? null : keyOf(m))}>
                <span>@{m.title}</span>
                {hints[i] && <small className="ov-ref-hint">{hints[i]}</small>}
                {says && <small className={says === SAYS.gone ? "is-bad" : ""}>{says}</small>}
              </button>
              <button type="button" className="ov-ref-remove" aria-label={`Remove the note: ${named(m, i)}`} title="Remove" onClick={() => onRemove(m)}><Icon name="close" /></button>
            </li>
          );
        })}
      </ul>
      {shown && now && (
        <div className="ov-ref-view" ref={ref} role="dialog" aria-label={`The note: ${named(shown, at)}`}>
          <header>
            <div>
              <h2>@{shown.title}</h2>
              <p>{now.state === "changed" ? "The note was changed after you mentioned it. These older words are sent."
                : now.state === "gone" ? "This note was deleted from the map. Its words are still sent, unless you remove it here."
                : "These words are sent with your message."}</p>
            </div>
            <IconButton icon="close" label="Close" onClick={() => setOpen(null)} />
          </header>
          <div className="ov-ref-text" tabIndex={0}>
            <p>{shown.text}</p>
            {now.state === "changed" && now.note && (
              <>
                <h3>The note now</h3>
                <p>{now.note.text.trim() || "Empty"}</p>
              </>
            )}
          </div>
          {now.state === "changed" && now.note?.text.trim() && (
            <footer><PushButton onClick={() => onRenew(mentionOf(now.note!, shown.root))}>Use the new words</PushButton></footer>
          )}
        </div>
      )}
    </>
  );
}
