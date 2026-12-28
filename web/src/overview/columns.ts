// How wide the map, the list and the conversation may be. The user drags the line between them.

/** What the page shows beside the conversation. "map" is the full map, with the conversation as the sized column. */
export type View = "split" | "list" | "map";

export const RAIL_WIDTH = 56;
/** From this width the research map and the conversation still both have the room they need. */
export const RESEARCH_SPLIT_MIN = 900;
/** Below this the conversation stacks its rows. */
export const TALK_ROOMY_MIN = 480;

const TALK_MIN = 400;

const COLUMNS: Record<View, { min: number; max: number; other: number; initial: (page: number) => number }> = {
  split: { min: 360, max: Infinity, other: TALK_MIN, initial: (page) => Math.min(640, Math.max(440, page * 0.39)) },
  list: { min: 200, max: 480, other: TALK_MIN, initial: () => 264 },
  map: { min: 340, max: Infinity, other: 440, initial: () => 400 },
};

export interface Column {
  width: number;
  min: number;
  max: number;
}

/** The sized column on a page this wide. The wish is kept as it is, so a wider window gives it back. */
export function columnOf(view: View, page: number, wish: number | null): Column {
  const { min, max: cap, other, initial } = COLUMNS[view];
  const max = Math.max(min, Math.min(cap, page - RAIL_WIDTH - other));
  return { width: Math.round(Math.min(max, Math.max(min, wish ?? initial(page)))), min, max };
}
