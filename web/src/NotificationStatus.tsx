// Lightweight read-only M3 push notification status & delivery log panel.
// Collapsed by default; loads via GET /api/notifications/status and /api/notifications/deliveries
// (backed by FixtureStore in fixture mode with zero live network calls).

import { useEffect, useState } from "react";
import type { NotificationDeliveryView, NotificationStatusView } from "../../shared/types.ts";
import { readNotificationDeliveries, readNotificationStatus } from "./api.ts";
import { ago } from "./format.ts";

export interface NotificationStatusProps {
  now: number;
  focusEvent?: string | null;
  onDismissFocusEvent?: () => void;
}

const CHANNEL_LABEL: Record<string, string> = {
  telegram: "Telegram",
  webhook: "Webhook",
  macos: "macOS",
};

export function NotificationStatus({ now, focusEvent, onDismissFocusEvent }: NotificationStatusProps) {
  const [open, setOpen] = useState(Boolean(focusEvent));
  const [status, setStatus] = useState<NotificationStatusView | null>(null);
  const [deliveries, setDeliveries] = useState<NotificationDeliveryView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (focusEvent) setOpen(true);
  }, [focusEvent]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([readNotificationStatus(), readNotificationDeliveries({ limit: 20 })])
      .then(([s, d]) => {
        if (cancelled) return;
        setStatus(s);
        setDeliveries(d.deliveries);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, focusEvent]);

  return (
    <section className="notif-section" aria-label="Push notifications status">
      {focusEvent && (
        <div className="notif-focus-banner" role="status">
          <span>
            Opened from notification reference <code>{focusEvent}</code> (navigation only — no action was executed).
          </span>
          {onDismissFocusEvent && (
            <button type="button" className="link" onClick={onDismissFocusEvent}>
              Dismiss
            </button>
          )}
        </div>
      )}
      <details
        className="notif-panel"
        open={open}
        onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary className="notif-summary">
          <span className="notif-summary-title">Push notifications</span>
          <span className={`notif-badge ${status?.enabled ? "nb-on" : "nb-off"}`}>
            {status ? (status.enabled ? "opted in" : "off by default") : "read-only status"}
          </span>
          {status && (
            <span className="notif-summary-meta">
              privacy: {status.privacy.includeTitles ? "titles opted in" : "redacted refs"} · click: navigate only
              {status.counts.total > 0 ? ` · ${status.counts.delivered} sent / ${status.counts.total} total` : ""}
            </span>
          )}
        </summary>

        <div className="notif-body">
          {loading && !status && <p className="notif-muted">Loading notification status…</p>}
          {error && <p className="notif-err" role="alert">{error}</p>}

          {status && (
            <>
              <div className="notif-channels">
                {status.channels.map((ch) => (
                  <div key={ch.channel} className="notif-channel-row">
                    <span className="notif-channel-name">{CHANNEL_LABEL[ch.channel] ?? ch.channel}</span>
                    <span className={`notif-badge ${ch.enabled ? "nb-on" : "nb-off"}`}>
                      {ch.enabled ? "enabled" : "off"}
                    </span>
                    <span className="notif-badge nb-muted">{ch.outbound ? "outbound" : "local"}</span>
                    {ch.reason && <span className="notif-muted">{ch.reason}</span>}
                    {!ch.reason && ch.lastDeliveredAt && (
                      <span className="notif-muted">last sent {ago(ch.lastDeliveredAt, now)}</span>
                    )}
                    {ch.lastError && <span className="notif-err">last error: {ch.lastError}</span>}
                  </div>
                ))}
              </div>

              <div className="notif-counts">
                <span>active episodes: {status.activeEpisodes}</span>
                <span>delivered: {status.counts.delivered}</span>
                <span>recovered: {status.counts.recovered}</span>
                <span>pending: {status.counts.pending}</span>
                <span>suppressed: {status.counts.suppressed}</span>
                <span>failed: {status.counts.failed}</span>
              </div>

              {deliveries.length === 0 ? (
                <p className="notif-muted">No recorded notification deliveries yet.</p>
              ) : (
                <ul className="notif-delivery-list">
                  {deliveries.map((d) => (
                    <li
                      key={d.id}
                      className={`notif-delivery-row ${focusEvent && d.eventRef === focusEvent ? "is-focused" : ""}`}
                    >
                      <span className={`notif-badge nb-${d.status}`}>{d.status}</span>
                      <span className="notif-badge nb-muted">{d.channel}</span>
                      <code className="notif-ref">{d.eventRef}</code>
                      <span className="notif-text">{d.summary}</span>
                      <span className="notif-muted">
                        {d.attempts} try · {ago(d.updatedAt, now)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </details>
    </section>
  );
}
