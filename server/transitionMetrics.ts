/**
 * Deterministic, offline transition metrics aggregation from explicit event evidence.
 *
 * Design boundaries:
 * - Pure in-memory aggregation over caller-supplied `TransitionEvent[]` fixtures.
 * - Zero inference from elapsed wall-clock time, raw message/transcript content,
 *   live stores, SQLite schemas, HTTP APIs, or shared runtime files.
 * - Order-independent across event array permutations (normalized and sorted
 *   deterministically before folding).
 *
 * Units:
 * - Counts (`uniqueOrdinaryAttempts`, `wakeRequests`, `confirmedTurns`,
 *   `uiExposures`, `confirmedWakes`, delivery outcome counts): integer counts (`events` / `items`).
 * - Attempt funnel rates (`*Per100Attempts`): dimensionless rate scaled per 100
 *   unique ordinary attempts (`(count / uniqueOrdinaryAttempts) * 100`).
 * - Outcome rates (`*Per100Outcomes`): dimensionless rate scaled per 100
 *   result delivery outcomes (`(count / totalOutcomes) * 100`).
 * - Token metrics (`perConfirmedWake`, `totalTokens`): token counts (`tokens`,
 *   `tokens / confirmed_wake`).
 * - Coverage ratios (`coverageRatio`, `fullBreakdownCoverageRatio`): unitless
 *   fraction in `[0, 1]`.
 * - Delivery latency (`medianLatencyMs`, `p90LatencyMs`): milliseconds (`ms`).
 *
 * Denominators:
 * - Attempt funnel rates use `uniqueOrdinaryAttempts` in the respective slice
 *   (`totals`, `byRole[role]`, `byProvider[provider]`, `byRoleProvider[key]`).
 * - Attributed/cached/uncached `perConfirmedWake` each use
 *   `coveredConfirmedWakes` (confirmed wakes with explicit non-negative finite
 *   evidence for that specific token metric) so missing token evidence never acts
 *   as `0`.
 * - Token coverage ratios use `confirmedWakes` in the respective slice.
 * - Result delivery duplicate/misrouted rates use `totalOutcomes` (all distinct
 *   result delivery outcome events).
 * - Result delivery median and p90 use `latencySampleCount` (valid non-duplicate,
 *   non-misrouted `"delivered"` outcomes with explicit non-negative finite latency).
 *
 * Missing evidence semantics:
 * - Never substitutes `0` for missing denominators or missing evidence.
 * - When a denominator is `0` or no valid evidence exists for a metric, the
 *   metric status is `"unknown"` and its numeric rate/average/percentile is `null`.
 * - Missing `cachedTokens` or `uncachedTokens` stays `"unknown"` even when
 *   `attributedTokens` is present (no subtraction or guessing).
 * - Missing `provider` (undefined, null, or empty/whitespace) maps to `"unknown"`.
 * - Missing latency stays `"unknown"` (`missingLatencyCount`), never derived from
 *   wall-clock elapsed time.
 */

/** Canonical agent roles tracked by transition metrics. */
export const TRANSITION_ROLES = ["coordinator", "main", "idea", "worker"] as const;

/** Role of the agent involved in a transition event. */
export type TransitionRole = (typeof TRANSITION_ROLES)[number];

/**
 * Provider identifier. Missing or blank provider values normalize to `"unknown"`.
 */
export type TransitionProvider = "codex" | "claude" | "agy" | "unknown" | (string & {});

/** Explicit classification of an attempt record. */
export type AttemptClassification = "ordinary" | "non_ordinary";

/** Explicit status indicating whether a metric had valid supporting evidence. */
export type EvidenceStatus = "known" | "unknown";

/** Explicit token usage evidence attached to a wake or `wake_tokens` event. */
export interface TokenUsageEvidence {
  /** Total attributed tokens for the wake (non-negative finite number), or null/undefined if unknown. */
  attributedTokens?: number | null;
  /** Cached input/read tokens (non-negative finite number), or null/undefined if unknown. */
  cachedTokens?: number | null;
  /** Uncached tokens (non-negative finite number), or null/undefined if unknown. */
  uncachedTokens?: number | null;
}

/** Explicit result delivery outcome recorded by the delivery subsystem. */
export type DeliveryOutcomeKind = "delivered" | "duplicate" | "misrouted" | "failed" | "unknown";

interface BaseTransitionEvent {
  /** Optional unique event ID for idempotent deduplication of replayed event logs. */
  eventId?: string | null;
  /** Optional explicit event timestamp in epoch milliseconds (`ms`). */
  atMs?: number | null;
}

/** Explicit attempt registration event. */
export interface AttemptTransitionEvent extends BaseTransitionEvent {
  kind: "attempt";
  /** Unique attempt identifier (deduplicated per attemptId). */
  attemptId: string;
  /** Only `"ordinary"` attempts enter `uniqueOrdinaryAttempts` and rate denominators. */
  attemptKind: AttemptClassification;
  role: TransitionRole;
  provider?: TransitionProvider | null;
}

