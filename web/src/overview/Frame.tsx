// The columns of a workstream page, and how they fold on narrower screens.

import { useEffect, useState, type ReactNode } from "react";
import { NARROW_VIEWPORT_MAX } from "../shellLayout.ts";
import { IconButton, ToolGroup } from "./controls.tsx";

/** From this width the map stands beside the conversation. Below it one of them takes the page. */
export const SPLIT_MIN = 1160;

export interface Frame {
  /** The width of the window. */
  width: number;
  narrow: boolean;
  /** Wide enough for the map and the conversation side by side. */
  split: boolean;
  /** The sidebar is a column. On a phone it is a drawer, together with the rail. */
  sideOpen: boolean;
  toggleSide: () => void;
  closeDrawer: () => void;
}

export function useFrame(): Frame {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [drawer, setDrawer] = useState(false);
  const narrow = width <= NARROW_VIEWPORT_MAX;
  return {
    width,
    narrow,
    split: width >= SPLIT_MIN,
    sideOpen: !narrow || drawer,
    toggleSide: () => setDrawer(!drawer),
    closeDrawer: () => setDrawer(false),
  };
}

/** `rail` and `side` share one drawer on a phone. */
export function FrameView({ frame, rail, tabs, side, children }: {
  frame: Frame;
  rail: ReactNode;
  /** Above the columns. A phone has no room for it. */
  tabs?: ReactNode;
  side: ReactNode;
  children: ReactNode;
}) {
  const { narrow, sideOpen, closeDrawer } = frame;
  const drawer = narrow && sideOpen;
  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      closeDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  return (
    <div className="ov">
      {narrow
        ? sideOpen && (
          <div className="ov-drawer-scrim" onClick={(e) => e.target === e.currentTarget && closeDrawer()}>
            <div className="ov-drawer" role="dialog" aria-modal="true" aria-label="Navigation">{rail}{side}</div>
          </div>
        )
        : rail}
      <div className="ov-page">
        {!narrow && tabs}
        <div className="ov-columns">
          {!narrow && side}
          {children}
        </div>
      </div>
    </div>
  );
}

export function SideToggle({ frame }: { frame: Frame }) {
  return (
    <ToolGroup>
      <IconButton icon="sidebar" label={frame.sideOpen ? "Hide the sidebar" : "Show the sidebar"} aria-expanded={frame.sideOpen} onClick={frame.toggleSide} />
    </ToolGroup>
  );
}

/** A wide surface over the page for things opened from a menu, such as logs. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  return (
    <div className="ov-sheet-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ov-sheet" role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <IconButton icon="close" label="Close" autoFocus onClick={onClose} />
        </header>
        <div className="ov-sheet-body">{children}</div>
      </div>
    </div>
  );
}
