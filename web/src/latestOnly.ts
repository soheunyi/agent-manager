// Applies only the newest-started of several overlapping async requests, so a slow, older response
// can never replace a newer one. `cancel` drops every response still in flight.

export interface LatestOnly {
  /** Call when a request starts. Pass the returned ticket to `accept` when its response arrives. */
  begin(): number;
  /** True when the response may be applied; false when a newer response was applied or it was cancelled. */
  accept(ticket: number): boolean;
  cancel(): void;
}

export function createLatestOnly(): LatestOnly {
  let started = 0;
  let applied = 0;
  return {
    begin: () => ++started,
    accept(ticket) {
      if (ticket <= applied) return false;
      applied = ticket;
      return true;
    },
    cancel() {
      applied = started;
    },
  };
}

/** Least time between two starts of the "All sessions" fetch (the live revision can change every second). */
export const TRIAGE_REFETCH_MIN_MS = 5000;

/** Delay before the next fetch may start: zero when the last start is at least `minMs` ago. */
export function nextFetchDelay(lastStartAt: number, now: number, minMs: number = TRIAGE_REFETCH_MIN_MS): number {
  return Math.max(0, lastStartAt + minMs - now);
}
