import { useLayoutEffect } from "react";
import { useStored } from "../useStored.ts";
import { columnOf, RAIL_WIDTH, TALK_ROOMY_MIN, type Column, type View } from "./columns.ts";
import type { Frame } from "./Frame.tsx";

const isView = (v: unknown): v is View => v === "split" || v === "list" || v === "map";
/** 0 stands for the first width. */
const isWidth = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * How a workstream page divides its room, kept in this browser. Each view has its own width.
 * Without `full` the map has the page to itself only where there is no room for both, also for who left it that way.
 */
export function useColumns(frame: Frame, { full = true, talkFirst = false, onTalkFirst }: {
  full?: boolean;
  /** The page opens with the conversation on screen, once. Beside it the map stays, where there is room for both. */
  talkFirst?: boolean;
  onTalkFirst?: () => void;
} = {}): {
  view: View;
  setView: (view: View) => void;
  /** Null when one column takes the whole page, so there is nothing to size. */
  column: Column | null;
  tight: boolean;
  setWidth: (width: number | null) => void;
} {
  const [stored, setView] = useStored<View>("am-overview-view", "split", isView);
  const view: View = stored === "split" && !frame.split ? "list" : stored === "map" && frame.split && !full ? "split" : stored;
  useLayoutEffect(() => {
    if (!talkFirst) return;
    if (view === "map" && !frame.split) setView("split");
    onTalkFirst?.();
  }, []);
  const widths = {
    split: useStored<number>("am-overview-map-width", 0, isWidth),
    list: useStored<number>("am-overview-list-width", 0, isWidth),
    map: useStored<number>("am-overview-talk-width", 0, isWidth),
  };
  const [wish, setWish] = widths[view];
  const column = frame.narrow || (view === "map" && !frame.split) ? null : columnOf(view, frame.width, wish || null);
  const talk = !column ? frame.width : view === "map" ? column.width : frame.width - RAIL_WIDTH - column.width;
  return { view, setView, column, tight: !frame.narrow && talk < TALK_ROOMY_MIN, setWidth: (width) => setWish(width ?? 0) };
}
