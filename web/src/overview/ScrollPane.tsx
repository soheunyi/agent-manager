// A part of the page that scrolls by itself, and keeps its place while the user looks elsewhere.

import { useLayoutEffect, useRef, type HTMLAttributes } from "react";

/** How far each place was scrolled. A page load starts everything at the top again. */
const tops = new Map<string, number>();

/** For a way in that asks for the newest, and not for where the user left. */
export const startAtTop = (place: string): void => void tops.delete(place);

export function ScrollPane({ place, ...rest }: { /** Names what is shown, so that it is found again. */ place: string } & HTMLAttributes<HTMLDivElement>) {
  const box = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    let want = tops.get(place) ?? 0;
    let put = 0;
    // The content can still be loading, so this is tried again each time it grows.
    const reach = () => {
      if (want === 0) return;
      el.scrollTop = want;
      put = el.scrollTop;
      if (put >= want - 1) want = 0;
    };
    const onScroll = () => {
      if (want > 0 && Math.abs(el.scrollTop - put) < 2) return;
      want = 0;
      tops.set(place, el.scrollTop);
    };
    reach();
    el.addEventListener("scroll", onScroll, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(reach);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", onScroll);
    };
  }, [place]);
  return <div {...rest} ref={box} className="ov-chat" tabIndex={0} />;
}
