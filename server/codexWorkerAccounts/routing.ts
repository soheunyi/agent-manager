import path from "node:path";
import { codexThreadNames } from "../codexThreads.ts";
import { DispatchError, findFollowUpSlot, normalizeFollowUp, slotIdentity,
  type DispatchRequest, type DispatchSlot } from "../dispatch/decide.ts";
import type { AgentView, ProviderUsage } from "../../shared/types.ts";
import { WorkerAccounts, accountHome, type AccountKey, type Candidate, type Selection } from "./accounts.ts";
import { probeQuota } from "./probe.ts";
import { USAGE_STALE_MS } from "../usage.ts";

export function unverified(): never {
  throw new DispatchError(409, "worker_account_unverified", "Cannot verify the original Codex worker account. No brief was sent.");
}

export class LocalCodexWorkers {
  readonly home: string;
  private pool = new WorkerAccounts();
  private readings = new Map<AccountKey, ProviderUsage>();
  private first = new Map<AccountKey, ProviderUsage>();
  private active = { primary: 0, second: 0 };
  private probe: typeof probeQuota;
  private readonly allowSecond: boolean;

  constructor(home: string, probe = probeQuota, allowSecond = true) {
    this.allowSecond = allowSecond;
    this.home = home;
    this.probe = probe;
  }

  names(key: AccountKey) {
    return codexThreadNames(path.join(accountHome(this.home, key), "session_index.jsonl"));
  }

  account(session: string | null | undefined): AccountKey | undefined {
    if (!session) return;
    const primary = this.names("primary").has(session);
    const second = this.names("second").has(session);
    if (primary !== second) return primary ? "primary" : "second";
  }

  workerNames() {
    const names = new Map(this.names("primary"));
    for (const [session, title] of this.names("second")) {
      if (names.has(session)) names.delete(session);
      else names.set(session, title);
    }
    return names;
  }

  refresh(primary: ProviderUsage, second: ProviderUsage, agents: readonly AgentView[], now: number) {
    this.active = { primary: 0, second: 0 };
    for (const agent of agents) {
      if (agent.kind !== "codex" || !agent.dispatch || agent.stopped || agent.sessionUnknown) continue;
      const key = this.account(agent.session?.id);
      if (key) this.active[key]++;
    }
    for (const key of ["primary", "second"] as const) {
      const usage = key === "primary" ? primary : second;
      this.readings.set(key, usage);
      if (key === "second" && !this.allowSecond) continue;
      if (!usage.authError && !usage.binaryMissing && (usage.updatedAt === null || usage.stale || !usage.windows.length)) {
        void this.pool.firstReading(key, async () => this.probe(accountHome(this.home, key))).then(value => {
          if (value) this.first.set(key, value);
        });
      }
    }
  }

  private candidates(now: number): Candidate[] {
    const candidates: Candidate[] = [];
    for (const [accountKey, reading] of this.readings) {
      const first = this.first.get(accountKey);
      const usage = first?.updatedAt && now - first.updatedAt <= USAGE_STALE_MS &&
        first.updatedAt > (reading.updatedAt ?? 0) && !reading.authError && !reading.binaryMissing ? first : reading;
      candidates.push({ accountKey, usage, active: this.active[accountKey] });
    }
    return candidates;
  }

  signedIn(session: string) {
    const key = this.account(session);
    return !!key && this.readings.has(key) && !this.readings.get(key)?.authError;
  }

  route(request: DispatchRequest, slots: readonly DispatchSlot[], usage: readonly ProviderUsage[], now: number) {
    const follow = normalizeFollowUp(request.followUp);
    const slot = follow && findFollowUpSlot(slots, follow);
    const candidates = this.candidates(now);
    const fresh = !request.restore && !request.followUp;
    const selection: Selection = { candidates, enabled: this.allowSecond,
      scope: fresh ? "fresh-local-background" : "other", now, model: request.model };
    let key: AccountKey | undefined;
    if (request.restore?.kind === "codex") {
      key = this.account(request.restore.sessionId) ?? unverified();
    } else if (slot && slotIdentity(slot).kind === "codex") {
      key = slot.accountKey ?? unverified();
      if (this.account(slot.sessionId) !== key) unverified();
    } else if (!fresh) {
      // A follow-up without evidence may continue on other providers only.
      if (!slot && !request.restore) return { usage: usage.map(u => u.provider === "codex" ? { ...u, authError: "Unknown original worker" } : u), key: undefined };
      key = "primary";
    }
    if (fresh && !this.allowSecond) return { usage, key: "primary" as const };
    const candidate = fresh ? this.pool.preview(selection) : candidates.find(c => c.accountKey === key);
    const original = usage.find(u => u.provider === "codex");
    if (!original) return { usage, key: undefined };
    const replacement = candidate?.usage ?? { ...original, authError: "No eligible Codex worker quota" };
    return {
      usage: usage.map(u => u.provider === "codex" ? replacement : u),
      key: candidate?.accountKey,
      reserve: fresh ? () => this.pool.reserve(selection) : undefined,
    };
  }
}
