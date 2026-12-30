// Serializes async refresh passes so concurrent polls and post-write refreshes never overlap.
//
// Invariants:
// - At most one `run()` executes at any moment.
// - `runNow()` guarantees the caller awaits a pass that STARTED after `runNow()` was called,
//   so post-write callers never observe a stale pre-write snapshot; concurrent `runNow()` callers
//   coalesce into at most one queued follow-up pass.
// - `schedule()` debounces background triggers without dropping signals that arrive mid-pass.
// - Errors reject only the failing pass's direct callers (or report via `onError` for scheduled passes)
//   and never wedge queued follow-ups or later polls.
// - `stop()` prevents new passes from starting, clears pending timers, and resolves once any in-flight
//   pass settles (resolving any waiting post-write callers so active HTTP handlers can finish cleanly).

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface RefreshQueueOptions {
  debounceMs?: number;
  onError?: (err: unknown) => void;
}

export class RefreshQueue {
  private readonly run: () => Promise<void>;
  private readonly debounceMs: number;
  private readonly onError: (err: unknown) => void;
  private inFlight: Promise<void> | null = null;
  private nextDeferred: Deferred | null = null;
  private scheduledFollowUp = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private drainPromise: Promise<void> | null = null;

  constructor(run: () => Promise<void>, opts: RefreshQueueOptions = {}) {
    this.run = run;
    this.debounceMs = Math.max(0, opts.debounceMs ?? 250);
    this.onError = opts.onError ?? (() => undefined);
  }

  /** Runs a fresh pass now (or queues a single follow-up pass if one is already running). */
  runNow(): Promise<void> {
    if (this.stopped) return this.drainPromise ?? Promise.resolve();
    this.clearDebounce();
    if (this.inFlight === null) {
      this.scheduledFollowUp = false;
      const target = createDeferred();
      this.launch(target, false);
      return target.promise;
    }
    this.nextDeferred ??= createDeferred();
    return this.nextDeferred.promise;
  }

  /** Schedules a debounced background pass without overlapping an active pass or dropping late triggers. */
  schedule(): void {
    if (this.stopped) return;
    if (this.debounceTimer !== null || this.nextDeferred !== null || this.scheduledFollowUp) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.stopped) return;
      if (this.inFlight !== null) {
        this.scheduledFollowUp = true;
        return;
      }
      this.launch(null, true);
    }, this.debounceMs);
  }

  /** Stops future scheduled/queued passes and resolves once any currently running pass finishes. */
  stop(): Promise<void> {
    this.stopped = true;
    this.scheduledFollowUp = false;
    this.clearDebounce();
    if (this.inFlight === null && this.nextDeferred !== null) {
      const next = this.nextDeferred;
      this.nextDeferred = null;
      next.resolve();
    }
    this.drainPromise ??= this.inFlight ?? Promise.resolve();
    return this.drainPromise;
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private launch(target: Deferred | null, reportError: boolean): void {
    const runPromise = Promise.resolve().then(() => this.run());
    const settled = runPromise.then(
      () => {
        target?.resolve();
      },
      (err) => {
        if (target) target.reject(err);
        if (reportError) {
          try {
            this.onError(err);
          } catch {
            // Never let error logging wedge the queue.
          }
        }
      },
    );
    const finish = () => {
      if (this.inFlight === tracked) this.inFlight = null;
      this.pumpNext();
    };
    const tracked: Promise<void> = settled.then(finish, finish);
    this.inFlight = tracked;
  }

  private pumpNext(): void {
    if (this.inFlight !== null) return;
    if (this.nextDeferred !== null) {
      const next = this.nextDeferred;
      this.nextDeferred = null;
      this.scheduledFollowUp = false;
      if (this.stopped) {
        next.resolve();
        return;
      }
      this.launch(next, false);
      return;
    }
    if (this.scheduledFollowUp) {
      this.scheduledFollowUp = false;
      if (this.stopped) return;
      this.launch(null, true);
    }
  }
}

/** Resolves true if `work` settles before `timeoutMs`, or false on timeout without rejecting. */
export function waitWithTimeout(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
    timer.unref?.();
    work.then(
      () => done(true),
      () => done(true),
    );
  });
}
