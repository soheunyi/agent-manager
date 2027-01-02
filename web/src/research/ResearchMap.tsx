// The map of the research: notes placed by hand, lines between them, and ways into the records and sources behind them.

import { applyNodeChanges, BaseEdge, ConnectionMode, EdgeLabelRenderer, Handle, Position, ReactFlow, type Edge, type EdgeProps, type InternalNode, type Node, type NodeProps, type ReactFlowInstance } from "@xyflow/react";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { AtlasNote } from "../../../shared/projectAtlas.ts";
import { Icon } from "../icons.tsx";
import { IconButton, MenuButton, PointMenu, ToolButton, ToolGroup } from "../overview/controls.tsx";
import { FileReader, PlainProse, Prose } from "../overview/Prose.tsx";
import { drawLines, type Drawn, type Order } from "./lines.ts";
import { linkGroups, type LinkPlace } from "./linkPlaces.ts";
import { allText, newId, newNote, NOTE_WIDTH, noteName, noteParts } from "./notes.ts";
import { refWithin } from "./Reader.tsx";
import type { MapMode, Research, ResearchStore } from "./store.ts";
import { tidy } from "./tidy.ts";

const SIDES = [Position.Right, Position.Bottom, Position.Left, Position.Top];
/** Below this zoom the small text is no longer readable. */
const READABLE = 0.8;
/** The zoom a map opens at when all of it would be too small, and the least one a chosen note is brought into view with. */
const OPENING = 0.9;
/** On a map seen from far away the lines get wider, so that they do not fade. It goes in steps, so most zooming draws nothing again. */
const farOf = (zoom: number): number => Math.min(2.5, Math.max(1, Math.round(8 / zoom) / 10));
/** The tools stand below the notes. In a narrow column there are two rows of them, as in research.css. */
const toolsHeight = (width: number): number => (width <= 480 ? 104 : 64);
const fit = (width: number) => ({ padding: { top: "8px", left: "24px", right: "24px", bottom: `${toolsHeight(width)}px` }, maxZoom: 1.15, minZoom: 0.2 }) as const;

export function MapSwitch({ mode, onMode }: { mode: MapMode; onMode: (mode: MapMode) => void }) {
  return (
    <div role="group" className="ov-group" aria-label="Map">
      <ToolButton pressed={mode === "research"} onClick={() => onMode("research")}>Notes</ToolButton>
      <ToolButton pressed={mode === "agents"} onClick={() => onMode("agents")}>Agents</ToolButton>
    </div>
  );
}

const Held = createContext<{ store: ResearchStore; research: Research; onMenu?: (id: string, at: { x: number; y: number }) => void } | null>(null);
const useHeld = () => useContext(Held)!;

function Editor({ note }: { note: AtlasNote }) {
  const { store } = useHeld();
  const [text, setText] = useState(() => store.wordsOf(note));
  const field = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    // A new card is hidden until it is measured, and a hidden field takes no focus.
    let frame = 0;
    const take = (left: number) => {
      const el = field.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      if (document.activeElement === el) el.setSelectionRange(el.value.length, el.value.length);
      else if (left > 0) frame = requestAnimationFrame(() => take(left - 1));
    };
    take(30);
    return () => cancelAnimationFrame(frame);
  }, []);
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  return (
    <textarea ref={field} className="rs-edit nodrag nopan nowheel" rows={1} placeholder="Write a thought" aria-label="Note text" value={text}
      onChange={(e) => {
        setText(e.target.value);
        store.typed(note.id, e.target.value);
      }} onBlur={(e) => store.finish(note.id, e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.blur();
        }
      }} />
  );
}

