import { homedir } from "node:os";
import { evaluateUsage } from "../../shared/usageScore.ts";
import type { ProviderUsage } from "../../shared/types.ts";
import { accountHome, createAccountInventory, type AccountKey, type AccountReport } from "./accounts.ts";
import { prepareWorkerThread } from "./probe.ts";

export interface WorkerLaunch {
  key: AccountKey;
  home: string;
  session: string;
}

export function selectAccount(reports: AccountReport[], active: AccountKey[], now: number) {
  return reports.flatMap(report => {
    if (report.status !== "measured") return [];
    const { usage, accountKey } = report;
    const score = evaluateUsage(usage, now);
    if (usage.stale || usage.authError || usage.binaryMissing || !score.known || score.underFloor) return [];
    return [{ key: accountKey, usage, score: score.score, load: active.filter(k => k === accountKey).length }];
  }).sort((a,b) => b.score - a.score || a.load - b.load || a.key.localeCompare(b.key))[0];
}

// Only constructed by an opted-in local scheduler. No account selectors in job payloads.
export function freshCodexQuota(home = homedir(), inventory = createAccountInventory(home, { renew: true }), prepare = prepareWorkerThread) {
  const pending = new Set<{ key: AccountKey }>();
  return async (usage: readonly ProviderUsage[], active: AccountKey[]) => {
    const base = usage.find(u => u.provider === "codex");
    const reports = base && !base.binaryMissing ? await inventory({ second: true, probeMissing: true }) : [];
    const choice = selectAccount(reports.filter(r => r.accountKey !== "primary" || !base?.authError),
      [...active, ...Array.from(pending, p => p.key)], Date.now());
    const adjusted = usage.map(u => u.provider !== "codex" ? u :
      choice?.usage ?? { ...u, authError: "No verified Codex quota" });
    return {
      usage: adjusted,
      async launch(cwd: string | null, model: string | null): Promise<WorkerLaunch> {
        if (!choice || !cwd) throw Error("No verified Codex account or worker directory");
        pending.add(choice);
        const dir = accountHome(home, choice.key);
        const { id } = await prepare(dir, cwd, model);
        return { key: choice.key, home: dir, session: id };
      },
      release: () => { if (choice) pending.delete(choice); },
    };
  };
}

export type FreshQuota = ReturnType<typeof freshCodexQuota>;
