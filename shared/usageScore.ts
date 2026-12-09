// Time-aware subscription usage scoring shared by dispatch routing (server/dispatch.ts)
// and the usage hover card (web/src/Usage.tsx).
//
// Core model:
// - On multi-window plans (e.g. Claude, Antigravity), the long window (7d) is the real total budget
//   (expiring surplus should be spent before reset), while the short window (5h) is a burst limiter
//   inside 7d (hitting 100% stalls workers, letting 5h reset does not waste 7d quota).
// - Hard feasibility floor: <10% remaining on any live window (5h or 7d).
// - Priority score: pace(long) * f_5h + 0.05 * r_5h, where pace(w) = remaining / (time_left / window_len)
//   and f_5h = clamp(min(pace(5h), r_5h / 0.35), 0.1, 1) when 5h is <35% remaining and behind 5h pace.

import type { ProviderUsage, UsageWindow } from "./types.ts";

export const SHORT_WINDOW_MAX_MINUTES = 1440;
export const HARD_FLOOR_PERCENT = 10;
export const SHORT_THROTTLE_START = 35;
export const SHORT_THROTTLE_MIN = 0.1;
export const MIN_SHORT_RESET_MS = 15 * 60_000;
export const MIN_LONG_RESET_MS = 30 * 60_000;
export const MAX_PACE = 20;
export const NULL_DISPATCH_SCORE = 0.5;

export interface UsageEvaluation {
  known: boolean;
  underFloor: boolean;
  score: number;
  longPace: number | null;
  shortFactor: number;
  shortRemaining: number | null;
  longRemaining: number | null;
  tightestRemaining: number | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function normalizeModel(model?: string | null): string | null {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  return trimmed ? trimmed : null;
}

export function isGeminiModel(model?: string | null): boolean {
  const m = normalizeModel(model);
  return !m || m.toLowerCase().startsWith("gemini");
}

export function isShortWindow(w: UsageWindow): boolean {
  if (typeof w.windowMinutes === "number" && Number.isFinite(w.windowMinutes) && w.windowMinutes > 0) {
    return w.windowMinutes < SHORT_WINDOW_MAX_MINUTES;
  }
  const n = w.name.toLowerCase();
  if (n === "secondary" || n.includes("week") || n.includes("seven") || n.includes("7d")) return false;
  return true;
}

function remainingFraction(w: UsageWindow): number {
  return clamp((100 - w.usedPercent) / 100, 0, 1);
}

function hasMeasuredPace(w: UsageWindow): boolean {
  return w.resetsAt !== null && typeof w.windowMinutes === "number" && Number.isFinite(w.windowMinutes) && w.windowMinutes > 0;
}

/**
 * Sustainable pace ratio for one live window: remaining_fraction / (time_left / window_length).
 * 1.0 = on budget, >1.0 = expiring surplus (spend faster), <1.0 = behind budget (conserve).
 * Falls back to raw remaining fraction when resetsAt or windowMinutes is unavailable.
 */
export function windowPace(w: UsageWindow, now: number): number {
  const rem = remainingFraction(w);
  if (hasMeasuredPace(w)) {
    const winMs = w.windowMinutes! * 60_000;
    const minMs = isShortWindow(w) ? MIN_SHORT_RESET_MS : MIN_LONG_RESET_MS;
    const leftMs = clamp(w.resetsAt! - now, minMs, winMs);
    const tau = leftMs / winMs;
    return Math.min(MAX_PACE, rem / tau);
  }
  return rem;
}

function shortThrottleFactor(w: UsageWindow, now: number): number {
  const r5 = remainingFraction(w);
  const p5 = windowPace(w, now);
  const startFrac = SHORT_THROTTLE_START / 100;
  if (r5 < startFrac && p5 < 1) {
    return clamp(Math.min(p5, r5 / startFrac), SHORT_THROTTLE_MIN, 1);
  }
  return 1;
}

interface PoolWindows {
  live: UsageWindow[];
  known: boolean;
  fallbackHeadroom: number | null;
}

interface ResolvedWindow {
  window: UsageWindow;
  measured: boolean;
}

interface ResolvedPool {
  live: ResolvedWindow[];
  known: boolean;
  fallbackHeadroom: number | null;
  fallbackMeasured: boolean;
}

function resolvePool(u: ProviderUsage | undefined, now: number, model?: string | null): ResolvedPool {
  if (!u || u.stale || typeof u.updatedAt !== "number" || !Number.isFinite(u.updatedAt)) {
    return { live: [], known: false, fallbackHeadroom: null, fallbackMeasured: false };
  }
  const valid = u.windows.filter((w) => typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent));
  const nonGeminiAgy = u.provider === "agy" && !isGeminiModel(model);
  const matched = nonGeminiAgy
    ? valid.filter((w) => w.name.startsWith("other:"))
    : u.provider === "agy"
      ? valid.filter((w) => !w.name.startsWith("other:"))
      : valid;

