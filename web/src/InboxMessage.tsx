import { useEffect, useRef, useState } from "react";
import type { MessageDetailView } from "../../shared/types.ts";
import { getMessage } from "./api.ts";

function when(ms: number): string {
  return new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function status(m: MessageDetailView["message"]): string {
  if (m.outcome === "error") return `Not delivered${m.error ? `: ${m.error}` : ""}`;
  if (m.outcome === "submitted") return "Typed into the recipient's pane";
  return m.readAt === null ? "Waiting for the recipient to pick it up" : `Picked up ${when(m.readAt)}`;
}

/**
 * One message, opened from the link in an "Inbox message #N is waiting" notice (?message=N).
 * Read only: viewing it here does not mark it picked up, so the recipient still gets it.
 */
export function InboxMessage({ id, onClose }: { id: number; onClose: () => void }) {
  const [detail, setDetail] = useState<MessageDetailView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setError(null);
    getMessage(id).then(
      (d) => alive && setDetail(d),
      (err: unknown) => alive && setError(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      alive = false;
    };
  }, [id]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="inbox-message-backdrop" role="presentation" onClick={onClose}>
      <div
        className="inbox-message"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inbox-message-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="inbox-message-head">
          <h2 id="inbox-message-title">Inbox message #{id}</h2>
          <button ref={closeRef} type="button" className="link" onClick={onClose}>
            Close
          </button>
        </div>
        {error && <p className="inbox-message-error">Could not load this message: {error}</p>}
        {!error && !detail && <p className="inbox-message-meta">Loading…</p>}
        {detail && (
          <>
            <p className="inbox-message-meta">
              From <strong>{detail.from}</strong> to <strong>{detail.to}</strong> · {when(detail.message.sentAt)}
            </p>
            <p className="inbox-message-meta">{status(detail.message)}</p>
            <pre className="inbox-message-text">{detail.message.text}</pre>
          </>
        )}
      </div>
    </div>
  );
}
