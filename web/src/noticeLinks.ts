// What the link in a notice asks for: ?focusEvent= names a delivery, ?message= a message in an inbox.

import { useCallback, useState } from "react";

function linkParam(name: string, valid: RegExp): string | null {
  if (typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get(name)?.trim() ?? "";
  return valid.test(raw) ? raw : null;
}

/** Takes a parameter out of the address, so that a reload does not open it again. */
function dropParam(name: string): void {
  const u = new URL(window.location.href);
  if (!u.searchParams.has(name)) return;
  u.searchParams.delete(name);
  window.history.replaceState(null, "", u.pathname + u.search + u.hash);
}

export function useNoticeLinks(): {
  focusEvent: string | null;
  dismissFocusEvent: () => void;
  openMessage: number | null;
  closeMessage: () => void;
} {
  const [focusEvent, setFocusEvent] = useState(() => linkParam("focusEvent", /^[A-Za-z0-9_-]{3,64}$/));
  // The link in an "Inbox message #N is waiting" notice.
  const [openMessage, setOpenMessage] = useState(() => {
    const id = linkParam("message", /^\d{1,12}$/);
    return id === null ? null : Number(id);
  });
  const dismissFocusEvent = useCallback(() => {
    setFocusEvent(null);
    dropParam("focusEvent");
  }, []);
  const closeMessage = useCallback(() => {
    setOpenMessage(null);
    dropParam("message");
  }, []);
  return { focusEvent, dismissFocusEvent, openMessage, closeMessage };
}
