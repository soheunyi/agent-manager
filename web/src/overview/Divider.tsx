// The line between two columns. Drag it, or focus it and use the arrow keys; a double click takes the first width again.

import { useRef, type KeyboardEvent, type PointerEvent } from "react";
import type { Column } from "./columns.ts";

const KEY_STEP = 16;

export function Divider({ label, column, side, onWidth }: {
  label: string;
  column: Column;
  /** Where the sized column stands, seen from the line. */
  side: "left" | "right";
  /** Null asks for the first width. */
  onWidth: (width: number | null) => void;
}) {
  const { width, min, max } = column;
  const sign = side === "left" ? 1 : -1;
  const from = useRef<{ x: number; width: number } | null>(null);
  const to = (next: number) => {
    const fit = Math.round(Math.min(max, Math.max(min, next)));
    if (fit !== width) onWidth(fit);
  };
  const stop = () => {
    from.current = null;
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    from.current = { x: e.clientX, width };
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const next = { ArrowLeft: width - sign * KEY_STEP, ArrowRight: width + sign * KEY_STEP, Home: min, End: max }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    to(next);
  };
  return (
    <div
      className="ov-divider"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={(e) => from.current && to(from.current.width + sign * (e.clientX - from.current.x))}
      onPointerUp={stop}
      onLostPointerCapture={stop}
      onDoubleClick={() => onWidth(null)}
      onKeyDown={onKeyDown}
    />
  );
}
