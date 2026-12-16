/**
 * Deterministic offline transition metrics aggregation from explicit event evidence.
 *
 * Boundaries: pure in-memory aggregation over caller-supplied `TransitionEvent[]`;
 * zero inference from wall-clock elapsed time, raw content, live stores, SQLite, or APIs.
 *
 * Units: integer counts for events/items; `*Per100Attempts` and `*Per100WorkstreamAttempts`
 * in per-100 attempts; `*Per100Outcomes` in per-100 delivery outcomes; token fields in
 * `tokens` and `tokens / confirmed_wake`; coverage ratios in `[0, 1]`; latencies in `ms`.
 *
 * Denominators & missing/conflicting evidence:
 * - `*Per100Attempts` divide by slice-local `uniqueOrdinaryAttempts` (`null` when `0`).
 * - `*Per100WorkstreamAttempts` / `workstreamRates` use common `totals.uniqueOrdinaryAttempts`
 *   across all roles (including coordinator/main/idea when all assignments are worker-role).
 * - Observation coverage distinguishes `"observed"` (`count > 0`), `"zero_observed"` (`0`
 *   with explicit channel coverage), and `"no_coverage"` (`null` rate).
 * - Token `perConfirmedWake` divides by `coveredConfirmedWakes` (missing stays `"unknown"`/`null`).
 * - Conflicting token records on the same wake/usage key become `"unknown"` (`null`),
 *   never summed and never silently preferred.
 */

export const TRANSITION_ROLES = ["coordinator", "main", "idea", "worker"] as const;
export type TransitionRole = (typeof TRANSITION_ROLES)[number];
export type TransitionProvider = "codex" | "claude" | "agy" | "unknown" | (string & {});
export type AttemptClassification = "ordinary" | "non_ordinary";
export type EvidenceStatus = "known" | "unknown";
export type ObservationCoverageState = "observed" | "zero_observed" | "no_coverage";
export type ObservationChannel = "wake_request" | "turn_confirmed" | "ui_exposure";
export type DeliveryOutcomeKind = "delivered" | "duplicate" | "misrouted" | "failed" | "unknown";

export interface TokenUsageEvidence {
  attributedTokens?: number | null;
  cachedTokens?: number | null;
  uncachedTokens?: number | null;
}

interface BaseEvent { eventId?: string | null; atMs?: number | null; }
interface RoleAttemptRef extends BaseEvent {
  role: TransitionRole;
  provider?: TransitionProvider | null;
  attemptId?: string | null;
  attemptKind?: AttemptClassification | null;
}

export interface AttemptTransitionEvent extends BaseEvent {
  kind: "attempt";
  attemptId: string;
  attemptKind: AttemptClassification;
  role: TransitionRole;
  provider?: TransitionProvider | null;
}
export interface WakeRequestTransitionEvent extends RoleAttemptRef { kind: "wake_request"; wakeId: string; }
export interface TurnConfirmedTransitionEvent extends RoleAttemptRef {
  kind: "turn_confirmed";
  turnId: string;
  wakeId?: string | null;
  tokens?: TokenUsageEvidence | null;
}
export interface UiExposureTransitionEvent extends RoleAttemptRef {
  kind: "ui_exposure";
  exposureId: string;
  wakeId?: string | null;
}
export interface WakeConfirmedTransitionEvent extends RoleAttemptRef {
  kind: "wake_confirmed";
  wakeId: string;
  turnId?: string | null;
  tokens?: TokenUsageEvidence | null;
}
export interface WakeTokensTransitionEvent extends BaseEvent {
  kind: "wake_tokens";
  wakeId: string;
  usageId?: string | null;
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
  tokens: TokenUsageEvidence;
}
export interface ObservationCoverageTransitionEvent extends BaseEvent {
  kind: "observation_coverage";
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
  channels?: readonly ObservationChannel[] | null;
  covered?: boolean | null;
}
export interface ResultEmittedTransitionEvent extends BaseEvent {
  kind: "result_emitted";
  resultId: string;
  atMs: number;
  expectedTarget?: string | null;
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
}
export interface ResultDeliveryTransitionEvent extends BaseEvent {
  kind: "result_delivery";
  resultId: string;
  deliveryId?: string | null;
  outcome?: DeliveryOutcomeKind | null;
  deliveryLatencyMs?: number | null;
  emittedAtMs?: number | null;
  expectedTarget?: string | null;
  actualTarget?: string | null;
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
}

