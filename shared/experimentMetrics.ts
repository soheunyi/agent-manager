// Shared M4b experiment logs & structured metrics.jsonl contract and pure parser.
// Browser- and Node-safe (no node:* imports).
//
// Deduplication rule:
//   Metric points are keyed by (runId, attempt, step) using deterministic last-write-wins
//   in file order, then sorted deterministically by (runId, attempt, step).
//
// Terminal state rule:
//   Run completion/failure/cancellation is ONLY recognized from an explicit producer or
//   scheduler terminal record (`event: "completed" | "failed" | "cancelled"`).
//   EOF, quiet streams, or stopped agents NEVER imply completion.

export const EXPERIMENT_LOG_KINDS = ["text", "metrics_jsonl"] as const;
export type ExperimentLogKind = (typeof EXPERIMENT_LOG_KINDS)[number];

export const EXPERIMENT_TERMINAL_EVENTS = ["completed", "failed", "cancelled"] as const;
export type ExperimentTerminalEvent = (typeof EXPERIMENT_TERMINAL_EVENTS)[number];

export type ExperimentRunStatus = "in_progress_or_unknown" | ExperimentTerminalEvent;

/** Hard safety bounds for M4b log reading and structured metric parsing. */
export const EXPERIMENT_LOG_BOUNDS = {
  defaultReadBytes: 64 * 1024,
  maxReadBytes: 64 * 1024,
  maxLineBytes: 8 * 1024,
  maxDurationMs: 2_000,
  maxConcurrentReads: 8,
  maxMetricKeys: 32,
  maxMetricPoints: 500,
  maxLabelLength: 120,
  maxRelPathLength: 512,
  maxRunIdLength: 128,
  maxMetricKeyLength: 64,
  maxUnitLength: 32,
  maxTerminalReasonLength: 300,
} as const;

export interface ExperimentRunRootView {
  rootId: string;
  workstreamId: string;
  hostId: string;
  /** Human label for display; avoids exposing unnecessary host details when labeled. */
  label: string;
  enabled: boolean;
}

export interface ExperimentLogSourceView {
  sourceId: string;
  workstreamId: string;
  ideaId: string | null;
  hostId: string;
  rootId: string;
  relPath: string;
  kind: ExperimentLogKind;
  label: string;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

export interface WorkstreamExperimentLogsResponse {
  workstreamId: string;
  remoteLogsEnabled: boolean;
  roots: ExperimentRunRootView[];
  sources: ExperimentLogSourceView[];
}

export interface RegisterExperimentLogRequest {
  hostId: string;
  rootId: string;
  relPath: string;
  kind: ExperimentLogKind;
  label?: string;
  ideaId?: string | null;
  /** Optional acting agent reference; when provided, actor workstream membership is verified. */
  actor?: string;
}

export interface ExperimentLogTailOk {
  status: "ok";
  source: ExperimentLogSourceView;
  contentType: "text/plain";
  text: string;
  lines: string[];
  bytesRead: number;
  fileSize: number;
  truncatedStart: boolean;
  truncatedLines: number;
  maxBytes: number;
  maxLineBytes: number;
  inode: string | null;
  mtimeMs: number | null;
  readAt: number;
}

export interface ExperimentLogUnavailable {
  status: "unavailable";
  source: ExperimentLogSourceView;
  reason: string;
  remoteLogsEnabled: boolean;
  readAt: number;
}

export type ExperimentLogTailResponse = ExperimentLogTailOk | ExperimentLogUnavailable;

export interface ExperimentMetricPoint {
  runId: string;
  attempt: number;
  step: number;
  timestamp: number;
  metrics: Record<string, number>;
  units?: Record<string, string>;
}

export interface ExperimentTerminalRecord {
  runId: string;
  attempt: number;
  event: ExperimentTerminalEvent;
  timestamp: number;
  step: number | null;
  reason: string | null;
  producer: string | null;
  summaryMetrics?: Record<string, number>;
}

export interface ExperimentRunSummary {
  runId: string;
  attempt: number;
  /** Always "in_progress_or_unknown" unless an explicit terminal record was observed. */
  status: ExperimentRunStatus;
  /** Explicitly false: completion is never inferred from EOF, quiet streams, or stopped agents. */
  inferredFromEof: false;
  terminalRecord: ExperimentTerminalRecord | null;
  pointCount: number;
  latestStep: number | null;
  latestTimestamp: number | null;
  latestMetrics: Record<string, number>;
}

export interface ParsedExperimentMetrics {
  /** Selected run filter (if requested or sole run), or null when unscoped/empty. */
  selectedRunId: string | null;
  availableRunIds: string[];
  /** Distinct metric keys admitted within the cardinality cap (deterministic order). */
  metricKeys: string[];
  units: Record<string, string>;
  points: ExperimentMetricPoint[];
  runs: ExperimentRunSummary[];
  /** Explicit terminal state for the selected run (latest attempt), never inferred from EOF. */
  terminalState: {
    status: ExperimentRunStatus;
    inferredFromEof: false;
    terminalRecord: ExperimentTerminalRecord | null;
  };
  stats: {
    completeLines: number;
    ignoredPartialLines: number;
    skippedOversizedLines: number;
    malformedLines: number;
    deduplicatedCount: number;
    totalPointsBeforeCap: number;
    pointsTruncated: boolean;
    droppedMetricKeys: number;
    metricKeysTruncated: boolean;
  };
  bounds: {
    maxLineBytes: number;
    maxMetricKeys: number;
    maxMetricPoints: number;
  };
}

export interface ExperimentLogMetricsOk {
  status: "ok";
  source: ExperimentLogSourceView;
  parsed: ParsedExperimentMetrics;
  bytesRead: number;
  fileSize: number;
  truncatedStart: boolean;
  maxBytes: number;
  inode: string | null;
  mtimeMs: number | null;
  readAt: number;
}

export type ExperimentLogMetricsResponse = ExperimentLogMetricsOk | ExperimentLogUnavailable;

export interface ParseMetricsOptions {
  /** True when reading started after byte 0 (leading fragment before first newline is dropped). */
  truncatedStart?: boolean;
  /** Optional runId filter. */
  runId?: string | null;
  maxLineBytes?: number;
  maxMetricKeys?: number;
  maxMetricPoints?: number;
}

const textEncoder = new TextEncoder();

function utf8ByteLength(s: string): number {
  return textEncoder.encode(s).length;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.trunc(raw);
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms >= 0) return Math.trunc(ms);
  }
  return null;
}

