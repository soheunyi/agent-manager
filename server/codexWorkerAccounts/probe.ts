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
    if (reset !== null && !Number.isSafeInteger(reset * 1000)) return null;
    windows.push({ name, usedPercent: raw.usedPercent, windowMinutes: minutes, resetsAt: reset === null ? null : reset * 1000 });
  }
  return windows.length ? { provider: "codex", plan: null, updatedAt: now, stale: false,
    headroom: headroomOf(windows, now), windows, note: null } : null;
}

export type ProbeResult =
  | { status: "measured"; usage: ProviderUsage }
  | { status: "signed-out" | "unknown" };

// Use a private connection for the selected home. Do not log CLI output,
// which can include identity, credential diagnostics and local paths.
export async function probeQuota(home: string): Promise<ProbeResult> {
  const child = spawn("codex", ["app-server", "--stdio"], {
    env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const stop = () => { lines.close(); child.kill(); };
  child.on("error", stop);
  child.stdin.on("error", stop);
  const timeout = setTimeout(stop, 10000);
  const send = (method: string, id?: number, params?: object) =>
    child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
  let expected = 1;
  try {
    send("initialize", 1, { clientInfo: { name: "agent_manager", version: "1" } });
    for await (const line of lines) {
      const reply = JSON.parse(line);
      if (reply.id !== expected) continue;
      if (reply.error || !reply.result) break;
      if (expected === 1) {
        send("initialized");
        send("account/read", 2, { refreshToken: false });
      } else if (expected === 2) {
        if (reply.result.account === null) return { status: "signed-out" };
        if (reply.result.account?.type !== "chatgpt") break;
        send("account/rateLimits/read", 3);
      } else {
        const usage = quotaReading(reply.result, Date.now());
        if (usage) return { status: "measured", usage };
        break;
      }
      expected++;
    }
  } catch {
    // Invalid or interrupted responses provide no quota evidence.
  } finally {
    child.stdin.end();
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await closed;
    clearTimeout(timeout);
    clearTimeout(force);
    lines.close();
  }
  return { status: "unknown" };
}
