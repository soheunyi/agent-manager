// The short message at the edge of the page, after something worked or failed.

import { useEffect, useState } from "react";

export type Flash = (text: string, bad?: boolean) => void;

export interface ToastMessage {
  text: string;
  bad: boolean;
}

export function useToast(): { toast: ToastMessage | null; flash: Flash } {
  const [toast, setToast] = useState<ToastMessage | null>(null);
  useEffect(() => {
    if (!toast) return;
    // Long messages (for example the Antigravity chat to click) stay longer.
    const t = setTimeout(() => setToast(null), toast.text.length > 80 ? 10_000 : 5000);
    return () => clearTimeout(t);
  }, [toast]);
  const flash: Flash = (text, bad = false) => setToast({ text, bad });
  return { toast, flash };
}

export function Toast({ toast }: { toast: ToastMessage | null }) {
  return toast && <div className={`toast ${toast.bad ? "bad" : ""}`} role="status">{toast.text}</div>;
}
