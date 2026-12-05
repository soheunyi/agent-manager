// A dispatch into a just-split pane failed with "agent_pane_busy: agent target pane w8:pK is not an
// available shell" (incident 2026-12-05-0058): the shell was still loading. Worker starts must wait
// that out like orchestrator starts do, and still rename past a stale name in the same pane.

import { expect, test } from "vitest";
import { HerdrError } from "../server/herdr.ts";
import { startWorkerWithRetries } from "../server/dispatch.ts";

const busy = () => new HerdrError("agent_pane_busy", "agent target pane w8:pK is not an available shell");
const taken = () =>
  new HerdrError(
    "agent_name_taken",
    "agent name wrk-x is already used; candidates: terminal_id=t pane_id=w8:pK workspace_id=w8 status=Idle",
  );

test("a worker start waits for a pane whose shell is still loading", async () => {
  const calls: string[] = [];
  let left = 2;
  const name = await startWorkerWithRetries(
    async (n) => {
      calls.push(n);
      if (left-- > 0) throw busy();
    },
    "wrk-x",
    "w8:pK",
  );
  expect(name).toBe("wrk-x");
  expect(calls).toEqual(["wrk-x", "wrk-x", "wrk-x"]);
});

test("a stale name in the same pane still gets a numbered retry", async () => {
  const calls: string[] = [];
  const name = await startWorkerWithRetries(
    async (n) => {
      calls.push(n);
      if (n === "wrk-x") throw taken();
    },
    "wrk-x",
    "w8:pK",
  );
  expect(name).toBe("wrk-x-r1");
  expect(calls).toEqual(["wrk-x", "wrk-x-r1"]);
});

test("other start errors are not retried", async () => {
  let count = 0;
  await expect(
    startWorkerWithRetries(
      async () => {
        count++;
        throw new HerdrError("agent_start_failed", "boom");
      },
      "wrk-x",
      "w8:pK",
    ),
  ).rejects.toThrow("boom");
  expect(count).toBe(1);
});
