// The workstreams as tabs along the top: one click to switch, and editing kept apart in the open tab's own menu.

import { useState, type DragEvent, type KeyboardEvent } from "react";
import { Icon } from "../icons.tsx";
import { GlyphMark, IconButton, MenuButton, useDismiss, type MenuItem } from "./controls.tsx";
import { JUMP_KEYS } from "./Jump.tsx";
import { NameForm } from "./Sidebar.tsx";
import { fitTabs, moved, type StreamRow } from "./streams.ts";

export interface StreamTabsProps {
  rows: StreamRow[];
  currentId: string;
  /** The room for all tabs together. */
  width: number;
  onStream: (id: string) => void;
  /** Null while the hub cannot take a new one. */
  onCreate: ((name: string) => Promise<unknown>) | null;
  onOrder: (ids: string[]) => void;
  onJump: () => void;
}

export function StreamTabs({ rows, currentId, width, onStream, onCreate, onOrder, onJump, menu, onRename }: StreamTabsProps & {
  /** What can be done to the open workstream. */
  menu: (rename: () => void) => MenuItem[][];
  onRename: (name: string) => Promise<unknown>;
}) {
  const [form, setForm] = useState<"rename" | "create" | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null);
  const pop = useDismiss(form !== null, () => setForm(null));
  const { shown, more } = fitTabs(rows, currentId, width);
  const ids = rows.map((r) => r.id);
  const overTab = (e: DragEvent, id: string) => {
    if (dragged === null) return;
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    setDrop(id === dragged ? null : { id, after: e.clientX > box.left + box.width / 2 });
  };
  const end = () => {
    setDragged(null);
    setDrop(null);
  };
  const nudge = (e: KeyboardEvent, id: string) => {
    const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    const target = ids[ids.indexOf(id) + step];
    if (!e.shiftKey || step === 0 || !target) return;
    e.preventDefault();
    onOrder(moved(ids, id, target, step > 0));
  };
  const name = (label: string, initial: string, action: string, save: (name: string) => Promise<unknown>) => (
    <div className="ov-tab-form" ref={pop}><NameForm label={label} initial={initial} action={action} onSave={save} onClose={() => setForm(null)} /></div>
  );
  return (
    <nav className="ov-streams" aria-label="Workstreams">
      {shown.map((r) => {
        const open = r.id === currentId;
        return (
          <div
            key={r.id}
            className={["ov-stream", open && "is-open", r.mark === "need" && "is-need", r.id === dragged && "is-dragged", drop?.id === r.id && (drop.after ? "is-after" : "is-before")].filter(Boolean).join(" ")}
            draggable={form === null}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", r.name);
              setDragged(r.id);
            }}
            onDragOver={(e) => overTab(e, r.id)}
            onDrop={(e) => {
              e.preventDefault();
              if (dragged && drop) onOrder(moved(ids, dragged, drop.id, drop.after));
              end();
            }}
            onDragEnd={end}
          >
            <button type="button" className="ov-stream-main" aria-current={open ? "page" : undefined} title={r.name} aria-keyshortcuts="Shift+ArrowLeft Shift+ArrowRight"
              onClick={() => !open && onStream(r.id)} onKeyDown={(e) => nudge(e, r.id)}>
              {r.mark && <span className="ov-stream-mark"><GlyphMark glyph={r.mark} /></span>}
              <span className="ov-stream-text"><strong>{r.name}</strong><small>{r.note}</small></span>
            </button>
            {open && <MenuButton icon="more" label={`Edit ${r.name}`} groups={menu(() => setForm("rename"))} />}
            {open && form === "rename" && name("Workstream name", r.name, "Rename", onRename)}
          </div>
        );
      })}
      {more.length > 0 && (
        <MenuButton icon="swap" label="More workstreams" text={`${more.length} more`} mark={<GlyphMark glyph={more.find((r) => r.mark === "need") ? "need" : more.find((r) => r.mark === "new") ? "new" : null} />}
          groups={[more.map((r) => ({ key: r.id, label: r.name, lead: <GlyphMark glyph={r.mark} />, note: r.note, onSelect: () => onStream(r.id) }))]} />
      )}
      <div className="ov-streams-end">
        <button type="button" className="ov-tool" aria-label="Jump to a workstream or Idea" title="Jump to a workstream or Idea" onClick={onJump}><Icon name="search" /><kbd>{JUMP_KEYS}</kbd></button>
        {onCreate && <IconButton icon="plus" label="New workstream" onClick={() => setForm("create")} />}
        {form === "create" && onCreate && name("Workstream name", "", "Create", onCreate)}
      </div>
    </nav>
  );
}
