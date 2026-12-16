import { randomUUID } from "node:crypto";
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

type Query = (method: "account/read" | "account/rateLimits/read" | "thread/start" | "thread/name/set",
  params?: object) => Promise<Record<string, unknown>>;

// No model turn is submitted here. The CLI must release the empty session
// before the interactive worker opens it in Herdr.
async function withServer<T>(home: string, cwd: string | undefined, use: (query: Query) => Promise<T>) {
  const child = spawn("codex", ["app-server", "--stdio"], {
    cwd, env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  const stop = () => { lines.close(); child.kill(); };
  child.on("error", stop);
  child.stdin.on("error", stop);
  const timeout = setTimeout(stop, 10000);
  let id = 0;
  const send = (request: object) => child.stdin.write(JSON.stringify(request) + "\n");
  async function query(method: string, params?: object): Promise<Record<string, unknown>> {
    send({ method, id: ++id, params });
    for (;;) {
      const next = await replies.next();
      if (next.done) throw new Error("Codex worker metadata channel closed");
      let reply;
      try { reply = JSON.parse(next.value); }
      catch { throw new Error("Invalid Codex metadata response"); }
      if (reply.id !== id) continue;
      if (!reply.result || typeof reply.result !== "object") throw new Error("Codex worker metadata unavailable");
      return reply.result;
    }
  }
  try {
    await query("initialize", { clientInfo: { name: "agent_manager", version: "1" } });
    send({ method: "initialized" });
    return await use(query);
  } finally {
    child.stdin.end();
    const force = setTimeout(() => child.kill("SIGKILL"), 2000);
    await closed;
    clearTimeout(force);
    clearTimeout(timeout);
    lines.close();
  }
}

export async function probeQuota(home: string): Promise<ProbeResult> {
  try {
    return await withServer(home, undefined, async query => {
      const { account } = await query("account/read", { refreshToken: false });
      if (account === null) return { status: "signed-out" };
      if (!account || typeof account !== "object" || !("type" in account) || account.type !== "chatgpt")
        return { status: "unknown" };
      const usage = quotaReading(await query("account/rateLimits/read"), Date.now());
      return usage ? { status: "measured", usage } : { status: "unknown" };
    });
  } catch { return { status: "unknown" }; }
}

// Empty Codex threads have no index entry until named. Supply no task,
// label or credentials. Only the verified interactive pane gets the brief.
export async function prepareWorkerThread(home: string, cwd: string, model: string | null) {
  return withServer(home, cwd, async query => {
    const { account } = await query("account/read", { refreshToken: false });
    if (!account || typeof account !== "object" || !("type" in account) || account.type !== "chatgpt")
      throw new Error("Codex worker sign-in unavailable");
    const { thread } = await query("thread/start", {
      cwd, ephemeral: false, threadSource: "agent_manager_worker", ...(model && { model }),
    });
    if (!thread || typeof thread !== "object" || !("id" in thread) || typeof thread.id !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(thread.id) ||
        !("turns" in thread) || !Array.isArray(thread.turns) || thread.turns.length) {
      throw new Error("Codex did not return an empty worker session");
    }
    const name = "worker-" + randomUUID().slice(0, 12);
    await query("thread/name/set", { threadId: thread.id, name });
    return { id: thread.id, name };
  });
}
