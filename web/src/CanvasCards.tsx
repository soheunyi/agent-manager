// The free-form pieces of the idea map: loose notes, the dots that start a connection, and drawn arrows.

import { BaseEdge, EdgeLabelRenderer, Handle, NodeToolbar, Position, type Edge, type EdgeProps, type Node as FlowNode, type NodeProps } from "@xyflow/react";
import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { MAX_NOTE_TEXT, NOTE_COLORS, type CanvasNote, type NoteColor } from "../../shared/ideaCanvas.ts";

export const NOTE_WIDTH = 220;
export const NOTE_MIN_HEIGHT = 40;
/** The note being written for the first time. It is saved once it has text. */
export const DRAFT_ID = "draft-note";

export interface CanvasActions {
  editable: boolean;
  editingId: string | null;
  /** The one selected note, which shows its tools. */
  activeNoteId: string | null;
  hoveredConnection: string | null;
  startEdit: (id: string) => void;
  finishEdit: (id: string, text: string) => void;
  setColor: (id: string, color: NoteColor) => void;
  removeNote: (id: string) => void;
  /** Where "Make idea" would put this note. */
  ideaParentName: (id: string) => string;
  makeIdea: (id: string) => void;
  removeConnection: (from: string, to: string) => void;
}

export const CanvasCtx = createContext<CanvasActions | null>(null);

const SIDES = [Position.Right, Position.Bottom, Position.Left, Position.Top];

/** Dots on a card's sides. Drag one onto another card to connect them, or onto empty space to write there. */
export function ConnectDots() {
  const canvas = useContext(CanvasCtx);
  if (!canvas?.editable) return null;
  return SIDES.map((side) => (
    <Handle key={side} id={`dot-${side}`} type="source" position={side} className="connect-dot" title="Drag to connect" />
  ));
}

export type NoteNodeData = { note: CanvasNote };

export function NoteCard({ data: { note }, selected }: NodeProps<FlowNode<NoteNodeData>>) {
  const canvas = useContext(CanvasCtx)!;
  const editing = canvas.editingId === note.id;
  const card = useRef<HTMLDivElement | null>(null);
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      {editing ? (
        <NoteEditor note={note} />
      ) : (
        <div
          ref={card}
          className={`canvas-note ${selected ? "selected" : ""}`}
          data-color={note.color}
          role="group"
          aria-label={`Note: ${note.text.slice(0, 80)}`}
          tabIndex={0}
          onDoubleClick={() => canvas.startEdit(note.id)}
          onKeyDown={(e) => {
            if (e.target !== card.current) return;
            if (e.key === "Enter") {
              e.preventDefault();
              canvas.startEdit(note.id);
            } else if (e.key === "Delete" || e.key === "Backspace") {
              e.preventDefault();
              e.stopPropagation();
              canvas.removeNote(note.id);
            }
          }}
        >
          {note.text}
        </div>
      )}
      <Handle type="source" position={Position.Right} isConnectable={false} />
      {!editing && <ConnectDots />}
      <NodeToolbar isVisible={!editing && canvas.activeNoteId === note.id} position={Position.Top} offset={10} className="note-tools">
        {NOTE_COLORS.map((color) => (
          <button
            key={color}
            type="button"
            className="note-swatch"
            data-color={color}
            aria-label={`${color || "plain"} note`}
            aria-pressed={note.color === color}
            onClick={() => canvas.setColor(note.id, color)}
          />
        ))}
        <button type="button" title={`Adds an idea under “${canvas.ideaParentName(note.id)}” and removes the note`} onClick={() => canvas.makeIdea(note.id)}>
          Make idea
        </button>
        <button type="button" onClick={() => canvas.removeNote(note.id)}>
          Delete
        </button>
      </NodeToolbar>
    </>
  );
}

function NoteEditor({ note }: { note: CanvasNote }) {
  const canvas = useContext(CanvasCtx)!;
  const [text, setText] = useState(note.text);
  const input = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = input.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  return (
    <textarea
      ref={input}
      className="canvas-note editing nodrag nopan nowheel"
      data-color={note.color}
      aria-label="Note text"
      placeholder="Write a thought"
      rows={1}
      maxLength={MAX_NOTE_TEXT}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => canvas.finishEdit(note.id, text)}
      onKeyDown={(e) => {
        // Escape also ends a Korean or Japanese composition, which must not close the note.
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          e.stopPropagation();
          // The map takes the focus (which ends the edit), so ⌘Z works at once.
          (e.currentTarget.closest<HTMLElement>(".idea-canvas") ?? document.body).focus({ preventScroll: true });
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export type ConnectionEdgeData = { path: string; arrow: string; x: number; y: number; from: string; to: string };

export function ConnectionEdge({ id, data }: EdgeProps<Edge<ConnectionEdgeData>>) {
  const canvas = useContext(CanvasCtx);
  if (!data || !canvas) return null;
  return (
    <>
      <BaseEdge id={id} path={data.path} interactionWidth={18} />
      <path className="connection-arrow" d={data.arrow} />
      {canvas.editable && data.to !== DRAFT_ID && (
        <EdgeLabelRenderer>
          <button
            type="button"
            className={`connection-remove nodrag nopan ${canvas.hoveredConnection === id ? "visible" : ""}`}
            style={{ transform: `translate(-50%, -50%) translate(${data.x}px, ${data.y}px)` }}
            aria-label="Remove connection"
            title="Remove connection"
            onClick={() => canvas.removeConnection(data.from, data.to)}
          >
            ×
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