export type TransitionEvent =
  | AttemptTransitionEvent
  | WakeRequestTransitionEvent
  | TurnConfirmedTransitionEvent
  | UiExposureTransitionEvent
  | WakeConfirmedTransitionEvent
  | WakeTokensTransitionEvent
  | ObservationCoverageTransitionEvent
  | ResultEmittedTransitionEvent
  | ResultDeliveryTransitionEvent;

export interface TokenMetricValue {
  status: EvidenceStatus;
  perConfirmedWake: number | null;
  totalTokens: number | null;
  coveredConfirmedWakes: number;
  unknownConfirmedWakes: number;
  coverageRatio: number | null;
}
export interface ConfirmedWakeTokenSummary {
  confirmedWakes: number;
  attributed: TokenMetricValue;
  cached: TokenMetricValue;
  uncached: TokenMetricValue;
  fullBreakdownConfirmedWakes: number;
  fullBreakdownCoverageRatio: number | null;
}
export interface WorkstreamRateMetric {
  status: ObservationCoverageState;
  count: number;
  per100WorkstreamAttempts: number | null;
}
export interface TransitionSliceMetrics {
  uniqueOrdinaryAttempts: number;
  denominatorAttempts: number;
  excludedNonOrdinaryAttempts: number;
  wakeRequests: number;
  confirmedTurns: number;
  uiExposures: number;
  ratesStatus: EvidenceStatus;
  wakeRequestsPer100Attempts: number | null;
  confirmedTurnsPer100Attempts: number | null;
  uiExposuresPer100Attempts: number | null;
  workstreamDenominatorAttempts: number;
  observationCoverage: ObservationCoverageState;
  wakeRequestsPer100WorkstreamAttempts: number | null;
  confirmedTurnsPer100WorkstreamAttempts: number | null;
  uiExposuresPer100WorkstreamAttempts: number | null;
  workstreamRates: {
    wakeRequests: WorkstreamRateMetric;
    confirmedTurns: WorkstreamRateMetric;
    uiExposures: WorkstreamRateMetric;
  };
  tokens: ConfirmedWakeTokenSummary;
}
export interface RoleProviderSliceMetrics extends TransitionSliceMetrics {
  role: TransitionRole;
  provider: TransitionProvider;
}
/** `medianLatencyMs` uses exact midpoint; `p90LatencyMs` uses nearest-rank `sorted[Math.ceil(0.9 * n) - 1]`. */
export interface ResultDeliverySummary {
  totalOutcomes: number;
  uniqueResults: number;
  deliveredCount: number;
  duplicateCount: number;
  misroutedCount: number;
  failedCount: number;
  unknownOutcomeCount: number;
  outcomeRatesStatus: EvidenceStatus;
  duplicatePer100Outcomes: number | null;
  misroutedPer100Outcomes: number | null;
  latencyStatus: EvidenceStatus;
  latencySampleCount: number;
  missingLatencyCount: number;
  medianLatencyMs: number | null;
  p90LatencyMs: number | null;
}
export interface TransitionDiagnostics {
  inputEvents: number;
  processedEvents: number;
  deduplicatedEvents: number;
  excludedNonOrdinaryEvents: number;
  unconfirmedWakeTokenEvents: number;
  conflictingTokenEvents: number;
  invalidLatencyEvents: number;
  unknownRoleEvents: number;
}
export interface TransitionMetricsReport {
  totals: TransitionSliceMetrics;
  byRole: Record<TransitionRole, TransitionSliceMetrics>;
  byProvider: Record<string, TransitionSliceMetrics>;
  byRoleProvider: Record<string, RoleProviderSliceMetrics>;
  resultDelivery: ResultDeliverySummary;
  diagnostics: TransitionDiagnostics;
}

