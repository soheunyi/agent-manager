import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ProviderUsage } from "../../shared/types.ts";
import { headroomOf, readCodexUsage, USAGE_STALE_MS } from "../usage.ts";
import { probeQuota, type ProbeResult } from "./probe.ts";

export type AccountKey = "primary" | "second";
export type AccountReport =
  | { accountKey: AccountKey; status: "measured"; source: "sessions" | "probe"; usage: ProviderUsage }
  | { accountKey: AccountKey; status: "missing" | "same-home" | "stale" | "unknown" | "signed-out" };

export function accountHome(home: string, key: AccountKey): string {
  return join(home, key === "second" ? ".codex-second" : ".codex");
}

function directoryId(dir: string) {
  try {
    const st = statSync(dir);
    return st.isDirectory() ? [st.dev, st.ino].join(":") : null;
  } catch { return null; }
}

function fresh(usage: ProviderUsage, now: number): boolean {
  return usage.updatedAt !== null && usage.updatedAt <= now && now - usage.updatedAt <= USAGE_STALE_MS &&
    !usage.stale && usage.windows.length > 0 && usage.windows.every(w =>
      Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100 &&
      (w.resetsAt === null || (Number.isSafeInteger(w.resetsAt) && w.resetsAt > 0)) &&
      (w.windowMinutes === null || (Number.isFinite(w.windowMinutes) && w.windowMinutes > 0)));
}

// One inventory per local consumer. Concurrent cold reads share a single
// sign-in check per account. A later session reading can recover independently.
export function createAccountInventory(home = homedir(), { renew = false } = {}) {
  // One-shot reports retain their original probe. A long-running scheduler
  // shares in-flight reads, then renews expired readings or failed checks.
  const checks = new Map<AccountKey, { result: Promise<ProbeResult>; expires: number }>();
  async function read(accountKey: AccountKey, probeMissing: boolean): Promise<AccountReport> {
    const dir = accountHome(home, accountKey);
    const id = directoryId(dir);
    if (!id) return { accountKey, status: "missing" };
    if (accountKey === "second" && id === directoryId(accountHome(home, "primary"))) {
      return { accountKey, status: "same-home" };
    }
    const now = Date.now();
    const local = readCodexUsage(join(dir, "sessions"), now);
    if (fresh(local, now)) {
      // Never project path-bearing diagnostics or the account's plan label.
      return { accountKey, status: "measured", source: "sessions", usage: { ...local, note: null, plan: null } };
    }
    if (!probeMissing) return { accountKey, status: local.stale ? "stale" : "unknown" };
    let check = checks.get(accountKey);
    if (!check || (renew && now > check.expires)) {
      const result = probeQuota(dir).catch(() => ({ status: "unknown" as const }));
      check = { result, expires: Infinity };
      checks.set(accountKey, check);
    }
    const result = await check.result;
    check.expires = result.status === "measured" && result.usage.updatedAt !== null
      ? result.usage.updatedAt + USAGE_STALE_MS : -Infinity;
    if (result.status !== "measured") return { accountKey, status: result.status };
    const at = Date.now();
    if (!fresh(result.usage, at)) return { accountKey, status: "stale" };
    return { accountKey, status: "measured", source: "probe",
      usage: { ...result.usage, headroom: headroomOf(result.usage.windows, at) } };
  }
  return async (options: { second?: boolean; probeMissing?: boolean } = {}) => {
    const keys: AccountKey[] = options.second === true ? ["primary", "second"] : ["primary"];
    return Promise.all(keys.map(key => read(key, options.probeMissing === true)));
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { second: { type: "boolean" }, "probe-missing": { type: "boolean" } } });
  const report = await createAccountInventory()({ second: values.second, probeMissing: values["probe-missing"] });
  console.log(JSON.stringify(report, null, 2));
}
