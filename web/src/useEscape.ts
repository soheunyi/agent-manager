import { useEffect, useRef } from "react";

type Handler = (e: KeyboardEvent) => void;

/** What Escape can close now, the last opened at the end. One press goes to that one only. */
const layers: { current: Handler }[] = [];
const onKeyDown = (e: KeyboardEvent) => {
  // Escape also ends a Korean or Japanese composition, and a field or a menu can have used it already.
  if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) layers.at(-1)?.current(e);
};

/** Calls `onEscape` while `open`, unless something else opened over it. A `page` stands under everything, whenever it opened. */
export function useEscape(open: boolean, onEscape: Handler, page = false) {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    if (!open) return;
    if (layers.length === 0) window.addEventListener("keydown", onKeyDown);
    if (page) layers.unshift(latest);
    else layers.push(latest);
    return () => {
      layers.splice(layers.indexOf(latest), 1);
      if (layers.length === 0) window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, page]);
}