interface UsageSlot {
  attributed: number | null;
  cached: number | null;
  uncached: number | null;
  conflicted: boolean;
}
interface Attribution {
  role: TransitionRole | null;
  provider: string | null;
}
// Retain uncontested dimensions only. Null is a sticky conflict, unlike missing evidence.
function reconcileIdentity(a: Attribution, role: TransitionRole, provider: string) {
  if (a.role !== role) a.role = null;
  if (a.provider === "unknown") a.provider = provider;
  else if (provider !== "unknown" && a.provider !== provider) a.provider = null;
}
interface ConfirmedWakeRecord extends Attribution {
  wakeId: string;
  usages: Map<string, UsageSlot>;
  tokenConflict: boolean;
}
interface SliceAcc {
  ordinaryAttemptIds: Set<string>;
  nonOrdinaryAttemptIds: Set<string>;
  wakeIds: Set<string>;
  turnIds: Set<string>;
  exposureIds: Set<string>;
  confirmedWakeIds: Set<string>;
  coveredChannels: Set<ObservationChannel>;
}

const ROLE_SET: ReadonlySet<string> = new Set(TRANSITION_ROLES);
const ALL_CHANNELS: readonly ObservationChannel[] = ["wake_request", "turn_confirmed", "ui_exposure"];
const isRole = (v: unknown): v is TransitionRole => typeof v === "string" && ROLE_SET.has(v);
const normId = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const normProvider = (v: unknown): string => normId(v) ?? "unknown";
const nonNeg = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const newSliceAcc = (): SliceAcc => ({
  ordinaryAttemptIds: new Set(), nonOrdinaryAttemptIds: new Set(), wakeIds: new Set(),
  turnIds: new Set(), exposureIds: new Set(), confirmedWakeIds: new Set(),
  coveredChannels: new Set(),
});
const getSlice = (map: Map<string, SliceAcc>, key: string): SliceAcc => {
  let acc = map.get(key);
  if (!acc) { acc = newSliceAcc(); map.set(key, acc); }
  return acc;
};
const isConsistentUsage = (a: number | null, c: number | null, u: number | null): boolean =>
  a === null || ((c === null || c <= a) && (u === null || u <= a) && (c === null || u === null || c + u <= a));

function parseUsageSlot(usage: TokenUsageEvidence | null | undefined): UsageSlot | null {
  if (!usage || typeof usage !== "object") return null;
  const attributed = nonNeg(usage.attributedTokens);
  const cached = nonNeg(usage.cachedTokens);
  const uncached = nonNeg(usage.uncachedTokens);
  if (attributed === null && cached === null && uncached === null) return null;
  if (!isConsistentUsage(attributed, cached, uncached)) {
    return { attributed: null, cached: null, uncached: null, conflicted: true };
  }
  return { attributed, cached, uncached, conflicted: false };
}

function mergeUsageSlot(wake: ConfirmedWakeRecord, key: string, incoming: UsageSlot | null): boolean {
  if (!incoming) return false;
  if (incoming.conflicted) { wake.usages.set(key, incoming); return true; }
  const prev = wake.usages.get(key);
  if (!prev) { wake.usages.set(key, incoming); return false; }
  if (prev.conflicted) return false;

  const disagrees = (a: number | null, b: number | null) => a !== null && b !== null && a !== b;
  if (disagrees(prev.attributed, incoming.attributed) || disagrees(prev.cached, incoming.cached) || disagrees(prev.uncached, incoming.uncached)) {
    wake.usages.set(key, { attributed: null, cached: null, uncached: null, conflicted: true });
    return true;
  }
  const cached = prev.cached ?? incoming.cached;
  const uncached = prev.uncached ?? incoming.uncached;
  const attributed = prev.attributed ?? incoming.attributed;
  if (!isConsistentUsage(attributed, cached, uncached)) {
    wake.usages.set(key, { attributed: null, cached: null, uncached: null, conflicted: true });
    return true;
  }
  wake.usages.set(key, { attributed, cached, uncached, conflicted: false });
  return false;
}

