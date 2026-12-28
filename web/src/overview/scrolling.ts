// Tells the user's scrolling from everything else that moves a scrolling box.

/** Where a box is scrolled to, and the sizes that decide how far it can be. */
export interface Spot {
  top: number;
  content: number;
  height: number;
  width: number;
}

/**
 * The user moved the box when it stands elsewhere at the same sizes. The browser moves it only when a size changes.
 * Going by the position covers every way to scroll, also the keyboard and the scrollbar, and leaves out a click or a
 * shortcut that moves nothing.
 */
export function movedByHand(from: Spot, to: Spot): boolean {
  return from.content === to.content && from.height === to.height && from.width === to.width && Math.abs(to.top - from.top) > 1;
}

const spotOf = (el: HTMLElement): Spot => ({ top: el.scrollTop, content: el.scrollHeight, height: el.clientHeight, width: el.clientWidth });

export interface ScrollWatch {
  /** Call after the page itself scrolled the box or changed its content. */
  note: () => void;
  /** Call on a scroll event. */
  moved: () => boolean;
  stop: () => void;
}

/** `content` is what grows and shrinks inside the box. */
export function watchScroll(el: HTMLElement, content: Element | null): ScrollWatch {
  let last = spotOf(el);
  const note = () => {
    last = spotOf(el);
  };
  // A new size is noted before the scroll event that it causes.
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(note);
  observer?.observe(el);
  if (content) observer?.observe(content);
  return {
    note,
    moved: () => {
      const now = spotOf(el);
      const sized = now.content !== last.content || now.height !== last.height || now.width !== last.width;
      const moved = movedByHand(last, now);
      if (sized) last = now;
      return moved;
    },
    stop: () => observer?.disconnect(),
  };
}
