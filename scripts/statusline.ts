// Claude Code statusLine command. Claude Code sends JSON on stdin. This script saves the subscription
// rate limits for the Agent Manager (~/.config/agent-manager/usage/claude.json) and prints one short line.
// It never throws and always exits 0.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RateWindow {
  used_percentage?: number;
  resets_at?: number;
}
export interface RateLimits {
  five_hour?: RateWindow;
  seven_day?: RateWindow;
  [key: string]: RateWindow | undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses the stdin text. Returns the rate limits (only when at least one window is present) and the model name. */
export function parseStatusInput(text: string): { rateLimits: RateLimits | null; model: string | null } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { rateLimits: null, model: null };
  }
  if (!isObj(data)) return { rateLimits: null, model: null };
  const m = isObj(data.model) && typeof data.model.display_name === "string" ? data.model.display_name : null;
  const rl = data.rate_limits;
  const hasWindow = isObj(rl) && Object.values(rl).some((w) => isObj(w));
  return { rateLimits: hasWindow ? (rl as RateLimits) : null, model: m };
}

/** The line to print: `5h 23% · 7d 41%`, or the model name, or an empty string. */
export function formatStatusLine(rateLimits: RateLimits | null, model: string | null): string {
  const parts: string[] = [];
  for (const [key, label] of [["five_hour", "5h"], ["seven_day", "7d"]] as const) {
    const p = rateLimits?.[key]?.used_percentage;
    if (typeof p === "number" && Number.isFinite(p)) parts.push(`${label} ${Math.round(p)}%`);
  }
  if (parts.length) return parts.join(" · ");
  return model ?? "";
}

export const USAGE_FILE = path.join(os.homedir(), ".config", "agent-manager", "usage", "claude.json");

/** Writes the reading atomically (tmp file, then rename). */
export function writeUsage(rateLimits: RateLimits, file = USAGE_FILE, now = Date.now()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: now, rate_limits: rateLimits }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let text = "";
    try {
      text = fs.readFileSync(0, "utf8");
    } catch {
      // No stdin.
    }
    const { rateLimits, model } = parseStatusInput(text);
    if (rateLimits) {
      try {
        writeUsage(rateLimits);
      } catch {
        // The line still prints.
      }
    }
    process.stdout.write(formatStatusLine(rateLimits, model) + "\n");
  } catch {
    // Never fail.
  }
  process.exit(0);
}