function summarizeWakeTokens(wake: ConfirmedWakeRecord): { a: number | null; c: number | null; u: number | null } {
  // Aggregate samples and itemized usage can overlap. Refuse an ambiguous sum.
  if (wake.tokenConflict || wake.usages.size === 0) return { a: null, c: null, u: null };
  let aSum = 0, cSum = 0, uSum = 0, aOk = true, cOk = true, uOk = true;
  for (const s of wake.usages.values()) {
    if (s.conflicted) return { a: null, c: null, u: null };
    // Infer from both components only after all partial records have merged.
    if (s.attributed !== null) aSum += s.attributed;
    else if (s.cached !== null && s.uncached !== null) aSum += s.cached + s.uncached;
    else aOk = false;
    if (s.cached !== null) cSum += s.cached; else cOk = false;
    if (s.uncached !== null) uSum += s.uncached; else uOk = false;
  }
  return { a: aOk ? aSum : null, c: cOk ? cSum : null, u: uOk ? uSum : null };
}

function buildTokenMetric(confirmedWakes: number, vals: Array<number | null>): TokenMetricValue {
  let sum = 0, covered = 0;
  for (const v of vals) if (v !== null) { sum += v; covered += 1; }
  return {
    status: covered > 0 ? "known" : "unknown",
    perConfirmedWake: covered > 0 ? sum / covered : null,
    totalTokens: covered > 0 ? sum : null,
    coveredConfirmedWakes: covered,
    unknownConfirmedWakes: confirmedWakes - covered,
    coverageRatio: confirmedWakes > 0 ? covered / confirmedWakes : null,
  };
}

function buildWorkstreamRate(count: number, ch: ObservationChannel, acc: SliceAcc, denom: number): WorkstreamRateMetric {
  const covered = count > 0 || acc.coveredChannels.has(ch);
  if (denom <= 0 || !covered) return { status: "no_coverage", count, per100WorkstreamAttempts: null };
  return { status: count > 0 ? "observed" : "zero_observed", count, per100WorkstreamAttempts: (count / denom) * 100 };
}

function finalizeSlice(acc: SliceAcc, wakes: Map<string, ConfirmedWakeRecord>, workstreamDenom: number): TransitionSliceMetrics {
  const attempts = acc.ordinaryAttemptIds.size, wakeRequests = acc.wakeIds.size;
  const confirmedTurns = acc.turnIds.size, uiExposures = acc.exposureIds.size;
  const hasAny = attempts > 0 || acc.nonOrdinaryAttemptIds.size > 0 || wakeRequests > 0 || confirmedTurns > 0 || uiExposures > 0 || acc.confirmedWakeIds.size > 0;
  const observationCoverage: ObservationCoverageState = hasAny ? "observed" : acc.coveredChannels.size > 0 ? "zero_observed" : "no_coverage";
  const wakeSummaries = [...acc.confirmedWakeIds].map((id) => summarizeWakeTokens(wakes.get(id)!));
  const confirmedCount = wakeSummaries.length;
  const fullBreakdown = wakeSummaries.filter((s) => s.c !== null && s.u !== null).length;
  const wRate = buildWorkstreamRate(wakeRequests, "wake_request", acc, workstreamDenom);
  const tRate = buildWorkstreamRate(confirmedTurns, "turn_confirmed", acc, workstreamDenom);
  const uRate = buildWorkstreamRate(uiExposures, "ui_exposure", acc, workstreamDenom);

  return {
    uniqueOrdinaryAttempts: attempts, denominatorAttempts: attempts, excludedNonOrdinaryAttempts: acc.nonOrdinaryAttemptIds.size,
    wakeRequests, confirmedTurns, uiExposures, ratesStatus: attempts > 0 && [wRate,tRate,uRate].every(r => r.status !== "no_coverage") ? "known" : "unknown",
    wakeRequestsPer100Attempts: attempts > 0 && wRate.status !== "no_coverage" ? (wakeRequests / attempts) * 100 : null,
    confirmedTurnsPer100Attempts: attempts > 0 && tRate.status !== "no_coverage" ? (confirmedTurns / attempts) * 100 : null,
    uiExposuresPer100Attempts: attempts > 0 && uRate.status !== "no_coverage" ? (uiExposures / attempts) * 100 : null,
    workstreamDenominatorAttempts: workstreamDenom, observationCoverage,
    wakeRequestsPer100WorkstreamAttempts: wRate.per100WorkstreamAttempts,
    confirmedTurnsPer100WorkstreamAttempts: tRate.per100WorkstreamAttempts,
    uiExposuresPer100WorkstreamAttempts: uRate.per100WorkstreamAttempts,
    workstreamRates: { wakeRequests: wRate, confirmedTurns: tRate, uiExposures: uRate },
    tokens: {
      confirmedWakes: confirmedCount,
      attributed: buildTokenMetric(confirmedCount, wakeSummaries.map((s) => s.a)),
      cached: buildTokenMetric(confirmedCount, wakeSummaries.map((s) => s.c)),
      uncached: buildTokenMetric(confirmedCount, wakeSummaries.map((s) => s.u)),
      fullBreakdownConfirmedWakes: fullBreakdown,
      fullBreakdownCoverageRatio: confirmedCount > 0 ? fullBreakdown / confirmedCount : null,
    },
  };
}

