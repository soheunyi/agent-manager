// Global navigation (the dark rail) and the open workstream's own navigation beside it.

import { useState } from "react";
import type { IdeaView } from "../../../shared/types.ts";
import { Icon, type IconName } from "../icons.tsx";
import { GlyphMark, IconButton, MenuButton, type MenuItem } from "./controls.tsx";
import type { Home } from "./home.ts";
import { ideaRows, type Glyph } from "./model.ts";
import type { StreamRow } from "./streams.ts";
import type { StreamTabsProps } from "./StreamTabs.tsx";

export type Section = "workstreams" | "search" | "sessions" | "timeline" | "phone";

const SECTIONS: { id: Section; icon: IconName; label: string }[] = [
  { id: "workstreams", icon: "workstreams", label: "Projects" },
  { id: "search", icon: "search", label: "Search & Triage" },
  { id: "sessions", icon: "sessions", label: "All sessions" },
  { id: "phone", icon: "settings", label: "Settings" },
];
/** Pages that are reached from another one, which stays marked in the rail. */
const PARENT: Partial<Record<Section, Section>> = { timeline: "sessions" };

/**
 * `alert` explains why All sessions is marked: the providers' limits and sign-ins are shown there.
 * `waiting` counts what needs the user in all workstreams, for the pages that do not show it themselves.
 */
export function Rail({ section, onSection, home, alert, waiting }: { section: Section; onSection: (s: Section) => void; home: Home; alert: string | null; waiting: number }) {
  const brand = `Project Atlas. ${home.label}`;
  return (
    <nav className="ov-rail" aria-label="Global">
      <button type="button" className="ov-brand" aria-label={brand} title={brand} onClick={home.onGo}><Icon name="brand" /></button>
      {SECTIONS.map(({ id, icon, label }) => {
        const why = id === "sessions" ? alert : id === "workstreams" && section !== id && waiting > 0 ? `${waiting} waiting for you.` : null;
        const marked = why !== null;
        const name = marked ? `${label}. ${why}` : label;
        return (
          <button key={id} type="button" className={`ov-rail-btn is-${id}`} aria-label={name} title={name}
            aria-current={section === id ? "page" : PARENT[section] === id ? "true" : undefined} onClick={() => onSection(id)}>
            <Icon name={icon} />
            {marked && <GlyphMark glyph="need" />}
          </button>
        );
      })}
    </nav>
  );
}

/** The workstreams in the drawer on a phone, where there is no room for tabs. */
function StreamList({ streams, onStream, onCreate, onJump }: {
  streams: StreamRow[];
  onStream: (id: string) => void;
  onCreate: ((name: string) => Promise<unknown>) | null;
  onJump: () => void;
}) {
  const [creating, setCreating] = useState(false);
  return (
    <div className="ov-side-foot">
      <div className="ov-side-title">
        <h2>Other projects</h2>
        <IconButton icon="search" label="Jump to a project or agent" onClick={onJump} />
        {onCreate && <IconButton icon="plus" label="New project" onClick={() => setCreating(true)} />}
      </div>
      {creating && onCreate && <NameForm label="Project name" action="Create" onSave={onCreate} onClose={() => setCreating(false)} />}
      <div className="ov-side-streams">
        {streams.map((s) => (
          <button key={s.id} type="button" className={`ov-row is-stream ${s.mark === "need" ? "is-need" : ""}`} title={s.name} onClick={() => onStream(s.id)}>
            <span>{s.name}<small>{s.note}</small></span>
            <GlyphMark glyph={s.mark} />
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
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        // The form can be in a sheet, which must stay open.
        e.stopPropagation();
        onClose();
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

export function Sidebar({ width, phone, ideas, ideaMark, ideaNote, selectedIdeaId, pages, onSelectIdea, onAddIdea, addLabel }: {
  width?: number;
  /** On a phone the drawer also names the workstream, edits it and leads to the others. Elsewhere the tabs do. */
  phone: { tabs: StreamTabsProps; menu: (rename: () => void) => MenuItem[][]; onRename: (name: string) => Promise<unknown> } | null;
  /** Null while they are not known yet. */
  ideas: readonly IdeaView[] | null;
  ideaMark: (idea: IdeaView) => Glyph | null;
  ideaNote?: (idea: IdeaView) => string | null;
  selectedIdeaId: string | null;
  /** The rows above the Ideas. */
  pages: { label: string; mark?: Glyph | null; current: boolean; onSelect: () => void }[];
  onSelectIdea: (id: string) => void;
  onAddIdea: ((name: string) => Promise<unknown>) | null;
  /** What the name field of a new Idea asks for. */
  addLabel?: string;
}) {
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const rows = ideaRows((ideas ?? []).filter((i) => (i.status !== "done" && i.status !== "dropped") || i.pending || i.id === selectedIdeaId));
  const own = phone?.tabs.rows.find((r) => r.id === phone.tabs.currentId);
  return (
    <aside className="ov-side" style={{ width }} aria-label="Project">
      {phone && own && (renaming ? (
        <NameForm label="Project name" initial={own.name} action="Rename" onSave={phone.onRename} onClose={() => setRenaming(false)} />
      ) : (
        <div className="ov-side-head">
          <div><h1>{own.name}</h1></div>
          <MenuButton icon="more" label="Edit project" groups={phone.menu(() => setRenaming(true))} />
        </div>
      ))}
      <nav aria-label="Project pages">
        {pages.map((p) => (
          <button key={p.label} type="button" className="ov-row" aria-current={p.current ? "page" : undefined} onClick={p.onSelect}><span>{p.label}</span><GlyphMark glyph={p.mark ?? null} /></button>
        ))}
      </nav>
      <div className="ov-side-ideas">
        <div className="ov-side-title">
          <h2>Agents</h2>
          {onAddIdea && <IconButton icon="plus" label="New agent" onClick={() => setAdding(true)} />}
        </div>
        {adding && onAddIdea && <NameForm label={addLabel ?? "Agent name"} action="Add" onSave={onAddIdea} onClose={() => setAdding(false)} />}
        {rows.map(({ idea, depth }) => (
          <button key={idea.id} type="button" className={`ov-row ${depth > 0 ? "is-sub" : ""}`} style={depth > 1 ? { paddingLeft: 12 + 14 * depth } : undefined}
            aria-current={idea.id === selectedIdeaId ? "true" : undefined} onClick={() => onSelectIdea(idea.id)}>
            <span>{idea.name}</span>
            {ideaNote?.(idea) && <span className="ov-row-count">{ideaNote(idea)}</span>}
            <GlyphMark glyph={ideaMark(idea)} />
          </button>
        ))}
        {ideas && rows.length === 0 && !adding && <p className="ov-quiet">No open agents.</p>}
      </div>
      {phone && <StreamList streams={phone.tabs.rows.filter((r) => r.id !== phone.tabs.currentId)} onStream={phone.tabs.onStream} onCreate={phone.tabs.onCreate} onJump={phone.tabs.onJump} />}
    </aside>
  );
}
