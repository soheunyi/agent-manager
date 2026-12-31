// A list to pick one thing from by typing part of its name: Command-K, and the Idea that a chat moves to.

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { Icon } from "../icons.tsx";
import { useEscape } from "../useEscape.ts";
import { GlyphMark, type Mark } from "./controls.tsx";

const APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const JUMP_KEYS = APPLE ? "⌘K" : "Ctrl K";
export const isJumpKey = (e: globalThis.KeyboardEvent): boolean =>
  e.key.toLowerCase() === "k" && (APPLE ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.shiftKey && !e.altKey;

export interface JumpRow {
  key: string;
  label: string;
  mark: Mark | null;
  note: string;
  onPick: () => void;
}
export interface JumpGroup {
  title: string;
  rows: JumpRow[];
}

const LIMIT = 40;

/** Every typed word has to be in the name, in any order. Names that start with the first word come first. */
export function matching(groups: readonly JumpGroup[], query: string): JumpGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  let left = LIMIT;
  return groups.flatMap((g) => {
    const found = g.rows.filter((r) => words.every((w) => r.label.toLowerCase().includes(w)));
    const starts = (r: JumpRow) => words.length > 0 && r.label.toLowerCase().startsWith(words[0]!);
    const rows = [...found.filter(starts), ...found.filter((r) => !starts(r))].slice(0, left);
    left -= rows.length;
    return rows.length > 0 ? [{ ...g, rows }] : [];
  });
}

export function Jump({ label, placeholder, groups, idle, onClose }: {
  label: string;
  placeholder: string;
  groups: readonly JumpGroup[];
  /** What shows before anything is typed. Everything, when left out. */
  idle?: readonly JumpGroup[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const id = useId();
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  const shown = matching(query.trim() ? groups : idle ?? groups, query);
  const rows = shown.flatMap((g) => g.rows);
  const active = Math.min(at, rows.length - 1);
  /** Closing without a choice gives the focus back. */
  const dismiss = () => {
    onClose();
    before?.focus?.({ preventScroll: true });
  };
  // For a press outside the field, after a click on a heading of the list.
  useEscape(true, dismiss);
  useEffect(() => {
    document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, id]);
  const pick = (index: number) => {
    const row = rows[index];
    if (!row) return;
    onClose();
    row.onPick();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" || isJumpKey(e.nativeEvent)) {
      e.preventDefault();
      e.nativeEvent.stopImmediatePropagation(); // the page has its own use for these keys
      dismiss();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length > 0) setAt((active + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(active);
    } else if (e.key === "Tab") e.preventDefault(); // the field is the only stop
  };
  let index = -1;
  return (
    <div className="ov-jump-scrim" onPointerDown={(e) => e.target === e.currentTarget && dismiss()}>
      <div className="ov-jump" role="dialog" aria-modal="true" aria-label={label} onKeyDown={onKeyDown}>
        <label>
          <Icon name="search" />
          <input autoFocus role="combobox" aria-label={label} aria-expanded="true" aria-controls={id} aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
            placeholder={placeholder} value={query} onChange={(e) => {
              setQuery(e.target.value);
              setAt(0);
            }} />
        </label>
        <div className="ov-jump-list" role="listbox" id={id} aria-label={label}>
          {shown.map((g, i) => (
            <div key={`${g.title}:${i}`} role="group" aria-label={g.title}>
              <p aria-hidden="true">{g.title}</p>
              {g.rows.map((r) => {
                const mine = ++index;
                return (
                  <div key={r.key} id={`${id}-${mine}`} role="option" aria-selected={mine === active} className={r.mark === "need" ? "is-need" : ""}
                    onPointerMove={() => setAt(mine)} onClick={() => pick(mine)}>
                    <span className="ov-stream-mark"><GlyphMark glyph={r.mark} /></span>
                    <span>{r.label}</span>
                    <small>{r.note}</small>
                  </div>
                );
              })}
            </div>
          ))}
          {rows.length === 0 && <p className="ov-jump-none">{query.trim() ? `Nothing is called “${query.trim()}”.` : "There is nothing to choose from."}</p>}
        </div>
      </div>
    </div>
  );
}