/** Explicit wake request event. */
export interface WakeRequestTransitionEvent extends BaseTransitionEvent {
  kind: "wake_request";
  /** Unique wake identifier (deduplicated per wakeId). */
  wakeId: string;
  role: TransitionRole;
  provider?: TransitionProvider | null;
  /** Optional linked attempt ID; if linked to a `"non_ordinary"` attempt, excluded from ordinary funnel counts. */
  attemptId?: string | null;
  /** Optional explicit attempt classification; `"non_ordinary"` excludes this event from ordinary funnel counts. */
  attemptKind?: AttemptClassification | null;
}

/** Explicit confirmed turn event. */
export interface TurnConfirmedTransitionEvent extends BaseTransitionEvent {
  kind: "turn_confirmed";
  /** Unique confirmed turn identifier (deduplicated per turnId). */
  turnId: string;
  role: TransitionRole;
  provider?: TransitionProvider | null;
  /** Optional wake ID confirmed by this turn; when present, marks `wakeId` as a confirmed wake. */
  wakeId?: string | null;
  attemptId?: string | null;
  attemptKind?: AttemptClassification | null;
  /** Optional inline token usage evidence attributed to `wakeId` (ignored if `wakeId` is absent). */
  tokens?: TokenUsageEvidence | null;
}

/** Explicit UI exposure event (e.g. inbox/alert/wake rendered or exposed in UI). */
export interface UiExposureTransitionEvent extends BaseTransitionEvent {
  kind: "ui_exposure";
  /** Unique UI exposure identifier (deduplicated per exposureId). */
  exposureId: string;
  role: TransitionRole;
  provider?: TransitionProvider | null;
  wakeId?: string | null;
  attemptId?: string | null;
  attemptKind?: AttemptClassification | null;
}

/** Explicit wake confirmation event (alternative or companion to `turn_confirmed.wakeId`). */
export interface WakeConfirmedTransitionEvent extends BaseTransitionEvent {
  kind: "wake_confirmed";
  wakeId: string;
  role: TransitionRole;
  provider?: TransitionProvider | null;
  turnId?: string | null;
  attemptId?: string | null;
  attemptKind?: AttemptClassification | null;
  tokens?: TokenUsageEvidence | null;
}

/** Explicit token attribution event linked to a `wakeId`. */
export interface WakeTokensTransitionEvent extends BaseTransitionEvent {
  kind: "wake_tokens";
  wakeId: string;
  /** Optional unique attribution ID if one confirmed wake has multiple distinct usage records. */
  usageId?: string | null;
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
  tokens: TokenUsageEvidence;
}

/** Explicit result emission timestamp/target event for delivery latency & routing checks. */
export interface ResultEmittedTransitionEvent extends BaseTransitionEvent {
  kind: "result_emitted";
  resultId: string;
  /** Explicit emission timestamp in epoch milliseconds (`ms`). */
  atMs: number;
  expectedTarget?: string | null;
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
}

/** Explicit result delivery outcome event. */
export interface ResultDeliveryTransitionEvent extends BaseTransitionEvent {
  kind: "result_delivery";
  resultId: string;
  /** Optional distinct delivery record ID. */
  deliveryId?: string | null;
  /** Explicit outcome. Note: routing target mismatch upgrades `"delivered"` to `"misrouted"`. */
  outcome?: DeliveryOutcomeKind | null;
  /** Optional explicit delivery latency in milliseconds (`ms`). */
  deliveryLatencyMs?: number | null;
  /** Optional inline emission timestamp (`ms`) when `result_emitted` is not provided separately. */
  emittedAtMs?: number | null;
  /** Optional expected delivery target identifier for explicit misrouting checks. */
  expectedTarget?: string | null;
  /** Optional actual delivery target identifier for explicit misrouting checks. */
  actualTarget?: string | null;
  role?: TransitionRole | null;
  provider?: TransitionProvider | null;
}

/** Discriminated union of explicit transition evidence events. */
export type TransitionEvent =
  | AttemptTransitionEvent
  | WakeRequestTransitionEvent
  | TurnConfirmedTransitionEvent
  | UiExposureTransitionEvent
  | WakeConfirmedTransitionEvent
  | WakeTokensTransitionEvent
  | ResultEmittedTransitionEvent
  | ResultDeliveryTransitionEvent;

/** Summary of a single token metric (attributed total, cached, or uncached) across confirmed wakes. */
export interface TokenMetricValue {
  /** `"known"` if `coveredConfirmedWakes > 0`, otherwise `"unknown"`. */
  status: EvidenceStatus;
  /** Mean tokens per covered confirmed wake (`totalTokens / coveredConfirmedWakes`), or `null` when unknown. */
  perConfirmedWake: number | null;
  /** Sum of tokens across covered confirmed wakes, or `null` when unknown. */
  totalTokens: number | null;
  /** Confirmed wakes with explicit non-negative finite evidence for this metric. */
  coveredConfirmedWakes: number;
  /** Confirmed wakes lacking explicit evidence for this metric (`confirmedWakes - coveredConfirmedWakes`). */
  unknownConfirmedWakes: number;
  /** Fraction `coveredConfirmedWakes / confirmedWakes` in `[0, 1]`, or `null` when `confirmedWakes === 0`. */
  coverageRatio: number | null;
}

