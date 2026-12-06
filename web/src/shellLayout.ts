// Pure responsive layout helpers for the M1a Atlas 3-column shell and center-width-aware inspector.

export type ShellMode = "atlas" | "classic";
export type InspectorMode = "docked-wide" | "docked" | "overlay" | "sheet";
export type NarrowSurface = "none" | "nav" | "inspector" | "activity";

export const SHELL_MODE_KEY = "am-shell-mode";
export const RIGHT_RAIL_KEY = "am-atlas-right-rail";

export const NARROW_VIEWPORT_MAX = 840;
export const SHEET_VIEWPORT_MAX = 640;
export const INSPECTOR_SHEET_MAX_CONTAINER = 520;
export const INSPECTOR_OVERLAY_MAX_CONTAINER = 780;
export const INSPECTOR_DOCKED_WIDE_MIN_CONTAINER = 980;

export function isShellMode(v: unknown): v is ShellMode {
  return v === "atlas" || v === "classic";
}

/**
 * M1a rule: normal (non-fixture) builds stayed on the Classic shell, even with a saved
 * `am-shell-mode = "atlas"`. App.tsx no longer applies this rule now that the Atlas shell is live;
 * the function stays because existing M1a tests cover it.
 */
export function resolveEffectiveShellMode(storedMode: ShellMode, fixtureActive: boolean): ShellMode {
  return fixtureActive ? storedMode : "classic";
}

/**
 * Decides how the Idea Map inspector renders based on the *available center container width*
 * (and viewport width on small phones), so a 3-column laptop never squeezes the map canvas
 * behind a docked 390px panel.
 */
export function resolveInspectorMode(containerWidth: number, viewportWidth: number): InspectorMode {
  if (viewportWidth <= SHEET_VIEWPORT_MAX || containerWidth < INSPECTOR_SHEET_MAX_CONTAINER) {
    return "sheet";
  }
  if (containerWidth < INSPECTOR_OVERLAY_MAX_CONTAINER) {
    return "overlay";
  }
  if (containerWidth < INSPECTOR_DOCKED_WIDE_MIN_CONTAINER) {
    return "docked";
  }
  return "docked-wide";
}

export function isNarrowViewport(viewportWidth: number): boolean {
  return viewportWidth <= NARROW_VIEWPORT_MAX;
}

/**
 * Enforces at most one active detail surface ("nav" | "inspector" | "activity") on narrow screens.
 * Opening a new surface closes any other open surface; toggling the active one returns "none".
 */
export function nextNarrowSurface(current: NarrowSurface, target: Exclude<NarrowSurface, "none">): NarrowSurface {
  return current === target ? "none" : target;
}
