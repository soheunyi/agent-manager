// Time-aware subscription usage scoring shared by dispatch routing (server/dispatch.ts)
// and the usage hover card (web/src/Usage.tsx).
//
// Core model:
// - On multi-window plans (e.g. Claude, Antigravity), the long window (7d) is the real total budget
//   (expiring surplus should be spent before reset), while the short window (5h) is a burst limiter
//   inside 7d (hitting 100% stalls workers, letting 5h reset does not waste 7d quota).
// - Hard feasibility floor: <10% remaining on any live window (5h or 7d).
// - Priority score: pace(long) * f_5h + 0.05 * r_5h, where pace(w) = remaining / (time_left / window_len)
//   and f_5h throttles smoothly when 5h is <35% remaining and behind 5h pace.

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

/**
 * Sustainable pace ratio for one live window: remaining_fraction / (time_left / window_length).
 * 1.0 = on budget, >1.0 = expiring surplus (spend faster), <1.0 = behind budget (conserve).
 * Falls back to raw remaining fraction when resetsAt or windowMinutes is unavailable.
 */
export function windowPace(w: UsageWindow, now: number): number {
  const rem = remainingFraction(w);
  if (w.resetsAt !== null && typeof w.windowMinutes === "number" && Number.isFinite(w.windowMinutes) && w.windowMinutes > 0) {
    const winMs = w.windowMinutes * 60_000;
    const minMs = isShortWindow(w) ? MIN_SHORT_RESET_MS : MIN_LONG_RESET_MS;
    const leftMs = clamp(w.resetsAt - now, minMs, winMs);
    const tau = leftMs / winMs;
    return Math.min(MAX_PACE, rem / tau);
  }
  return rem;
}

interface PoolWindows {
  live: UsageWindow[];
  known: boolean;
  fallbackHeadroom: number | null;
}

/** Filters provider windows down to the model's quota pool (Antigravity Gemini vs other:*). */
export function poolWindows(u: ProviderUsage | undefined, now: number, model?: string | null): PoolWindows {
  if (!u || u.stale) return { live: [], known: false, fallbackHeadroom: null };
  const valid = u.windows.filter((w) => typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent));
  const nonGeminiAgy = u.provider === "agy" && !isGeminiModel(model);
  const matched = nonGeminiAgy
    ? valid.filter((w) => w.name.startsWith("other:"))
    : u.provider === "agy"
      ? valid.filter((w) => !w.name.startsWith("other:"))
      : valid;

  if (matched.length === 0) {
    if (nonGeminiAgy) return { live: [], known: false, fallbackHeadroom: null };
    if (typeof u.headroom === "number" && Number.isFinite(u.headroom)) {
      return { live: [], known: true, fallbackHeadroom: u.headroom };
    }
    return { live: [], known: false, fallbackHeadroom: null };
  }

  const isLive = (w: UsageWindow) => w.resetsAt === null || w.resetsAt >= now;
  if (!matched.some(isLive)) {
    // Every window in the pool has already passed its reset time.
    return { live: [], known: true, fallbackHeadroom: 100 };
  }
  // Keep expired windows in a partially-live pool as freshly reset (100% left, pace 1.0)
  // so a reset 7d window does not promote a still-live 5h window into longPace.
  const live = matched.map((w) => (isLive(w) ? w : { ...w, usedPercent: 0, resetsAt: null }));
  return { live, known: true, fallbackHeadroom: null };
}

/** Evaluates feasibility, pace, 5h throttle, and final dispatch score for a provider pool. */
export function evaluateUsage(u: ProviderUsage | undefined, now: number, model?: string | null): UsageEvaluation {
  const pool = poolWindows(u, now, model);
  if (!pool.known) {
    return {
      known: false,
      underFloor: false,
      score: NULL_DISPATCH_SCORE,
      longPace: null,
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
      shortFactor: 1,
      shortRemaining: null,
      longRemaining: rem,
      tightestRemaining: rem,
    };
  }

  const shortWins = pool.live.filter(isShortWindow);
  const longWins = pool.live.filter((w) => !isShortWindow(w));

  const underFloor = pool.live.some((w) => 100 - w.usedPercent < HARD_FLOOR_PERCENT);

  const shortRemaining = shortWins.length > 0 ? Math.min(...shortWins.map(remainingFraction)) : null;
  const longRemaining = longWins.length > 0 ? Math.min(...longWins.map(remainingFraction)) : null;
  const tightestRemaining = Math.min(...pool.live.map(remainingFraction));

  const primaryPool = longWins.length > 0 ? longWins : shortWins;
  const longPace = Math.min(...primaryPool.map((w) => windowPace(w, now)));

  let shortFactor = 1;
  if (longWins.length > 0 && shortWins.length > 0) {
    const tightShort = shortWins.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
    const r5 = remainingFraction(tightShort);
    const p5 = windowPace(tightShort, now);
    const startFrac = SHORT_THROTTLE_START / 100;
    if (r5 < startFrac && p5 < 1) {
      // Smoothly blend from 1.0 at the 35% threshold toward p5 as remaining approaches 0.
      const t = r5 / startFrac;
      shortFactor = clamp(p5 + (1 - p5) * t ** 3, SHORT_THROTTLE_MIN, 1);
    }
  }

  const tieBonus = shortRemaining !== null && longRemaining !== 0 ? 0.05 * shortRemaining : 0;
  const score = longPace * shortFactor + tieBonus;

  return {
    known: true,
    underFloor,
    score,
    longPace,
    shortFactor,
    shortRemaining,
    longRemaining,
    tightestRemaining,
  };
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
  const ev = evaluateUsage(u, now);
  if (!ev.known || ev.longPace === null) return null;
  if (ev.underFloor) return "Below safety floor (avoid dispatch)";
  const paceStr = ev.longPace >= 10 ? `${Math.round(ev.longPace)}x` : `${ev.longPace.toFixed(1)}x`;
  if (ev.shortFactor < 1 && ev.shortRemaining !== null) {
    return `Pace: ${paceStr} · 5h throttled (${Math.round(ev.shortRemaining * 100)}% left)`;
  }
  if (ev.longPace >= 1.5) return `Pace: ${paceStr} sustainable (resets soon, prefer)`;
  if (ev.longPace < 0.8) return `Pace: ${paceStr} sustainable (behind budget, conserve)`;
  return `Pace: ${paceStr} sustainable (on track)`;
}
