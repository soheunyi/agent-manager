import { useState } from "react";

/** A per-browser preference kept in localStorage; storage can be blocked, so failures are ignored. */
export function useStored<T extends string | number | boolean>(
  key: string,
  initial: T,
  valid: (v: unknown) => v is T,
): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw === null ? null : (JSON.parse(raw) as unknown);
      return valid(parsed) ? parsed : initial;
    } catch {
      return initial;
    }
  });
  const set = (v: T) => {
    setValue(v);
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      // Keep the choice for this page only.
    }
  };
  return [value, set];
}
