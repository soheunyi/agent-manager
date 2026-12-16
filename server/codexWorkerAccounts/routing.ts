import path from "node:path";
import { codexThreadNames } from "../codexThreads.ts";
import { DispatchError, findFollowUpSlot, normalizeFollowUp, normalizeWorkerKind, slotIdentity,
  type DispatchRequest, type DispatchSlot } from "../dispatch/decide.ts";
import type { AgentView, ProviderUsage } from "../../shared/types.ts";
import { WorkerAccounts, accountHome, type AccountKey, type Candidate, type Selection } from "./accounts.ts";
import { prepareWorkerThread, probeQuota } from "./probe.ts";
import { USAGE_STALE_MS } from "../usage.ts";

export interface CodexOrigin {
  accountKey: AccountKey;
  sessionId: string;
  agentId: string;
}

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

  async prepare(key: AccountKey, cwd: string, model: string | null) {
    const previous = this.names(key);
    const thread = await prepareWorkerThread(accountHome(this.home, key), cwd, model).catch(() => null);
    if (!thread || previous.has(thread.id) || this.names(key).get(thread.id) !== thread.name ||
        this.account(thread.id) !== key) unverified();
    return thread.id;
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

  signedIn(session: string, expected: AccountKey) {
    const reading = this.readings.get(expected);
    return this.account(session) === expected && !!reading && !reading.authError && !reading.binaryMissing;
  }

  route(request: DispatchRequest, slots: readonly DispatchSlot[], usage: readonly ProviderUsage[], now: number,
        expected?: CodexOrigin) {
    const follow = normalizeFollowUp(request.followUp);
    const slot = follow && findFollowUpSlot(slots, follow);
    const candidates = this.candidates(now);
    const fresh = !request.restore && !request.followUp;
    const selection: Selection = { candidates, enabled: this.allowSecond,
      scope: fresh ? "fresh-local-background" : "other", now, model: request.model };
    const source = request.restore ?? slot;
    const sourceKind = request.restore?.kind ?? (slot && slotIdentity(slot).kind);
    const asked = normalizeWorkerKind(request.kind);
    if (sourceKind === "codex" && !request.restore && asked && asked !== "codex" && !expected) {
      // Hand off the task without resuming or borrowing any Codex session.
      return { usage: usage.map(u => u.provider === "codex" ? { ...u, authError: "Explicit provider handoff" } : u),
        key: undefined };
    }
    let origin: CodexOrigin | undefined;
    if (sourceKind === "codex") {
      if (!source?.agentId || !source.sessionId) unverified();
      const key = this.account(source.sessionId);
      if (!key || (!request.restore && slot?.accountKey !== key)) unverified();
      origin = { accountKey: key, sessionId: source.sessionId, agentId: source.agentId };
    }
    if (expected && (!origin || origin.agentId !== expected.agentId || origin.sessionId !== expected.sessionId ||
        origin.accountKey !== expected.accountKey)) unverified();
    // A non-Codex handoff can only start on primary. Missing evidence
    // cannot authorize either account for a continuation.
    const key = origin?.accountKey ?? (source ? "primary" : undefined);
    if (fresh && !this.allowSecond) return { usage, key: "primary" as const };
    const candidate = fresh ? this.pool.preview(selection) : candidates.find(c => c.accountKey === key);
    if (!origin && !usage.some(u => u.provider === "codex")) return { usage, key: undefined };
    if (origin && (!candidate || candidate.usage.authError || candidate.usage.binaryMissing)) {
      throw new DispatchError(409, "restore_auth", "The original Codex account is unavailable for this follow-up.");
    }
    return {
      usage: usage.map(u => u.provider === "codex" ? (candidate?.usage ?? { ...u, authError: "No eligible Codex worker quota" }) : u),
      key: candidate?.accountKey,
      origin,
      reserve: fresh ? () => this.pool.reserve(selection) : undefined,
    };
  }
}