/** Attributed token summary per confirmed wake with cached/uncached coverage tracking. */
export interface ConfirmedWakeTokenSummary {
  /** Count of unique confirmed wakes in this slice. */
  confirmedWakes: number;
  /** Overall attributed tokens per confirmed wake. */
  attributed: TokenMetricValue;
  /** Cached tokens per confirmed wake. */
  cached: TokenMetricValue;
  /** Uncached tokens per confirmed wake. */
  uncached: TokenMetricValue;
  /** Confirmed wakes with BOTH explicit `cachedTokens` and explicit `uncachedTokens`. */
  fullBreakdownConfirmedWakes: number;
  /** Fraction `fullBreakdownConfirmedWakes / confirmedWakes`, or `null` when `confirmedWakes === 0`. */
  fullBreakdownCoverageRatio: number | null;
}

/** Funnel counts, per-100-attempt rates, and wake token metrics for a slice. */
export interface TransitionSliceMetrics {
  /** Unique ordinary attempts (`attemptKind === "ordinary"`). Denominator for `*Per100Attempts`. */
  uniqueOrdinaryAttempts: number;
  /** Explicit alias of `uniqueOrdinaryAttempts` documenting the rate denominator. */
  denominatorAttempts: number;
  /** Unique attempts explicitly classified as `"non_ordinary"` (excluded from rate denominators). */
  excludedNonOrdinaryAttempts: number;
  /** Unique wake request events (`wakeId`). */
  wakeRequests: number;
  /** Unique confirmed turn events (`turnId`). */
  confirmedTurns: number;
  /** Unique UI exposure events (`exposureId`). */
  uiExposures: number;
  /** `"known"` when `uniqueOrdinaryAttempts > 0`, `"unknown"` when `0`. */
  ratesStatus: EvidenceStatus;
  /** `(wakeRequests / uniqueOrdinaryAttempts) * 100`, or `null` when `uniqueOrdinaryAttempts === 0`. */
  wakeRequestsPer100Attempts: number | null;
  /** `(confirmedTurns / uniqueOrdinaryAttempts) * 100`, or `null` when `uniqueOrdinaryAttempts === 0`. */
  confirmedTurnsPer100Attempts: number | null;
  /** `(uiExposures / uniqueOrdinaryAttempts) * 100`, or `null` when `uniqueOrdinaryAttempts === 0`. */
  uiExposuresPer100Attempts: number | null;
  /** Token attribution and cached/uncached coverage across confirmed wakes in this slice. */
  tokens: ConfirmedWakeTokenSummary;
}

/** Role+provider slice entry in `byRoleProvider`. */
export interface RoleProviderSliceMetrics extends TransitionSliceMetrics {
  role: TransitionRole;
  provider: TransitionProvider;
}

/**
 * Aggregated result delivery latency and outcome metrics.
 *
 * Quantile definitions (deterministic):
 * - `medianLatencyMs`: exact median of ascending sorted `latencySamplesMs`
 *   (middle element for odd `n`, arithmetic mean of two middle elements for even `n`).
 * - `p90LatencyMs`: nearest-rank 90th percentile (`sorted[Math.ceil(0.9 * n) - 1]`).
 */
export interface ResultDeliverySummary {
  /** Total distinct result delivery outcome events (`delivered + duplicate + misrouted + failed + unknown`). */
  totalOutcomes: number;
  /** Count of unique `resultId`s seen across `result_emitted` and `result_delivery`. */
  uniqueResults: number;
  /** Count of first valid `"delivered"` outcomes (one per uniquely delivered `resultId`). */
  deliveredCount: number;
  /** Count of duplicate outcomes (explicit `"duplicate"` or subsequent delivery of an already-delivered `resultId`). */
  duplicateCount: number;
  /** Count of misrouted outcomes (explicit `"misrouted"` or `expectedTarget !== actualTarget`). */
  misroutedCount: number;
  /** Count of explicit `"failed"` outcomes. */
  failedCount: number;
  /** Count of `"unknown"` or missing outcomes. */
  unknownOutcomeCount: number;
  /** `"known"` when `totalOutcomes > 0`, `"unknown"` when `0`. */
  outcomeRatesStatus: EvidenceStatus;
  /** `(duplicateCount / totalOutcomes) * 100`, or `null` when `totalOutcomes === 0`. */
  duplicatePer100Outcomes: number | null;
  /** `(misroutedCount / totalOutcomes) * 100`, or `null` when `totalOutcomes === 0`. */
  misroutedPer100Outcomes: number | null;
  /** `"known"` when `latencySampleCount > 0`, `"unknown"` when `0`. */
  latencyStatus: EvidenceStatus;
  /** Number of valid `"delivered"` outcomes with explicit non-negative finite latency (`ms`). */
  latencySampleCount: number;
  /** Valid `"delivered"` outcomes missing valid explicit latency (`deliveredCount - latencySampleCount`). */
  missingLatencyCount: number;
  /** Median delivery latency in `ms`, or `null` when `latencySampleCount === 0`. */
  medianLatencyMs: number | null;
  /** 90th-percentile delivery latency in `ms` (nearest-rank), or `null` when `latencySampleCount === 0`. */
  p90LatencyMs: number | null;
}

