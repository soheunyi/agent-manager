// The free-form layer over a workstream's idea map: where the user put each idea, loose notes, and drawn
// connections. It only arranges. Nothing here changes an idea's parent, its status or who may message whom.

export const NOTE_COLORS = ["", "indigo", "sky", "green", "amber", "rose"] as const;
export type NoteColor = (typeof NOTE_COLORS)[number];

export const MAX_NOTE_TEXT = 2000;
export const MAX_NOTES = 300;
export const MAX_CONNECTIONS = 600;
const MAX_COORDINATE = 100_000;

/** Top-left corner in map coordinates. */
export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasNote extends CanvasPoint {
  id: string;
  text: string;
  color: NoteColor;
}

/** A drawn arrow between any two cards. At most one per pair. */
export interface CanvasConnection {
  from: string;
  to: string;
}

export interface IdeaCanvas {
  /** By idea ID, or the workstream ID for the root. Empty means the map still lays itself out. */
  positions: Record<string, CanvasPoint>;
  notes: CanvasNote[];
  connections: CanvasConnection[];
}

export interface IdeaCanvasView {
  /** 0 until the first save. */
  revision: number;
  canvas: IdeaCanvas;
}

export interface IdeaCanvasSaveRequest {
  expectedRevision: number;
  canvas: IdeaCanvas;
}

export const EMPTY_CANVAS: IdeaCanvas = { positions: {}, notes: [], connections: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPoint(value: Record<string, unknown>): CanvasPoint {
  const { x, y } = value;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("a map position must be a pair of numbers");
  }
  const clamp = (n: number) => Math.round(Math.min(MAX_COORDINATE, Math.max(-MAX_COORDINATE, n)));
  return { x: clamp(x), y: clamp(y) };
}

/**
 * Validates an untrusted canvas and returns a clean copy. Throws on a malformed or oversized one.
 * Positions and connections of cards that no longer exist are dropped, so a deleted idea leaves nothing behind.
 */
export function readCanvas(value: unknown, ideaIds: ReadonlySet<string>): IdeaCanvas {
  if (!isRecord(value) || !isRecord(value.positions) || !Array.isArray(value.notes) || !Array.isArray(value.connections)) {
    throw new Error("canvas must have positions, notes and connections");
  }
  if (value.notes.length > MAX_NOTES) throw new Error(`a map holds at most ${MAX_NOTES} notes`);
  if (value.connections.length > MAX_CONNECTIONS) throw new Error(`a map holds at most ${MAX_CONNECTIONS} connections`);

  const positions: Record<string, CanvasPoint> = {};
  for (const [id, point] of Object.entries(value.positions)) {
    if (!isRecord(point)) throw new Error("a map position must be a pair of numbers");
    if (ideaIds.has(id)) positions[id] = readPoint(point);
  }

  const cards = new Set(ideaIds);
  const notes = value.notes.map((note: unknown): CanvasNote => {
    if (!isRecord(note) || typeof note.id !== "string" || !/^[\w-]{1,64}$/.test(note.id) || cards.has(note.id)) {
      throw new Error("every note needs its own id");
    }
    if (typeof note.text !== "string" || !note.text.trim() || note.text.length > MAX_NOTE_TEXT) {
      throw new Error(`a note needs 1 to ${MAX_NOTE_TEXT} characters`);
    }
    if (!(NOTE_COLORS as readonly unknown[]).includes(note.color)) throw new Error("unknown note color");
    cards.add(note.id);
    return { id: note.id, ...readPoint(note), text: note.text, color: note.color as NoteColor };
  });

  const pairs = new Set<string>();
  const connections: CanvasConnection[] = [];
  for (const link of value.connections as unknown[]) {
    if (!isRecord(link) || typeof link.from !== "string" || typeof link.to !== "string") {
      throw new Error("a connection needs two cards");
    }
    const { from, to } = link;
    const pair = from < to ? `${from}\n${to}` : `${to}\n${from}`;
    if (from === to || !cards.has(from) || !cards.has(to) || pairs.has(pair)) continue;
    pairs.add(pair);
    connections.push({ from, to });
  }
  return { positions, notes, connections };
}
