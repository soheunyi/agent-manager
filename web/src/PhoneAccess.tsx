// Desktop management & preview view for M4c read-only phone projection over Tailscale Serve.
// Talks ONLY to the local 127.0.0.1 control API (`/api/phone/*`) and renders the exact
// allowlist-only phone projection preview alongside the native steering handoff guide.

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  buildPhoneHandoffGuide,
  projectSnapshotForPhone,
} from "../../shared/phoneProjection.ts";
import type {
  PhoneCredentialCreateResponse,
  PhoneStatusView,
  Snapshot,
} from "../../shared/types.ts";
import { getPhoneStatus, issuePhoneCredential, revokePhoneCredential } from "./api.ts";
import { ago } from "./format.ts";

export interface PhoneAccessProps {
  snapshot: Snapshot;
  now: number;
  flash: (text: string, bad?: boolean) => void;
}

export function PhoneAccess({ snapshot, now, flash }: PhoneAccessProps) {
  const [status, setStatus] = useState<PhoneStatusView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [allowSensitive, setAllowSensitive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issuedOnce, setIssuedOnce] = useState<PhoneCredentialCreateResponse | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await getPhoneStatus();
      setStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const preview = useMemo(
    () => projectSnapshotForPhone(snapshot, { allowSensitiveDetails: false }),
    [snapshot],
  );
  const handoff = status?.handoff ?? buildPhoneHandoffGuide();

  const handleIssue = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = label.trim();
    if (!trimmed) {
      flash("Enter a device label for the phone credential.", true);
      return;
    }
    setBusy(true);
    try {
      const created = await issuePhoneCredential({
        label: trimmed,
        allowSensitiveDetails: allowSensitive,
      });
      setIssuedOnce(created);
      setLabel("");
      setAllowSensitive(false);
      await loadStatus();
      flash(`Issued phone credential “${created.credential.label}”. Save the token now.`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const handleRevoke = async (id: string, credLabel: string) => {
    setBusy(true);
    try {
      const out = await revokePhoneCredential(id);
      if (issuedOnce?.credential.id === id) setIssuedOnce(null);
      await loadStatus();
      const closedNote =
        out.disconnectedStreams > 0
          ? ` (closed ${out.disconnectedStreams} active SSE stream${out.disconnectedStreams === 1 ? "" : "s"})`
          : "";
      flash(`Revoked “${credLabel}”${closedNote}.`);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const handleCopyToken = async (tok: string) => {
    try {
      await navigator.clipboard.writeText(tok);
      flash("Copied phone token to clipboard.");
    } catch {
      flash("Clipboard copy failed; select and copy the token manually.", true);
    }
  };

  const activeCredCount = (status?.credentials ?? []).filter((c) => c.revokedAt === null).length;

  return (
    <section className="phone-access" aria-label="Read-only phone access and native handoff">
      <div className="phone-card">
        <div className="phone-card-head">
          <div className="phone-title-row">
            <h2>Read-only phone projection</h2>
            <span className={`phone-badge ${status?.listening ? "ok" : "muted"}`}>
              {loading
                ? "checking…"
                : status?.listening
                  ? `listening · ${status.host}:${status.port}`
                  : status?.enabled
                    ? "enabled · not listening"
                    : "disabled by default"}
            </span>
            <span className="phone-badge muted">read-only</span>
          </div>
          <button type="button" className="phone-btn" onClick={() => void loadStatus()} disabled={loading}>
            Refresh
          </button>
        </div>

        <p className="phone-sub">
          Project Atlas keeps its desktop control API strictly on <code>127.0.0.1</code>. Phone access uses a separate
          read-only listener behind private Tailscale Serve with independent revocable credentials.
        </p>

        {error && (
          <p className="phone-error" role="alert">
            Could not load phone status: {error}
          </p>
        )}

        {status?.configError && (
          <p className="phone-error" role="alert">
            Configuration error (listener stayed closed): {status.configError}
          </p>
        )}

        {status && (
          <div className="phone-meta-grid">
            <span>
              <strong>Active credentials:</strong> {activeCredCount}
            </span>
            <span>
              <strong>Live phone SSE streams:</strong> {status.activeStreamCount}
            </span>
            <span>
              <strong>Allowed Host headers:</strong>{" "}
              {status.allowedHosts.length > 0 ? status.allowedHosts.join(", ") : "none configured"}
            </span>
            <span>
              <strong>Tailscale identity check:</strong>{" "}
              {status.requireTailscaleIdentity || status.trustedTailscaleUsers.length > 0 ? "required" : "optional"}
            </span>
          </div>
        )}
      </div>

      <div className="phone-card">
        <div className="phone-card-head">
          <h3>Revocable phone credentials</h3>
          <span className="phone-meta">SHA-256 hash stored only · never accepted in URLs</span>
        </div>

        <form className="phone-cred-form" onSubmit={(e) => void handleIssue(e)}>
          <input
            type="text"
            className="phone-input"
            placeholder="Device label (e.g. iPhone 16 Pro)"
            maxLength={80}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            aria-label="Phone credential label"
          />
          <label className="phone-check">
            <input
              type="checkbox"
              checked={allowSensitive}
              onChange={(e) => setAllowSensitive(e.target.checked)}
            />
            <span>Opt in to bounded summary text (paths, raw outputs, logs, and writes stay excluded)</span>
          </label>
          <button type="submit" className="phone-btn primary" disabled={busy || !label.trim()}>
            Issue phone token
          </button>
        </form>

        {issuedOnce && (
          <div className="phone-token-once" role="status">
            <div className="phone-token-head">
              <strong>One-time phone token for “{issuedOnce.credential.label}”</strong>
              <div className="phone-token-actions">
                <button type="button" className="phone-btn" onClick={() => void handleCopyToken(issuedOnce.token)}>
                  Copy token
                </button>
                <button type="button" className="phone-btn" onClick={() => setIssuedOnce(null)}>
                  Dismiss
                </button>
              </div>
            </div>
            <code className="phone-token-value">{issuedOnce.token}</code>
            <p className="phone-sub">{issuedOnce.warning}</p>
          </div>
        )}

        {status && status.credentials.length === 0 ? (
          <p className="phone-empty">No phone credentials issued yet.</p>
        ) : (
          <ul className="phone-cred-list">
            {(status?.credentials ?? []).map((cred) => {
              const revoked = cred.revokedAt !== null;
              return (
                <li key={cred.id} className={`phone-cred-row ${revoked ? "is-revoked" : ""}`}>
                  <div className="phone-cred-info">
                    <div className="phone-title-row">
                      <strong>{cred.label}</strong>
                      <span className={`phone-badge ${revoked ? "bad" : "ok"}`}>{revoked ? "revoked" : "active"}</span>
                      <span className="phone-badge muted">
                        {cred.allowSensitiveDetails ? "opted-in summaries" : "minimal counts only"}
                      </span>
                    </div>
                    <div className="phone-meta">
                      <span>Credential ID <code>{cred.id}</code></span>
                      <span>created {ago(cred.createdAt, now)}</span>
                      <span>last used: {cred.lastUsedAt !== null ? ago(cred.lastUsedAt, now) : "never"}</span>
                      {cred.revokedAt !== null && <span>revoked {ago(cred.revokedAt, now)}</span>}
                    </div>
                  </div>
                  {!revoked && (
                    <button
                      type="button"
                      className="phone-btn danger"
                      disabled={busy}
                      onClick={() => void handleRevoke(cred.id, cred.label)}
                    >
                      Revoke
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="phone-card">
        <div className="phone-card-head">
          <h3>Default read-only phone projection preview</h3>
          <span className="phone-meta">No paths · no transcripts · no pane outputs · no tokens</span>
        </div>
        <div className="phone-meta-grid">
          <span>
            <strong>Projects:</strong> {preview.summary.workstreamCount}
          </span>
          <span>
            <strong>Pending approvals:</strong> {preview.summary.pendingApprovals}
          </span>
          <span>
            <strong>Blocked agents:</strong> {preview.summary.blockedAgents}
          </span>
          <span>
            <strong>Working agents:</strong> {preview.summary.workingAgents}
          </span>
          <span>
            <strong>Open to-dos:</strong> {preview.summary.openTodos}
          </span>
          <span>
            <strong>Remote hosts online:</strong> {preview.summary.remoteHostsOnline}/{preview.summary.remoteHostsTotal}
          </span>
        </div>
        {preview.workstreams.length > 0 && (
          <ul className="phone-preview-list">
            {preview.workstreams.map((ws) => (
              <li key={ws.id} className="phone-preview-row">
                <strong>{ws.name}</strong>
                <span className="phone-meta">
                  {ws.counts.pendingApprovals} pending · {ws.counts.working} working · {ws.counts.blocked} blocked ·{" "}
                  {ws.counts.openTodos} open to-dos · {ws.ideas.length} persistent agent{ws.ideas.length === 1 ? "" : "s"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="phone-card">
        <div className="phone-card-head">
          <h3>Native steering handoff</h3>
          <span className="phone-badge muted">no custom deep links</span>
        </div>
        <p className="phone-sub">{handoff.readOnlyNotice}</p>
        <ul className="phone-handoff-list">
          {handoff.targets.map((target) => (
            <li key={target.id} className="phone-handoff-item">
              <div className="phone-title-row">
                <strong>{target.officialName}</strong>
                {target.commandHint && <code className="phone-code-inline">{target.commandHint}</code>}
              </div>
              <p className="phone-meta">{target.forAgents}</p>
              <ol className="phone-steps">
                {target.howToSteer.map((step, idx) => (
                  <li key={idx}>{step}</li>
                ))}
              </ol>
            </li>
          ))}
        </ul>
      </div>

      {status && (
        <div className="phone-card">
          <div className="phone-card-head">
            <h3>Tailscale Serve setup (manual opt-in)</h3>
            <span className="phone-badge muted">never auto-enabled</span>
          </div>
          <p className="phone-sub">{status.setupInstructions.summary}</p>
          <pre className="phone-pre">{status.setupInstructions.envVars.join("\n")}</pre>
          <p className="phone-meta">Manual Tailscale Serve command:</p>
          <pre className="phone-pre">{status.setupInstructions.tailscaleServeExample}</pre>
          <ul className="phone-notes">
            {status.setupInstructions.authNotes.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
