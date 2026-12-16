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
  // A snapshot shares the same Codex reading across drains. A usage refresh
  // replaces it, even if the session file has not advanced yet.
  const failed = new Map<AccountKey, { snapshot: ProviderUsage | undefined; updatedAt: number }>();
  const pending = new Set<{ key: AccountKey }>();
  return async (usage: readonly ProviderUsage[], active: AccountKey[]) => {
    const base = usage.find(u => u.provider === "codex");
    const reports = base && !base.binaryMissing ? await inventory({ second: true, probeMissing: true }) : [];
    const eligible = reports.filter(report => {
      if (report.accountKey === "primary" && base?.authError) return false;
      const last = failed.get(report.accountKey);
      if (!last) return true;
      if (last.snapshot === base && !(report.status === "measured" && !report.usage.stale &&
          (report.usage.updatedAt ?? 0) > last.updatedAt)) return false;
      failed.delete(report.accountKey);
      return true;
    });
    const choice = selectAccount(eligible, [...active, ...Array.from(pending, p => p.key)], Date.now());
    const adjusted = usage.map(u => u.provider !== "codex" ? u :
      choice?.usage ?? { ...u, authError: "No verified Codex quota" });
    return {
      ...(!choice && failed.size > 0 && { preparationHeld: true }),
      usage: adjusted,
      async launch(cwd: string | null, model: string | null): Promise<WorkerLaunch> {
        if (!choice || !cwd) throw Error("No verified Codex account or worker directory");
        pending.add(choice);
        const dir = accountHome(home, choice.key);
        if (failed.has(choice.key)) throw Error("Codex preparation awaiting usage refresh");
        try {
          const { id } = await prepare(dir, cwd, model);
          return { key: choice.key, home: dir, session: id };
        } catch (error) {
          failed.set(choice.key, { snapshot: base, updatedAt: choice.usage.updatedAt ?? 0 });
          throw error;
        }
      },
      release: () => { if (choice) pending.delete(choice); },
    };
  };
}

export type FreshQuota = ReturnType<typeof freshCodexQuota>;
