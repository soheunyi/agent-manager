// A part of the page that scrolls by itself, and keeps its place while the user looks elsewhere.

import { useLayoutEffect, useRef, type HTMLAttributes } from "react";

/** How far each place was scrolled. A page load starts everything at the top again. */
const tops = new Map<string, number>();
/** Takes a place that is on the page now to its top. */
const shown = new Map<string, () => void>();

const GIVE_UP_MS = 4_000;
/** The user scrolls, so the place is theirs from now on. */
export const BY_HAND = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/** For a way in that asks for the newest, and not for where the user left. */
export function startAtTop(place: string): void {
  tops.delete(place);
  shown.get(place)?.();
}

export function ScrollPane({ place, ...rest }: { /** Names what is shown, so that it is found again. */ place: string } & HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    let want = tops.get(place) ?? 0;
    // The content can still be loading, so this is tried again each time it grows. The browser moves a box that
    // shrinks, so until the place is reached no scrolling counts.
    const reach = () => {
      if (want === 0) return;
      el.scrollTop = want;
      if (el.scrollTop >= want - 1) want = 0;
    };
    const stop = () => {
      want = 0;
    };
    const onScroll = () => {
      if (want === 0) tops.set(place, el.scrollTop);
    };
    const toTop = () => {
      stop();
      el.scrollTop = 0;
    };
    shown.set(place, toTop);
    // What has not grown back by then is shorter now, and must not jump later.
    const timer = setTimeout(stop, GIVE_UP_MS);
    for (const name of BY_HAND) el.addEventListener(name, stop, { passive: true });
    reach();
    el.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reach);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    return () => {
      clearTimeout(timer);
      if (shown.get(place) === toTop) shown.delete(place);
      for (const name of BY_HAND) el.removeEventListener(name, stop);
      observer?.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [place]);
  return <div {...rest} ref={box} className="ov-chat" tabIndex={0} />;
}