function isValidRunId(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > EXPERIMENT_LOG_BOUNDS.maxRunIdLength) return false;
  return !/[\x00-\x1f\x7f]/.test(trimmed);
}

function isValidMetricKey(key: string): boolean {
  if (!key || key.length > EXPERIMENT_LOG_BOUNDS.maxMetricKeyLength) return false;
  return !/[\x00-\x1f\x7f]/.test(key);
}

function isTerminalEvent(raw: unknown): raw is ExperimentTerminalEvent {
  return raw === "completed" || raw === "failed" || raw === "cancelled";
}

function parseOptionalShortString(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/[\x00-\x1f\x7f]/g, " ").trim();
  if (!clean) return null;
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function extractNumericMetrics(raw: unknown): Record<string, number> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidMetricKey(k)) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    out[k] = v;
    count++;
  }
  return count > 0 ? out : null;
}

function extractUnits(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidMetricKey(k)) continue;
    const unit = parseOptionalShortString(v, EXPERIMENT_LOG_BOUNDS.maxUnitLength);
    if (!unit) continue;
    out[k] = unit;
    count++;
  }
  return count > 0 ? out : undefined;
}

function comparePoints(a: ExperimentMetricPoint, b: ExperimentMetricPoint): number {
  if (a.runId !== b.runId) return a.runId < b.runId ? -1 : 1;
  if (a.attempt !== b.attempt) return a.attempt - b.attempt;
  if (a.step !== b.step) return a.step - b.step;
  return a.timestamp - b.timestamp;
}

/**
 * Parses a bounded `metrics.jsonl` payload with strict newline-only partial-line safety,
 * deterministic `(runId, attempt, step)` last-write-wins deduplication, bounded series
 * cardinality, and explicit-only terminal run state.
 */
