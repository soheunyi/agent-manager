// Subscription usage bar: one chip per provider, with a ring per window whose colored arc is the share left.

import type { ProviderUsage, UsageWindow } from "../../shared/types.ts";
import { isAgyAuthUnavailable } from "../../shared/providerAuth.ts";
import { formatPaceNote } from "../../shared/usageScore.ts";

const LABELS: Record<string, string> = { "gemini:five_hour": "5h", "gemini:weekly": "7d", five_hour: "5h", seven_day: "7d", primary: "5h", secondary: "7d" };

export function windowLabel(w: UsageWindow): string {
  if (w.name.startsWith("gemini:")) return w.name.endsWith("weekly") ? "7d" : "5h";
  // The reported length wins over the name: Codex can put its weekly window in "primary".
  if (w.windowMinutes) return w.windowMinutes >= 1440 ? `${Math.round(w.windowMinutes / 1440)}d` : `${Math.round(w.windowMinutes / 60)}h`;
  return LABELS[w.name] ?? w.name;
}

/** Color level of one window, on the same scale as headroomClass (headroom = 100 - used). */
export function usedClass(usedPercent: number): "ok" | "warn" | "low" {
  if (usedPercent < 70) return "ok";
  if (usedPercent <= 90) return "warn";
  return "low";
}

const SIZE = 22;
const R = 8.5;
const C = 2 * Math.PI * R;

/**
 * A small ring: the colored arc is the share left, the gray track is the share used.
 * The used part starts at 12 o'clock, so the colored arc shrinks toward 12 o'clock as the window is used.
 */
function Ring({ used, level }: { used: number; level: string }) {
  const usedFrac = Math.min(100, Math.max(0, used)) / 100;
  const left = 1 - usedFrac;
  return (
    <svg className={`usage-ring ring-${level}`} width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
      <circle cx={SIZE / 2} cy={SIZE / 2} r={R} className="ring-track" />
      {/* A round cap would draw a dot at 0% left, so draw no arc then. */}
      {left > 0 && (
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={R}
          className="ring-fill"
          strokeDasharray={`${left * C} ${C}`}
          strokeDashoffset={-usedFrac * C}
          transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
        />
      )}
    </svg>
  );
}

export function untilReset(at: number | null, now: number): string {
  if (at === null) return "";
  const min = Math.max(0, Math.round((at - now) / 60000));
  if (min < 60) return `${min}m`;
  if (min < 2880) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}

export function headroomClass(u: ProviderUsage): string {
  if (u.authError) return "auth";
  if (u.stale || u.headroom === null) return "unknown";
  if (u.headroom > 30) return "ok";
  if (u.headroom >= 10) return "warn";
  return "low";
}

/** Antigravity reports other models too; the chip shows the gemini windows only. Shortest window first (5h before 7d). */
function shown(u: ProviderUsage): UsageWindow[] {
  return u.windows
    .filter((w) => !w.name.startsWith("other:"))
    .sort((a, b) => (a.windowMinutes ?? Infinity) - (b.windowMinutes ?? Infinity));
}

/** Long window name for the hover card, for example "Weekly" or "5-hour". */
export function windowName(w: UsageWindow): string {
  const short = windowLabel(w);
  if (short === "7d") return "Weekly";
  if (short.endsWith("h")) return `${short.slice(0, -1)}-hour`;
  if (short.endsWith("d")) return `${short.slice(0, -1)}-day`;
  return short;
}

/** Which models a window covers. */
function scopeOf(u: ProviderUsage, w: UsageWindow): string {
  return w.name.startsWith("gemini:") ? "Gemini models" : "all models";
}

/** "Tue 10:00 PM" within a week, else "Dec 12, 10:00 PM". */
export function resetText(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (at - now < 6 * 86_400_000) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** "just now", "12m ago", "3h ago". */
function ago(at: number, now: number): string {
  const min = Math.max(0, Math.round((now - at) / 60000));
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  if (min < 2880) return `${Math.round(min / 60)}h ago`;
  return `${Math.round(min / 1440)}d ago`;
}

/** A dark hover card: one main line, then quieter detail lines. */
function Tip({ main, lines }: { main: string; lines: string[] }) {
  return (
    <span className="usage-tip" role="tooltip">
      <span>{main}</span>
      {lines.map((l) => (
        <small key={l}>{l}</small>
      ))}
    </span>
  );
}

export function Usage({ usage, now }: { usage: ProviderUsage[] | undefined; now: number }) {
  if (!usage || usage.length === 0) return null;
  return (
    <div className="usage-bar">
      {usage.map((u) => {
        const cls = headroomClass(u);
        const about = [
          u.headroom !== null ? `${u.headroom}% left before the tightest limit` : null,
          !u.authError ? formatPaceNote(u, now) : null,
          u.authError ? `Sign-in failed: ${u.authError}` : null,
          u.updatedAt !== null ? `Read ${ago(u.updatedAt, now)}${u.stale ? " (stale: treated as unknown)" : ""}` : null,
          u.note,
        ].filter((x): x is string => Boolean(x));
        return (
          <span key={u.provider} className={`usage-chip usage-${cls}`}>
            <span className="usage-provider" tabIndex={0}>
              <b>{u.provider}</b>
              <Tip main={u.plan ? `${u.provider} · ${u.plan} plan` : u.provider} lines={about} />
            </span>
            {u.authError && <span>{isAgyAuthUnavailable(u.authError) ? "sign-in unavailable" : "sign in"}</span>}
            {!u.authError && shown(u).length === 0 && <span>no data</span>}
            {!u.authError && shown(u).map((w) => {
              const reset = w.resetsAt !== null ? resetText(w.resetsAt, now) : "";
              const left = untilReset(w.resetsAt, now);
              return (
                <span key={w.name} className="usage-window" tabIndex={0}>
                  <Ring used={w.usedPercent} level={cls === "unknown" ? "unknown" : usedClass(w.usedPercent)} />
                  <span>
                    {windowLabel(w)} {100 - Math.round(w.usedPercent)}% left
                    {reset && <span className="usage-reset"> · resets {reset}</span>}
                  </span>
                  <Tip
                    main={`${windowName(w)} · ${scopeOf(u, w)}: ${100 - Math.round(w.usedPercent)}% left (${Math.round(w.usedPercent)}% used)`}
                    lines={reset ? [`Resets ${reset} (in ${left})`] : []}
                  />
                </span>
              );
            })}
          </span>
        );
      })}
    </div>
  );
}
