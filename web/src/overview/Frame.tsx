// The columns of a workstream page, and how they fold on narrower screens.

import { useEffect, useState, type ReactNode } from "react";
import { useStored } from "../useStored.ts";
import { NARROW_VIEWPORT_MAX } from "../shellLayout.ts";
import { IconButton, ToolGroup } from "./controls.tsx";

/** From this width the panel has its own column. Below it the panel lies over the page. */
export const PANEL_COLUMN_MIN = 1200;
/** From this width the map stands beside the conversation. Below it one of them takes the page. */
export const SPLIT_MIN = 1160;

const isBool = (v: unknown): v is boolean => typeof v === "boolean";

export interface Frame {
  /** The width of the window. */
  width: number;
  narrow: boolean;
  /** Wide enough for the map and the conversation side by side. */
  split: boolean;
  sideOpen: boolean;
  toggleSide: () => void;
  closeDrawer: () => void;
  panelOpen: boolean;
  /** The panel lies over the page, so a click beside it closes it. */
  panelFloats: boolean;
  setPanelOpen: (open: boolean) => void;
}

export function useFrame(): Frame {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [side, setSide] = useStored("am-overview-sidebar", true, isBool);
  const [column, setColumn] = useStored("am-overview-panel", true, isBool);
  const [drawer, setDrawer] = useState(false);
  const [floating, setFloating] = useState(false);
  const narrow = width <= NARROW_VIEWPORT_MAX;
  const panelFloats = width < PANEL_COLUMN_MIN;
  return {
    width,
    narrow,
    split: width >= SPLIT_MIN,
    sideOpen: narrow ? drawer : side,
    toggleSide: () => (narrow ? setDrawer(!drawer) : setSide(!side)),
    closeDrawer: () => setDrawer(false),
    panelOpen: panelFloats ? floating : column,
    panelFloats,
    setPanelOpen: panelFloats ? setFloating : setColumn,
  };
}

/** `rail` and `side` share one drawer on a phone. */
export function FrameView({ frame, rail, side, panel, onClosePanel, children }: {
  frame: Frame;
  rail: ReactNode;
  side: ReactNode;
  panel: ReactNode;
  onClosePanel: () => void;
  children: ReactNode;
}) {
  const { narrow, sideOpen, panelOpen, panelFloats, closeDrawer } = frame;
  const drawer = narrow && sideOpen;
  const floats = panelFloats && panelOpen;
  useEffect(() => {
    if (!drawer && !floats) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      if (drawer) closeDrawer();
      else onClosePanel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
  return (
    <div className={`ov ${floats ? "panel-floats" : ""}`}>
      {narrow
        ? sideOpen && (
          <div className="ov-drawer-scrim" onClick={(e) => e.target === e.currentTarget && closeDrawer()}>
            <div className="ov-drawer" role="dialog" aria-modal="true" aria-label="Navigation">{rail}{side}</div>
          </div>
        )
        : <>{rail}{sideOpen && side}</>}
      {children}
      {floats && <div className="ov-panel-scrim" onClick={onClosePanel} />}
      {panel}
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