  if (matched.length === 0) {
    if (nonGeminiAgy) return { live: [], known: false, fallbackHeadroom: null, fallbackMeasured: false };
    if (typeof u.headroom === "number" && Number.isFinite(u.headroom)) {
      return { live: [], known: true, fallbackHeadroom: u.headroom, fallbackMeasured: false };
    }
    return { live: [], known: false, fallbackHeadroom: null, fallbackMeasured: false };
  }

  const isLive = (w: UsageWindow) => w.resetsAt === null || w.resetsAt >= now;
  const liveWindows = matched.filter(isLive);
  if (liveWindows.length === 0) {
    // Every window in the pool has already passed its reset time.
    return { live: [], known: true, fallbackHeadroom: 100, fallbackMeasured: true };
  }
  const live = liveWindows.map((window) => ({ window, measured: hasMeasuredPace(window) }));
  // A fully reset window class has 100% left at pace 1. A class with live buckets uses only those buckets.
  const liveClasses = new Set(liveWindows.map(isShortWindow));
  for (const window of matched) {
    if (!liveClasses.has(isShortWindow(window))) {
      live.push({ window: { ...window, usedPercent: 0, resetsAt: null }, measured: true });
    }
  }
  return { live, known: true, fallbackHeadroom: null, fallbackMeasured: false };
}

/** Filters provider windows down to the model's quota pool (Antigravity Gemini vs other:*). */
export function poolWindows(u: ProviderUsage | undefined, now: number, model?: string | null): PoolWindows {
  const pool = resolvePool(u, now, model);
  return {
    live: pool.live.map((entry) => entry.window),
    known: pool.known,
    fallbackHeadroom: pool.fallbackHeadroom,
  };
}

interface DetailedUsageEvaluation extends UsageEvaluation {
  longPaceMeasured: boolean;
}