export function parseMetricsJsonl(rawText: string, opts: ParseMetricsOptions = {}): ParsedExperimentMetrics {
  const maxLineBytes = Math.max(256, Math.trunc(opts.maxLineBytes ?? EXPERIMENT_LOG_BOUNDS.maxLineBytes));
  const maxMetricKeys = Math.max(1, Math.trunc(opts.maxMetricKeys ?? EXPERIMENT_LOG_BOUNDS.maxMetricKeys));
  const maxMetricPoints = Math.max(1, Math.trunc(opts.maxMetricPoints ?? EXPERIMENT_LOG_BOUNDS.maxMetricPoints));
  const runIdFilter = typeof opts.runId === "string" && opts.runId.trim() ? opts.runId.trim() : null;

  let text = rawText;
  let ignoredPartialLines = 0;

  if (opts.truncatedStart) {
    const firstNl = text.indexOf("\n");
    if (firstNl < 0) {
      text = "";
    } else {
      text = text.slice(firstNl + 1);
    }
  }

  // Newline-only partial-line safety: never parse a trailing fragment without a terminating '\n'.
  const endsWithNewline = text.endsWith("\n");
  const rawSegments = text.length === 0 ? [] : text.split("\n");
  let completeSegments: string[];
  if (rawSegments.length === 0) {
    completeSegments = [];
  } else if (endsWithNewline) {
    // Trailing empty string after final '\n' is not a line.
    completeSegments = rawSegments.slice(0, -1);
  } else {
    const trailing = rawSegments[rawSegments.length - 1] ?? "";
    if (trailing.length > 0) {
      ignoredPartialLines = 1;
    }
    completeSegments = rawSegments.slice(0, -1);
  }

  let completeLines = 0;
  let skippedOversizedLines = 0;
  let malformedLines = 0;
  let deduplicatedCount = 0;

  const availableRunIdSet = new Set<string>();
  const dedupPoints = new Map<string, ExperimentMetricPoint>();
  const terminalsByRunAttempt = new Map<string, ExperimentTerminalRecord>();

  for (const rawLine of completeSegments) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) continue;
    completeLines++;

    if (utf8ByteLength(line) > maxLineBytes) {
      skippedOversizedLines++;
      continue;
    }

    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      malformedLines++;
      continue;
    }

    if (!isPlainObject(obj)) {
      malformedLines++;
      continue;
    }

    if (!isValidRunId(obj.runId)) {
      malformedLines++;
      continue;
    }
    const runId = obj.runId.trim();

    if (typeof obj.attempt !== "number" || !Number.isInteger(obj.attempt) || obj.attempt < 0) {
      malformedLines++;
      continue;
    }
    const attempt = obj.attempt;

    const timestamp = parseTimestampMs(obj.timestamp);
    if (timestamp === null) {
      malformedLines++;
      continue;
    }

    // Explicit terminal producer/scheduler record.
    if (obj.event !== undefined && obj.event !== null && obj.event !== "metric") {
      if (!isTerminalEvent(obj.event)) {
        malformedLines++;
        continue;
      }
      const step =
        typeof obj.step === "number" && Number.isFinite(obj.step) && obj.step >= 0 ? obj.step : null;
      const reason = parseOptionalShortString(obj.reason ?? obj.message, EXPERIMENT_LOG_BOUNDS.maxTerminalReasonLength);
      const producer = parseOptionalShortString(obj.producer ?? obj.scheduler, 64);
      const summaryMetrics = obj.metrics !== undefined ? extractNumericMetrics(obj.metrics) ?? undefined : undefined;
      availableRunIdSet.add(runId);
      if (runIdFilter && runId !== runIdFilter) continue;
      terminalsByRunAttempt.set(`${runId}\0${attempt}`, {
        runId,
        attempt,
        event: obj.event,
        timestamp,
        step,
        reason,
        producer,
        ...(summaryMetrics ? { summaryMetrics } : {}),
      });
      continue;
    }

    // Standard metric record.
    if (typeof obj.step !== "number" || !Number.isFinite(obj.step) || obj.step < 0) {
      malformedLines++;
      continue;
    }
    const step = obj.step;

    const metrics = extractNumericMetrics(obj.metrics);
    if (!metrics) {
      malformedLines++;
      continue;
    }
    const units = extractUnits(obj.units);

    availableRunIdSet.add(runId);
    if (runIdFilter && runId !== runIdFilter) continue;

    const dedupKey = `${runId}\0${attempt}\0${step}`;
    if (dedupPoints.has(dedupKey)) {
      deduplicatedCount++;
    }
    // Deterministic last-write-wins deduplication for identical (runId, attempt, step).
    dedupPoints.set(dedupKey, {
      runId,
      attempt,
      step,
      timestamp,
      metrics,
      ...(units ? { units } : {}),
    });
  }

  const sortedAllPoints = [...dedupPoints.values()].sort(comparePoints);
  const totalPointsBeforeCap = sortedAllPoints.length;
  const pointsTruncated = totalPointsBeforeCap > maxMetricPoints;
  const cappedRawPoints = pointsTruncated
    ? sortedAllPoints.slice(totalPointsBeforeCap - maxMetricPoints)
    : sortedAllPoints;

  // Deterministic bounded metric-series cardinality cap.
  const admittedKeys: string[] = [];
  const admittedKeySet = new Set<string>();
  const droppedKeySet = new Set<string>();
  const units: Record<string, string> = {};

  const admitKey = (key: string): boolean => {
    if (admittedKeySet.has(key)) return true;
    if (admittedKeys.length < maxMetricKeys) {
      admittedKeySet.add(key);
      admittedKeys.push(key);
      return true;
    }
    droppedKeySet.add(key);
    return false;
  };

  const points: ExperimentMetricPoint[] = [];
  for (const pt of cappedRawPoints) {
    const filteredMetrics: Record<string, number> = {};
    const filteredUnits: Record<string, string> = {};
    let hasUnit = false;
    for (const k of Object.keys(pt.metrics).sort()) {
      if (!admitKey(k)) continue;
      filteredMetrics[k] = pt.metrics[k]!;
      const u = pt.units?.[k];
      if (u) {
        filteredUnits[k] = u;
        units[k] = u;
        hasUnit = true;
      }
    }
    points.push({
      runId: pt.runId,
      attempt: pt.attempt,
      step: pt.step,
      timestamp: pt.timestamp,
      metrics: filteredMetrics,
      ...(hasUnit ? { units: filteredUnits } : {}),
    });
  }

  // Build per-(runId, attempt) summaries with explicit-only terminal state.
  const runKeys = new Set<string>();
  for (const pt of points) runKeys.add(`${pt.runId}\0${pt.attempt}`);
  for (const k of terminalsByRunAttempt.keys()) runKeys.add(k);

  const runs: ExperimentRunSummary[] = [];
  for (const key of [...runKeys].sort()) {
    const sep = key.indexOf("\0");
    const runId = key.slice(0, sep);
    const attempt = Number(key.slice(sep + 1));
    const runPoints = points.filter((p) => p.runId === runId && p.attempt === attempt);
    const latestPoint = runPoints.length > 0 ? runPoints[runPoints.length - 1]! : null;
    const rawTerm = terminalsByRunAttempt.get(key) ?? null;

    let terminalRecord: ExperimentTerminalRecord | null = null;
    if (rawTerm) {
      let summaryMetrics: Record<string, number> | undefined;
      if (rawTerm.summaryMetrics) {
        const filtered: Record<string, number> = {};
        let count = 0;
        for (const k of Object.keys(rawTerm.summaryMetrics).sort()) {
          if (!admitKey(k)) continue;
          filtered[k] = rawTerm.summaryMetrics[k]!;
          count++;
        }
        if (count > 0) summaryMetrics = filtered;
      }
      terminalRecord = {
        ...rawTerm,
        ...(summaryMetrics ? { summaryMetrics } : {}),
      };
    }

    runs.push({
      runId,
      attempt,
      status: terminalRecord ? terminalRecord.event : "in_progress_or_unknown",
      inferredFromEof: false,
      terminalRecord,
      pointCount: runPoints.length,
      latestStep: latestPoint?.step ?? terminalRecord?.step ?? null,
      latestTimestamp: Math.max(latestPoint?.timestamp ?? -1, terminalRecord?.timestamp ?? -1) >= 0
        ? Math.max(latestPoint?.timestamp ?? -1, terminalRecord?.timestamp ?? -1)
        : null,
      latestMetrics: latestPoint?.metrics ?? terminalRecord?.summaryMetrics ?? {},
    });
  }

  runs.sort((a, b) => (a.runId !== b.runId ? (a.runId < b.runId ? -1 : 1) : a.attempt - b.attempt));

  const availableRunIds = [...availableRunIdSet].sort();
  const selectedRunId =
    runIdFilter ?? (availableRunIds.length === 1 ? availableRunIds[0]! : null);

  let selectedTerminal: ExperimentTerminalRecord | null = null;
  if (selectedRunId) {
    const matchingRuns = runs.filter((r) => r.runId === selectedRunId);
    const latestAttempt = matchingRuns.length > 0 ? matchingRuns[matchingRuns.length - 1]! : null;
    selectedTerminal = latestAttempt?.terminalRecord ?? null;
  }

  return {
    selectedRunId,
    availableRunIds,
    metricKeys: admittedKeys,
    units,
    points,
    runs,
    terminalState: {
      status: selectedTerminal ? selectedTerminal.event : "in_progress_or_unknown",
      inferredFromEof: false,
      terminalRecord: selectedTerminal,
    },
    stats: {
      completeLines,
      ignoredPartialLines,
      skippedOversizedLines,
      malformedLines,
      deduplicatedCount,
      totalPointsBeforeCap,
      pointsTruncated,
      droppedMetricKeys: droppedKeySet.size,
      metricKeysTruncated: droppedKeySet.size > 0,
    },
    bounds: {
      maxLineBytes,
      maxMetricKeys,
      maxMetricPoints,
    },
  };
}