/** Held while a note is chosen, these keys keep the notes that are chosen already. */
const withOthers = (e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }): boolean => e.shiftKey || e.metaKey || e.ctrlKey;
const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\.$/, "")}.`;
const several = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);

function NoteCard({ id }: NodeProps) {
  const { store, research, onMenu } = useHeld();
  const pick = useRef<HTMLButtonElement | null>(null);
  const note = research.fresh?.id === id ? research.fresh : research.map.notes.find((n) => n.id === id);
  if (!note) return null;
  const { title, large, rest } = noteParts(note.text);
  const [history, files] = [[...new Set(note.history)], [...new Set(note.files)]];
  const editing = research.editing === id;
  const selected = research.selected === id || research.more.includes(id);
  const open = (e: { stopPropagation: () => void }, ref: Parameters<ResearchStore["read"]>[0]) => {
    e.stopPropagation();
    store.read(ref);
  };
  return (
    <>
      <div className={`ov-node rs-note ${large ? "is-large" : ""} ${selected ? "selected" : ""}`} data-color={note.color || undefined} role="group" aria-label={noteName(note)}
        style={note.height ? { minHeight: note.height } : undefined}
        onClick={(e) => {
          // In an open note and on a link these keys have their own use.
          if (withOthers(e) && !(e.target as Element).closest("a, textarea, .ov-file")) store.choose(id);
          else store.set({ selected: id });
          // A click on the words chooses the note as its button does, so the keyboard goes on from here.
          if (!(e.target as Element).closest("button, a, textarea")) pick.current?.focus({ preventScroll: true });
        }}
        onContextMenu={(e) => {
          // Links, words being written and chosen words keep the menu of the browser.
          const words = window.getSelection();
          if (!onMenu || (e.target as Element).closest("a, textarea, .rs-behind, .ov-file") || (words && !words.isCollapsed && words.containsNode(e.currentTarget, true))) return;
          const now = store.get();
          if (now.editing === id || !now.map.notes.find((n) => n.id === id)?.text.trim()) return;
          e.preventDefault();
          // The note is not chosen: that could move the map. A key gives no place of its own in every browser.
          const card = e.currentTarget.getBoundingClientRect();
          onMenu(id, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: card.left + 16, y: card.top + 16 });
        }}
        onDoubleClick={(e) => {
          if (!(e.target as Element).closest(".rs-behind, .ov-file")) store.set({ selected: id, editing: id });
        }}>
        {/* It lies under the text and its links, so none of them is inside a button. */}
        {!editing && (
          <button ref={pick} type="button" className="rs-pick" aria-pressed={selected} aria-label={`Choose the note: ${noteName(note)}`}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || research.selected !== id || research.more.length > 0 || withOthers(e)) return;
              e.preventDefault();
              store.set({ editing: id });
            }} />
        )}
        {editing ? <Editor note={note} /> : (
          <div className="rs-note-text">
            {title !== null && <div className="ov-node-name"><PlainProse source={title || "Empty note"} /></div>}
            {rest && <Prose source={rest} />}
          </div>
        )}
        {!editing && history.length + files.length > 0 && (
          <span className="rs-behind">
            {history.length > 0 && (
              <button type="button" className="nodrag" onClick={(e) => open(e, history.length === 1 ? { kind: "record", name: history[0]! } : { kind: "index", noteId: id })}>
                <Icon name="record" />{several(history.length, "Record", "records")}
              </button>
            )}
            {files.length > 0 && (
              <button type="button" className="nodrag is-source" onClick={(e) => open(e, files.length === 1 ? { kind: "source", path: files[0]! } : { kind: "index", noteId: id })}>
                <Icon name="source" />{several(files.length, "Source", "sources")}
              </button>
            )}
          </span>
        )}
      </div>
      {research.fresh?.id !== id && SIDES.map((side) => <Handle key={side} id={`dot-${side}`} type="source" position={side} className="connect-dot" title="Drag to connect" />)}
    </>
  );
}

const box = (n: InternalNode) => ({ x: n.internals.positionAbsolute.x, y: n.internals.positionAbsolute.y, w: n.measured.width ?? 0, h: n.measured.height ?? 0 });

function Line({ id, source, target, selected, data }: EdgeProps) {
  const { store } = useHeld();
  const drawn = data?.drawn as Drawn | null | undefined;
  if (!drawn) return null;
  return (
    <>
      <BaseEdge id={id} path={drawn.line} interactionWidth={18} />
      <path className="rs-head" d={drawn.head} />
      {selected && (
        <EdgeLabelRenderer>
          <button type="button" className="connection-remove visible nodrag nopan" aria-label="Remove this line" title="Remove this line"
            style={{ transform: `translate(-50%, -50%) translate(${drawn.middle[0]}px, ${drawn.middle[1]}px)` }}
            onClick={() => store.disconnect(source, target)}>×</button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const NODE_TYPES = { note: NoteCard };
const EDGE_TYPES = { line: Line };
const nodesOf = (notes: readonly AtlasNote[]): Node[] => notes.map((n) => ({ id: n.id, type: "note", position: { x: n.x, y: n.y }, width: n.width ?? NOTE_WIDTH, data: {} }));

export function ResearchMap({ store, research, places, lead, expanded, onExpanded, onCarry, onMention, onProject, hidden, flash }: {
  store: ResearchStore;
  research: Research;
  /** Where a note can be linked to. Absent on a page without agents, which then has no Agents map either. */
  places?: LinkPlace[];
  /** Goes before the switch between the maps. */
  lead: ReactNode;
  /** The map has the page to itself, because there is no room for the conversation beside it. */
  expanded: boolean;
  /** Goes to the conversation, with false. */
  onExpanded?: (next: boolean) => void;
  /** Puts a note in the message being written. */
  onCarry?: (note: AtlasNote) => void;
  /** Lets a note go along with the message being written. */
  onMention?: (note: AtlasNote) => void;
  /** Shows which project this is, to change it. */
  onProject?: () => void;
  hidden: boolean;
  flash: (text: string, bad?: boolean) => void;
}) {
  const { map, fresh, selected, editing } = research;
  /** The notes from before a project went away stay in the store. Shown, they would look as if they could be changed. */
  const ready = research.state === "ready";
  const flow = useRef<ReactFlowInstance | null>(null);
  const canvas = useRef<HTMLDivElement | null>(null);
  /** The user chose what the map shows. Until then it follows the width of its column. */
  const moved = useRef(store.kept.view !== null);
  /** Some notes are out of sight. */
  const [partly, setPartly] = useState(false);
  const [far, setFar] = useState(() => farOf(store.kept.view?.zoom ?? 1));
  const shown = useMemo(() => (fresh ? [...map.notes, fresh] : map.notes), [map.notes, fresh]);
  const [nodes, setNodes] = useState(() => nodesOf(shown));
  useEffect(() => setNodes((prev) => nodesOf(shown).map((n) => ({ ...prev.find((p) => p.id === n.id), ...n }))), [shown]);

  const settle = () => {
    const rf = flow.current;
    const area = canvas.current;
    const { notes } = store.get().map;
    // A column that is closed or closing has no room to fit anything into.
    if (!rf || !area || notes.length === 0 || area.clientWidth <= 48 || area.clientHeight <= 8 + toolsHeight(area.clientWidth)) return;
    const [left, top] = [Math.min(...notes.map((n) => n.x)), Math.min(...notes.map((n) => n.y))];
    const [right, low] = [Math.max(...notes.map((n) => n.x + (n.width ?? NOTE_WIDTH))), Math.max(...rf.getNodes().map((n) => n.position.y + (n.measured?.height ?? 0)))];
    const zoom = Math.min((area.clientWidth - 48) / (right - left), (area.clientHeight - 8 - toolsHeight(area.clientWidth)) / (low - top));
    // Where all of it would be too small to read, it opens at its beginning and the rest is a drag away.
    if (zoom < READABLE) void rf.setViewport({ x: 16 - left * OPENING, y: 8 - top * OPENING, zoom: OPENING });
    else void rf.fitView(fit(area.clientWidth));
  };
  const look = () => {
    const rf = flow.current;
    const area = canvas.current;
    if (!rf || !area) return;
    const { x, y, zoom } = rf.getViewport();
    setPartly(rf.getNodes().some((n) => {
      const [left, top] = [n.position.x * zoom + x, n.position.y * zoom + y];
      return left < -1 || top < -1 || left + (n.measured?.width ?? 0) * zoom > area.clientWidth + 1 || top + (n.measured?.height ?? 0) * zoom > area.clientHeight + 1;
    }));
  };
  const latest = useRef({ settle, look });
  latest.current = { settle, look };
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      // The keyboard of a phone changes the size too, and the words being typed stay where they are.
      if (!moved.current && store.get().editing === null) latest.current.settle();
      latest.current.look();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // The first notes arrive after the map itself, and their heights a moment later.
  const drawn = nodes.length > 0 && nodes.every((n) => n.measured?.height);
  const placed = useRef(false);
  useEffect(() => {
    if (!drawn) return;
    // Only once. A note that is added or deleted later leaves the map where it is.
    if (!moved.current && !placed.current) latest.current.settle();
    placed.current = true;
    latest.current.look();
  }, [drawn, nodes.length]);

  // A note chosen elsewhere comes into view. One that can be seen already leaves the map where it is.
  useEffect(() => {
    if (!selected || hidden) return;
    const timer = setTimeout(() => {
      const card = canvas.current?.querySelector(`[data-id="${CSS.escape(selected)}"]`)?.getBoundingClientRect();
      const area = canvas.current?.getBoundingClientRect();
      const node = flow.current?.getInternalNode(selected);
      if (!card || !area || !node || !flow.current) return;
      const fits = card.left >= area.left && card.right <= area.right && card.top >= area.top && card.bottom <= area.bottom - 52;
      // A note taller than the map can never be seen whole.
      if (fits || (card.height > area.height - 52 && card.top < area.bottom - 52 && card.bottom > area.top)) return;
      moved.current = true;
      const zoom = Math.max(flow.current.getZoom(), OPENING);
      const at = box(node);
      void flow.current.setCenter(at.x + at.w / 2, at.y + Math.min(at.h, (area.height - 72) / zoom) / 2, { zoom, duration: 220 });
    }, 60);
    return () => clearTimeout(timer);
  }, [selected, hidden]);

  const add = (at?: { x: number; y: number }) => {
    const area = canvas.current?.getBoundingClientRect();
    if (!flow.current || !area) return;
    const p = flow.current.screenToFlowPosition(at ?? { x: area.left + area.width / 2 - 110, y: area.top + area.height / 2 - 24 });
    store.addNote(newNote(newId(), p.x, p.y));
  };
  const chosen = store.chosen;
  /** Moves only the chosen notes when there are several, and otherwise any. */
  const tidyUp = () => {
    flushSync(() => store.finishOpen());
    const { map: now } = store.get();
    const cards = new Map([...canvas.current?.querySelectorAll<HTMLElement>(".react-flow__node") ?? []].map((el) => [el.dataset.id, el]));
    const notes = now.notes.map((n) => ({ id: n.id, x: n.x, y: n.y, w: cards.get(n.id)?.offsetWidth ?? 0, h: cards.get(n.id)?.offsetHeight ?? 0, group: n.group }));
    // A note that was never drawn has no size to go by.
    if (notes.some((n) => !n.h)) return;
    const places = tidy(notes, now.edges, store.chosen.length > 1 ? new Set(store.chosen) : null);
    store.place(places);
    flash(places.size === 0 ? "Nothing to tidy" : `Moved ${several(places.size, "one note", "notes")}`);
  };
  const carried = chosen.length > 1 ? undefined : map.notes.find((n) => n.id === selected);
  const linked = carried ? research.links.filter((l) => l.noteId === carried.id).map((l) => l.place) : [];
  const toggle = (place: string) => {
    if (carried) store.link(carried.id, place, !linked.includes(place)).catch((err: unknown) => flash(err instanceof Error ? err.message : String(err), true));
  };
  // While a note is dragged the lines keep their order on each side, and a side gets a new one only with other lines.
  const dragging = nodes.some((n) => n.dragging);
  const order = useRef<Order | undefined>(undefined);
  const paths = useMemo(() => drawLines(
    nodes.map((n) => ({ id: n.id, ...n.position, w: n.measured?.width ?? n.width ?? NOTE_WIDTH, h: n.measured?.height ?? 0 })),
    map.edges, dragging ? order.current : undefined,
  ), [nodes, map.edges, dragging]);
  useLayoutEffect(() => {
    order.current = paths.order;
  }, [paths]);
  const names = useMemo(() => new Map(map.notes.map((n) => [n.id, noteName(n)])), [map.notes]);
  const lines = (ready ? map.edges : []).map((e, i): Edge => ({
    id: `${e.from}-${e.to}-${i}`, ariaLabel: `Line from “${names.get(e.from) ?? "a note"}” to “${names.get(e.to) ?? "a note"}”`, data: { drawn: paths.lines[i] }, source: e.from, target: e.to, type: "line", selected: research.line?.from === e.from && research.line.to === e.to,
  }));
  // Tidy, an undo or another window can take notes out of sight.
  useEffect(() => {
    if (!dragging) latest.current.look();
  }, [nodes, dragging]);
  const toTalk = expanded && onExpanded && <IconButton icon="chat" label="Show the conversation" onClick={() => onExpanded(false)} />;
  /** The note whose menu is open, and where. */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const held = useMemo(() => ({ store, research, onMenu: onMention && ((id: string, at: { x: number; y: number }) => setMenu({ id, ...at })) }), [store, research, !onMention]);
  const asked = ready && !hidden && menu ? map.notes.find((n) => n.id === menu.id) : undefined;
  const mention = (id: string) => {
    // An open note is finished first, so that its words are the ones the user sees.
    flushSync(() => store.finishOpen());
    const note = store.get().map.notes.find((n) => n.id === id);
    if (note) onMention?.(note);
  };
  const readFile = useMemo(() => (written: string) => {
    const ref = refWithin(store.get(), "", written);
    return ref && (() => store.read(ref));
  }, [store, research.state, research.root, research.records]);

  return (
    <Held.Provider value={held}>
      <FileReader.Provider value={readFile}>
      <div className="ideas is-overview is-column rs-map" aria-label="Notes" role="region"
        onKeyDown={(e) => {
          if (e.target instanceof HTMLTextAreaElement || !ready || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== "z") return;
          e.preventDefault();
          store.undo();
        }}>
        <div className="ov-map-head">
          {lead}
          {places && <div className="ov-map-title"><MapSwitch mode={research.mode} onMode={(mode) => store.setMode(mode)} /></div>}
          {ready && (
            <>
              {research.canUndo && <ToolGroup><IconButton icon="undo" label="Undo the last map change (⌘Z)" onClick={() => store.undo()} /></ToolGroup>}
              <div className="rs-draw"><ToolGroup>
                <ToolButton icon="plus" aria-label="New note" title="New note" onClick={() => add()}>Note</ToolButton>
                <ToolButton icon="align" onClick={tidyUp} title={`Shorten and untangle the connections. ${chosen.length > 1 ? "Moves only the chosen notes." : "To move only some notes, choose them first with Shift."}`}>Tidy</ToolButton>
              </ToolGroup></div>
              <div className="rs-word"><ToolGroup>
                <ToolButton icon="record" aria-label="Records and sources" title="Records and sources" onClick={() => store.read({ kind: "index", noteId: null })}>Records</ToolButton>
                {toTalk}
              </ToolGroup></div>
            </>
          )}
          {!ready && toTalk && <ToolGroup>{toTalk}</ToolGroup>}
        </div>
        <SaveLine store={store} research={research} flash={flash} />
        <div className="idea-layout">
          <div ref={canvas} className="idea-canvas is-free" tabIndex={-1} style={{ "--rs-far": far } as CSSProperties}
            onDoubleClick={(e) => ready && (e.target as Element).classList.contains("react-flow__pane") && add({ x: e.clientX - 12, y: e.clientY - 18 })}
            onKeyDown={(e) => {
              if (!(e.target instanceof HTMLTextAreaElement) && ready && e.key === "Escape") store.set({ selected: null, line: null });
            }}>
            <ReactFlow
              nodes={ready ? nodes : []}
              edges={lines}
              onEdgesChange={(changes) => {
                // Going from one line to another reports both, in the order of the map.
                const picks = changes.filter((c) => c.type === "select");
                const line = lines.find((l) => picks.some((c) => c.id === l.id && c.selected));
                if (line) store.set({ selected: null, line: { from: line.source, to: line.target } });
                else if (lines.some((l) => l.selected && picks.some((c) => c.id === l.id))) store.set({ line: null });
              }}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              defaultViewport={store.kept.view ?? undefined}
              onNodesChange={(changes) => setNodes((prev) => {
                const next = applyNodeChanges(changes.filter((c) => c.type !== "select" && c.type !== "remove"), prev);
                // The rest of a group goes along while one of its notes is dragged.
                const drag = changes.find((c) => c.type === "position" && c.dragging && c.position);
                const from = drag?.type === "position" ? map.notes.find((n) => n.id === drag.id) : undefined;
                if (drag?.type !== "position" || !drag.position || !from?.group) return next;
                const [dx, dy] = [drag.position.x - from.x, drag.position.y - from.y];
                return next.map((n) => {
                  const mate = n.id === from.id ? undefined : map.notes.find((m) => m.id === n.id && m.group === from.group);
                  return mate ? { ...n, position: { x: mate.x + dx, y: mate.y + dy } } : n;
                });
              })}
              onNodeDragStop={(e, node) => store.move(node.id, node.position.x, node.position.y, !withOthers(e))}
              onConnectEnd={(e, connection) => {
                // Any part of a card is a target, not only its dots.
                const { clientX, clientY } = "changedTouches" in e ? e.changedTouches[0]! : e;
                const target = document.elementsFromPoint(clientX, clientY).map((el) => el.closest<HTMLElement>(".rs-map .react-flow__node")?.dataset.id).find(Boolean);
                if (connection.fromNode && target) store.connect(connection.fromNode.id, target);
              }}
              onInit={(rf) => {
                flow.current = rf;
                if (!moved.current) latest.current.settle();
                latest.current.look();
              }}
              onMoveStart={(e) => {
                setMenu(null);
                if (e) moved.current = true;
              }}
              onMove={(_, view) => setFar(farOf(view.zoom))}
              onMoveEnd={(_, view) => {
                if (moved.current) store.keepView(view);
                look();
              }}
              onPaneClick={() => store.set({ selected: null, line: null })}
              connectionMode={ConnectionMode.Loose}
              connectOnClick={false}
              deleteKeyCode={null}
              selectionKeyCode={null}
              nodesFocusable={false}
              elementsSelectable
              nodeDragThreshold={0}
              nodeClickDistance={4}
              zoomOnDoubleClick={false}
              zoomOnScroll={false}
              panOnScroll
              minZoom={0.2}
              maxZoom={2}
            />
            {research.state === "loading" && <div className="rs-blank"><p>Loading the map…</p></div>}
            {research.state === "unavailable" && (
              <div className="rs-blank" role="status">
                <h2>The notes cannot be read</h2>
                <p>{sentence(research.reason ?? "The reason is unknown")}</p>
                <p>Nothing was changed.{places && " The Agents map works as before."}</p>
                <ToolGroup>
                  <ToolButton onClick={() => void store.load()}>Try again</ToolButton>
                  {onProject && <ToolButton onClick={onProject}>Choose the folder…</ToolButton>}
                </ToolGroup>
              </div>
            )}
            {ready && shown.length === 0 && (
              <div className="rs-blank"><h2>No notes yet</h2><p>Double-click anywhere to write one.</p></div>
            )}
            {ready && chosen.length > 1 && (
              <div className="rs-tools"><ToolGroup>
                <span className="rs-count" role="status">{chosen.length} notes chosen</span>
                <ToolButton onClick={() => store.set({ selected: null })}>Clear</ToolButton>
              </ToolGroup></div>
            )}
            {ready && !carried && chosen.length < 2 && !fresh && partly && (
              <div className="rs-tools"><ToolGroup><ToolButton onClick={() => {
                moved.current = true;
                void flow.current?.fitView({ ...fit(canvas.current?.clientWidth ?? 0), duration: 220 }).then(look);
              }}>Show all notes</ToolButton></ToolGroup></div>
            )}
            {asked && <PointMenu key={`${menu!.id} ${menu!.x} ${menu!.y}`} at={menu!} label={`The note: ${noteName(asked)}`} onClose={() => setMenu(null)}
              groups={[[{ label: "Mention in chat", onSelect: () => mention(asked.id) }]]} />}
            {ready && carried && editing !== carried.id && (
              <div className="rs-tools">
                <ToolGroup>
                  {onCarry && <ToolButton icon="chat" onClick={() => onCarry(carried)}>Add to message</ToolButton>}
                  {places && <MenuButton icon="swap" label="Link this note to" text={linked.length > 0 ? `Linked to ${linked.length}` : "Link"} groups={linkGroups(places, linked).map((group) => group.map((p) => ({
                    key: p.id, label: p.label, onSelect: () => toggle(p.id), lead: p.linked ? <Icon name="check" /> : null,
                  })))} />}
                  <MenuButton icon="more" label="More for this note" groups={[
                    [
                      { label: "Edit", onSelect: () => store.set({ editing: carried.id }) },
                      ...(onMention ? [{ label: "Mention in chat", disabled: !carried.text.trim(), onSelect: () => mention(carried.id) }] : []),
                    ],
                    [{ label: "Delete note", danger: true, onSelect: () => store.remove(carried.id) }],
                  ]} />
                </ToolGroup>
              </div>
            )}
          </div>
        </div>
      </div>
      </FileReader.Provider>
    </Held.Provider>
  );
}

/** Says so when an edit is not in the file. A save that works needs no words. */
export function SaveLine({ store, research, flash }: { store: ResearchStore; research: Research; flash: (text: string, bad?: boolean) => void }) {
  if (research.saving === "saved" || research.saving === "saving") return null;
  const fail = (err: unknown) => flash(err instanceof Error ? err.message : String(err), true);
  const copy = async () => {
    // The words of an open note too. What this line was drawn with can be older than that.
    store.finishOpen();
    const text = allText(store.get().map);
    try {
      await navigator.clipboard.writeText(text);
      flash("Copied the text of every note");
    } catch {
      window.prompt("Copy your notes:", text); // no clipboard outside a secure page, or the browser refused it
    }
  };
  return (
    <div className="rs-save" role="alert">
      <span>{research.saving === "failed" ? "Your last change is not saved yet."
        : research.saving === "changed" ? "This map was changed in another window. Your last change is not saved."
        : "Another window changed the folder of this project. Your last change is not saved."}</span>
      <button type="button" className="ov-link" onClick={() => void copy()}>Copy my notes</button>
      {research.saving === "failed" ? <button type="button" className="ov-link" onClick={() => void store.save()}>Try again</button> : (
        <button type="button" className="ov-link" onClick={() => {
          if (window.confirm(`${research.saving === "moved" ? "Show what the other window chose" : "Show the other version of the map"}?\n\nThe changes you made here since then are dropped. Copy your notes first if you need them.`)) store.takeNewer().catch(fail);
        }}>{research.saving === "moved" ? "Show the other folder" : "Show the other version"}</button>
      )}
    </div>
  );
}