function evaluateUsageDetail(u: ProviderUsage | undefined, now: number, model?: string | null): DetailedUsageEvaluation {
  const pool = resolvePool(u, now, model);
  if (!pool.known) {
    return {
      known: false,
      underFloor: false,
      score: NULL_DISPATCH_SCORE,
      longPace: null,
      longPaceMeasured: false,
      shortFactor: 1,
      shortRemaining: null,
      longRemaining: null,
      tightestRemaining: null,
    };
  }

  if (pool.live.length === 0) {
    const h = pool.fallbackHeadroom ?? 100;
    const rem = clamp(h / 100, 0, 1);
    return {
      known: true,
      underFloor: h < HARD_FLOOR_PERCENT,
      score: rem,
      longPace: rem,
      longPaceMeasured: pool.fallbackMeasured,
      shortFactor: 1,
      shortRemaining: null,
      longRemaining: rem,
      tightestRemaining: rem,
    };
  }

  const shortEntries = pool.live.filter((e) => isShortWindow(e.window));
  const longEntries = pool.live.filter((e) => !isShortWindow(e.window));

  const underFloor = pool.live.some((e) => 100 - e.window.usedPercent < HARD_FLOOR_PERCENT);

  const shortRemaining = shortEntries.length > 0 ? Math.min(...shortEntries.map((e) => remainingFraction(e.window))) : null;
  const longRemaining = longEntries.length > 0 ? Math.min(...longEntries.map((e) => remainingFraction(e.window))) : null;
  const tightestRemaining = Math.min(...pool.live.map((e) => remainingFraction(e.window)));

  const primaryEntries = longEntries.length > 0 ? longEntries : shortEntries;
  const primaryPaces = primaryEntries.map((e) => ({ pace: windowPace(e.window, now), measured: e.measured }));
  const longPace = Math.min(...primaryPaces.map((p) => p.pace));
  const longPaceMeasured = primaryPaces.filter((p) => p.pace === longPace).every((p) => p.measured);

  let shortFactor = 1;
  if (shortEntries.length > 0) {
    shortFactor = Math.min(...shortEntries.map((e) => shortThrottleFactor(e.window, now)));
  }

  const tieBonus = shortRemaining !== null && longRemaining !== 0 ? 0.05 * shortRemaining : 0;
  const score = longPace * shortFactor + tieBonus;

  return {
    known: true,
    underFloor,
    score,
    longPace,
    longPaceMeasured,
    shortFactor,
    shortRemaining,
    longRemaining,
    tightestRemaining,
  };
}

/** Evaluates feasibility, pace, 5h throttle, and final dispatch score for a provider pool. */
export function evaluateUsage(u: ProviderUsage | undefined, now: number, model?: string | null): UsageEvaluation {
  const { longPaceMeasured: _, ...ev } = evaluateUsageDetail(u, now, model);
  return ev;
}

/**
 * Heavy -> light tier downgrade check:
 * - Always downgrades if a short (5h) window is under `floor` (default 30%).
 * - For a long (7d) window under `floor`, downgrades only when behind pace (pace < 1.0),
 *   so expiring weekly quota with healthy 5h runway stays eligible for heavy tasks.
 */
export function shouldDowngradeHeavy(
  u: ProviderUsage | undefined,
  now: number,
  floor: number,
  model?: string | null,
): boolean {
  const pool = poolWindows(u, now, model);
  if (!pool.known) return false;
  if (pool.live.length === 0) {
    return pool.fallbackHeadroom !== null && pool.fallbackHeadroom < floor;
  }
  for (const w of pool.live) {
    const remPct = 100 - w.usedPercent;
    if (remPct >= floor) continue;
    if (isShortWindow(w)) return true;
    if (windowPace(w, now) < 1) return true;
  }
  return false;
}

/** Human-readable pace summary for the Usage bar hover card. */
export function formatPaceNote(u: ProviderUsage, now: number): string | null {
  const ev = evaluateUsageDetail(u, now);
  if (!ev.known || ev.longPace === null) return null;
  if (ev.underFloor) return "Below safety floor (avoid dispatch)";
  if (!ev.longPaceMeasured) {
    const remPct = Math.round((ev.longRemaining ?? ev.tightestRemaining ?? ev.longPace) * 100);
    if (ev.shortFactor < 1 && ev.shortRemaining !== null) {
      return `Pace unavailable (${remPct}% left) · 5h throttled (${Math.round(ev.shortRemaining * 100)}% left)`;
    }
    return `Pace unavailable (${remPct}% left)`;
  }
  const paceStr = ev.longPace >= 10 ? `${Math.round(ev.longPace)}x` : `${ev.longPace.toFixed(1)}x`;
  if (ev.shortFactor < 1 && ev.shortRemaining !== null) {
    return `Pace: ${paceStr} · 5h throttled (${Math.round(ev.shortRemaining * 100)}% left)`;
  }
  if (ev.longPace >= 1.5) return `Pace: ${paceStr} sustainable (resets soon, prefer)`;
  if (ev.longPace < 0.8) return `Pace: ${paceStr} sustainable (behind budget, conserve)`;
  return `Pace: ${paceStr} sustainable (on track)`;
}
