// Subscription usage bar: one chip per provider, with a ring per window that fills as it is used.

import type { ProviderUsage, UsageWindow } from "../../shared/types.ts";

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

/** A small ring that fills as the window is used up. */
function Ring({ used, level }: { used: number; level: string }) {
  const frac = Math.min(100, Math.max(0, used)) / 100;
  return (
    <svg className={`usage-ring ring-${level}`} width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
      <circle cx={SIZE / 2} cy={SIZE / 2} r={R} className="ring-track" />
      {/* A round cap would draw a dot at 0%, so draw no fill then. */}
      {frac > 0 && <circle cx={SIZE / 2} cy={SIZE / 2} r={R} className="ring-fill" strokeDasharray={`${frac * C} ${C}`} transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`} />}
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

/** Antigravity reports other models too; the chip shows the gemini windows only. */
function shown(u: ProviderUsage): UsageWindow[] {
  return u.windows.filter((w) => !w.name.startsWith("other:"));
}

export function Usage({ usage, now }: { usage: ProviderUsage[] | undefined; now: number }) {
  if (!usage || usage.length === 0) return null;
  return (
    <div className="usage-bar">
      {usage.map((u) => {
        const cls = headroomClass(u);
        const title = [
          u.plan ? `plan: ${u.plan}` : null,
          u.headroom !== null ? `headroom ${u.headroom}%` : null,
          u.authError ? `sign-in failed: ${u.authError}` : null,
          u.stale ? "reading is stale" : null,
          u.note,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <span key={u.provider} className={`usage-chip usage-${cls}`} title={title || undefined}>
            <b>{u.provider}</b>
            {u.authError && <span>sign in</span>}
            {!u.authError && shown(u).length === 0 && <span>no data</span>}
            {!u.authError && shown(u).map((w) => {
              const reset = untilReset(w.resetsAt, now);
              return (
                <span key={w.name} className="usage-window">
                  <Ring used={w.usedPercent} level={cls === "unknown" ? "unknown" : usedClass(w.usedPercent)} />
                  {windowLabel(w)} {Math.round(w.usedPercent)}%{reset && ` · resets ${reset}`}
                </span>
              );
            })}
          </span>
        );
      })}
    </div>
  );
}
