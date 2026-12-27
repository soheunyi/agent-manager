import { useEffect, useState } from "react";
import { recordLook, type Look } from "./lastLook.ts";

const RECORD_EVERY_MS = 30_000;

/**
 * The look now under way at one workstream. Only real use of a visible page counts, so a page left open
 * overnight still shows in the morning what came in. Give the component a key per workstream.
 */
export function useLook(wsId: string): Look {
  const [look, setLook] = useState(() => recordLook(wsId, Date.now()));
  useEffect(() => {
    let last = Date.now();
    const touch = () => {
      const now = Date.now();
      if (document.visibilityState !== "visible" || now - last < RECORD_EVERY_MS) return;
      last = now;
      setLook(recordLook(wsId, now));
    };
    const events = ["pointerdown", "keydown", "wheel", "focus"] as const;
    for (const name of events) window.addEventListener(name, touch, { passive: true });
    document.addEventListener("visibilitychange", touch);
    return () => {
      for (const name of events) window.removeEventListener(name, touch);
      document.removeEventListener("visibilitychange", touch);
    };
  }, [wsId]);
  return look;
}