/** Diagnostic counts of deduplicated, excluded, unconfirmed, or invalid input records. */
export interface TransitionDiagnostics {
  inputEvents: number;
  processedEvents: number;
  deduplicatedEvents: number;
  excludedNonOrdinaryEvents: number;
  unconfirmedWakeTokenEvents: number;
  invalidLatencyEvents: number;
  unknownRoleEvents: number;
}

/** Complete deterministic offline transition metrics report. */
export interface TransitionMetricsReport {
  totals: TransitionSliceMetrics;
  byRole: Record<TransitionRole, TransitionSliceMetrics>;
  byProvider: Record<string, TransitionSliceMetrics>;
  byRoleProvider: Record<string, RoleProviderSliceMetrics>;
  resultDelivery: ResultDeliverySummary;
  diagnostics: TransitionDiagnostics;
}

interface IndexedEvent {
  event: TransitionEvent;
  index: number;
}

interface AttemptRecord {
  attemptId: string;
  attemptKind: AttemptClassification;
  role: TransitionRole;
  provider: string;
}

interface ConfirmedWakeRecord {
  wakeId: string;
  role: TransitionRole;
  provider: string;
  usages: Map<string, NormalizedTokenUsage>;
}

interface NormalizedTokenUsage {
  attributedTokens: number | null;
  cachedTokens: number | null;
  uncachedTokens: number | null;
}

interface SliceAccumulator {
  ordinaryAttemptIds: Set<string>;
  nonOrdinaryAttemptIds: Set<string>;
  wakeIds: Set<string>;
  turnIds: Set<string>;
  exposureIds: Set<string>;
  confirmedWakeIds: Set<string>;
}

const ROLE_SET: ReadonlySet<string> = new Set(TRANSITION_ROLES);

function isTransitionRole(value: unknown): value is TransitionRole {
  return typeof value === "string" && ROLE_SET.has(value);
}

function normalizeProvider(provider: unknown): string {
  if (typeof provider !== "string") return "unknown";
  const trimmed = provider.trim();
  return trimmed.length > 0 ? trimmed : "unknown";
}

function normalizeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteNonNegative(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function normalizeTokenUsage(usage: TokenUsageEvidence | null | undefined): NormalizedTokenUsage | null {
  if (!usage || typeof usage !== "object") return null;
  const cachedTokens = finiteNonNegative(usage.cachedTokens);
  const uncachedTokens = finiteNonNegative(usage.uncachedTokens);
  let attributedTokens = finiteNonNegative(usage.attributedTokens);

  // Sum cached + uncached only when both explicit parts exist and attributedTokens was omitted.
  // Never infer cached from attributed - uncached or uncached from attributed - cached.
  if (attributedTokens === null && cachedTokens !== null && uncachedTokens !== null) {
    attributedTokens = cachedTokens + uncachedTokens;
  }

  if (attributedTokens === null && cachedTokens === null && uncachedTokens === null) {
    return null;
  }

  return { attributedTokens, cachedTokens, uncachedTokens };
}

function mergeUsageIntoWake(
  wake: ConfirmedWakeRecord,
  usageKey: string,
  usage: NormalizedTokenUsage | null,
): void {
  if (!usage) return;
  const existing = wake.usages.get(usageKey);
  if (!existing) {
    wake.usages.set(usageKey, usage);
    return;
  }
  wake.usages.set(usageKey, {
    attributedTokens: existing.attributedTokens ?? usage.attributedTokens,
    cachedTokens: existing.cachedTokens ?? usage.cachedTokens,
    uncachedTokens: existing.uncachedTokens ?? usage.uncachedTokens,
  });
}

function createSliceAccumulator(): SliceAccumulator {
  return {
    ordinaryAttemptIds: new Set<string>(),
    nonOrdinaryAttemptIds: new Set<string>(),
    wakeIds: new Set<string>(),
    turnIds: new Set<string>(),
    exposureIds: new Set<string>(),
    confirmedWakeIds: new Set<string>(),
  };
}

function getOrCreateSlice(map: Map<string, SliceAccumulator>, key: string): SliceAccumulator {
  let acc = map.get(key);
  if (!acc) {
    acc = createSliceAccumulator();
    map.set(key, acc);
  }
  return acc;
}

function roleProviderKey(role: TransitionRole, provider: string): string {
  return `${role}:${provider}`;
}

function buildTokenMetricValue(
  confirmedWakeCount: number,
  values: Array<number | null>,
): TokenMetricValue {
  let sum = 0;
  let covered = 0;
  for (const val of values) {
    if (val !== null) {
      sum += val;
      covered += 1;
    }
  }
  const unknownConfirmedWakes = confirmedWakeCount - covered;
  const coverageRatio = confirmedWakeCount > 0 ? covered / confirmedWakeCount : null;
  if (covered === 0) {
    return {
      status: "unknown",
      perConfirmedWake: null,
      totalTokens: null,
      coveredConfirmedWakes: 0,
      unknownConfirmedWakes,
      coverageRatio,
    };
  }
  return {
    status: "known",
    perConfirmedWake: sum / covered,
    totalTokens: sum,
    coveredConfirmedWakes: covered,
    unknownConfirmedWakes,
    coverageRatio,
  };
}

function summarizeWakeTokens(wake: ConfirmedWakeRecord): NormalizedTokenUsage {
  if (wake.usages.size === 0) {
    return { attributedTokens: null, cachedTokens: null, uncachedTokens: null };
  }
  let attributedSum = 0;
  let hasAttributed = false;
  let missingAttributed = false;

  let cachedSum = 0;
  let hasCached = false;
  let missingCached = false;

  let uncachedSum = 0;
  let hasUncached = false;
  let missingUncached = false;

  for (const usage of wake.usages.values()) {
    if (usage.attributedTokens !== null) {
      attributedSum += usage.attributedTokens;
      hasAttributed = true;
    } else {
      missingAttributed = true;
    }
    if (usage.cachedTokens !== null) {
      cachedSum += usage.cachedTokens;
      hasCached = true;
    } else {
      missingCached = true;
    }
    if (usage.uncachedTokens !== null) {
      uncachedSum += usage.uncachedTokens;
      hasUncached = true;
    } else {
      missingUncached = true;
    }
  }

  return {
    attributedTokens: hasAttributed && !missingAttributed ? attributedSum : null,
    cachedTokens: hasCached && !missingCached ? cachedSum : null,
    uncachedTokens: hasUncached && !missingUncached ? uncachedSum : null,
  };
}

function finalizeSlice(
  acc: SliceAccumulator,
  confirmedWakes: Map<string, ConfirmedWakeRecord>,
): TransitionSliceMetrics {
  const uniqueOrdinaryAttempts = acc.ordinaryAttemptIds.size;
  const excludedNonOrdinaryAttempts = acc.nonOrdinaryAttemptIds.size;
  const wakeRequests = acc.wakeIds.size;
  const confirmedTurns = acc.turnIds.size;
  const uiExposures = acc.exposureIds.size;
  const ratesStatus: EvidenceStatus = uniqueOrdinaryAttempts > 0 ? "known" : "unknown";

  const wakeSummaries: NormalizedTokenUsage[] = [];
  for (const wakeId of acc.confirmedWakeIds) {
    const wake = confirmedWakes.get(wakeId);
    if (wake) wakeSummaries.push(summarizeWakeTokens(wake));
  }

  const confirmedWakeCount = acc.confirmedWakeIds.size;
  let fullBreakdownConfirmedWakes = 0;
  for (const summary of wakeSummaries) {
    if (summary.cachedTokens !== null && summary.uncachedTokens !== null) {
      fullBreakdownConfirmedWakes += 1;
    }
  }

  return {
    uniqueOrdinaryAttempts,
    denominatorAttempts: uniqueOrdinaryAttempts,
    excludedNonOrdinaryAttempts,
    wakeRequests,
    confirmedTurns,
    uiExposures,
    ratesStatus,
    wakeRequestsPer100Attempts:
      uniqueOrdinaryAttempts > 0 ? (wakeRequests / uniqueOrdinaryAttempts) * 100 : null,
    confirmedTurnsPer100Attempts:
      uniqueOrdinaryAttempts > 0 ? (confirmedTurns / uniqueOrdinaryAttempts) * 100 : null,
    uiExposuresPer100Attempts:
      uniqueOrdinaryAttempts > 0 ? (uiExposures / uniqueOrdinaryAttempts) * 100 : null,
    tokens: {
      confirmedWakes: confirmedWakeCount,
      attributed: buildTokenMetricValue(
        confirmedWakeCount,
        wakeSummaries.map((s) => s.attributedTokens),
      ),
      cached: buildTokenMetricValue(
        confirmedWakeCount,
        wakeSummaries.map((s) => s.cachedTokens),
      ),
      uncached: buildTokenMetricValue(
        confirmedWakeCount,
        wakeSummaries.map((s) => s.uncachedTokens),
      ),
      fullBreakdownConfirmedWakes,
      fullBreakdownCoverageRatio:
        confirmedWakeCount > 0 ? fullBreakdownConfirmedWakes / confirmedWakeCount : null,
    },
  };
}

function computeMedian(sorted: number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computeNearestRankP90(sorted: number[]): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const idx = Math.ceil(0.9 * n) - 1;
  return sorted[idx]!;
}

/**
 * Deterministically aggregate explicit transition events into funnel, wake token,
 * and result delivery metrics.
 */
export function aggregateTransitionMetrics(
  events: readonly TransitionEvent[],
): TransitionMetricsReport {
  const diagnostics: TransitionDiagnostics = {
    inputEvents: events.length,
    processedEvents: 0,
    deduplicatedEvents: 0,
    excludedNonOrdinaryEvents: 0,
    unconfirmedWakeTokenEvents: 0,
    invalidLatencyEvents: 0,
    unknownRoleEvents: 0,
  };

  // Pass 0: Deduplicate exact event replays by explicit eventId.
  const seenEventIds = new Set<string>();
  const uniqueEvents: IndexedEvent[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const eventId = normalizeId(event.eventId);
    if (eventId !== null) {
      if (seenEventIds.has(eventId)) {
        diagnostics.deduplicatedEvents += 1;
        continue;
      }
      seenEventIds.add(eventId);
    }
    uniqueEvents.push({ event, index: i });
  }
  diagnostics.processedEvents = uniqueEvents.length;

  // Pass 1: Collect explicit attempts (so non-ordinary attempts exclude linked events
  // regardless of input order), confirmed wakes, and result emission baselines.
  const attempts = new Map<string, AttemptRecord>();
  const confirmedWakes = new Map<string, ConfirmedWakeRecord>();
  const emittedAtByResult = new Map<string, number>();
  const expectedTargetByResult = new Map<string, string>();
  const uniqueResultIds = new Set<string>();

  for (const { event } of uniqueEvents) {
    if (event.kind === "attempt") {
      if (!isTransitionRole(event.role)) {
        diagnostics.unknownRoleEvents += 1;
        continue;
      }
      const attemptId = normalizeId(event.attemptId);
      if (attemptId === null) continue;
      const provider = normalizeProvider(event.provider);
      const existing = attempts.get(attemptId);
      if (!existing) {
        attempts.set(attemptId, {
          attemptId,
          attemptKind: event.attemptKind === "non_ordinary" ? "non_ordinary" : "ordinary",
          role: event.role,
          provider,
        });
      } else if (event.attemptKind === "non_ordinary") {
        // Conservatively classify as non_ordinary if any attempt record flags it non_ordinary.
        existing.attemptKind = "non_ordinary";
      }
      continue;
    }

    if (event.kind === "result_emitted") {
      const resultId = normalizeId(event.resultId);
      if (resultId === null) continue;
      uniqueResultIds.add(resultId);
      const atMs = finiteNonNegative(event.atMs);
      if (atMs !== null) {
        const prev = emittedAtByResult.get(resultId);
        if (prev === undefined || atMs < prev) {
          emittedAtByResult.set(resultId, atMs);
        }
      }
      const expectedTarget = normalizeId(event.expectedTarget);
      if (expectedTarget !== null && !expectedTargetByResult.has(resultId)) {
        expectedTargetByResult.set(resultId, expectedTarget);
      }
    }
  }

  const isExcludedNonOrdinary = (
    attemptIdRaw: string | null | undefined,
    attemptKindRaw: AttemptClassification | null | undefined,
  ): boolean => {
    if (attemptKindRaw === "non_ordinary") return true;
    const attemptId = normalizeId(attemptIdRaw);
    if (attemptId === null) return false;
    return attempts.get(attemptId)?.attemptKind === "non_ordinary";
  };

  // Pass 2: Register confirmed wakes before attaching wake_tokens so token events
  // work regardless of event ordering.
  for (const { event } of uniqueEvents) {
    if (event.kind !== "wake_confirmed" && event.kind !== "turn_confirmed") continue;
    if (!isTransitionRole(event.role)) continue;
    if (isExcludedNonOrdinary(event.attemptId, event.attemptKind)) continue;
    const wakeId = normalizeId(event.wakeId);
    if (wakeId === null) continue;
    const provider = normalizeProvider(event.provider);
    const existing = confirmedWakes.get(wakeId);
    if (!existing) {
      confirmedWakes.set(wakeId, {
        wakeId,
        role: event.role,
        provider,
        usages: new Map<string, NormalizedTokenUsage>(),
      });
    } else if (existing.provider === "unknown" && provider !== "unknown") {
      existing.provider = provider;
    }
  }

  // Pass 3: Aggregate attempt funnel slices and attach confirmed-wake token evidence.
  const totalsAcc = createSliceAccumulator();
  const roleAccs = new Map<TransitionRole, SliceAccumulator>();
  for (const role of TRANSITION_ROLES) {
    roleAccs.set(role, createSliceAccumulator());
  }
  const providerAccs = new Map<string, SliceAccumulator>();
  const roleProviderAccs = new Map<string, SliceAccumulator>();

  const recordAcrossSlices = (
    role: TransitionRole,
    provider: string,
    fn: (acc: SliceAccumulator) => void,
  ): void => {
    fn(totalsAcc);
    fn(roleAccs.get(role)!);
    fn(getOrCreateSlice(providerAccs, provider));
    fn(getOrCreateSlice(roleProviderAccs, roleProviderKey(role, provider)));
  };

  for (const attempt of attempts.values()) {
    recordAcrossSlices(attempt.role, attempt.provider, (acc) => {
      if (attempt.attemptKind === "ordinary") {
        acc.ordinaryAttemptIds.add(attempt.attemptId);
      } else {
        acc.nonOrdinaryAttemptIds.add(attempt.attemptId);
      }
    });
  }

  for (const wake of confirmedWakes.values()) {
    recordAcrossSlices(wake.role, wake.provider, (acc) => {
      acc.confirmedWakeIds.add(wake.wakeId);
    });
  }

  const deliveryEvents: IndexedEvent[] = [];

  for (const item of uniqueEvents) {
    const { event } = item;
    switch (event.kind) {
      case "attempt":
      case "result_emitted":
        break;

      case "wake_request": {
        if (!isTransitionRole(event.role)) {
          diagnostics.unknownRoleEvents += 1;
          break;
        }
        if (isExcludedNonOrdinary(event.attemptId, event.attemptKind)) {
          diagnostics.excludedNonOrdinaryEvents += 1;
          break;
        }
        const wakeId = normalizeId(event.wakeId);
        if (wakeId === null) break;
        const provider = normalizeProvider(event.provider);
        recordAcrossSlices(event.role, provider, (acc) => {
          acc.wakeIds.add(wakeId);
        });
        break;
      }

      case "turn_confirmed": {
        if (!isTransitionRole(event.role)) {
          diagnostics.unknownRoleEvents += 1;
          break;
        }
        if (isExcludedNonOrdinary(event.attemptId, event.attemptKind)) {
          diagnostics.excludedNonOrdinaryEvents += 1;
          break;
        }
        const turnId = normalizeId(event.turnId);
        if (turnId === null) break;
        const provider = normalizeProvider(event.provider);
        recordAcrossSlices(event.role, provider, (acc) => {
          acc.turnIds.add(turnId);
        });
        const wakeId = normalizeId(event.wakeId);
        if (wakeId !== null) {
          const wake = confirmedWakes.get(wakeId);
          if (wake) {
            mergeUsageIntoWake(
              wake,
              `default:${wakeId}`,
              normalizeTokenUsage(event.tokens),
            );
          }
        }
        break;
      }

      case "wake_confirmed": {
        if (!isTransitionRole(event.role)) {
          diagnostics.unknownRoleEvents += 1;
          break;
        }
        if (isExcludedNonOrdinary(event.attemptId, event.attemptKind)) {
          diagnostics.excludedNonOrdinaryEvents += 1;
          break;
        }
        const wakeId = normalizeId(event.wakeId);
        if (wakeId === null) break;
        const wake = confirmedWakes.get(wakeId);
        if (wake) {
          mergeUsageIntoWake(
            wake,
            `default:${wakeId}`,
            normalizeTokenUsage(event.tokens),
          );
        }
        break;
      }

      case "ui_exposure": {
        if (!isTransitionRole(event.role)) {
          diagnostics.unknownRoleEvents += 1;
          break;
        }
        if (isExcludedNonOrdinary(event.attemptId, event.attemptKind)) {
          diagnostics.excludedNonOrdinaryEvents += 1;
          break;
        }
        const exposureId = normalizeId(event.exposureId);
        if (exposureId === null) break;
        const provider = normalizeProvider(event.provider);
        recordAcrossSlices(event.role, provider, (acc) => {
          acc.exposureIds.add(exposureId);
        });
        break;
      }

      case "wake_tokens": {
        if (event.role !== undefined && event.role !== null && !isTransitionRole(event.role)) {
          diagnostics.unknownRoleEvents += 1;
          break;
        }
        const wakeId = normalizeId(event.wakeId);
        if (wakeId === null) break;
        const wake = confirmedWakes.get(wakeId);
        if (!wake) {
          diagnostics.unconfirmedWakeTokenEvents += 1;
          break;
        }
        const usageKey = normalizeId(event.usageId) ?? `default:${wakeId}`;
        mergeUsageIntoWake(wake, usageKey, normalizeTokenUsage(event.tokens));
        break;
      }

      case "result_delivery":
        deliveryEvents.push(item);
        break;
    }
  }

  // Pass 4: Deterministic per-resultId ordering and aggregation of result deliveries.
  // Grouping by resultId avoids cross-result comparison and guarantees transitivity:
  // when every delivery event for a resultId carries explicit atMs, sort chronologically
  // (order-independent across shuffled logs); otherwise preserve input order.
  const deliveriesByResult = new Map<string, IndexedEvent[]>();
  for (const item of deliveryEvents) {
    const ev = item.event as ResultDeliveryTransitionEvent;
    const resultId = normalizeId(ev.resultId);
    if (resultId === null) continue;
    uniqueResultIds.add(resultId);
    let list = deliveriesByResult.get(resultId);
    if (!list) {
      list = [];
      deliveriesByResult.set(resultId, list);
    }
    list.push(item);
  }

  const latencySamplesMs: number[] = [];
  let deliveredCount = 0;
  let duplicateCount = 0;
  let misroutedCount = 0;
  let failedCount = 0;
  let unknownOutcomeCount = 0;
  let missingLatencyCount = 0;

  for (const resultId of [...deliveriesByResult.keys()].sort()) {
    const list = deliveriesByResult.get(resultId)!;
    const allHaveAtMs = list.every(
      ({ event }) => finiteNonNegative((event as ResultDeliveryTransitionEvent).atMs) !== null,
    );
    if (allHaveAtMs) {
      list.sort((a, b) => {
        const evA = a.event as ResultDeliveryTransitionEvent;
        const evB = b.event as ResultDeliveryTransitionEvent;
        const atA = finiteNonNegative(evA.atMs)!;
        const atB = finiteNonNegative(evB.atMs)!;
        if (atA !== atB) return atA - atB;
        const idA = normalizeId(evA.deliveryId) ?? normalizeId(evA.eventId) ?? "";
        const idB = normalizeId(evB.deliveryId) ?? normalizeId(evB.eventId) ?? "";
        if (idA !== idB) return idA < idB ? -1 : 1;
        return a.index - b.index;
      });
    } else {
      list.sort((a, b) => a.index - b.index);
    }

    let resultDelivered = false;
    for (const { event } of list) {
      const ev = event as ResultDeliveryTransitionEvent;
      const expectedTarget =
        normalizeId(ev.expectedTarget) ?? expectedTargetByResult.get(resultId) ?? null;
      const actualTarget = normalizeId(ev.actualTarget);
      const hasTargetMismatch =
        expectedTarget !== null && actualTarget !== null && expectedTarget !== actualTarget;

      const rawOutcome = ev.outcome ?? "unknown";
      let classifiedOutcome: DeliveryOutcomeKind;
      if (rawOutcome === "misrouted" || hasTargetMismatch) {
        classifiedOutcome = "misrouted";
      } else if (rawOutcome === "duplicate") {
        classifiedOutcome = "duplicate";
      } else if (rawOutcome === "failed") {
        classifiedOutcome = "failed";
      } else if (rawOutcome === "delivered") {
        classifiedOutcome = resultDelivered ? "duplicate" : "delivered";
      } else {
        classifiedOutcome = "unknown";
      }

      switch (classifiedOutcome) {
        case "misrouted":
          misroutedCount += 1;
          break;
        case "duplicate":
          duplicateCount += 1;
          break;
        case "failed":
          failedCount += 1;
          break;
        case "unknown":
          unknownOutcomeCount += 1;
          break;
        case "delivered": {
          resultDelivered = true;
          deliveredCount += 1;

          let resolvedLatencyMs: number | null = null;
          if (ev.deliveryLatencyMs !== undefined && ev.deliveryLatencyMs !== null) {
            const explicitLatency = finiteNonNegative(ev.deliveryLatencyMs);
            if (explicitLatency === null) {
              diagnostics.invalidLatencyEvents += 1;
            } else {
              resolvedLatencyMs = explicitLatency;
            }
          } else {
            const deliveredAt = finiteNonNegative(ev.atMs);
            const emittedAt =
              finiteNonNegative(ev.emittedAtMs) ?? emittedAtByResult.get(resultId) ?? null;
            if (deliveredAt !== null && emittedAt !== null) {
              if (deliveredAt >= emittedAt) {
                resolvedLatencyMs = deliveredAt - emittedAt;
              } else {
                diagnostics.invalidLatencyEvents += 1;
              }
            }
          }

          if (resolvedLatencyMs !== null) {
            latencySamplesMs.push(resolvedLatencyMs);
          } else {
            missingLatencyCount += 1;
          }
          break;
        }
      }
    }
  }

  latencySamplesMs.sort((a, b) => a - b);
  const totalOutcomes =
    deliveredCount + duplicateCount + misroutedCount + failedCount + unknownOutcomeCount;

  const byRole = {} as Record<TransitionRole, TransitionSliceMetrics>;
  for (const role of TRANSITION_ROLES) {
    byRole[role] = finalizeSlice(roleAccs.get(role)!, confirmedWakes);
  }

  const byProvider: Record<string, TransitionSliceMetrics> = {};
  for (const provider of [...providerAccs.keys()].sort()) {
    byProvider[provider] = finalizeSlice(providerAccs.get(provider)!, confirmedWakes);
  }

  const byRoleProvider: Record<string, RoleProviderSliceMetrics> = {};
  for (const key of [...roleProviderAccs.keys()].sort()) {
    const sep = key.indexOf(":");
    const role = key.slice(0, sep) as TransitionRole;
    const provider = key.slice(sep + 1);
    byRoleProvider[key] = {
      role,
      provider,
      ...finalizeSlice(roleProviderAccs.get(key)!, confirmedWakes),
    };
  }

  return {
    totals: finalizeSlice(totalsAcc, confirmedWakes),
    byRole,
    byProvider,
    byRoleProvider,
    resultDelivery: {
      totalOutcomes,
      uniqueResults: uniqueResultIds.size,
      deliveredCount,
      duplicateCount,
      misroutedCount,
      failedCount,
      unknownOutcomeCount,
      outcomeRatesStatus: totalOutcomes > 0 ? "known" : "unknown",
      duplicatePer100Outcomes:
        totalOutcomes > 0 ? (duplicateCount / totalOutcomes) * 100 : null,
      misroutedPer100Outcomes:
        totalOutcomes > 0 ? (misroutedCount / totalOutcomes) * 100 : null,
      latencyStatus: latencySamplesMs.length > 0 ? "known" : "unknown",
      latencySampleCount: latencySamplesMs.length,
      missingLatencyCount,
      medianLatencyMs: computeMedian(latencySamplesMs),
      p90LatencyMs: computeNearestRankP90(latencySamplesMs),
    },
    diagnostics,
  };
}
