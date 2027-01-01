import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { RefreshQueue, waitWithTimeout } from "../server/refreshQueue.ts";

function gate() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("RefreshQueue", () => {
  it("serializes concurrent runNow calls and guarantees post-write freshness", async () => {
    let active = 0;
    let maxActive = 0;
    let state = 0;
    const observedByPass: number[] = [];
    const pass1 = gate();
    const pass2 = gate();
    let calls = 0;

    const queue = new RefreshQueue(async () => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      const myCall = calls;
      observedByPass.push(state);
      try {
        if (myCall === 1) await pass1.promise;
        if (myCall === 2) await pass2.promise;
      } finally {
        active--;
      }
    });

    // Pass 1 starts observing state=0.
    const p1 = queue.runNow();
    await vi.waitFor(() => expect(calls).toBe(1));

    // Two writes commit while pass 1 is still in flight; both call runNow().
    state = 1;
    const p2a = queue.runNow();
    state = 2;
    const p2b = queue.runNow();
    expect(calls).toBe(1);

    // Completing pass 1 starts exactly one coalesced pass 2 that observes state=2.
    pass1.resolve();
    await p1;
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(observedByPass).toEqual([0, 2]);
    expect(maxActive).toBe(1);

    pass2.resolve();
    await Promise.all([p2a, p2b]);
    expect(calls).toBe(2);
    expect(maxActive).toBe(1);
  });

  it("never drops a scheduled poll that fires while a pass is in flight", async () => {
    let calls = 0;
    let maxActive = 0;
    let active = 0;
    const pass1 = gate();
    const queue = new RefreshQueue(
      async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          if (calls === 1) await pass1.promise;
        } finally {
          active--;
        }
      },
      { debounceMs: 10 },
    );

    const p1 = queue.runNow();
    await vi.waitFor(() => expect(calls).toBe(1));

    // Multiple scheduled triggers during pass 1 coalesce into one follow-up pass.
    queue.schedule();
    queue.schedule();
    await new Promise((r) => setTimeout(r, 25));
    expect(calls).toBe(1);

    pass1.resolve();
    await p1;
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(maxActive).toBe(1);
    await queue.stop();
  });

  it("recovers cleanly after both direct and scheduled errors without wedging later polls", async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const pass1 = gate();
    const queue = new RefreshQueue(
      async () => {
        calls++;
        if (calls === 1) return pass1.promise;
        if (calls === 2) throw new Error("scheduled-boom");
      },
      { debounceMs: 5, onError: (err) => errors.push(err) },
    );

    // Pass 1 fails while a scheduled follow-up is queued behind it.
    const p1 = queue.runNow();
    await vi.waitFor(() => expect(calls).toBe(1));
    queue.schedule();
    await new Promise((r) => setTimeout(r, 15));

    pass1.reject(new Error("direct-boom"));
    await expect(p1).rejects.toThrow("direct-boom");

    // Queued pass 2 still ran and reported its error via onError without wedging the queue.
    await vi.waitFor(() => expect(calls).toBe(2));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect((errors[0] as Error).message).toBe("scheduled-boom");

    // Pass 3 succeeds normally after both failures.
    await queue.runNow();
    expect(calls).toBe(3);
    await queue.stop();
  });

  it("drains in-flight work on stop, resolves waiting callers without starting new passes, and is idempotent", async () => {
    let calls = 0;
    const pass1 = gate();
    const queue = new RefreshQueue(
      async () => {
        calls++;
        if (calls === 1) await pass1.promise;
      },
      { debounceMs: 10 },
    );

    const p1 = queue.runNow();
    await vi.waitFor(() => expect(calls).toBe(1));

    const waitingWrite = queue.runNow();
    queue.schedule();

    const drain1 = queue.stop();
    const drain2 = queue.stop();
    expect(drain2).toBe(drain1);

    let drained = false;
    void drain1.then(() => {
      drained = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);

    // Finishing pass 1 completes stop() and releases waitingWrite without launching pass 2.
    pass1.resolve();
    await Promise.all([p1, drain1, waitingWrite]);
    expect(calls).toBe(1);

    // Further schedule/runNow calls after stop never launch new passes.
    queue.schedule();
    await queue.runNow();
    await new Promise((r) => setTimeout(r, 25));
    expect(calls).toBe(1);
  });

  it("handles re-entrant schedule inside run and resolves stop cleanly when in-flight pass fails", async () => {
    let calls = 0;
    const pass2 = gate();
    const queue = new RefreshQueue(
      async () => {
        calls++;
        if (calls === 1) queue.schedule();
        if (calls === 2) return pass2.promise;
      },
      { debounceMs: 5 },
    );

    await queue.runNow();
    await vi.waitFor(() => expect(calls).toBe(2));

    const drain = queue.stop();
    pass2.reject(new Error("late-fail"));
    await expect(drain).resolves.toBeUndefined();
  });

  it("waitWithTimeout returns true on settle and false on timeout without rejecting", async () => {
    expect(await waitWithTimeout(Promise.resolve("ok"), 100)).toBe(true);
    expect(await waitWithTimeout(Promise.reject(new Error("ignored")), 100)).toBe(true);
    expect(await waitWithTimeout(new Promise(() => undefined), 15)).toBe(false);
  });
});

describe("server/main.ts graceful shutdown", () => {
  it("exits cleanly on SIGTERM with an open SSE client and releases authority lock", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-shutdown-test-"));
    const child = spawn(process.execPath, ["server/main.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        HOME: home,
        // Hide the real agy and claude. The server starts them to read usage, and they write to HOME after it exits.
        PATH: home,
        AM_PORT: "0",
        AM_HERDR_SOCKET: path.join(home, "missing-herdr.sock"),
        AM_TOKEN_USAGE: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });

    try {
      const urlMatch = await vi.waitFor(
        () => {
          const m = stdout.match(/agent-manager on (http:\/\/127\.0\.0\.1:\d+)\/\?token=([a-f0-9]+)/);
          if (!m) throw new Error(`waiting for startup; stderr=${stderr}`);
          return m;
        },
        { timeout: 10_000, interval: 50 },
      );
      const origin = urlMatch[1]!;
      const token = urlMatch[2]!;

      // Open an SSE stream so shutdown must tear down active SSE connections cleanly.
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${origin}/api/events?token=${token}`, { signal: sseAbort.signal });
      expect(sseRes.status).toBe(200);

      // Verify normal snapshot endpoint still responds with full auth intact.
      const snap = await fetch(`${origin}/api/snapshot`, { headers: { Authorization: `Bearer ${token}` } });
      expect(snap.status).toBe(200);

      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      // Sending SIGTERM twice verifies idempotent shutdown handling.
      child.kill("SIGTERM");
      child.kill("SIGTERM");

      const result = await Promise.race([
        exited,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`shutdown hung; stderr=${stderr}`)), 6000)),
      ]);
      sseAbort.abort();
      expect(result.code).toBe(0);
      expect(stderr).not.toContain("ERR_SQLITE_ERROR");
      expect(stderr).not.toContain("database is not open");

      // Verify the single-writer authority lock was released cleanly on exit.
      const authority = new DatabaseSync(path.join(home, ".config", "agent-manager", "writer", "authority.db"));
      try {
        authority.exec("BEGIN IMMEDIATE");
        authority.exec("ROLLBACK");
      } finally {
        authority.close();
      }
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
