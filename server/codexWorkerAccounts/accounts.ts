import path from "node:path";
import type { ProviderUsage } from "../../shared/types.ts";
import { evaluateUsage } from "../../shared/usageScore.ts";
import { readCodexUsage, USAGE_STALE_MS } from "../usage.ts";

export type AccountKey = "primary" | "second";

export function accountHome(home: string, key: AccountKey): string {
  return path.join(home, key === "second" ? ".codex-second" : ".codex");
}

export function readAccountUsage(home: string, key: AccountKey, now: number): ProviderUsage {
  const usage = readCodexUsage(path.join(accountHome(home, key), "sessions"), now);
  // Reader errors can contain paths. They are never part of a worker candidate.
  return { ...usage, note: usage.note ? "Codex quota unavailable" : null };
}

export interface Candidate {
  accountKey: AccountKey;
  usage: ProviderUsage;
  active: number;
}

export interface Selection {
  enabled: boolean;
  scope: "fresh-local-background" | "other";
  now: number;
  model?: string | null;
  candidates: readonly Candidate[];
}

// undefined delegates to the existing path. null means no eligible fresh Codex worker.
export function selectAccount(input: Selection, pending: Readonly<Record<AccountKey, number>>) {
  if (input.enabled !== true || input.scope !== "fresh-local-background") return undefined;
  let best: Candidate | null = null;
  let score = -Infinity;
  let load = Infinity;
  for (const candidate of input.candidates) {
    const { usage, accountKey, active } = candidate;
    if (usage.provider !== "codex" || usage.authError || usage.binaryMissing ||
        usage.updatedAt === null || usage.updatedAt > input.now || input.now - usage.updatedAt > USAGE_STALE_MS ||
        usage.windows.some(w => !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100)) continue;
    const evaluation = evaluateUsage(usage, input.now, input.model);
    if (!evaluation.known || evaluation.underFloor) continue;
    const workers = active + pending[accountKey];
    if (evaluation.score > score || (evaluation.score === score &&
        (workers < load || (workers === load && accountKey === "primary")))) {
      best = candidate;
      score = evaluation.score;
      load = workers;
    }
  }
  return best;
}

// One instance per local scheduler. A preview for provider comparison never claims capacity.
export class WorkerAccounts {
  private pending = { primary: 0, second: 0 };
  private checked = new Set<AccountKey>();

  preview(input: Selection) {
    return selectAccount(input, this.pending);
  }

  reserve(input: Selection) {
    const choice = this.preview(input);
    if (!choice) return choice;
    const key = choice.accountKey;
    this.pending[key]++;
    let released = false;
    return {
      ...choice,
      release: () => {
        if (!released) this.pending[key]--;
        released = true;
      },
    };
  }

  // A cold home can request evidence once. Sign-in alone never grants capacity.
  async firstReading(key: AccountKey, signedIn: boolean, probe: () => Promise<ProviderUsage | null>) {
    if (!signedIn || this.checked.has(key)) return null;
    this.checked.add(key);
    return probe().catch(() => null);
  }
}
