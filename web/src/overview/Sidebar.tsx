// Global navigation (the dark rail) and the open workstream's own navigation beside it.

import { useState } from "react";
import type { IdeaView } from "../../../shared/types.ts";
import { Icon, type IconName } from "../icons.tsx";
import { GlyphMark, IconButton, MenuButton, type MenuItem } from "./controls.tsx";
import { ideaRows, type Glyph } from "./model.ts";

export type Section = "workstreams" | "search" | "sessions" | "timeline" | "phone";

const SECTIONS: { id: Section; icon: IconName; label: string }[] = [
  { id: "workstreams", icon: "workstreams", label: "Workstreams" },
  { id: "search", icon: "search", label: "Search & Triage" },
  { id: "sessions", icon: "sessions", label: "All sessions" },
  { id: "timeline", icon: "timeline", label: "Timeline" },
  { id: "phone", icon: "phone", label: "Phone access" },
];

/**
 * `alert` explains why All sessions is marked: the providers' limits and sign-ins are shown there.
 * `waiting` counts what needs the user in all workstreams, for the pages that do not show it themselves.
 */
export function Rail({ section, onSection, alert, waiting }: { section: Section; onSection: (s: Section) => void; alert: string | null; waiting: number }) {
  return (
    <nav className="ov-rail" aria-label="Global">
      <span className="ov-brand" title="Agent Manager"><Icon name="brand" /></span>
      {SECTIONS.map(({ id, icon, label }) => {
        const why = id === "sessions" ? alert : id === "workstreams" && section !== id && waiting > 0 ? `${waiting} waiting for you.` : null;
        const marked = why !== null;
        const name = marked ? `${label}. ${why}` : label;
        return (
          <button key={id} type="button" className={`ov-rail-btn is-${id}`} aria-label={name} title={name}
            aria-current={section === id ? "page" : undefined} onClick={() => onSection(id)}>
            <Icon name={icon} />
            {marked && <GlyphMark glyph="need" />}
          </button>
        );
      })}
    </nav>
  );
}

export interface StreamRow {
  id: string;
  name: string;
  glyph: Glyph | null;
  count: number;
  /** The same in words, where there is room for them. */
  note: string;
}

export function StreamList({ streams, title, notes, onStream, onCreate }: {
  streams: StreamRow[];
  title: string;
  /** Shows the state in words instead of a number. */
  notes?: boolean;
  onStream: (id: string) => void;
  onCreate: ((name: string) => Promise<unknown>) | null;
}) {
  const [creating, setCreating] = useState(false);
  if (streams.length === 0 && !onCreate) return null;
  return (
    <div className="ov-side-foot">
      <div className="ov-side-title">
        <h2>{title}</h2>
        {onCreate && <IconButton icon="plus" label="New workstream" onClick={() => setCreating(true)} />}
      </div>
      {creating && onCreate && <NameForm label="Workstream name" action="Create" onSave={onCreate} onClose={() => setCreating(false)} />}
      <div className="ov-side-streams">
        {streams.map((s) => (
          <button key={s.id} type="button" className="ov-row is-stream" title={s.name} onClick={() => onStream(s.id)}>
            <span>{s.name}</span>
            {notes ? s.note && <span className="ov-row-count">{s.note}</span> : s.count > 0 && <span className="ov-row-count">{s.count}</span>}
            <GlyphMark glyph={s.glyph} />
          </button>
        ))}
      </div>
    </div>
  );
}

/** A name field with its own error, so a failed save keeps what was typed. */
export function NameForm({ label, initial = "", action, onSave, onClose }: {
  label: string;
  initial?: string;
  action: string;
  onSave: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="ov-name-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim() || busy) return;
        setBusy(true);
        setError(null);
        onSave(name.trim()).then(onClose, (err: unknown) => {
          setError(err instanceof Error ? err.message : String(err));
          setBusy(false);
        });
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <input autoFocus value={name} maxLength={80} aria-label={label} placeholder={label} disabled={busy} onChange={(e) => setName(e.target.value)} />
      {error && <p role="alert">{error}</p>}
      <div>
        <button type="submit" className="ov-btn is-primary" disabled={busy || !name.trim()}>{action}</button>
        <button type="button" className="ov-btn" onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

export function Sidebar({ width, name, note, menu, onRename, ideas, ideaMark, selectedIdeaId, pages, streams, onHub, onSelectIdea, onAddIdea, onStream, onCreate }: {
  width?: number;
  name: string;
  note: string | null;
  /** Actions on this workstream, under the list of the others. */
  menu: (rename: () => void) => MenuItem[];
  onRename: ((name: string) => Promise<unknown>) | null;
  /** Null while they are not known yet. */
  ideas: readonly IdeaView[] | null;
  ideaMark: (idea: IdeaView) => Glyph | null;
  selectedIdeaId: string | null;
  /** The rows above the Ideas. */
  pages: { label: string; current: boolean; onSelect: () => void }[];
  /** The other workstreams. */
  streams: StreamRow[];
  onHub: boolean;
  onSelectIdea: (id: string) => void;
  onAddIdea: ((name: string) => Promise<unknown>) | null;
  onStream: (id: string) => void;
  onCreate: ((name: string) => Promise<unknown>) | null;
}) {
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const rows = ideaRows((ideas ?? []).filter((i) => (i.status !== "done" && i.status !== "dropped") || i.pending || i.id === selectedIdeaId));
  return (
    <aside className="ov-side" style={{ width }} aria-label="Workstream">
      {renaming && onRename ? (
        <NameForm label="Workstream name" initial={name} action="Rename" onSave={onRename} onClose={() => setRenaming(false)} />
      ) : (
        <div className="ov-side-head">
          <div>
            <h1>{name}</h1>
            {note && <p>{note}</p>}
          </div>
          <MenuButton icon="swap" label="Switch or edit workstream" groups={[
            streams.map((s) => ({ label: s.name, mark: <GlyphMark glyph={s.glyph} />, onSelect: () => onStream(s.id) })),
            menu(() => setRenaming(true)),
          ]} />
        </div>
      )}
      <nav aria-label="Workstream pages">
        {pages.map((p) => (
          <button key={p.label} type="button" className="ov-row" aria-current={p.current ? "page" : undefined} onClick={p.onSelect}><span>{p.label}</span></button>
        ))}
      </nav>
      <div className="ov-side-ideas">
        <div className="ov-side-title">
          <h2>Ideas</h2>
          {onAddIdea && <IconButton icon="plus" label="New Idea" onClick={() => setAdding(true)} />}
        </div>
        {adding && onAddIdea && <NameForm label="Idea name" action="Add" onSave={onAddIdea} onClose={() => setAdding(false)} />}
        {rows.map(({ idea, depth }) => (
          <button key={idea.id} type="button" className={`ov-row ${depth > 0 ? "is-sub" : ""}`} style={depth > 1 ? { paddingLeft: 12 + 14 * depth } : undefined}
            aria-current={idea.id === selectedIdeaId ? "true" : undefined} onClick={() => onSelectIdea(idea.id)}>
            <span>{idea.name}</span>
            <GlyphMark glyph={ideaMark(idea)} />
          </button>
        ))}
        {ideas && rows.length === 0 && !adding && <p className="ov-quiet">No open Ideas.</p>}
      </div>
      <StreamList streams={streams} title={onHub ? "On the home hub" : "Other workstreams"} onStream={onStream} onCreate={onCreate} />
    </aside>
  );
}