function summarizeDeliveries(
  deliveriesByResult: Map<string, ResultDeliveryTransitionEvent[]>,
  emittedAt: Map<string, number>,
  expectedTargetByResult: Map<string, string>,
  uniqueResults: number,
  diagnostics: TransitionDiagnostics,
): ResultDeliverySummary {
  const latencies: number[] = [];
  let deliveredCount = 0, duplicateCount = 0, misroutedCount = 0, failedCount = 0, unknownOutcomeCount = 0, missingLatencyCount = 0;

  for (const resultId of [...deliveriesByResult.keys()].sort()) {
    // A delivery ID describes one transport operation, even when several
    // observers report it. Conflicting receipts cannot establish success.
    const named = new Map<string, ResultDeliveryTransitionEvent>();
    const list: ResultDeliveryTransitionEvent[] = [];
    for (const event of deliveriesByResult.get(resultId)!) {
      const id = normId(event.deliveryId);
      if (!id) { list.push(event); continue; }
      const previous = named.get(id);
      if (!previous) { named.set(id, event); continue; }
      diagnostics.deduplicatedEvents++;
      const fields = ["outcome","atMs","emittedAtMs","deliveryLatencyMs","expectedTarget","actualTarget"] as const;
      if (fields.some(k => previous[k] != null && event[k] != null && previous[k] !== event[k])) {
        named.set(id, { kind: "result_delivery", resultId, deliveryId: id, outcome: "unknown" });
      } else {
        const merged = { ...previous };
        for (const k of fields) if (event[k] != null) Object.assign(merged, { [k]: event[k] });
        named.set(id, merged);
      }
    }
    list.push(...named.values());
    // Prefer chronological evidence. For mixed clocks use the shortest
    // measured latency, then stable evidence order, never arrival order.
    const timed = list.every(e => nonNeg(e.atMs) !== null);
    const latency = (e: ResultDeliveryTransitionEvent) => {
      if (e.deliveryLatencyMs != null) return nonNeg(e.deliveryLatencyMs);
      const start = nonNeg(e.emittedAtMs) ?? emittedAt.get(resultId);
      const end = nonNeg(e.atMs);
      return start == null || end == null ? null : nonNeg(end - start);
    };
    const rank = (e: ResultDeliveryTransitionEvent) => timed ? e.atMs! : latency(e) ?? Infinity;
    list.sort((a, b) => rank(a) - rank(b));
    let seenDelivered = false;
    for (const ev of list) {
      const exp = normId(ev.expectedTarget) ?? expectedTargetByResult.get(resultId) ?? null;
      const act = normId(ev.actualTarget);
      const mismatch = exp !== null && act !== null && exp !== act;
      const raw = ev.outcome ?? "unknown";
      const outcome: DeliveryOutcomeKind =
        raw === "misrouted" || mismatch ? "misrouted"
        : raw === "duplicate" ? "duplicate"
        : raw === "failed" ? "failed"
        : raw === "delivered" ? (seenDelivered ? "duplicate" : "delivered")
        : "unknown";

      if (outcome === "misrouted") misroutedCount += 1;
      else if (outcome === "duplicate") duplicateCount += 1;
      else if (outcome === "failed") failedCount += 1;
      else if (outcome === "unknown") unknownOutcomeCount += 1;
      else {
        seenDelivered = true;
        deliveredCount += 1;
        const lat = latency(ev);
        if (lat === null && (ev.deliveryLatencyMs != null ||
            (nonNeg(ev.atMs) !== null && (nonNeg(ev.emittedAtMs) ?? emittedAt.get(resultId)) != null)))
          diagnostics.invalidLatencyEvents += 1;
        if (lat !== null) latencies.push(lat);
        else missingLatencyCount += 1;
      }
    }
  }

  latencies.sort((a, b) => a - b);
  const n = latencies.length;
  const totalOutcomes = deliveredCount + duplicateCount + misroutedCount + failedCount + unknownOutcomeCount;
  return {
    totalOutcomes, uniqueResults, deliveredCount, duplicateCount, misroutedCount, failedCount, unknownOutcomeCount,
    outcomeRatesStatus: totalOutcomes > 0 ? "known" : "unknown",
    duplicatePer100Outcomes: totalOutcomes > 0 ? (duplicateCount / totalOutcomes) * 100 : null,
    misroutedPer100Outcomes: totalOutcomes > 0 ? (misroutedCount / totalOutcomes) * 100 : null,
    latencyStatus: n > 0 ? "known" : "unknown", latencySampleCount: n, missingLatencyCount,
    medianLatencyMs: n === 0 ? null : n % 2 === 1 ? latencies[(n - 1) / 2]! : (latencies[n / 2 - 1]! + latencies[n / 2]!) / 2,
    p90LatencyMs: n === 0 ? null : latencies[Math.ceil(0.9 * n) - 1]!,
  };
}

