// Read-only plain-text Experiment Logs & structured metrics panel (M4b).
// Fetches source metadata and bounded log tails / metrics on demand; raw log bodies are
// never carried in Snapshot or SSE broadcasts, and all log text is rendered strictly as plain text.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ExperimentLogKind,
  ExperimentLogMetricsResponse,
  ExperimentLogSourceView,
  ExperimentLogTailResponse,
  ExperimentRunRootView,
  ExperimentRunStatus,
  IdeaView,
  WorkstreamView,
} from "../../shared/types.ts";
import {
  deleteExperimentLog,
  readExperimentMetrics,
  registerExperimentLog,
  tailExperimentLog,
} from "./api.ts";
import { readLogs, useKnownLogs } from "./useLogSources.ts";

export interface ExperimentLogsProps {
  ws: WorkstreamView;
  ideas: IdeaView[];
  flash: (text: string, bad?: boolean) => void;
  /** Shows the logs of this Idea only, and offers it first for a new log. */
  onlyIdeaId?: string;
  /** Opens with the form for a new log. */
  startAdding?: boolean;
}

const RUN_STATUS_LABEL: Record<ExperimentRunStatus, string> = {
  in_progress_or_unknown: "in progress / unknown (no terminal record)",
  completed: "completed (explicit terminal record)",
  failed: "failed (explicit terminal record)",
  cancelled: "cancelled (explicit terminal record)",
};

function runStatusClass(status: ExperimentRunStatus): string {
  if (status === "completed") return "exp-badge-ok";
  if (status === "failed" || status === "cancelled") return "exp-badge-bad";
  return "exp-badge-muted";
}

function formatMetricValue(v: number): string {
  if (Number.isInteger(v)) return String(v);
  return Math.abs(v) >= 1000 || (Math.abs(v) > 0 && Math.abs(v) < 0.001) ? v.toExponential(3) : v.toFixed(4);
}

