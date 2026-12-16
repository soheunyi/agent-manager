import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ProviderUsage, UsageWindow } from "../../shared/types.ts";
import { headroomOf } from "../usage.ts";

export function quotaReading(result: unknown, now: number): ProviderUsage | null {
  if (!result || typeof result !== "object" || !("ordinaryUsageAllowed" in result) ||
      result.ordinaryUsageAllowed !== true || !("rateLimits" in result)) return null;
  const limits = result.rateLimits;
  if (!limits || typeof limits !== "object") return null;
  const windows: UsageWindow[] = [];
  for (const name of ["primary", "secondary"] as const) {
    const raw = (limits as Record<string, unknown>)[name];
    if (raw == null) continue;
    if (typeof raw !== "object" || !("usedPercent" in raw) || typeof raw.usedPercent !== "number" ||
        !Number.isFinite(raw.usedPercent) || raw.usedPercent < 0 || raw.usedPercent > 100) return null;
    const minutes = "windowDurationMins" in raw ? raw.windowDurationMins : null;
    const reset = "resetsAt" in raw ? raw.resetsAt : null;
    if (minutes !== null && (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0)) return null;
    if (reset !== null && (typeof reset !== "number" || !Number.isFinite(reset) || reset <= 0)) return null;
    windows.push({ name, usedPercent: raw.usedPercent, windowMinutes: minutes, resetsAt: reset === null ? null : reset * 1000 });
  }
  return windows.length ? { provider: "codex", plan: null, updatedAt: now, stale: false,
    headroom: headroomOf(windows, now), windows, note: null } : null;
}

// A single private stdio connection verifies the login before requesting limits.
// No account response, path or identifier is logged or returned to the caller.
export async function probeQuota(home: string): Promise<ProviderUsage | null> {
  const child = spawn("codex", ["app-server", "--stdio"], {
    env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const stop = () => { lines.close(); child.kill(); };
  child.on("error", stop);
  child.stdin.on("error", stop);
  const timeout = setTimeout(stop, 8000);
  const send = (method: string, id?: number, params?: object) =>
    child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
  try {
    send("initialize", 1, { clientInfo: { name: "agent_manager", version: "1" } });
    let expected = 1;
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.id !== expected) continue;
      if (!reply.result) return null;
      if (expected === 1) {
        send("initialized");
        send("account/read", 2, { refreshToken: false });
      } else if (expected === 2) {
        if (reply.result.account?.type !== "chatgpt") return null;
        send("account/rateLimits/read", 3);
      } else return quotaReading(reply.result, Date.now());
      expected++;
    }
    return null;
  } finally {
    clearTimeout(timeout);
    stop();
  }
}