/** Deterministically aggregate explicit transition events into funnel, wake token, and delivery metrics. */
export function aggregateTransitionMetrics(events: readonly TransitionEvent[]): TransitionMetricsReport {
  const diagnostics: TransitionDiagnostics = {
    inputEvents: events.length, processedEvents: 0, deduplicatedEvents: 0, excludedNonOrdinaryEvents: 0,
    unconfirmedWakeTokenEvents: 0, conflictingTokenEvents: 0, invalidLatencyEvents: 0, unknownRoleEvents: 0,
  };

  // Stable tie break for simultaneous deliveries and partial evidence.
  // Only exact replays are redundant. A reused ID with different evidence
  // must still pass through the conflict checks.
  const seen = new Set<string>();
  const uniqueEvents: TransitionEvent[] = [];
  const ordered = events.map(event => ({ event, key: JSON.stringify(event) }));
  ordered.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const { event, key } of ordered) {
    if (normId(event.eventId) !== null) {
      if (seen.has(key)) { diagnostics.deduplicatedEvents++; continue; }
      seen.add(key);
    }
    uniqueEvents.push(event);
  }
  diagnostics.processedEvents = uniqueEvents.length;

  // Pass 1: Collect attempts (order-independent non-ordinary exclusion), result emissions, and confirmed wakes.
  const attempts = new Map<string, Attribution & { id: string; kind: AttemptClassification }>();
  const confirmedWakes = new Map<string, ConfirmedWakeRecord>();
  const emittedAt = new Map<string, number>();
  const expectedTargetByResult = new Map<string, string>();
  const uniqueResultIds = new Set<string>();

  for (const event of uniqueEvents) {
    if (event.kind === "attempt") {
      if (!isRole(event.role)) { diagnostics.unknownRoleEvents += 1; continue; }
      const id = normId(event.attemptId);
      if (!id) continue;
      const prev = attempts.get(id);
      if (!prev) attempts.set(id, { id, kind: event.attemptKind === "non_ordinary" ? "non_ordinary" : "ordinary", role: event.role, provider: normProvider(event.provider) });
      else {
        reconcileIdentity(prev, event.role, normProvider(event.provider));
        if (event.attemptKind === "non_ordinary") prev.kind = "non_ordinary";
      }
    } else if (event.kind === "result_emitted") {
      const id = normId(event.resultId);
      if (!id) continue;
      uniqueResultIds.add(id);
      const at = nonNeg(event.atMs);
      if (at !== null && (emittedAt.get(id) === undefined || at < emittedAt.get(id)!)) emittedAt.set(id, at);
      const target = normId(event.expectedTarget);
      if (target && !expectedTargetByResult.has(id)) expectedTargetByResult.set(id, target);
    }
  }

  const isExcluded = (attemptId?: string | null, attemptKind?: AttemptClassification | null): boolean =>
    attemptKind === "non_ordinary" || (normId(attemptId) !== null && attempts.get(normId(attemptId)!)?.kind === "non_ordinary");

  for (const event of uniqueEvents) {
    if ((event.kind !== "wake_confirmed" && event.kind !== "turn_confirmed") || !isRole(event.role)) continue;
    if (isExcluded(event.attemptId, event.attemptKind)) continue;
    const wakeId = normId(event.wakeId);
    if (!wakeId) continue;
    const provider = normProvider(event.provider), existing = confirmedWakes.get(wakeId);
    if (!existing) confirmedWakes.set(wakeId, { wakeId, role: event.role, provider, usages: new Map(), tokenConflict: false });
    else reconcileIdentity(existing, event.role, provider);
  }

  // Pass 2: Fold funnel slices, observation coverage, token evidence, and result deliveries.
  const totalsAcc = newSliceAcc();
  const roleAccs = new Map<TransitionRole, SliceAcc>(TRANSITION_ROLES.map((r) => [r, newSliceAcc()]));
  const providerAccs = new Map<string, SliceAcc>(), roleProviderAccs = new Map<string, SliceAcc>();
  const applySlices = (role: TransitionRole | null, provider: string | null, fn: (acc: SliceAcc) => void): void => {
    fn(totalsAcc);
    if (role) fn(roleAccs.get(role)!);
    if (provider) fn(getSlice(providerAccs, provider));
    if (role && provider) fn(getSlice(roleProviderAccs, role + ":" + provider));
  };
  for (const a of attempts.values()) applySlices(a.role, a.provider, (acc) => (a.kind === "ordinary" ? acc.ordinaryAttemptIds : acc.nonOrdinaryAttemptIds).add(a.id));
  for (const w of confirmedWakes.values()) {
    if (!w.role || !w.provider) { w.tokenConflict = true; diagnostics.conflictingTokenEvents++; }
    applySlices(w.role, w.provider, (acc) => acc.confirmedWakeIds.add(w.wakeId));
  }

  const deliveriesByResult = new Map<string, ResultDeliveryTransitionEvent[]>();
  const tokenProviders = new Map<string, string>();
  for (const event of uniqueEvents) {
    if (event.kind === "wake_request" || event.kind === "turn_confirmed" || event.kind === "ui_exposure" || event.kind === "wake_confirmed") {
      if (!isRole(event.role)) { diagnostics.unknownRoleEvents += 1; continue; }
      if (isExcluded(event.attemptId, event.attemptKind)) { diagnostics.excludedNonOrdinaryEvents += 1; continue; }
      const provider = normProvider(event.provider);
      if (event.kind === "wake_request") {
        const id = normId(event.wakeId);
        if (id) applySlices(event.role, provider, (acc) => acc.wakeIds.add(id));
      } else if (event.kind === "ui_exposure") {
        const id = normId(event.exposureId);
        if (id) applySlices(event.role, provider, (acc) => acc.exposureIds.add(id));
      } else {
        if (event.kind === "turn_confirmed") {
          const turnId = normId(event.turnId);
          if (turnId) applySlices(event.role, provider, (acc) => acc.turnIds.add(turnId));
        }
        const wakeId = normId(event.wakeId), wake = wakeId ? confirmedWakes.get(wakeId) : undefined;
        if (wake && mergeUsageSlot(wake, `default:${wakeId}`, parseUsageSlot(event.tokens))) diagnostics.conflictingTokenEvents += 1;
      }
    } else if (event.kind === "wake_tokens") {
      if (event.role != null && !isRole(event.role)) { diagnostics.unknownRoleEvents += 1; continue; }
      const wakeId = normId(event.wakeId), wake = wakeId ? confirmedWakes.get(wakeId) : undefined;
      if (!wake) { diagnostics.unconfirmedWakeTokenEvents += 1; continue; }
      const tokProv = normProvider(event.provider);
      const provider = wake.provider === "unknown" ? tokenProviders.get(wake.wakeId) : wake.provider;
      if (tokProv !== "unknown" && !provider) tokenProviders.set(wake.wakeId, tokProv);
      if ((event.role != null && event.role !== wake.role) || (tokProv !== "unknown" && provider && tokProv !== provider)) {
        wake.tokenConflict = true; diagnostics.conflictingTokenEvents += 1; continue;
      }
      if (mergeUsageSlot(wake, normId(event.usageId) ? `part:${normId(event.usageId)}` : `default:${wakeId}`, parseUsageSlot(event.tokens))) diagnostics.conflictingTokenEvents += 1;
    } else if (event.kind === "observation_coverage") {
      if (event.role != null && !isRole(event.role)) { diagnostics.unknownRoleEvents += 1; continue; }
      if (event.covered === false) continue;
      const channels = event.channels ?? ALL_CHANNELS;
      if (!channels.length) continue;
      const provider = normId(event.provider);
      const scope = event.role && provider ? getSlice(roleProviderAccs, event.role + ":" + provider)
        : event.role ? roleAccs.get(event.role)! : provider ? getSlice(providerAccs, provider) : totalsAcc;
      for (const ch of channels) scope.coveredChannels.add(ch);
    } else if (event.kind === "result_delivery") {
      const resultId = normId(event.resultId);
      if (!resultId) continue;
      uniqueResultIds.add(resultId);
      let list = deliveriesByResult.get(resultId);
      if (!list) { list = []; deliveriesByResult.set(resultId, list); }
      list.push(event);
    }
  }

  for (const w of confirmedWakes.values()) {
    if (w.usages.size > 1 && w.usages.has("default:" + w.wakeId)) {
      w.tokenConflict = true;
      diagnostics.conflictingTokenEvents++;
    }
  }
  // Roles are exhaustive, providers are open-ended. Never infer global
  // coverage from just the providers that happened to produce events.
  for (const ch of ALL_CHANNELS) {
    if (TRANSITION_ROLES.every(role => roleAccs.get(role)!.coveredChannels.has(ch))) totalsAcc.coveredChannels.add(ch);
    if (totalsAcc.coveredChannels.has(ch)) {
      for (const acc of roleAccs.values()) acc.coveredChannels.add(ch);
      for (const acc of providerAccs.values()) acc.coveredChannels.add(ch);
    }
    for (const [key, acc] of roleProviderAccs) {
      const i = key.indexOf(":");
      if (roleAccs.get(key.slice(0, i) as TransitionRole)!.coveredChannels.has(ch) ||
          providerAccs.get(key.slice(i+1))?.coveredChannels.has(ch)) acc.coveredChannels.add(ch);
    }
    for (const [provider, acc] of providerAccs) {
      if (TRANSITION_ROLES.every(role => roleProviderAccs.get(role + ":" + provider)?.coveredChannels.has(ch)))
        acc.coveredChannels.add(ch);
    }
  }

  const workstreamDenom = totalsAcc.ordinaryAttemptIds.size;
  const byRole = {} as Record<TransitionRole, TransitionSliceMetrics>;
  for (const role of TRANSITION_ROLES) byRole[role] = finalizeSlice(roleAccs.get(role)!, confirmedWakes, workstreamDenom);
  const byProvider: Record<string, TransitionSliceMetrics> = Object.create(null);
  for (const provider of [...providerAccs.keys()].sort()) byProvider[provider] = finalizeSlice(providerAccs.get(provider)!, confirmedWakes, workstreamDenom);
  const byRoleProvider: Record<string, RoleProviderSliceMetrics> = {};
  for (const key of [...roleProviderAccs.keys()].sort()) {
    const sep = key.indexOf(":");
    byRoleProvider[key] = { role: key.slice(0, sep) as TransitionRole, provider: key.slice(sep + 1), ...finalizeSlice(roleProviderAccs.get(key)!, confirmedWakes, workstreamDenom) };
  }

  return {
    totals: finalizeSlice(totalsAcc, confirmedWakes, workstreamDenom),
    byRole,
    byProvider,
    byRoleProvider,
    resultDelivery: summarizeDeliveries(deliveriesByResult, emittedAt, expectedTargetByResult, uniqueResultIds.size, diagnostics),
    diagnostics,
  };
}