export function ExperimentLogs({ ws, ideas, flash, onlyIdeaId, startAdding = false }: ExperimentLogsProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [remoteLogsEnabled, setRemoteLogsEnabled] = useState(false);
  const [roots, setRoots] = useState<ExperimentRunRootView[]>([]);
  const { sources: known, onSources } = useKnownLogs(ws.id);
  /** After a failed answer the last list stays, under the error. */
  const kept = useRef(known);
  if (known) kept.current = known;
  const sources = useMemo(() => (kept.current ?? []).filter((s) => !onlyIdeaId || s.ideaId === onlyIdeaId), [known, onlyIdeaId]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** Goes up with each answer, so that the shown log is read again. */
  const [answers, setAnswers] = useState(0);
  /** The latest question for the list, and for the shown log. An answer to an earlier one is out of date. */
  const listing = useRef(0);
  const showing = useRef(0);

  const [tailData, setTailData] = useState<ExperimentLogTailResponse | null>(null);
  const [metricsData, setMetricsData] = useState<ExperimentLogMetricsResponse | null>(null);
  const [runFilter, setRunFilter] = useState<string>("");
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);

  // Registration form state
  const [adding, setAdding] = useState(startAdding);
  const [rootId, setRootId] = useState("");
  const [relPath, setRelPath] = useState("");
  const [kind, setKind] = useState<ExperimentLogKind>("text");
  const [label, setLabel] = useState("");
  const [ideaId, setIdeaId] = useState(onlyIdeaId ?? "");
  const [submitting, setSubmitting] = useState(false);

  const loadList = useCallback(async () => {
    const mine = ++listing.current;
    setLoading(true);
    setError(null);
    try {
      const res = await readLogs(ws.id);
      if (mine !== listing.current) return;
      setRemoteLogsEnabled(res.remoteLogsEnabled);
      setRoots(res.roots);
      setRootId((prev) => {
        if (prev && res.roots.some((r) => r.rootId === prev && r.enabled)) return prev;
        return res.roots.find((r) => r.enabled)?.rootId ?? "";
      });
    } catch (err) {
      if (mine === listing.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mine === listing.current) {
        setLoading(false);
        setAnswers((n) => n + 1);
      }
    }
  }, [ws.id]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const selectedSource = sources.find((s) => s.sourceId === selectedId) ?? sources[0] ?? null;
  const shownId = selectedSource?.sourceId ?? null;

  const loadSelectedContent = useCallback(
    async (source: ExperimentLogSourceView | null, selectedRunId: string) => {
      const mine = ++showing.current;
      const current = () => mine === showing.current;
      if (!source) {
        setReading(false);
        setTailData(null);
        setMetricsData(null);
        setReadError(null);
        return;
      }
      setReading(true);
      setReadError(null);
      try {
        if (source.kind === "metrics_jsonl") {
          const out = await readExperimentMetrics(source.sourceId, selectedRunId ? { runId: selectedRunId } : {});
          if (!current()) return;
          setMetricsData(out);
          setTailData(null);
        } else {
          const out = await tailExperimentLog(source.sourceId);
          if (!current()) return;
          setTailData(out);
          setMetricsData(null);
        }
      } catch (err) {
        if (!current()) return;
        setReadError(err instanceof Error ? err.message : String(err));
        setTailData(null);
        setMetricsData(null);
      } finally {
        if (current()) setReading(false);
      }
    },
    [],
  );

  useEffect(() => {
    setRunFilter("");
  }, [shownId]);

  useEffect(() => {
    if (answers > 0) void loadSelectedContent(selectedSource, runFilter);
  }, [shownId, answers, runFilter, loadSelectedContent]);

  const enabledRoots = roots.filter((r) => r.enabled);
  const chosenRoot = enabledRoots.find((r) => r.rootId === rootId) ?? enabledRoots[0] ?? null;

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chosenRoot || !relPath.trim() || submitting) return;
    setSubmitting(true);
    try {
      const res = await registerExperimentLog(ws.id, {
        hostId: chosenRoot.hostId,
        rootId: chosenRoot.rootId,
        relPath: relPath.trim(),
        kind,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(ideaId ? { ideaId } : {}),
      });
      setRelPath("");
      setLabel("");
      setAdding(false);
      onSources((now) => now && [...now.filter((s) => s.sourceId !== res.source.sourceId), res.source]);
      setSelectedId(res.source.sourceId);
      flash(`Registered experiment log: ${res.source.label}`);
      await loadList();
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (source: ExperimentLogSourceView) => {
    try {
      await deleteExperimentLog(source.sourceId);
      onSources((now) => now && now.filter((s) => s.sourceId !== source.sourceId));
      flash(`Removed log registration: ${source.label}`);
      await loadList();
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    }
  };

  const ideaName = (id: string | null) => (id ? ideas.find((i) => i.id === id)?.name ?? id : null);

  return (
    <section className="exp-logs" aria-label={`Experiment logs for ${ws.name}`}>
      <div className="exp-logs-head">
        <div className="exp-logs-title-row">
          <h3>Experiment logs</h3>
          <span className="exp-badge exp-badge-muted">plain text · bounded</span>
          <span className={`exp-badge ${remoteLogsEnabled ? "exp-badge-ok" : "exp-badge-muted"}`}>
            {remoteLogsEnabled ? "remote logs: opted in" : "remote logs: disabled"}
          </span>
        </div>
        <div className="exp-logs-actions">
          <button type="button" className="link" onClick={() => void loadList()} disabled={loading}>
            Refresh
          </button>
          {enabledRoots.length > 0 && (
            <button type="button" className="link" onClick={() => setAdding((v) => !v)}>
              {adding ? "Cancel" : "Register log"}
            </button>
          )}
        </div>
      </div>

      {error && (
        <p className="exp-logs-error" role="alert">
          {error}
        </p>
      )}

      {adding && chosenRoot && (
        <form className="exp-logs-form" onSubmit={handleRegister}>
          <label>
            Run root
            <select value={chosenRoot.rootId} onChange={(e) => setRootId(e.target.value)}>
              {enabledRoots.map((r) => (
                <option key={r.rootId} value={r.rootId}>
                  {r.label} ({r.hostId})
                </option>
              ))}
            </select>
          </label>
          <label>
            Relative path
            <input
              type="text"
              placeholder="run-01/train.log"
              value={relPath}
              onChange={(e) => setRelPath(e.target.value)}
              required
            />
          </label>
          <label>
            Kind
            <select value={kind} onChange={(e) => setKind(e.target.value as ExperimentLogKind)}>
              <option value="text">Plain text log</option>
              <option value="metrics_jsonl">Structured metrics.jsonl</option>
            </select>
          </label>
          <label>
            Label (optional)
            <input type="text" placeholder="Baseline training" value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          {ideas.length > 0 && (
            <label>
              Agent (optional)
              <select value={ideaId} onChange={(e) => setIdeaId(e.target.value)}>
                <option value="">Project-wide</option>
                {ideas.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button type="submit" className="primary" disabled={submitting || !relPath.trim()}>
            {submitting ? "Registering…" : "Register"}
          </button>
        </form>
      )}

      {!loading && enabledRoots.length === 0 && sources.length === 0 && (
        <p className="exp-logs-empty">
          No run roots configured for this project yet. Configure a per-project run root in{" "}
          <code>~/.config/agent-manager/experiment-roots.json</code> to register experiment logs safely.
        </p>
      )}

      {sources.length > 0 && (
        <div className="exp-logs-body">
          <ul className="exp-logs-list" aria-label="Registered experiment log sources">
            {sources.map((src) => {
              const active = src.sourceId === shownId;
              const boundIdea = ideaName(src.ideaId);
              return (
                <li key={src.sourceId} className={`exp-log-item ${active ? "is-selected" : ""}`}>
                  <button
                    type="button"
                    className="exp-log-select"
                    aria-pressed={active}
                    onClick={() => setSelectedId(src.sourceId)}
                  >
                    <span className="exp-log-label">{src.label}</span>
                    <span className="exp-log-meta">
                      <code>{src.relPath}</code> · {src.kind === "metrics_jsonl" ? "metrics" : "text"} · {src.hostId}/
                      {src.rootId}
                      {boundIdea ? ` · ${boundIdea}` : ""}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="link exp-log-remove"
                    title="Unregister log source (does not delete file on disk)"
                    onClick={() => void handleDelete(src)}
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>

          {selectedSource && (
            <div className="exp-log-viewer">
              <div className="exp-log-viewer-bar">
                <strong>{selectedSource.label}</strong>
                <span className="exp-log-meta">
                  {selectedSource.hostId}/{selectedSource.rootId}/{selectedSource.relPath}
                </span>
                <button
                  type="button"
                  className="link"
                  onClick={() => void loadSelectedContent(selectedSource, runFilter)}
                  disabled={reading}
                >
                  {reading ? "Reading…" : "Reload"}
                </button>
              </div>

              {readError && (
                <p className="exp-logs-error" role="alert">
                  {readError}
                </p>
              )}

              {tailData && tailData.status === "unavailable" && (
                <p className="exp-logs-unavailable" role="status">
                  Unavailable: {tailData.reason}
                </p>
              )}

              {tailData && tailData.status === "ok" && (
                <div className="exp-log-tail">
                  <div className="exp-log-stats">
                    <span>
                      {tailData.bytesRead} / {tailData.fileSize} bytes
                    </span>
                    {tailData.truncatedStart && <span>tail window only</span>}
                    {tailData.truncatedLines > 0 && <span>{tailData.truncatedLines} long lines truncated</span>}
                  </div>
                  <pre className="exp-log-pre">{tailData.text || "(empty log)"}</pre>
                </div>
              )}

              {metricsData && metricsData.status === "unavailable" && (
                <p className="exp-logs-unavailable" role="status">
                  Unavailable: {metricsData.reason}
                </p>
              )}

              {metricsData && metricsData.status === "ok" && (
                <div className="exp-log-metrics">
                  <div className="exp-log-metrics-bar">
                    <span className={`exp-badge ${runStatusClass(metricsData.parsed.terminalState.status)}`}>
                      {RUN_STATUS_LABEL[metricsData.parsed.terminalState.status]}
                    </span>
                    {metricsData.parsed.availableRunIds.length > 1 && (
                      <label className="exp-run-filter">
                        Run:
                        <select value={runFilter} onChange={(e) => setRunFilter(e.target.value)}>
                          <option value="">All runs ({metricsData.parsed.availableRunIds.length})</option>
                          {metricsData.parsed.availableRunIds.map((rid) => (
                            <option key={rid} value={rid}>
                              {rid}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>

                  {metricsData.parsed.runs.length > 0 && (
                    <ul className="exp-runs-list">
                      {metricsData.parsed.runs.map((run) => (
                        <li key={`${run.runId}:${run.attempt}`} className="exp-run-row">
                          <span className="exp-run-id">
                            <code>{run.runId}</code> (attempt {run.attempt})
                          </span>
                          <span className={`exp-badge ${runStatusClass(run.status)}`}>{run.status}</span>
                          <span className="exp-log-meta">
                            {run.pointCount} pt{run.pointCount === 1 ? "" : "s"}
                            {run.latestStep !== null ? ` · latest step ${run.latestStep}` : ""}
                          </span>
                          {Object.keys(run.latestMetrics).length > 0 && (
                            <span className="exp-run-latest">
                              {Object.entries(run.latestMetrics)
                                .map(([k, v]) => {
                                  const unit = metricsData.parsed.units[k];
                                  return `${k}=${formatMetricValue(v)}${unit ? ` ${unit}` : ""}`;
                                })
                                .join(" · ")}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="exp-log-stats">
                    <span>
                      {metricsData.parsed.points.length} point{metricsData.parsed.points.length === 1 ? "" : "s"}
                    </span>
                    <span>
                      {metricsData.parsed.metricKeys.length} metric key
                      {metricsData.parsed.metricKeys.length === 1 ? "" : "s"}
                    </span>
                    {metricsData.parsed.stats.ignoredPartialLines > 0 && (
                      <span>{metricsData.parsed.stats.ignoredPartialLines} partial line ignored</span>
                    )}
                    {metricsData.parsed.stats.deduplicatedCount > 0 && (
                      <span>{metricsData.parsed.stats.deduplicatedCount} duplicate superseded</span>
                    )}
                    {metricsData.parsed.stats.metricKeysTruncated && (
                      <span>+{metricsData.parsed.stats.droppedMetricKeys} keys over cap</span>
                    )}
                    {metricsData.parsed.stats.pointsTruncated && <span>points capped</span>}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
